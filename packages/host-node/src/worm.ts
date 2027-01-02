// SPDX-License-Identifier: MIT
// Lazy S3 WORM archival, hybrid PQC provenance, epoch-pinned encrypted DB
// backups, restore and post-snapshot replay. @shing.wong/sure-worm is imported
// dynamically so default worm_enabled=false boot never pays for PQC code.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { StoreDriver, StoreExecutor, StoreValue } from "@shing.wong/sure-store";
import type {
  BackupManifest,
  BackupPublicKey,
  BackupSecretKey,
  HybridSignaturePublicKey,
  HybridSignatureSecretKey,
  ObjectLockMode,
  SigningKeyPair,
  WormEntry,
  WormObjectStore,
} from "@shing.wong/sure-worm";
import {
  ALL_MODULES,
  SCHEMA_VERSION,
  TABLES,
  effectivePrimaryKey,
  type ModuleName,
  type TableSpec,
} from "@shing.wong/sure-accounting-model";
import { AccountingError, asAccountingError } from "./errors.js";
import { readSecretEnv } from "./secret-env.js";
import { placeholderFor } from "./driver.js";
import { applyOptionalSchema, applySchema, boolParam, newId, readBool } from "./schema.js";
import {
  OPTIONAL_MODULE_NAMES,
  OPTIONAL_MODULE_SCHEMA_VERSIONS,
  getOptionalTableSpecs,
} from "./generated/optional-registry.js";
import { loadVerticalRegistry } from "./vertical-kernel.js";

type SureWormLib = typeof import("@shing.wong/sure-worm");
type SimulatorLib = typeof import("@shing.wong/sure-worm/simulator");
type MaybePromise<T> = T | Promise<T>;

export type WormMode = "strict" | "outbox";
export type WormBackend = "injected" | "s3" | "fs" | "memory" | "unconfigured";

export interface WormStoreOptions {
  /** Inject a WormObjectStore (memory/FS/mock S3/S3) directly. */
  store?: WormObjectStore;
  /** Optional injected hybrid signing key pair (otherwise keyDir files). */
  signingKeyPair?: SigningKeyPair;
  /** Optional injected signing secret bundle. */
  signingKeys?: HybridSignatureSecretKey;
  /** Optional injected verify public key (defaults to signing public key). */
  verifyKey?: HybridSignaturePublicKey;
  /** Optional extra old public keys for rotated chains. */
  verifyKeys?: HybridSignaturePublicKey[];
  /** Optional injected backup public key (live-host custody). */
  backupPublicKey?: BackupPublicKey;
  /** Optional injected backup secret key (offline restore only). */
  backupSecretKey?: BackupSecretKey;
  keyDir?: string;
  storeDir?: string;
  simulator?: "memory" | "fs" | "s3";
  bucket?: string;
  prefix?: string;
  lockMode?: ObjectLockMode;
  retentionDays?: number;
  mode?: WormMode;
  defaultMode?: WormMode;
  enabled?: boolean;
  autoFlush?: boolean;
  now?: () => Date;
}

export interface WormRuntime {
  driver: StoreDriver;
  options?: WormStoreOptions;
  now?: () => Date;
}

export interface ResolvedWormConfig {
  enabled: boolean;
  mode: WormMode;
  bucket: string | null;
  prefix: string;
  lockMode: ObjectLockMode;
  retentionDays: number;
  backupPolicy: Record<string, unknown> | null;
  keyDir: string;
  storeDir: string | null;
  simulator: "memory" | "fs" | "s3" | null;
  endpoint: string | null;
  region: string;
  accessKeyId: string | null;
  secretAccessKey: string | null;
  sessionToken: string | null;
  companyId: string;
  bookId: string;
  streamId: string;
  backend: WormBackend;
  autoFlush: boolean;
}

export interface AppendWormEventInput {
  companyId: string;
  bookId: string;
  eventType: string;
  objId?: string | null;
  payload: unknown;
  provenance?: unknown;
  occurredAt?: string;
  now?: () => Date;
}

export interface AppendedWormEvent {
  id: string;
  entry: WormEntry;
  seqNo: number;
  prevEntryHash: string;
  streamId: string;
  retainUntil: string;
  lockMode: ObjectLockMode;
  mode: WormMode;
  companyId: string;
  bookId: string;
}

export interface WormFlushResult {
  synced: number;
  failed: number;
  entries: Array<{
    id: string;
    seqNo: number;
    eventType: string;
    bookId: string;
    s3Key: string;
    s3Bucket: string | null;
    s3Etag: string | null;
    s3LastModified: string | null;
    retentionMode: string | null;
    retainUntil: string | null;
    alreadyPresent: boolean;
  }>;
}

export interface WormVerifyReport {
  ok: boolean;
  mode: "s3-only" | "db-vs-s3";
  streamId: string;
  s3Count: number;
  dbCount: number | null;
  entriesChecked: number;
  headSeqNo: number;
  headHash: string;
  retentionChecked: number;
  errors: Array<{ code: string; seqNo?: number; message: string }>;
}

const WORM_EVENT_TYPES = new Set([
  "tx.posted",
  "tx.voided",
  "attachment.sealed",
  "account.mutated",
  "coa.applied",
  "policy.changed",
  "key.rotated",
  "ai.decision_sealed",
]);

const EVENT_TYPE_PREFIXES = ["period.", "subledger.", "payroll.", "service_journal."];

let wormLibPromise: Promise<SureWormLib> | undefined;
let simulatorLibPromise: Promise<SimulatorLib> | undefined;
const storeCache = new Map<string, WormObjectStore>();
const keyCache = new Map<string, SigningKeyPair>();
const optionsCacheIds = new WeakMap<object, number>();
let nextOptionsCacheId = 1;

function optionsCacheId(options: WormStoreOptions | undefined): string {
  if (!options) return "env";
  let id = optionsCacheIds.get(options);
  if (id === undefined) {
    id = nextOptionsCacheId++;
    optionsCacheIds.set(options, id);
  }
  return String(id);
}

export function sanitizeWormText(message: unknown): string | null {
  return sanitizeWormMessage(message);
}

export function clearWormCachesForTests(): void {
  storeCache.clear();
  keyCache.clear();
}

async function loadWormLib(): Promise<SureWormLib> {
  if (!wormLibPromise) wormLibPromise = import("@shing.wong/sure-worm");
  return wormLibPromise;
}

async function loadSimulatorLib(): Promise<SimulatorLib> {
  if (!simulatorLibPromise) simulatorLibPromise = import("@shing.wong/sure-worm/simulator");
  return simulatorLibPromise;
}

function envFlag(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return undefined;
}

function normalizeMode(value: unknown, fallback: WormMode = "outbox"): WormMode {
  return value === "strict" ? "strict" : value === "outbox" ? "outbox" : fallback;
}

function normalizeLockMode(value: unknown, fallback: ObjectLockMode = "GOVERNANCE"): ObjectLockMode {
  const raw = typeof value === "string" ? value.toUpperCase() : "";
  return raw === "COMPLIANCE" || raw === "GOVERNANCE" ? raw : fallback;
}

export const WORM_CHUNK_SIZE_MIN = 65536;
export const WORM_CHUNK_SIZE_MAX = 64 * 1024 * 1024;
export const WORM_MAX_BACKUP_CHUNKS = 4096;
export const WORM_MAX_RESTORE_BYTES = 256 * 1024 * 1024;
export const WORM_MAX_RESTORE_CHUNKS = WORM_MAX_BACKUP_CHUNKS;
const WORM_PREFIX_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,255}$/;
const WORM_BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const WORM_BACKUP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function validateWormPrefix(value: unknown, label = "prefix"): string {
  if (typeof value !== "string") {
    throw new AccountingError("E_CLI_ARGS", `${label} must be a string`);
  }
  const trimmed = value.trim().replace(/^\/+|\/+$/g, "");
  if (
    trimmed.length === 0 ||
    !WORM_PREFIX_RE.test(trimmed) ||
    trimmed.split("/").some((segment) => segment === ".." || segment === "." || segment.length === 0)
  ) {
    throw new AccountingError(
      "E_CLI_ARGS",
      `${label} must match ${WORM_PREFIX_RE} and must not contain "." or ".." path segments`,
    );
  }
  return trimmed;
}

export function validateWormBucket(value: unknown, label = "bucket"): string {
  if (typeof value !== "string") throw new AccountingError("E_CLI_ARGS", `${label} must be a string`);
  const trimmed = value.trim();
  if (!WORM_BUCKET_RE.test(trimmed) || trimmed.includes("..")) {
    throw new AccountingError("E_CLI_ARGS", `${label} must be a valid S3 bucket name`);
  }
  return trimmed;
}

export function validateWormRetentionDays(value: unknown, label = "retentionDays"): number {
  const num = typeof value === "number" ? value : Number(String(value ?? ""));
  if (!Number.isInteger(num) || !Number.isFinite(num) || num < 1 || num > 36500) {
    throw new AccountingError("E_CLI_ARGS", `${label} must be an integer between 1 and 36500`);
  }
  return num;
}

export function validateWormChunkSize(value: unknown, label = "chunkSize", enforceHttpBounds = true): number {
  const num = typeof value === "number" ? value : Number(String(value ?? ""));
  const min = enforceHttpBounds ? WORM_CHUNK_SIZE_MIN : 64;
  const max = WORM_CHUNK_SIZE_MAX;
  if (!Number.isInteger(num) || !Number.isFinite(num) || num < min || num > max) {
    throw new AccountingError("E_CLI_ARGS", `${label} must be an integer between ${min} and ${max} bytes`);
  }
  return num;
}

export function validateWormBackupId(value: unknown, label = "backupId"): string {
  if (typeof value !== "string") throw new AccountingError("E_CLI_ARGS", `${label} must be a string`);
  const trimmed = value.trim();
  if (!WORM_BACKUP_ID_RE.test(trimmed) || trimmed.includes("..")) {
    throw new AccountingError("E_CLI_ARGS", `${label} must match ${WORM_BACKUP_ID_RE} and must not contain ".."`);
  }
  return trimmed;
}

function sanitizeWormMessage(message: unknown): string | null {
  if (message === null || message === undefined) return null;
  const text = String(message);
  // Never leak absolute host paths (key directories, tmp dirs, DB files) in
  // status payloads or HTTP error messages.
  return text
    .split("\n")
    .map((line) => line.replace(/(?:[A-Za-z]:)?(?:\/[A-Za-z0-9._-]+){2,}/g, "<redacted-path>"))
    .join("\n")
    .replace(/(?:[A-Za-z]:\\[^\s"']+)/g, "<redacted-path>");
}

export function parseJsonColumn(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
  return value;
}

export function isAllowedWormEventType(eventType: string): boolean {
  return WORM_EVENT_TYPES.has(eventType) || EVENT_TYPE_PREFIXES.some((prefix) => eventType.startsWith(prefix));
}

export function resolveKeyDir(options: WormStoreOptions | undefined, env: NodeJS.ProcessEnv = process.env): string {
  if (options?.keyDir) return resolve(options.keyDir);
  if (env.SURE_ACCOUNTING_WORM_KEY_DIR) return resolve(env.SURE_ACCOUNTING_WORM_KEY_DIR);
  if (env.SURE_ACCOUNTING_DATA_DIR) return resolve(env.SURE_ACCOUNTING_DATA_DIR, "worm-keys");
  return resolve(process.cwd(), "data", "worm-keys");
}

export function resolveStreamId(companyId: string, bookId: string): string {
  return `${companyId}:${bookId}`;
}

function buildResolvedConfig(
  options: WormStoreOptions | undefined,
  companyId: string,
  bookId: string,
  row: Record<string, unknown> | null,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedWormConfig {
  const keyDir = resolveKeyDir(options, env);
  const envEnabled = envFlag(env.SURE_ACCOUNTING_WORM_ENABLED);
  const envMode = normalizeMode(env.SURE_ACCOUNTING_WORM_MODE, "outbox");
  const envLockMode = normalizeLockMode(env.SURE_ACCOUNTING_WORM_LOCK_MODE, "GOVERNANCE");
  const envRetention = Number(env.SURE_ACCOUNTING_WORM_RETENTION_DAYS ?? "");
  const defaultMode = options?.defaultMode ?? "outbox";
  let enabled: boolean;
  let mode: WormMode;
  if (row) {
    enabled = options?.enabled !== undefined ? options.enabled : readBool(row.worm_enabled);
    mode = normalizeMode(row.worm_mode ?? options?.mode, defaultMode);
  } else {
    // Without a companies row (for example the `worm` module installed
    // without `multi-company`), WORM defaults to disabled rather than
    // silently enabling an unscoped stream.
    enabled = options?.enabled !== undefined ? options.enabled : envEnabled !== undefined ? envEnabled : false;
    const envModeRaw = env.SURE_ACCOUNTING_WORM_MODE;
    mode = normalizeMode(options?.mode ?? (envModeRaw ? envMode : undefined) ?? defaultMode, defaultMode);
  }
  const prefixRaw =
    (row && typeof row.worm_prefix === "string" && row.worm_prefix.trim().length > 0 ? row.worm_prefix : undefined) ??
    env.SURE_ACCOUNTING_WORM_PREFIX ??
    options?.prefix ??
    "worm";
  const prefix = validateWormPrefix(prefixRaw);
  const bucketRaw =
    (row && typeof row.worm_bucket === "string" && row.worm_bucket.trim().length > 0 ? row.worm_bucket : undefined) ??
    env.SURE_ACCOUNTING_WORM_BUCKET ??
    options?.bucket ??
    null;
  const bucket = bucketRaw == null ? null : validateWormBucket(bucketRaw);
  const lockRaw =
    (row && typeof row.worm_lock_mode === "string" && row.worm_lock_mode.length > 0 ? row.worm_lock_mode : undefined) ??
    env.SURE_ACCOUNTING_WORM_LOCK_MODE ??
    options?.lockMode ??
    "GOVERNANCE";
  const lockMode = normalizeLockMode(lockRaw, envLockMode);
  const retentionRaw =
    row && row.worm_retention_days !== null && row.worm_retention_days !== undefined
      ? Number(row.worm_retention_days)
      : Number.isFinite(envRetention) && envRetention > 0
        ? envRetention
        : options?.retentionDays ?? 2555;
  const retentionDays =
    Number.isFinite(retentionRaw) && retentionRaw >= 1 && retentionRaw <= 36500
      ? Math.floor(retentionRaw)
      : 2555;
  const backupPolicyRaw = row ? parseJsonColumn(row.worm_backup_policy_json) : null;
  const backupPolicy =
    backupPolicyRaw && typeof backupPolicyRaw === "object" && !Array.isArray(backupPolicyRaw)
      ? (backupPolicyRaw as Record<string, unknown>)
      : null;
  const simulatorRaw = options?.simulator ?? env.SURE_ACCOUNTING_WORM_SIMULATOR;
  if (
    simulatorRaw !== undefined &&
    simulatorRaw !== null &&
    simulatorRaw !== "" &&
    simulatorRaw !== "memory" &&
    simulatorRaw !== "fs" &&
    simulatorRaw !== "s3"
  ) {
    throw new AccountingError(
      "E_CLI_ARGS",
      "SURE_ACCOUNTING_WORM_SIMULATOR must be memory, fs or s3",
    );
  }
  const simulator =
    simulatorRaw === "memory" || simulatorRaw === "fs" || simulatorRaw === "s3" ? simulatorRaw : null;
  const storeDirRaw = options?.storeDir ?? env.SURE_ACCOUNTING_WORM_STORE_DIR ?? null;
  const endpoint = env.SURE_ACCOUNTING_WORM_ENDPOINT ?? null;
  const accessKeyId = readSecretEnv("SURE_ACCOUNTING_WORM_ACCESS_KEY_ID", env) ?? null;
  const secretAccessKey = readSecretEnv("SURE_ACCOUNTING_WORM_SECRET_ACCESS_KEY", env) ?? null;
  const sessionToken = readSecretEnv("SURE_ACCOUNTING_WORM_SESSION_TOKEN", env) ?? null;
  const backend: WormBackend = options?.store
    ? "injected"
    : simulator === "memory"
      ? "memory"
      : simulator === "fs"
        ? "fs"
        : simulator === "s3" || (simulator === null && endpoint && (options?.storeDir ?? storeDirRaw) == null)
          ? "s3"
          : "unconfigured";
  return {
    enabled,
    mode,
    bucket,
    prefix,
    lockMode,
    retentionDays,
    backupPolicy,
    keyDir,
    storeDir: storeDirRaw ? resolve(storeDirRaw) : null,
    simulator,
    endpoint,
    region: env.SURE_ACCOUNTING_WORM_REGION ?? "us-east-1",
    accessKeyId,
    secretAccessKey,
    sessionToken,
    companyId,
    bookId,
    streamId: resolveStreamId(companyId, bookId),
    backend,
    autoFlush: Boolean(options?.autoFlush),
  };
}

async function readCompanyRowWithExecutor(
  executor: StoreExecutor,
  companyId: string,
  inTransaction = false,
): Promise<Record<string, unknown> | null> {
  const ph = placeholderFor(executor as never, 1);
  const useSavepoint =
    inTransaction && (executor as { engineName?: string }).engineName === "postgres";
  if (useSavepoint) {
    try {
      await executor.execute("SAVEPOINT sure_worm_company_probe");
    } catch {
      // ignore; query below still runs
    }
  }
  try {
    const rows = await executor.query(`SELECT * FROM companies WHERE id = ${ph}`, [companyId]);
    if (useSavepoint) {
      await executor.execute("RELEASE SAVEPOINT sure_worm_company_probe").catch(() => undefined);
    }
    return rows[0] ?? null;
  } catch {
    if (useSavepoint) {
      await executor.execute("ROLLBACK TO SAVEPOINT sure_worm_company_probe").catch(() => undefined);
      await executor.execute("RELEASE SAVEPOINT sure_worm_company_probe").catch(() => undefined);
    }
    return null;
  }
}

export async function resolveWormConfig(
  runtime: WormRuntime,
  companyId: string,
  bookId: string,
): Promise<ResolvedWormConfig> {
  const row = await readCompanyRowWithExecutor(runtime.driver, companyId, false);
  return buildResolvedConfig(runtime.options, companyId, bookId, row, process.env);
}

export async function resolveWormConfigWithExecutor(
  executor: StoreExecutor,
  runtime: WormRuntime,
  companyId: string,
  bookId: string,
): Promise<ResolvedWormConfig> {
  const row = await readCompanyRowWithExecutor(executor, companyId, executor !== runtime.driver);
  return buildResolvedConfig(runtime.options, companyId, bookId, row, process.env);
}

function writeKeyFile(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, path);
}

function readJsonFileIfExists<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch (error) {
    throw new AccountingError(
      "E_WORM_BACKUP_FAILED",
      "WORM key file is unreadable or corrupt",
      { file: path.split(/[\\/]/).pop() ?? "key.json" },
      { cause: error },
    );
  }
}

function parseVerifyKeyringValue(raw: unknown, label: string): HybridSignaturePublicKey[] {
  if (Array.isArray(raw)) {
    return raw.flatMap((entry, index) => parseVerifyKeyringValue(entry, `${label}[${index}]`));
  }
  if (!raw || typeof raw !== "object") {
    throw new AccountingError("E_WORM_BACKUP_FAILED", `${label} must be a hybrid verify public key`);
  }
  const key = raw as Partial<HybridSignaturePublicKey>;
  if (
    !key.ed25519 ||
    typeof key.ed25519.keyId !== "string" ||
    typeof key.ed25519.publicKey !== "string" ||
    !key.mlDsa65 ||
    typeof key.mlDsa65.keyId !== "string" ||
    typeof key.mlDsa65.publicKey !== "string"
  ) {
    throw new AccountingError("E_WORM_BACKUP_FAILED", `${label} is not a valid hybrid verify public key`);
  }
  return [key as HybridSignaturePublicKey];
}

export function loadOldVerifyKeysFromEnv(env: NodeJS.ProcessEnv = process.env): HybridSignaturePublicKey[] {
  const raw = env.SURE_ACCOUNTING_WORM_OLD_KEYS ?? "";
  const keys: HybridSignaturePublicKey[] = [];
  for (const [index, part] of raw.split(",").map((item) => item.trim()).filter(Boolean).entries()) {
    const label = `SURE_ACCOUNTING_WORM_OLD_KEYS[${index}]`;
    if (part.startsWith("{") || part.startsWith("[")) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(part);
      } catch (error) {
        throw new AccountingError("E_WORM_BACKUP_FAILED", `${label} is not valid JSON`, undefined, { cause: error });
      }
      keys.push(...parseVerifyKeyringValue(parsed, label));
      continue;
    }
    const file = resolve(part);
    const loaded = readJsonFileIfExists<unknown>(file);
    if (!loaded) {
      throw new AccountingError("E_WORM_BACKUP_FAILED", `${label} key file does not exist`);
    }
    keys.push(...parseVerifyKeyringValue(loaded, label));
  }
  return keys;
}

function dedupeVerifyKeys(keys: HybridSignaturePublicKey[]): HybridSignaturePublicKey[] {
  const seen = new Set<string>();
  const out: HybridSignaturePublicKey[] = [];
  for (const key of keys) {
    const id = `${key.ed25519.keyId}|${key.mlDsa65.keyId}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(key);
  }
  return out;
}

export async function loadSigningKeyring(
  config: ResolvedWormConfig,
  options?: WormStoreOptions,
): Promise<{
  secretKey: HybridSignatureSecretKey;
  signingKeyPair: SigningKeyPair | null;
  publicKey: HybridSignaturePublicKey;
  verifyKeys: HybridSignaturePublicKey[];
  keyFile: string | null;
}> {
  const lib = await loadWormLib();
  const oldFilePath = join(config.keyDir, "signing-keys-old.json");
  const oldKeys = readJsonFileIfExists<HybridSignaturePublicKey[]>(oldFilePath) ?? [];
  const extra = dedupeVerifyKeys([
    ...oldKeys,
    ...(options?.verifyKeys ?? []),
    ...loadOldVerifyKeysFromEnv(),
  ]);
  if (options?.signingKeyPair) {
    const pair = options.signingKeyPair;
    return {
      secretKey: pair.secretKey,
      signingKeyPair: pair,
      publicKey: pair.publicKey,
      verifyKeys: dedupeVerifyKeys([pair.publicKey, ...extra, ...(options.verifyKey ? [options.verifyKey] : [])]),
      keyFile: null,
    };
  }
  if (options?.signingKeys) {
    const publicKey = options.verifyKey ?? lib.publicSigningKeyFromSecret(options.signingKeys);
    return {
      secretKey: options.signingKeys,
      signingKeyPair: null,
      publicKey,
      verifyKeys: dedupeVerifyKeys([publicKey, ...extra]),
      keyFile: null,
    };
  }
  const keyFile = join(config.keyDir, "signing-key.json");
  let pair = keyCache.get(keyFile) ?? null;
  if (!pair) {
    const stored = readJsonFileIfExists<SigningKeyPair>(keyFile);
    if (stored) pair = stored;
  }
  if (!pair) {
    pair = await lib.generateSigningKeyPair();
    writeKeyFile(keyFile, pair);
  }
  keyCache.set(keyFile, pair);
  return {
    secretKey: pair.secretKey,
    signingKeyPair: pair,
    publicKey: pair.publicKey,
    verifyKeys: dedupeVerifyKeys([pair.publicKey, ...extra, ...(options?.verifyKey ? [options.verifyKey] : [])]),
    keyFile,
  };
}

export async function loadBackupPublicKey(
  config: ResolvedWormConfig,
  options?: WormStoreOptions,
  allowGenerate = false,
): Promise<{ publicKey: BackupPublicKey; generated: boolean; file: string | null }> {
  if (options?.backupSecretKey) {
    throw new AccountingError(
      "E_WORM_BACKUP_FAILED",
      "backup private decryption key must stay offline; the live host holds only backup-public-key.json",
    );
  }
  const liveSecretPath = join(config.keyDir, "backup-secret-key.json");
  if (existsSync(liveSecretPath)) {
    throw new AccountingError(
      "E_WORM_BACKUP_FAILED",
      "backup private decryption key was found in the live key directory; move it offline and keep only backup-public-key.json on the live host",
    );
  }
  if (
    process.env.SURE_ACCOUNTING_WORM_BACKUP_SECRET_KEY &&
    existsSync(resolve(process.env.SURE_ACCOUNTING_WORM_BACKUP_SECRET_KEY))
  ) {
    throw new AccountingError(
      "E_WORM_BACKUP_FAILED",
      "backup private decryption key is configured on the live host (SURE_ACCOUNTING_WORM_BACKUP_SECRET_KEY); keep it offline-only",
    );
  }
  if (options?.backupPublicKey) {
    return { publicKey: options.backupPublicKey, generated: false, file: null };
  }
  const envPath = process.env.SURE_ACCOUNTING_WORM_BACKUP_PUBLIC_KEY;
  const file = envPath ? resolve(envPath) : join(config.keyDir, "backup-public-key.json");
  const stored = readJsonFileIfExists<BackupPublicKey>(file);
  if (stored) return { publicKey: stored, generated: false, file };
  void allowGenerate;
  throw new AccountingError(
    "E_WORM_BACKUP_FAILED",
    "backup recipient public key is not configured; run the offline worm keygen-backup step and place only backup-public-key.json on the live host",
  );
}

export async function loadBackupSecretKey(
  config: ResolvedWormConfig,
  options?: WormStoreOptions,
  explicitPath?: string | null,
): Promise<BackupSecretKey> {
  if (options?.backupSecretKey) return options.backupSecretKey;
  const envPath = process.env.SURE_ACCOUNTING_WORM_BACKUP_SECRET_KEY
    ? resolve(process.env.SURE_ACCOUNTING_WORM_BACKUP_SECRET_KEY)
    : null;
  const file = explicitPath ? resolve(explicitPath) : envPath;
  if (!file) {
    throw new AccountingError(
      "E_WORM_BACKUP_FAILED",
      "restore requires the offline backup private key via --backup-secret-key or SURE_ACCOUNTING_WORM_BACKUP_SECRET_KEY",
    );
  }
  const stored = readJsonFileIfExists<BackupSecretKey>(file);
  if (!stored) {
    throw new AccountingError(
      "E_WORM_BACKUP_FAILED",
      "backup secret key not found at the supplied offline key path; restore requires the offline private key",
    );
  }
  return stored;
}

async function resolveWormStore(
  config: ResolvedWormConfig,
  options?: WormStoreOptions,
): Promise<WormObjectStore> {
  if (options?.store) return options.store;
  if (config.backend === "unconfigured") {
    throw new AccountingError(
      "E_WORM_WRITE_FAILED",
      "WORM storage backend is not configured; set SURE_ACCOUNTING_WORM_ENDPOINT with S3 credentials, or explicitly opt in to the offline simulator with SURE_ACCOUNTING_WORM_SIMULATOR=fs|memory",
    );
  }
  const credentialDigest =
    config.backend === "s3"
      ? createHash("sha256")
          .update(`${config.accessKeyId ?? ""}\u0000${config.secretAccessKey ?? ""}\u0000${config.sessionToken ?? ""}`)
          .digest("hex")
      : "";
  const cacheKey =
    config.backend === "memory"
      ? `memory:${optionsCacheId(options)}:${config.keyDir}:${config.companyId}:${config.bookId}`
      : config.backend === "fs"
        ? `fs:${config.storeDir ?? join(config.keyDir, "store")}`
        : `s3:${config.endpoint ?? ""}:${config.bucket ?? ""}:${config.region}:${credentialDigest}`;
  const cached = storeCache.get(cacheKey);
  if (cached) return cached;
  if (config.backend === "memory") {
    const sim = await loadSimulatorLib();
    const store = sim.createMemoryWormStore({ ...(options?.now ? { now: options.now } : {}) });
    storeCache.set(cacheKey, store);
    return store;
  }
  if (config.backend === "fs") {
    const sim = await loadSimulatorLib();
    const rootDir = config.storeDir ?? join(config.keyDir, "store");
    mkdirSync(rootDir, { recursive: true });
    const store = sim.createFsWormStore({ rootDir, ...(options?.now ? { now: options.now } : {}) });
    storeCache.set(cacheKey, store);
    return store;
  }
  if (!config.endpoint || !config.bucket || !config.accessKeyId || !config.secretAccessKey) {
    throw new AccountingError(
      "E_WORM_WRITE_FAILED",
      "S3 WORM configuration is incomplete (endpoint, bucket, access key id and secret access key are required)",
    );
  }
  const lib = await loadWormLib();
  const store = new lib.S3WormClient({
    endpoint: config.endpoint,
    bucket: config.bucket,
    region: config.region,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
      ...(config.sessionToken ? { sessionToken: config.sessionToken } : {}),
    },
    ...(options?.now ? { now: options.now } : {}),
  });
  storeCache.set(cacheKey, store);
  return store;
}

function retentionUntil(config: ResolvedWormConfig, at: Date): string {
  return new Date(at.getTime() + config.retentionDays * 86_400_000).toISOString();
}

function wrapWormError(error: unknown, code: "E_WORM_WRITE_FAILED" | "E_WORM_VERIFY_FAILED" | "E_WORM_BACKUP_FAILED"): AccountingError {
  if (error instanceof AccountingError) return error;
  const original = error as { code?: unknown; message?: unknown } | null;
  const originalCode = original && typeof original.code === "string" ? original.code : undefined;
  const message = error instanceof Error ? error.message : String(error);
  return new AccountingError(code, message, originalCode ? { wormCode: originalCode } : undefined, { cause: error });
}

export async function appendWormEventWithExecutor(
  executor: StoreExecutor,
  runtime: WormRuntime,
  config: ResolvedWormConfig,
  input: AppendWormEventInput,
): Promise<AppendedWormEvent | null> {
  if (!config.enabled) return null;
  if (!isAllowedWormEventType(input.eventType)) {
    throw new AccountingError("E_CLI_ARGS", `unsupported WORM event type "${input.eventType}"`);
  }
  const lib = await loadWormLib();
  const ph = (index: number) => placeholderFor(executor as never, index);
  const now = input.now ?? runtime.now ?? runtime.options?.now ?? (() => new Date());
  const occurredDate = now();
  const occurredAt = input.occurredAt ?? occurredDate.toISOString();
  // Row-lock the book on PostgreSQL; SQLite/Turso are serialized transactions.
  await executor.execute(
    `UPDATE books SET updated_at = updated_at WHERE id = ${ph(1)} AND company_id = ${ph(2)}`,
    [input.bookId, input.companyId],
  );
  const bookRows = await executor.query(
    `SELECT id, company_id, worm_seq_no, worm_head_hash FROM books WHERE id = ${ph(1)} AND company_id = ${ph(2)}`,
    [input.bookId, input.companyId],
  );
  const book = bookRows[0];
  if (!book) {
    throw new AccountingError(
      "E_COMPANY_NOT_FOUND",
      `book "${input.bookId}" does not exist in company "${input.companyId}"`,
    );
  }
  const seqNo = Number(book.worm_seq_no ?? 0) + 1;
  const prevEntryHash =
    typeof book.worm_head_hash === "string" && /^[0-9a-f]{64}$/.test(book.worm_head_hash)
      ? book.worm_head_hash
      : lib.GENESIS_HASH;
  const keyring = await loadSigningKeyring(config, runtime.options);
  const entry = await lib.sealEntry({
    streamId: config.streamId,
    companyId: input.companyId,
    bookId: input.bookId,
    seqNo,
    prevEntryHash,
    eventType: input.eventType,
    occurredAt,
    provenance: input.provenance ?? null,
    payload: input.payload,
    signingKeys: keyring.secretKey,
    now,
  });
  const retainUntil = retentionUntil(config, occurredDate);
  const id = newId();
  const values: Array<string | number | bigint | null> = [
    id,
    input.companyId,
    input.bookId,
    BigInt(seqNo),
    input.eventType,
    input.objId ?? null,
    entry.payloadSha256,
    entry.prevEntryHash,
    entry.entryHash,
    occurredAt,
    JSON.stringify(entry),
    JSON.stringify(entry.signatures),
    config.bucket,
    null,
    null,
    null,
    null,
    config.lockMode,
    retainUntil,
    "pending",
    null,
    null,
    null,
  ];
  const marks = values.map((_, index) => ph(index + 1)).join(", ");
  await executor.execute(
    `INSERT INTO worm_archives (id, company_id, book_id, seq_no, event_type, obj_id, payload_sha256, prev_entry_hash, entry_hash, occurred_at, entry_json, signatures_json, s3_bucket, s3_key, s3_version_id, s3_etag, s3_last_modified, retention_mode, retain_until, status, last_error, archived_at, verified_at) VALUES (${marks})`,
    values as never[],
  );
  const update = await executor.execute(
    `UPDATE books SET worm_seq_no = ${ph(1)}, worm_head_hash = ${ph(2)} WHERE id = ${ph(3)} AND company_id = ${ph(4)} AND worm_seq_no = ${ph(5)}`,
    [BigInt(seqNo), entry.entryHash, input.bookId, input.companyId, BigInt(seqNo - 1)],
  );
  if (update.affectedRows === 0) {
    throw new AccountingError("E_CONFLICT", "WORM chain head changed concurrently; retry the operation");
  }
  return {
    id,
    entry,
    seqNo,
    prevEntryHash,
    streamId: config.streamId,
    retainUntil,
    lockMode: config.lockMode,
    mode: config.mode,
    companyId: input.companyId,
    bookId: input.bookId,
  };
}

function entryFromRow(row: Record<string, unknown>): WormEntry | null {
  const parsed = parseJsonColumn(row.entry_json);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    return parsed as WormEntry;
  }
  return null;
}

function archiveFor(config: ResolvedWormConfig, store: WormObjectStore, lib: SureWormLib, retainUntil: string) {
  return lib.createObjectChainArchive(store, {
    prefix: config.prefix,
    lockMode: config.lockMode,
    retainUntil,
  });
}

async function promotePendingTransactionWithExecutor(
  executor: StoreExecutor,
  driver: StoreDriver,
  scope: { companyId: string; bookId: string; txId: string; timestamp: string },
): Promise<void> {
  const ph = (index: number) => placeholderFor(executor as never, index);
  const txRows = await executor.query(
    `SELECT id FROM transactions WHERE id = ${ph(1)} AND company_id = ${ph(2)} AND book_id = ${ph(3)} AND status = 'posting_pending_worm'`,
    [scope.txId, scope.companyId, scope.bookId],
  );
  if (!txRows[0]) return;
  const pendingRows = await executor.query(
    `SELECT COUNT(*) AS pending FROM worm_archives WHERE company_id = ${ph(1)} AND book_id = ${ph(2)} AND obj_id = ${ph(3)} AND event_type IN ('tx.posted', 'attachment.sealed') AND status IN ('pending', 'failed')`,
    [scope.companyId, scope.bookId, scope.txId],
  );
  if (Number(pendingRows[0]?.pending ?? 0) > 0) return;
  await executor.execute(
    `UPDATE transactions SET status = ${ph(1)}, posted_at = COALESCE(posted_at, ${ph(2)}), updated_at = ${ph(3)}, version = version + 1 WHERE id = ${ph(4)} AND company_id = ${ph(5)} AND book_id = ${ph(6)} AND status = 'posting_pending_worm'`,
    ["posted", scope.timestamp, scope.timestamp, scope.txId, scope.companyId, scope.bookId],
  );
  void driver;
}

async function recoverPromotedTransactions(
  driver: StoreDriver,
  filter: { companyId?: string; bookId?: string; timestamp: string },
): Promise<number> {
  const ph = (index: number) => placeholderFor(driver, index);
  const params: string[] = [];
  const clauses = [`t.status = 'posting_pending_worm'`];
  if (filter.companyId) {
    params.push(filter.companyId);
    clauses.push(`t.company_id = ${ph(params.length)}`);
  }
  if (filter.bookId) {
    params.push(filter.bookId);
    clauses.push(`t.book_id = ${ph(params.length)}`);
  }
  const rows = await driver.query(
    `SELECT t.id, t.company_id, t.book_id FROM transactions t
      WHERE ${clauses.join(" AND ")}
        AND EXISTS (
          SELECT 1 FROM worm_archives w
           WHERE w.company_id = t.company_id AND w.book_id = t.book_id AND w.obj_id = t.id
             AND w.event_type = 'tx.posted' AND w.status IN ('archived', 'verified')
        )
        AND NOT EXISTS (
          SELECT 1 FROM worm_archives w
           WHERE w.company_id = t.company_id AND w.book_id = t.book_id AND w.obj_id = t.id
             AND w.event_type IN ('tx.posted', 'attachment.sealed')
             AND w.status IN ('pending', 'failed')
        )`,
    params,
  );
  let promoted = 0;
  for (const row of rows) {
    await driver.withTransaction(async (tx) => {
      await promotePendingTransactionWithExecutor(tx, driver, {
        companyId: String(row.company_id),
        bookId: String(row.book_id),
        txId: String(row.id),
        timestamp: filter.timestamp,
      });
    });
    promoted += 1;
  }
  return promoted;
}

export async function flushPendingWorm(
  runtime: WormRuntime,
  filter: { companyId?: string; bookId?: string; now?: () => Date } = {},
): Promise<WormFlushResult> {
  const driver = runtime.driver;
  const now = filter.now ?? runtime.now ?? runtime.options?.now ?? (() => new Date());
  const lib = await loadWormLib();
  const params: string[] = [];
  const clauses = [`status IN ('pending', 'failed')`];
  if (filter.companyId) {
    params.push(filter.companyId);
    clauses.push(`company_id = ${placeholderFor(driver, params.length)}`);
  }
  if (filter.bookId) {
    params.push(filter.bookId);
    clauses.push(`book_id = ${placeholderFor(driver, params.length)}`);
  }
  const rows = await driver.query(
    `SELECT * FROM worm_archives WHERE ${clauses.join(" AND ")} ORDER BY company_id, book_id, seq_no`,
    params,
  );
  const result: WormFlushResult = { synced: 0, failed: 0, entries: [] };
  const configCache = new Map<string, ResolvedWormConfig>();
  for (const row of rows) {
    const companyId = String(row.company_id);
    const bookId = String(row.book_id);
    const cacheKey = `${companyId}:${bookId}`;
    let config = configCache.get(cacheKey);
    if (!config) {
      config = await resolveWormConfig(runtime, companyId, bookId);
      configCache.set(cacheKey, config);
    }
    const entry = entryFromRow(row);
    const flushDate = now();
    const timestamp = flushDate.toISOString();
    try {
      if (!entry) {
        throw new AccountingError("E_WORM_VERIFY_FAILED", `worm archive row ${String(row.id)} has no canonical entry`);
      }
      const store = await resolveWormStore(config, runtime.options);
      const minimumRetain = retentionUntil(config, flushDate);
      const storedRetain =
        typeof row.retain_until === "string" && row.retain_until.length > 0 ? row.retain_until : null;
      const retainUntil =
        storedRetain !== null &&
        !Number.isNaN(Date.parse(storedRetain)) &&
        Date.parse(storedRetain) >= Date.parse(minimumRetain)
          ? storedRetain
          : minimumRetain;
      const archive = archiveFor(config, store, lib, retainUntil);
      const streamId = config.streamId;
      const key = archive.entryKey(entry.streamId, entry.seqNo);
      const existing = await archive.getEntry(streamId, entry.seqNo);
      let alreadyPresent = false;
      if (existing) {
        if (lib.canonicalJson(existing) !== lib.canonicalJson(entry)) {
          throw new AccountingError(
            "E_WORM_WRITE_FAILED",
            `WORM object ${key} already exists with different content`,
            { key, seqNo: entry.seqNo },
          );
        }
        alreadyPresent = true;
      } else {
        try {
          await archive.putEntry(streamId, entry);
        } catch (error) {
          const code = (error as { code?: unknown } | null)?.code;
          if (code === "E_WORM_IMMUTABLE" || code === "E_S3_PRECONDITION") {
            const raced = await archive.getEntry(streamId, entry.seqNo);
            if (!raced || lib.canonicalJson(raced) !== lib.canonicalJson(entry)) {
              throw error;
            }
            alreadyPresent = true;
          } else {
            throw error;
          }
        }
      }
      const head = await store.headObject(key);
      const object = await store.getObject(key).catch(() => null);
      const versionId = object?.headers?.["x-amz-version-id"] ?? head.etag ?? null;
      let retention: { mode: string; retainUntil: string } | null = null;
      try {
        const rawRetention = await store.getObjectRetention(key);
        if (!rawRetention) {
          throw new AccountingError(
            "E_WORM_WRITE_FAILED",
            `Object Lock retention could not be verified for ${key}`,
          );
        }
        retention = { mode: rawRetention.mode, retainUntil: rawRetention.retainUntil };
      } catch (error) {
        throw wrapWormError(error, "E_WORM_WRITE_FAILED");
      }
      const effectiveRetain = retention.retainUntil ?? retainUntil;
      const effectiveMode = retention.mode ?? config.lockMode;
      const txIdForPromotion =
        row.event_type === "tx.posted"
          ? row.obj_id == null
            ? null
            : String(row.obj_id)
          : row.event_type === "attachment.sealed"
            ? row.obj_id != null
              ? String(row.obj_id)
              : entry.payload && typeof entry.payload === "object"
                ? ((entry.payload as Record<string, unknown>).txId == null
                    ? null
                    : String((entry.payload as Record<string, unknown>).txId))
                : null
            : null;
      await driver.withTransaction(async (tx) => {
        const tph = (index: number) => placeholderFor(tx as never, index);
        await tx.execute(
          `UPDATE worm_archives SET status = ${tph(1)}, s3_bucket = ${tph(2)}, s3_key = ${tph(3)}, s3_version_id = ${tph(4)}, s3_etag = ${tph(5)}, s3_last_modified = ${tph(6)}, retention_mode = ${tph(7)}, retain_until = ${tph(8)}, archived_at = ${tph(9)}, last_error = NULL WHERE id = ${tph(10)}`,
          [
            "archived",
            config.bucket,
            key,
            versionId,
            head.etag ?? null,
            head.lastModified ?? timestamp,
            effectiveMode,
            effectiveRetain,
            timestamp,
            String(row.id),
          ],
        );
        if (txIdForPromotion) {
          await promotePendingTransactionWithExecutor(tx, driver, {
            companyId,
            bookId,
            txId: txIdForPromotion,
            timestamp,
          });
        }
      });
      result.synced += 1;
      result.entries.push({
        id: String(row.id),
        seqNo: entry.seqNo,
        eventType: String(row.event_type),
        bookId,
        s3Key: key,
        s3Bucket: config.bucket,
        s3Etag: head.etag ?? null,
        s3LastModified: head.lastModified ?? null,
        retentionMode: effectiveMode,
        retainUntil: effectiveRetain,
        alreadyPresent,
      });
    } catch (error) {
      const accounting = wrapWormError(error, "E_WORM_WRITE_FAILED");
      const ph = (index: number) => placeholderFor(driver, index);
      await driver
        .execute(
          `UPDATE worm_archives SET status = ${ph(1)}, last_error = ${ph(2)} WHERE id = ${ph(3)}`,
          ["failed", sanitizeWormMessage(accounting.message), String(row.id)],
        )
        .catch(() => undefined);
      result.failed += 1;
      throw new AccountingError(
        "E_WORM_WRITE_FAILED",
        `WORM flush failed: ${sanitizeWormMessage(accounting.message)}`,
        {
          synced: result.synced,
          failed: result.failed,
          rowId: String(row.id),
          seqNo: entry?.seqNo ?? null,
          ...(accounting.details !== undefined ? { cause: accounting.details } : {}),
        },
        { cause: error },
      );
    }
  }
  // Mode-switch / crash recovery sweep: always promote posting_pending_worm
  // rows whose WORM entries are already archived (independent of current mode).
  await recoverPromotedTransactions(driver, {
    ...(filter.companyId ? { companyId: filter.companyId } : {}),
    ...(filter.bookId ? { bookId: filter.bookId } : {}),
    timestamp: now().toISOString(),
  });
  return result;
}

export async function countPendingWorm(
  executor: StoreExecutor,
  companyId: string,
  bookId: string,
): Promise<number> {
  const ph = placeholderFor(executor as never, 1);
  const ph2 = placeholderFor(executor as never, 2);
  try {
    const rows = await executor.query(
      `SELECT COUNT(*) AS pending FROM worm_archives WHERE company_id = ${ph} AND book_id = ${ph2} AND status IN ('pending', 'failed')`,
      [companyId, bookId],
    );
    return Number(rows[0]?.pending ?? 0);
  } catch (error) {
    throw new AccountingError(
      "E_WORM_VERIFY_FAILED",
      "WORM pending check failed; refusing to fail open",
      { companyId, bookId },
      { cause: error },
    );
  }
}

export async function assertWormCloseGate(
  runtime: WormRuntime,
  config: ResolvedWormConfig,
  bookId: string,
  operation: string,
  executor?: StoreExecutor,
): Promise<void> {
  if (!config.enabled) return;
  const target = executor ?? runtime.driver;
  // Schema presence is checked explicitly; a missing/unreadable worm table
  // fails closed instead of reporting zero pending rows.
  if (!executor) {
    const exists = await tableExistsWithExecutor(runtime.driver, "worm_archives");
    if (!exists) {
      throw new AccountingError(
        "E_WORM_VERIFY_FAILED",
        "WORM is enabled but the worm_archives table is missing",
      );
    }
  }
  const pending = await countPendingWorm(target, config.companyId, bookId);
  if (pending > 0) {
    throw new AccountingError(
      "E_WORM_PENDING_BLOCKED",
      `${operation} refused: WORM chain has ${pending} unarchived item(s); run "worm sync" first`,
      { pending, operation, companyId: config.companyId, bookId },
    );
  }
}

export async function putWormBlob(
  runtime: WormRuntime,
  config: ResolvedWormConfig,
  key: string,
  bytes: Uint8Array,
): Promise<{
  key: string;
  bucket: string | null;
  etag: string | null;
  lastModified: string | null;
  retentionMode: string;
  retainUntil: string;
  alreadyPresent: boolean;
}> {
  const lib = await loadWormLib();
  const now = runtime.options?.now ?? (() => new Date());
  const store = await resolveWormStore(config, runtime.options);
  const expectedSha = lib.sha256Hex(bytes);
  const existingHead = await store.headObject(key);
  if (existingHead.exists) {
    const existing = await store.getObject(key);
    if (existing.sha256Hex !== expectedSha) {
      throw new AccountingError(
        "E_WORM_WRITE_FAILED",
        `content-addressed attachment blob ${key} already exists with different content`,
        { key },
      );
    }
    const retention = await store.getObjectRetention(key);
    if (!retention) {
      throw new AccountingError("E_WORM_WRITE_FAILED", `Object Lock retention could not be verified for ${key}`);
    }
    return {
      key,
      bucket: config.bucket,
      etag: existingHead.etag ?? null,
      lastModified: existingHead.lastModified ?? null,
      retentionMode: retention.mode,
      retainUntil: retention.retainUntil,
      alreadyPresent: true,
    };
  }
  const retainUntil = retentionUntil(config, now());
  try {
    await store.putObject({
      key,
      body: bytes,
      contentType: "application/octet-stream",
      lockMode: config.lockMode,
      retainUntil,
      ifNoneMatch: "*",
    });
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "E_WORM_IMMUTABLE" || code === "E_S3_PRECONDITION") {
      const raced = await store.getObject(key);
      if (raced.sha256Hex !== expectedSha) throw error;
    } else {
      throw wrapWormError(error, "E_WORM_WRITE_FAILED");
    }
  }
  const head = await store.headObject(key);
  const retention = await store.getObjectRetention(key);
  if (!retention) {
    throw new AccountingError("E_WORM_WRITE_FAILED", `Object Lock retention could not be verified for ${key}`);
  }
  return {
    key,
    bucket: config.bucket,
    etag: head.etag ?? null,
    lastModified: head.lastModified ?? null,
    retentionMode: retention.mode,
    retainUntil: retention.retainUntil,
    alreadyPresent: false,
  };
}

export async function wormStatus(
  runtime: WormRuntime,
  scope: { companyId: string; bookId: string },
): Promise<Record<string, unknown>> {
  const driver = runtime.driver;
  const now = runtime.options?.now ?? (() => new Date());
  let hasTables = true;
  try {
    await driver.query("SELECT 1 AS ok FROM worm_archives LIMIT 0");
  } catch {
    hasTables = false;
  }
  if (!hasTables) {
    return {
      enabled: false,
      installed: false,
      mode: null,
      companyId: scope.companyId,
      bookId: scope.bookId,
      pending: 0,
      entries: 0,
      message: "WORM module is not installed in this database",
    };
  }
  const config = await resolveWormConfig(runtime, scope.companyId, scope.bookId);
  const ph = (index: number) => placeholderFor(driver, index);
  const counts = await driver.query(
    `SELECT status, COUNT(*) AS count FROM worm_archives WHERE company_id = ${ph(1)} AND book_id = ${ph(2)} GROUP BY status`,
    [scope.companyId, scope.bookId],
  );
  const byStatus: Record<string, number> = {};
  for (const row of counts) byStatus[String(row.status)] = Number(row.count);
  const pendingRows = await driver.query(
    `SELECT id, seq_no, event_type, obj_id, status, last_error, s3_key FROM worm_archives WHERE company_id = ${ph(1)} AND book_id = ${ph(2)} AND status IN ('pending', 'failed') ORDER BY seq_no LIMIT 25`,
    [scope.companyId, scope.bookId],
  );
  const bookRows = await driver.query(
    `SELECT worm_seq_no, worm_head_hash FROM books WHERE id = ${ph(1)} AND company_id = ${ph(2)}`,
    [scope.bookId, scope.companyId],
  );
  const book = bookRows[0];
  const pending = (byStatus.pending ?? 0) + (byStatus.failed ?? 0);
  const archived = (byStatus.archived ?? 0) + (byStatus.verified ?? 0);
  const keyring = config.enabled ? await loadSigningKeyring(config, runtime.options) : null;
  let backupKeyId: string | null = null;
  if (config.enabled) {
    try {
      const pub = await loadBackupPublicKey(config, runtime.options, false);
      backupKeyId = `${pub.publicKey.x25519.keyId}/${pub.publicKey.mlKem768.keyId}`;
    } catch {
      backupKeyId = null;
    }
  }
  return {
    enabled: config.enabled,
    installed: true,
    mode: config.mode,
    companyId: scope.companyId,
    bookId: scope.bookId,
    streamId: config.streamId,
    backend: config.backend,
    bucket: config.bucket,
    prefix: config.prefix,
    lockMode: config.lockMode,
    retentionDays: config.retentionDays,
    pending,
    pendingBlocked: config.enabled && pending > 0,
    pendingItems: pendingRows.map((row) => ({
      id: String(row.id),
      seqNo: Number(row.seq_no),
      eventType: String(row.event_type),
      objId: row.obj_id == null ? null : String(row.obj_id),
      status: String(row.status),
      lastError: sanitizeWormMessage(row.last_error),
      s3Key: row.s3_key == null ? null : String(row.s3_key),
    })),
    archived,
    counts: byStatus,
    entries: Object.values(byStatus).reduce((sum, value) => sum + value, 0),
    head: {
      seqNo: Number(book?.worm_seq_no ?? 0),
      hash: book?.worm_head_hash == null ? "0".repeat(64) : String(book.worm_head_hash),
    },
    signingKeyId: keyring
      ? `${keyring.publicKey.ed25519.keyId}/${keyring.publicKey.mlDsa65.keyId}`
      : null,
    backupKeyId,
    checkedAt: now().toISOString(),
  };
}

async function verifyChainEntries(
  lib: SureWormLib,
  entries: WormEntry[],
  verifyKeys: HybridSignaturePublicKey[],
  streamId: string,
): Promise<Array<{ code: string; seqNo?: number; message: string }>> {
  const errors: Array<{ code: string; seqNo?: number; message: string }> = [];
  let expectedSeq = 1;
  let expectedPrev = lib.GENESIS_HASH;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (entry.seqNo !== expectedSeq) {
      errors.push({
        code: "E_CHAIN_SEQ",
        seqNo: entry.seqNo,
        message: `expected seqNo ${expectedSeq}, found ${String(entry.seqNo)}`,
      });
    }
    if (entry.prevEntryHash !== expectedPrev) {
      errors.push({
        code: "E_CHAIN_PREV_HASH",
        seqNo: entry.seqNo,
        message: "prevEntryHash does not link to the previous entry",
      });
    }
    const key = verifyKeys.find(
      (candidate) =>
        Array.isArray(entry.signatures) &&
        entry.signatures.some((sig) => sig.keyId === candidate.ed25519.keyId) &&
        entry.signatures.some((sig) => sig.keyId === candidate.mlDsa65.keyId),
    );
    if (!key) {
      errors.push({
        code: "E_KEY_MISMATCH",
        seqNo: entry.seqNo,
        message: "no verify key matches the hybrid signatures on this entry",
      });
    } else {
      const result = await lib.verifyEntries([entry], {
        verifyKeys: key,
        streamId,
        startSeqNo: entry.seqNo,
        genesisHash: entry.prevEntryHash,
      });
      for (const error of result.errors) {
        if (error.code === "E_CHAIN_SEQ" || error.code === "E_CHAIN_PREV_HASH") continue;
        errors.push({ ...error });
      }
    }
    expectedSeq = entry.seqNo + 1;
    expectedPrev = entry.entryHash;
  }
  return errors;
}

export async function verifyWormChain(
  runtime: WormRuntime,
  scope: {
    companyId: string;
    bookId: string;
    mode?: "s3-only" | "db-vs-s3";
    checkRetention?: boolean;
    checkLastModified?: boolean;
  },
): Promise<WormVerifyReport> {
  const driver = runtime.driver;
  const lib = await loadWormLib();
  const config = await resolveWormConfig(runtime, scope.companyId, scope.bookId);
  if (!config.enabled) {
    throw new AccountingError("E_WORM_VERIFY_FAILED", "WORM is not enabled for this company");
  }
  const keyring = await loadSigningKeyring(config, runtime.options);
  const store = await resolveWormStore(config, runtime.options);
  const archive = archiveFor(config, store, lib, retentionUntil(config, new Date()));
  const mode = scope.mode ?? "db-vs-s3";
  const streamId = config.streamId;
  let s3Entries: WormEntry[];
  try {
    s3Entries = await archive.listEntries(streamId);
  } catch (error) {
    throw new AccountingError(
      "E_WORM_VERIFY_FAILED",
      "WORM archive entries could not be read or parsed from the object store",
      { streamId },
      { cause: error },
    );
  }
  const errors = await verifyChainEntries(lib, s3Entries, keyring.verifyKeys, streamId);
  let retentionChecked = 0;
  if (scope.checkRetention) {
    for (const entry of s3Entries) {
      const key = archive.entryKey(streamId, entry.seqNo);
      let retention: { mode: string; retainUntil: string } | null = null;
      try {
        retention = await store.getObjectRetention(key);
      } catch (error) {
        errors.push({
          code: "E_RETENTION_MISSING",
          seqNo: entry.seqNo,
          message: `Object Lock retention lookup failed: ${sanitizeWormMessage(error instanceof Error ? error.message : String(error))}`,
        });
        continue;
      }
      if (!retention) {
        errors.push({
          code: "E_RETENTION_MISSING",
          seqNo: entry.seqNo,
          message: `object ${key} has no Object Lock retention`,
        });
      } else {
        retentionChecked += 1;
        if (retention.mode !== "COMPLIANCE" && retention.mode !== "GOVERNANCE") {
          errors.push({ code: "E_RETENTION_MODE", seqNo: entry.seqNo, message: "invalid retention mode" });
        } else if (retention.mode !== config.lockMode) {
          errors.push({
            code: "E_RETENTION_MODE",
            seqNo: entry.seqNo,
            message: `expected Object Lock mode ${config.lockMode}, found ${retention.mode}`,
          });
        }
        const retainMs = Date.parse(retention.retainUntil);
        if (Number.isNaN(retainMs)) {
          errors.push({ code: "E_RETENTION_DATE", seqNo: entry.seqNo, message: "invalid retain-until date" });
        } else {
          const expectedMin = Date.parse(entry.occurredAt) + config.retentionDays * 86_400_000;
          if (Number.isFinite(expectedMin) && retainMs + 1000 < expectedMin) {
            errors.push({
              code: "E_RETENTION_DATE",
              seqNo: entry.seqNo,
              message: "retain-until is earlier than the configured retention window",
            });
          }
        }
      }
    }
  }
  if (scope.checkLastModified) {
    let lastModified: string | null = null;
    for (const entry of s3Entries) {
      const key = archive.entryKey(streamId, entry.seqNo);
      const head = await store.headObject(key);
      if (head.lastModified) {
        if (lastModified && Date.parse(head.lastModified) < Date.parse(lastModified)) {
          errors.push({
            code: "E_LAST_MODIFIED_ORDER",
            seqNo: entry.seqNo,
            message: "S3 Last-Modified moved backwards along the chain",
          });
        }
        lastModified = head.lastModified;
      }
    }
  }
  let dbCount: number | null = null;
  if (mode === "db-vs-s3") {
    const ph = (index: number) => placeholderFor(driver, index);
    const rows = await driver.query(
      `SELECT * FROM worm_archives WHERE company_id = ${ph(1)} AND book_id = ${ph(2)} ORDER BY seq_no`,
      [scope.companyId, scope.bookId],
    );
    dbCount = rows.length;
    const dbEntries: WormEntry[] = [];
    for (const row of rows) {
      const entry = entryFromRow(row);
      if (!entry) {
        errors.push({
          code: "E_DB_MISMATCH",
          seqNo: Number(row.seq_no),
          message: `DB worm row ${String(row.id)} is missing its canonical entry`,
        });
        continue;
      }
      const mismatched =
        Number(row.seq_no) !== entry.seqNo ||
        String(row.event_type) !== entry.eventType ||
        String(row.payload_sha256) !== entry.payloadSha256 ||
        String(row.prev_entry_hash) !== entry.prevEntryHash ||
        String(row.entry_hash) !== entry.entryHash;
      if (mismatched) {
        errors.push({
          code: "E_DB_MISMATCH",
          seqNo: entry.seqNo,
          message: `DB worm row ${String(row.id)} columns disagree with its canonical entry`,
        });
      }
      dbEntries.push(entry);
    }
    const dbErrors = await verifyChainEntries(lib, dbEntries, keyring.verifyKeys, streamId);
    for (const error of dbErrors) {
      errors.push({
        ...error,
        code: error.code === "E_CHAIN_SEQ" ? "E_DB_CHAIN_SEQ" : error.code,
        message: `DB: ${error.message}`,
      });
    }
    const s3BySeq = new Map(s3Entries.map((entry) => [entry.seqNo, entry]));
    const dbBySeq = new Map(dbEntries.map((entry) => [entry.seqNo, entry]));
    for (const entry of s3Entries) {
      if (!dbBySeq.has(entry.seqNo)) {
        errors.push({
          code: "E_S3_MISSING_DB",
          seqNo: entry.seqNo,
          message: `S3 entry seqNo ${entry.seqNo} is absent from the local DB`,
        });
      }
    }
    for (const entry of dbEntries) {
      const remote = s3BySeq.get(entry.seqNo);
      if (!remote) {
        errors.push({
          code: "E_DB_MISSING_S3",
          seqNo: entry.seqNo,
          message: `DB entry seqNo ${entry.seqNo} has no S3 archive object`,
        });
      } else if (lib.canonicalJson(remote) !== lib.canonicalJson(entry)) {
        errors.push({
          code: "E_DB_MISMATCH",
          seqNo: entry.seqNo,
          message: `DB entry seqNo ${entry.seqNo} differs from the S3 archive entry`,
        });
      }
    }
  }
  const last = s3Entries[s3Entries.length - 1];
  return {
    ok: errors.length === 0,
    mode,
    streamId,
    s3Count: s3Entries.length,
    dbCount,
    entriesChecked: s3Entries.length + (mode === "db-vs-s3" ? dbCount ?? 0 : 0),
    headSeqNo: last?.seqNo ?? 0,
    headHash: last?.entryHash ?? lib.GENESIS_HASH,
    retentionChecked,
    errors,
  };
}

export async function exportWormProof(
  runtime: WormRuntime,
  scope: { companyId: string; bookId: string; txGuid: string },
): Promise<Record<string, unknown>> {
  const driver = runtime.driver;
  const lib = await loadWormLib();
  const config = await resolveWormConfig(runtime, scope.companyId, scope.bookId);
  if (!config.enabled) {
    throw new AccountingError("E_WORM_VERIFY_FAILED", "WORM is not enabled for this company");
  }
  await assertWormCloseGate(runtime, config, scope.bookId, "export-proof");
  const ph = (index: number) => placeholderFor(driver, index);
  const rows = await driver.query(
    `SELECT * FROM worm_archives WHERE company_id = ${ph(1)} AND book_id = ${ph(2)} AND obj_id = ${ph(3)} ORDER BY seq_no`,
    [scope.companyId, scope.bookId, scope.txGuid],
  );
  if (rows.length === 0) {
    throw new AccountingError(
      "E_WORM_VERIFY_FAILED",
      `no WORM provenance found for transaction "${scope.txGuid}"`,
      { txGuid: scope.txGuid },
    );
  }
  for (const row of rows) {
    const status = String(row.status);
    if ((status !== "archived" && status !== "verified") || row.s3_key == null || String(row.s3_key).length === 0) {
      throw new AccountingError(
        "E_WORM_PENDING_BLOCKED",
        'export-proof refused: WORM entry is not archived with an S3 key; run "worm sync" first',
        { operation: "export-proof", rowId: String(row.id), status, seqNo: Number(row.seq_no) },
      );
    }
  }
  const keyring = await loadSigningKeyring(config, runtime.options);
  const fullRows = await driver.query(
    `SELECT * FROM worm_archives WHERE company_id = ${ph(1)} AND book_id = ${ph(2)} ORDER BY seq_no`,
    [scope.companyId, scope.bookId],
  );
  const fullEntries: WormEntry[] = [];
  for (const row of fullRows) {
    const entry = entryFromRow(row);
    if (!entry) {
      throw new AccountingError("E_WORM_VERIFY_FAILED", `worm archive row ${String(row.id)} is corrupt`);
    }
    fullEntries.push(entry);
  }
  const localErrors = await verifyChainEntries(lib, fullEntries, keyring.verifyKeys, config.streamId);
  if (localErrors.length > 0) {
    throw new AccountingError("E_WORM_VERIFY_FAILED", "WORM provenance entry verification failed", {
      errors: localErrors,
    });
  }
  const entries: WormEntry[] = [];
  for (const row of rows) {
    const entry = entryFromRow(row);
    if (!entry) {
      throw new AccountingError("E_WORM_VERIFY_FAILED", `worm archive row ${String(row.id)} is corrupt`);
    }
    entries.push(entry);
  }
  const headRows = await driver.query(
    `SELECT worm_seq_no, worm_head_hash FROM books WHERE id = ${ph(1)} AND company_id = ${ph(2)}`,
    [scope.bookId, scope.companyId],
  );
  const head = headRows[0];
  const proofs = rows.map((row, index) => ({
    id: String(row.id),
    seqNo: Number(row.seq_no),
    eventType: String(row.event_type),
    occurrence: row.occurred_at == null ? null : String(row.occurred_at),
    status: String(row.status),
    s3: {
      bucket: row.s3_bucket == null ? null : String(row.s3_bucket),
      key: row.s3_key == null ? null : String(row.s3_key),
      etag: row.s3_etag == null ? null : String(row.s3_etag),
      lastModified: row.s3_last_modified == null ? null : String(row.s3_last_modified),
      retentionMode: row.retention_mode == null ? null : String(row.retention_mode),
      retainUntil: row.retain_until == null ? null : String(row.retain_until),
    },
    entry: entries[index]!,
    signatures: entries[index]!.signatures,
  }));
  return {
    proofVersion: 1,
    companyId: scope.companyId,
    bookId: scope.bookId,
    streamId: config.streamId,
    txGuid: scope.txGuid,
    verified: true,
    entries: proofs,
    chain: {
      headSeqNo: Number(head?.worm_seq_no ?? 0),
      headHash: head?.worm_head_hash == null ? lib.GENESIS_HASH : String(head.worm_head_hash),
      signingKeyId: `${keyring.publicKey.ed25519.keyId}/${keyring.publicKey.mlDsa65.keyId}`,
    },
  };
}

function valueForJson(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return value.map(valueForJson);
  if (Buffer.isBuffer(value)) return value.toString("base64");
  if (value instanceof Uint8Array) return Buffer.from(value).toString("base64");
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      out[key] = valueForJson(child);
    }
    return out;
  }
  if (typeof value === "number" && !Number.isFinite(value)) return String(value);
  return value;
}

function coerceSnapshotValue(
  driver: StoreDriver,
  type: string,
  value: unknown,
): string | number | bigint | boolean | null {
  if (value === null || value === undefined) return null;
  if (type === "boolean") {
    return boolParam(driver, value === true || value === 1 || value === 1n || value === "1" || value === "true");
  }
  if (type === "bigint" || type === "integer") {
    if (typeof value === "bigint") return value;
    if (typeof value === "boolean") return value ? 1n : 0n;
    if (typeof value === "number") return Number.isSafeInteger(value) ? BigInt(value) : value;
    try {
      return BigInt(String(value));
    } catch {
      return String(value);
    }
  }
  if (type === "json") {
    return typeof value === "string" ? value : JSON.stringify(value);
  }
  return String(value);
}

async function tableExistsWithExecutor(executor: StoreExecutor, table: string): Promise<boolean> {
  try {
    await executor.query(`SELECT 1 AS ok FROM ${table} LIMIT 0`);
    return true;
  } catch {
    return false;
  }
}

type OptionalSnapshotModule = "inventory" | "payroll" | "projects";
type SnapshotModuleName = ModuleName | OptionalSnapshotModule;
const OPTIONAL_SNAPSHOT_MODULES: readonly OptionalSnapshotModule[] = ["inventory", "payroll", "projects"];
const APP_VERSION = "0.1.0-rc.7";

function isOptionalSnapshotModule(value: unknown): value is OptionalSnapshotModule {
  return typeof value === "string" && (OPTIONAL_SNAPSHOT_MODULES as readonly string[]).includes(value);
}

interface SnapshotTable {
  name: string;
  columns: string[];
  types: string[];
  rows: unknown[][];
}

interface DatabaseSnapshotV1 {
  snapshotVersion: 1;
  engine: string;
  createdAt: string;
  modules: ModuleName[];
  tables: SnapshotTable[];
}

interface DatabaseSnapshotV2 {
  snapshotVersion: 2;
  engine: string;
  createdAt: string;
  schemaVersion: number;
  moduleSchemaVersions: Record<string, number>;
  requiredModules: string[];
  modules: SnapshotModuleName[];
  piiKeyIds: string[];
  appVersion: string;
  migrationProvenance: Record<string, unknown>;
  verticalSchemaVersions?: Record<string, number>;
  tables: SnapshotTable[];
}

type DatabaseSnapshot = DatabaseSnapshotV1 | DatabaseSnapshotV2;

function extractEncryptedEnvelopeKeyId(value: unknown, keyIds: Set<string>): void {
  if (typeof value !== "string") return;
  const match = /^v[0-9]+:([0-9a-f]{32}):/.exec(value);
  if (match) keyIds.add(match[1]!);
}

function extractPiiKeyIds(tables: readonly SnapshotTable[]): string[] {
  const keyIds = new Set<string>();
  for (const table of tables) {
    const encryptedColumns = table.columns
      .map((column, index) => ({ column, index }))
      .filter(({ column }) => column.endsWith("_enc") || column.includes("ssn") || column.includes("bank"));
    for (const row of table.rows) {
      for (const { index } of encryptedColumns) {
        extractEncryptedEnvelopeKeyId(row[index], keyIds);
      }
    }
    if (table.name === "metadata_slots") {
      const slotIndex = table.columns.indexOf("slot_key");
      const valueIndex = table.columns.indexOf("string_val");
      if (slotIndex >= 0 && valueIndex >= 0) {
        for (const row of table.rows) {
          if (row[slotIndex] === "payroll.nacha_artifact_enc") {
            extractEncryptedEnvelopeKeyId(row[valueIndex], keyIds);
          }
        }
      }
    }
  }
  return [...keyIds].sort();
}

function moduleSchemaVersionFor(name: string): number {
  if (name === "core") return SCHEMA_VERSION;
  if (isOptionalSnapshotModule(name)) return Number(OPTIONAL_MODULE_SCHEMA_VERSIONS[name] ?? 1);
  return SCHEMA_VERSION;
}

const EPHEMERAL_SNAPSHOT_TABLES = new Set([
  "sure_state_sessions",
  "sure_state_leases",
]);

export async function snapshotDatabase(
  runtime: WormRuntime,
  options: { createdAt?: string } = {},
): Promise<{
  bytes: Uint8Array;
  plaintextSha256: string;
  modules: SnapshotModuleName[];
  tables: string[];
  modulesTables: SnapshotTable[];
  anchors: Record<string, { seqNo: number; hash: string }>;
}> {
  const lib = await loadWormLib();
  const driver = runtime.driver;
  const createdAt = options.createdAt ?? new Date().toISOString();
  // Serialize stable reference tables before frequently-changing journal and
  // WORM outbox tables so fixed-size chunk dedup survives daily mutations.
  const tailTables = new Set([
    "transactions",
    "splits",
    "metadata_slots",
    "worm_archives",
    "worm_backup_manifests",
    "worm_backup_epochs",
    "attachments",
    "audit_events",
    "ai_proposals",
  ]);
  const optionalSpecs = (await getOptionalTableSpecs()).slice();
  const optionalTableNames = new Set(optionalSpecs.map((table) => table.name));
  const verticalRegistry = await loadVerticalRegistry();
  const verticalSpecs = verticalRegistry.manifests.flatMap((manifest) => [...manifest.tables]);
  const orderedTables = [
    ...TABLES.filter((table) => !tailTables.has(table.name)),
    ...TABLES.filter((table) => tailTables.has(table.name)),
    ...optionalSpecs,
    ...verticalSpecs,
  ];
  const existingTables = new Set<string>();
  for (const table of orderedTables) {
    if (EPHEMERAL_SNAPSHOT_TABLES.has(table.name)) continue;
    if (await tableExistsWithExecutor(driver, table.name)) existingTables.add(table.name);
  }
  const snapshotData = await driver.withTransaction(async (tx) => {
    if (driver.engineName === "postgres") {
      await tx.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    }
    const modules = new Set<string>(["core"]);
    const demoCompanyIds = new Set<string>();
    if (existingTables.has("companies")) {
      try {
        const companyRows = await tx.query("SELECT id, is_demo FROM companies");
        for (const row of companyRows) {
          if (readBool(row.is_demo)) demoCompanyIds.add(String(row.id));
        }
      } catch {
        // ignore unavailable companies metadata
      }
    }
    const snapshotTables: SnapshotTable[] = [];
    for (const table of orderedTables) {
      if (EPHEMERAL_SNAPSHOT_TABLES.has(table.name)) continue;
      if (!existingTables.has(table.name)) continue;
      modules.add(String(table.module));
      const columns = table.columns.map((column) => column.name);
      const types = table.columns.map((column) => column.type);
      const pk = effectivePrimaryKey(table);
      const orderBy = pk.length > 0 ? ` ORDER BY ${pk.join(", ")}` : "";
      const rows = await tx.query(
        `SELECT ${columns.join(", ")} FROM ${table.name}${orderBy}`,
      );
      let selectedRows = rows;
      if (optionalTableNames.has(table.name) && demoCompanyIds.size > 0) {
        const companyIndex = columns.indexOf("company_id");
        if (companyIndex >= 0) {
          selectedRows = rows.filter((row) => !demoCompanyIds.has(String(row.company_id ?? "")));
        }
      }
      snapshotTables.push({
        name: table.name,
        columns,
        types,
        rows: selectedRows.map((row) => columns.map((column) => valueForJson(row[column]))),
      });
    }
    const anchors: Record<string, { seqNo: number; hash: string }> = {};
    if (existingTables.has("books")) {
      const bookRows = await tx.query(
        "SELECT id, company_id, worm_seq_no, worm_head_hash FROM books ORDER BY id",
      );
      for (const row of bookRows) {
        const streamId = resolveStreamId(String(row.company_id), String(row.id));
        anchors[streamId] = {
          seqNo: Number(row.worm_seq_no ?? 0),
          hash:
            typeof row.worm_head_hash === "string" && /^[0-9a-f]{64}$/.test(row.worm_head_hash)
              ? row.worm_head_hash
              : lib.GENESIS_HASH,
        };
      }
    }
    return { modules, snapshotTables, anchors };
  });
  const orderedModules: SnapshotModuleName[] = [
    ...ALL_MODULES.filter((module) => snapshotData.modules.has(module)),
    ...(OPTIONAL_MODULE_NAMES as readonly OptionalSnapshotModule[]).filter((module) =>
      snapshotData.modules.has(module),
    ),
  ];
  const moduleSchemaVersions: Record<string, number> = {};
  for (const module of orderedModules) moduleSchemaVersions[String(module)] = moduleSchemaVersionFor(String(module));
  const verticalSchemaVersions: Record<string, number> = {};
  for (const manifest of verticalRegistry.manifests) {
    if (manifest.tables.some((table) => existingTables.has(table.name))) {
      let recordedVersion = manifest.schemaVersion;
      try {
        const ph = placeholderFor(driver, 1);
        const rows = await driver.query(
          `SELECT MAX(schema_version) AS version FROM vertical_schema_migrations WHERE vertical_id = ${ph}`,
          [manifest.id],
        );
        const maxVersion = Number(rows[0]?.version ?? 0);
        if (Number.isFinite(maxVersion) && maxVersion >= 1) recordedVersion = maxVersion;
      } catch {
        // Pre-P0a databases may not have the vertical migration registry table.
      }
      verticalSchemaVersions[manifest.id] = recordedVersion;
    }
  }
  const snapshot: DatabaseSnapshotV2 = {
    snapshotVersion: 2,
    engine: driver.engineName,
    createdAt,
    schemaVersion: SCHEMA_VERSION,
    moduleSchemaVersions,
    requiredModules: orderedModules.map(String),
    modules: orderedModules,
    piiKeyIds: extractPiiKeyIds(snapshotData.snapshotTables),
    appVersion: APP_VERSION,
    migrationProvenance: {
      snapshotFormat: 2,
      sourceSchemaVersion: SCHEMA_VERSION,
      ...(Object.keys(verticalSchemaVersions).length > 0 ? { verticalSchemaVersions } : {}),
    },
    ...(Object.keys(verticalSchemaVersions).length > 0 ? { verticalSchemaVersions } : {}),
    tables: snapshotData.snapshotTables,
  };
  const text = lib.canonicalJson(snapshot);
  const bytes = new TextEncoder().encode(text);
  const plaintextSha256 = lib.sha256Hex(bytes);
  return {
    bytes,
    plaintextSha256,
    modules: orderedModules,
    tables: snapshotData.snapshotTables.map((table) => table.name),
    modulesTables: snapshotData.snapshotTables,
    anchors: snapshotData.anchors,
  };
}

function orderSnapshotRows(tableName: string, columns: string[], rows: unknown[][]): unknown[][] {
  const orderSelfReferences = (idColumn: string, parentColumn: string): unknown[][] => {
    const idIndex = columns.indexOf(idColumn);
    const parentIndex = columns.indexOf(parentColumn);
    if (idIndex < 0 || parentIndex < 0) return rows;
    const pending = [...rows];
    const placed = new Set<string>();
    const result: unknown[][] = [];
    let progressed = true;
    while (pending.length > 0 && progressed) {
      progressed = false;
      for (let index = 0; index < pending.length; ) {
        const row = pending[index]!;
        const parent = row[parentIndex];
        if (parent === null || parent === undefined || placed.has(String(parent))) {
          result.push(row);
          placed.add(String(row[idIndex]));
          pending.splice(index, 1);
          progressed = true;
        } else {
          index += 1;
        }
      }
    }
    return result.concat(pending);
  };
  if (tableName === "accounts") return orderSelfReferences("id", "parent_id");
  if (tableName === "transactions") return orderSelfReferences("id", "reverses_tx_id");
  return rows;
}

export async function restoreDatabaseSnapshot(
  runtime: WormRuntime,
  bytes: Uint8Array,
): Promise<{ tables: string[]; rows: number; modules: SnapshotModuleName[] }> {
  const driver = runtime.driver;
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > WORM_MAX_RESTORE_BYTES) {
    throw new AccountingError(
      "E_WORM_BACKUP_FAILED",
      `backup snapshot exceeds the ${WORM_MAX_RESTORE_BYTES} byte restore limit`,
    );
  }
  let snapshot: DatabaseSnapshot;
  try {
    snapshot = JSON.parse(new TextDecoder().decode(bytes)) as DatabaseSnapshot;
  } catch (error) {
    throw new AccountingError("E_WORM_BACKUP_FAILED", "backup snapshot is not valid JSON", undefined, {
      cause: error,
    });
  }
  if (
    !snapshot ||
    (snapshot.snapshotVersion !== 1 && snapshot.snapshotVersion !== 2) ||
    !Array.isArray(snapshot.tables)
  ) {
    throw new AccountingError("E_WORM_BACKUP_FAILED", "unsupported backup snapshot format");
  }
  const compiledOptional = new Set<string>(OPTIONAL_MODULE_NAMES as readonly string[]);
  const rawModules: unknown[] = Array.isArray(snapshot.modules) ? snapshot.modules : ["core"];
  const modelModules: ModuleName[] = [];
  const optionalModules: OptionalSnapshotModule[] = [];
  const addModule = (raw: unknown): void => {
    if (typeof raw !== "string" || raw.trim().length === 0) {
      throw new AccountingError("E_WORM_BACKUP_FAILED", "backup snapshot contains an invalid module entry");
    }
    const name = raw.trim();
    if (isOptionalSnapshotModule(name)) {
      if (!compiledOptional.has(name)) {
        throw new AccountingError(
          "E_MODULE_DISABLED",
          `backup snapshot requires optional module "${name}" which is not compiled into this build`,
          { module: name },
        );
      }
      if (!optionalModules.includes(name)) optionalModules.push(name);
      return;
    }
    if ((ALL_MODULES as readonly string[]).includes(name)) {
      const module = name as ModuleName;
      if (!modelModules.includes(module)) modelModules.push(module);
      return;
    }
    if (name === "inventory" || name === "payroll" || name === "projects") {
      throw new AccountingError(
        "E_MODULE_DISABLED",
        `backup snapshot requires optional module "${name}" which is not compiled into this build`,
        { module: name },
      );
    }
    throw new AccountingError("E_WORM_BACKUP_FAILED", `backup snapshot references unknown module "${name}"`);
  };
  for (const raw of rawModules) addModule(raw);
  if (snapshot.snapshotVersion === 2) {
    if (Array.isArray(snapshot.requiredModules)) {
      for (const raw of snapshot.requiredModules) addModule(raw);
    }
    if (
      !snapshot.moduleSchemaVersions ||
      typeof snapshot.moduleSchemaVersions !== "object" ||
      Array.isArray(snapshot.moduleSchemaVersions)
    ) {
      throw new AccountingError("E_WORM_BACKUP_FAILED", "backup snapshot is missing moduleSchemaVersions");
    }
    if (snapshot.schemaVersion !== undefined && Number(snapshot.schemaVersion) !== SCHEMA_VERSION) {
      throw new AccountingError(
        "E_WORM_BACKUP_FAILED",
        `incompatible backup schema version ${String(snapshot.schemaVersion)} (supported: ${SCHEMA_VERSION})`,
      );
    }
    for (const [moduleName, rawVersion] of Object.entries(snapshot.moduleSchemaVersions)) {
      if (
        moduleName !== "core" &&
        !isOptionalSnapshotModule(moduleName) &&
        !(ALL_MODULES as readonly string[]).includes(moduleName)
      ) {
        throw new AccountingError(
          "E_WORM_BACKUP_FAILED",
          `backup snapshot references unknown module "${moduleName}" in moduleSchemaVersions`,
        );
      }
      if (isOptionalSnapshotModule(moduleName) && !compiledOptional.has(moduleName)) {
        throw new AccountingError(
          "E_MODULE_DISABLED",
          `backup snapshot requires optional module "${moduleName}" which is not compiled into this build`,
          { module: moduleName },
        );
      }
      const expected = moduleSchemaVersionFor(moduleName);
      if (!Number.isInteger(Number(rawVersion)) || Number(rawVersion) !== expected) {
        throw new AccountingError(
          "E_WORM_BACKUP_FAILED",
          `incompatible schema version for module "${moduleName}"`,
          { module: moduleName, recorded: rawVersion, supported: expected },
        );
      }
    }
    for (const moduleName of [...modelModules, ...optionalModules]) {
      if (!Object.prototype.hasOwnProperty.call(snapshot.moduleSchemaVersions, moduleName)) {
        throw new AccountingError(
          "E_WORM_BACKUP_FAILED",
          `backup snapshot module "${moduleName}" is missing a schema version`,
          { module: moduleName },
        );
      }
    }
  }
  const verticalRegistry = await loadVerticalRegistry();
  const snapshotVerticalVersions: Record<string, number> =
    snapshot.snapshotVersion === 2 && snapshot.verticalSchemaVersions !== undefined
      ? (() => {
          if (
            !snapshot.verticalSchemaVersions ||
            typeof snapshot.verticalSchemaVersions !== "object" ||
            Array.isArray(snapshot.verticalSchemaVersions)
          ) {
            throw new AccountingError("E_WORM_BACKUP_FAILED", "backup snapshot has malformed verticalSchemaVersions");
          }
          const result: Record<string, number> = {};
          for (const [verticalId, rawVersion] of Object.entries(snapshot.verticalSchemaVersions)) {
            if (!Number.isInteger(Number(rawVersion)) || Number(rawVersion) < 1) {
              throw new AccountingError(
                "E_WORM_BACKUP_FAILED",
                `backup snapshot has invalid vertical schema version for "${verticalId}"`,
              );
            }
            result[verticalId] = Number(rawVersion);
          }
          return result;
        })()
      : {};
  for (const [verticalId, recordedVersion] of Object.entries(snapshotVerticalVersions)) {
    const manifest = verticalRegistry.manifests.find((entry) => entry.id === verticalId);
    if (!manifest) {
      throw new AccountingError(
        "E_WORM_BACKUP_FAILED",
        `backup snapshot requires vertical "${verticalId}" which is not compiled into this build`,
        { verticalId, recordedVersion },
      );
    }
    if (manifest.schemaVersion < recordedVersion) {
      throw new AccountingError(
        "E_WORM_BACKUP_FAILED",
        `backup snapshot vertical "${verticalId}" schema ${recordedVersion} is newer than installed ${manifest.schemaVersion}`,
        { verticalId, recordedVersion, installedVersion: manifest.schemaVersion },
      );
    }
    if (manifest.schemaVersion > recordedVersion) {
      const steps = manifest.migrations ?? [];
      for (let version = recordedVersion + 1; version <= manifest.schemaVersion; version += 1) {
        if (!steps.some((step) => step.version === version)) {
          throw new AccountingError(
            "E_WORM_BACKUP_FAILED",
            `backup snapshot vertical "${verticalId}" schema ${recordedVersion} has no migration path to ${manifest.schemaVersion}`,
            { verticalId, recordedVersion, installedVersion: manifest.schemaVersion },
          );
        }
      }
    }
  }
  const effectiveModelModules: ModuleName[] = modelModules.length > 0 ? modelModules : ["core"];
  await applySchema(driver, { modules: effectiveModelModules });
  if (optionalModules.length > 0) {
    await applyOptionalSchema(driver, optionalModules);
  }
  if (verticalRegistry.manifests.length > 0) {
    const { applyVerticalMigrations } = await import("./vertical-migrations.js");
    await applyVerticalMigrations(driver, verticalRegistry.manifests);
  }
  const optionalSpecs = optionalModules.length > 0 ? await getOptionalTableSpecs(optionalModules) : [];
  const verticalSpecs = verticalRegistry.manifests.flatMap((manifest) => [...manifest.tables]);
  const allTables: TableSpec[] = [...TABLES, ...optionalSpecs, ...verticalSpecs];
  const tableByName = new Map(allTables.map((table) => [table.name, table]));
  const seenTables = new Set<string>();
  const validatedTables: SnapshotTable[] = [];
  for (const rawTable of snapshot.tables) {
    if (!rawTable || typeof rawTable !== "object" || typeof rawTable.name !== "string") {
      throw new AccountingError("E_WORM_BACKUP_FAILED", "backup snapshot contains an invalid table entry");
    }
    const spec = tableByName.get(rawTable.name);
    if (!spec) {
      throw new AccountingError("E_WORM_BACKUP_FAILED", `backup snapshot contains unknown table "${rawTable.name}"`);
    }
    if (seenTables.has(rawTable.name)) {
      throw new AccountingError("E_WORM_BACKUP_FAILED", `backup snapshot contains duplicate table "${rawTable.name}"`);
    }
    seenTables.add(rawTable.name);
    if (!Array.isArray(rawTable.columns) || !Array.isArray(rawTable.rows)) {
      throw new AccountingError("E_WORM_BACKUP_FAILED", `backup snapshot table "${rawTable.name}" is malformed`);
    }
    const specColumns = new Map(spec.columns.map((column) => [column.name, column.type]));
    const seenColumns = new Set<string>();
    for (const column of rawTable.columns) {
      if (typeof column !== "string" || !specColumns.has(column)) {
        throw new AccountingError(
          "E_WORM_BACKUP_FAILED",
          `backup snapshot table "${rawTable.name}" contains an unknown column`,
        );
      }
      if (seenColumns.has(column)) {
        throw new AccountingError(
          "E_WORM_BACKUP_FAILED",
          `backup snapshot table "${rawTable.name}" contains a duplicate column`,
        );
      }
      seenColumns.add(column);
    }
    for (const row of rawTable.rows) {
      if (!Array.isArray(row) || row.length !== rawTable.columns.length) {
        throw new AccountingError(
          "E_WORM_BACKUP_FAILED",
          `backup snapshot table "${rawTable.name}" has a row with the wrong column count`,
        );
      }
    }
    validatedTables.push({
      name: rawTable.name,
      columns: [...rawTable.columns],
      types: rawTable.columns.map((column) => specColumns.get(column) ?? "text"),
      rows: rawTable.rows,
    });
  }
  const ordered = validatedTables
    .slice()
    .sort(
      (left, right) =>
        allTables.findIndex((table) => table.name === left.name) -
        allTables.findIndex((table) => table.name === right.name),
    );
  const existingTables = new Set<string>();
  for (const table of allTables) {
    if (await tableExistsWithExecutor(driver, table.name)) existingTables.add(table.name);
  }
  await driver.withTransaction(async (tx) => {
    const ph = (index: number) => placeholderFor(tx as never, index);
    // Clear every existing table in reverse dependency order. Self-referential
    // foreign keys are nulled first, and DELETE errors are never swallowed
    // (a swallowed error leaves PostgreSQL transactions aborted with 25P02).
    for (const table of [...allTables].reverse()) {
      if (!existingTables.has(table.name)) continue;
      if (table.name === "accounts") {
        await tx.execute("UPDATE accounts SET parent_id = NULL WHERE parent_id IS NOT NULL");
      }
      if (table.name === "transactions") {
        await tx.execute("UPDATE transactions SET reverses_tx_id = NULL WHERE reverses_tx_id IS NOT NULL");
      }
      await tx.execute(`DELETE FROM ${table.name}`);
    }
    for (const table of ordered) {
      const spec = tableByName.get(table.name)!;
      const columnTypes = new Map<string, string>();
      for (const column of spec.columns) columnTypes.set(column.name, column.type);
      for (const row of orderSnapshotRows(table.name, table.columns, table.rows)) {
        const marks = table.columns.map((_, index) => ph(index + 1)).join(", ");
        const values = table.columns.map((column, index) =>
          coerceSnapshotValue(driver, columnTypes.get(column) ?? "text", row[index]),
        );
        try {
          await tx.execute(
            `INSERT INTO ${table.name} (${table.columns.join(", ")}) VALUES (${marks})`,
            values as never[],
          );
        } catch (error) {
          throw new AccountingError(
            "E_WORM_BACKUP_FAILED",
            `failed to restore table ${table.name}: ${error instanceof Error ? error.message : String(error)}`,
            { table: table.name },
            { cause: error },
          );
        }
      }
    }
    if (Object.keys(snapshotVerticalVersions).length > 0) {
      const ph = (index: number) => placeholderFor(tx as never, index);
      for (const [verticalId, expectedVersion] of Object.entries(snapshotVerticalVersions)) {
        const rows = await tx.query(
          `SELECT MAX(schema_version) AS version FROM vertical_schema_migrations WHERE vertical_id = ${ph(1)}`,
          [verticalId] as never[],
        );
        const actual = Number(rows[0]?.version ?? 0);
        if (actual !== expectedVersion) {
          throw new AccountingError(
            "E_WORM_BACKUP_FAILED",
            `restored vertical schema version mismatch for "${verticalId}"`,
            { verticalId, expectedVersion, actualVersion: actual },
          );
        }
      }
    }
  });
  if (snapshotVerticalVersions && Object.keys(snapshotVerticalVersions).length > 0) {
    const upgrades = verticalRegistry.manifests.filter((manifest) => {
      const expectedVersion = snapshotVerticalVersions[manifest.id];
      return expectedVersion !== undefined && expectedVersion < manifest.schemaVersion;
    });
    if (upgrades.length > 0) {
      const { applyVerticalMigrations } = await import("./vertical-migrations.js");
      await applyVerticalMigrations(driver, upgrades);
    }
  }
  const rows = ordered.reduce((sum, table) => sum + table.rows.length, 0);
  const restoredModules: SnapshotModuleName[] = [
    ...ALL_MODULES.filter((module) => effectiveModelModules.includes(module)),
    ...optionalModules,
  ];
  return { tables: ordered.map((table) => table.name), rows, modules: restoredModules };
}

async function upsertEpochAndManifest(
  driver: StoreDriver,
  manifest: BackupManifest,
  manifestKey: string,
  options: {
    engine: string;
    bucket: string | null;
    prefix: string;
    snapshotKind: "full" | "incremental";
    plaintextSha256: string;
    headMap: Record<string, { seqNo: number; hash: string }>;
    uploadedChunks?: number;
  },
): Promise<void> {
  const ph = (index: number) => placeholderFor(driver, index);
  await driver.withTransaction(async (tx) => {
    const tph = (index: number) => placeholderFor(tx as never, index);
    const epochRows = await tx.query(
      `SELECT id FROM worm_backup_epochs WHERE epoch_key = ${tph(1)}`,
      [manifest.epochKey],
    );
    let epochId: string;
    if (epochRows[0]) {
      epochId = String(epochRows[0].id);
      await tx.execute(
        `UPDATE worm_backup_epochs SET retain_until = ${tph(1)}, retention_mode = ${tph(2)}, s3_bucket = ${tph(3)}, s3_prefix = ${tph(4)} WHERE id = ${tph(5)}`,
        [manifest.retainUntil, "COMPLIANCE", options.bucket, options.prefix, epochId],
      );
    } else {
      epochId = newId();
      await tx.execute(
        `INSERT INTO worm_backup_epochs (id, epoch_key, db_engine, s3_bucket, s3_prefix, retention_mode, retain_until, created_at) VALUES (${tph(1)}, ${tph(2)}, ${tph(3)}, ${tph(4)}, ${tph(5)}, ${tph(6)}, ${tph(7)}, ${tph(8)})`,
        [
          epochId,
          manifest.epochKey,
          options.engine,
          options.bucket,
          options.prefix,
          "COMPLIANCE",
          manifest.retainUntil,
          manifest.createdAt,
        ],
      );
    }
    const manifestRows = await tx.query(
      `SELECT id FROM worm_backup_manifests WHERE id = ${tph(1)}`,
      [manifest.backupId],
    );
    const values: Array<string | number | null> = [
      epochId,
      options.snapshotKind,
      1,
      JSON.stringify(options.headMap),
      manifest.snapshot.chunkCount,
      options.uploadedChunks ?? manifest.snapshot.chunkCount,
      options.plaintextSha256,
      manifest.manifestSha256,
      manifestKey,
      null,
      JSON.stringify(manifest.signatures),
      manifest.retainUntil,
      "archived",
      manifest.createdAt,
      null,
    ];
    if (manifestRows[0]) {
      await tx.execute(
        `UPDATE worm_backup_manifests SET epoch_id = ${tph(1)}, snapshot_kind = ${tph(2)}, schema_version = ${tph(3)}, worm_head_seq_json = ${tph(4)}, chunk_count = ${tph(5)}, uploaded_chunk_count = ${tph(6)}, plaintext_sha256 = ${tph(7)}, ciphertext_sha256 = ${tph(8)}, s3_manifest_key = ${tph(9)}, s3_version_id = ${tph(10)}, signatures_json = ${tph(11)}, retain_until = ${tph(12)}, status = ${tph(13)}, created_at = ${tph(14)}, verified_at = ${tph(15)} WHERE id = ${tph(16)}`,
        [...values, manifest.backupId],
      );
    } else {
      await tx.execute(
        `INSERT INTO worm_backup_manifests (id, epoch_id, snapshot_kind, schema_version, worm_head_seq_json, chunk_count, uploaded_chunk_count, plaintext_sha256, ciphertext_sha256, s3_manifest_key, s3_version_id, signatures_json, retain_until, status, created_at, verified_at) VALUES (${Array.from({ length: 16 }, (_, index) => tph(index + 1)).join(", ")})`,
        [manifest.backupId, ...values] as never[],
      );
    }
    void ph;
  });
}

export interface WormBackupInput {
  companyId: string;
  bookId: string;
  mode?: "full" | "incremental" | "baseline";
  granularity?: "monthly" | "weekly";
  date?: string | Date;
  retentionDays?: number;
  lockMode?: ObjectLockMode;
  chunkSize?: number;
  backupId?: string;
  now?: () => Date;
}

export async function createWormBackup(
  runtime: WormRuntime,
  input: WormBackupInput,
): Promise<Record<string, unknown>> {
  const lib = await loadWormLib();
  const driver = runtime.driver;
  const config = await resolveWormConfig(runtime, input.companyId, input.bookId);
  if (!config.enabled) {
    throw new AccountingError("E_WORM_BACKUP_FAILED", "WORM is not enabled for this company");
  }
  const now = input.now ?? runtime.now ?? runtime.options?.now ?? (() => new Date());
  const policy = config.backupPolicy ?? {};
  if (input.granularity !== undefined && input.granularity !== "monthly" && input.granularity !== "weekly") {
    throw new AccountingError("E_CLI_ARGS", "granularity must be monthly or weekly");
  }
  const granularityRaw = input.granularity ?? (policy.granularity === "weekly" ? "weekly" : "monthly");
  const retentionDays = validateWormRetentionDays(
    input.retentionDays ??
      (typeof policy.retentionDays === "number" ? policy.retentionDays : config.retentionDays),
  );
  if (input.lockMode !== undefined && input.lockMode !== "COMPLIANCE" && input.lockMode !== "GOVERNANCE") {
    throw new AccountingError("E_CLI_ARGS", "lockMode must be COMPLIANCE or GOVERNANCE");
  }
  const modeRaw = input.mode ?? (policy.mode === "full" ? "baseline" : "incremental");
  if (modeRaw !== "full" && modeRaw !== "baseline" && modeRaw !== "incremental") {
    throw new AccountingError("E_CLI_ARGS", "backup mode must be full, baseline or incremental");
  }
  const mode = modeRaw === "full" || modeRaw === "baseline" ? "baseline" : "incremental";
  const snapshotKind: "full" | "incremental" = mode === "baseline" ? "full" : "incremental";
  const dateInput = input.date ?? now();
  const dateMs = typeof dateInput === "string" ? Date.parse(dateInput) : dateInput instanceof Date ? dateInput.getTime() : NaN;
  if (!Number.isFinite(dateMs)) {
    throw new AccountingError("E_CLI_ARGS", "backup date is not a valid date");
  }
  const backupId = input.backupId !== undefined ? validateWormBackupId(input.backupId) : undefined;
  const chunkSize =
    input.chunkSize !== undefined
      ? validateWormChunkSize(input.chunkSize, "chunkSize", false)
      : 65536;
  let epoch = lib.computeEpoch(dateInput, { granularity: granularityRaw, retentionDays });
  // Uniform per-epoch retainUntil: if the epoch already exists with a
  // different retention window, keep the existing epoch's retain-until.
  const ph = (index: number) => placeholderFor(driver, index);
  const epochRows = await driver.query(
    `SELECT retain_until FROM worm_backup_epochs WHERE epoch_key = ${ph(1)}`,
    [epoch.epochKey],
  );
  if (epochRows[0]?.retain_until) {
    const existing = String(epochRows[0].retain_until);
    if (existing !== epoch.retainUntil) {
      const derivedDays = Math.round(
        (Date.parse(existing) - Date.parse(epoch.end)) / 86_400_000,
      );
      if (Number.isFinite(derivedDays) && derivedDays >= 0) {
        epoch = lib.computeEpoch(dateInput, { granularity: granularityRaw, retentionDays: derivedDays });
      }
    }
  }
  const backupKeys = await loadBackupPublicKey(config, runtime.options, false);
  const store = await resolveWormStore(config, runtime.options);
  const keyring = await loadSigningKeyring(config, runtime.options);
  const snapshot = await snapshotDatabase(runtime, { createdAt: now().toISOString() });
  if (Math.ceil(snapshot.bytes.length / chunkSize) > WORM_MAX_BACKUP_CHUNKS) {
    throw new AccountingError(
      "E_CLI_ARGS",
      `backup would split into more than ${WORM_MAX_BACKUP_CHUNKS} chunks; increase chunkSize`,
      { chunkSize, bytes: snapshot.bytes.length },
    );
  }
  const primaryStream = resolveStreamId(input.companyId, input.bookId);
  const anchor = snapshot.anchors[primaryStream] ??
    snapshot.anchors[Object.keys(snapshot.anchors)[0] ?? ""] ?? {
      seqNo: 0,
      hash: lib.GENESIS_HASH,
    };
  const headMap = snapshot.anchors;
  let created;
  try {
    created = await lib.createBackup({
      store,
      signingKeys: keyring.secretKey,
      recipientPublicKey: backupKeys.publicKey,
      source: snapshot.bytes,
      date: dateInput,
      retentionDays: epoch.retentionDays,
      granularity: granularityRaw,
      mode,
      wormAnchor: anchor,
      lockMode: input.lockMode ?? config.lockMode,
      ...(backupId ? { backupId } : {}),
      chunkSize,
      now,
    });
  } catch (error) {
    throw wrapWormError(error, "E_WORM_BACKUP_FAILED");
  }
  await upsertEpochAndManifest(driver, created.manifest, created.manifestKey, {
    engine: driver.engineName,
    bucket: config.bucket,
    prefix: config.prefix,
    snapshotKind,
    plaintextSha256: snapshot.plaintextSha256,
    headMap,
    uploadedChunks: created.uploadedChunks,
  });
  return {
    manifestId: created.manifest.backupId,
    manifestKey: created.manifestKey,
    epochKey: created.epoch.epochKey,
    granularity: created.epoch.granularity,
    mode: snapshotKind,
    retainUntil: created.epoch.retainUntil,
    createdAt: created.manifest.createdAt,
    totalChunks: created.totalChunks,
    uploadedChunks: created.uploadedChunks,
    dedupedChunks: created.dedupedChunks,
    plaintextSha256: snapshot.plaintextSha256,
    manifestSha256: created.manifest.manifestSha256,
    plaintextBytes: snapshot.bytes.length,
    tables: snapshot.tables,
    wormAnchor: anchor,
    wormAnchors: headMap,
    signatures: created.manifest.signatures,
    encryption: created.manifest.encryption,
    backend: config.backend,
  };
}

async function upsertAccountSnapshot(
  executor: StoreExecutor,
  driver: StoreDriver,
  account: Record<string, unknown>,
  occurredAt: string,
): Promise<void> {
  const ph = (index: number) => placeholderFor(executor as never, index);
  const id = String(account.id);
  const existing = await executor.query(`SELECT id FROM accounts WHERE id = ${ph(1)}`, [id]);
  const insertValues: Array<string | number | bigint | boolean | null> = [
    id,
    String(account.companyId ?? "default"),
    String(account.bookId ?? ""),
    account.code == null ? null : String(account.code),
    String(account.name ?? ""),
    String(account.accountType ?? "ASSET"),
    String(account.commodityId ?? ""),
    BigInt(String(account.commodityScu ?? 100)),
    boolParam(driver, Boolean(account.nonStdScu)),
    account.parentId == null ? null : String(account.parentId),
    account.description == null ? null : String(account.description),
    boolParam(driver, Boolean(account.hidden)),
    boolParam(driver, Boolean(account.placeholder)),
    String(account.normalBalance ?? "DEBIT"),
    boolParam(driver, Boolean(account.archived)),
    Number(account.version ?? 1),
    occurredAt,
    occurredAt,
  ];
  if (existing[0]) {
    // Dedicated UPDATE parameter list matching placeholders 1..17 exactly.
    const updateValues: Array<string | number | bigint | boolean | null> = [...insertValues.slice(1, 16), occurredAt, id];
    const marks = updateValues.map((_, index) => ph(index + 1));
    await executor.execute(
      `UPDATE accounts SET company_id = ${marks[0]}, book_id = ${marks[1]}, code = ${marks[2]}, name = ${marks[3]}, account_type = ${marks[4]}, commodity_id = ${marks[5]}, commodity_scu = ${marks[6]}, non_std_scu = ${marks[7]}, parent_id = ${marks[8]}, description = ${marks[9]}, hidden = ${marks[10]}, placeholder = ${marks[11]}, normal_balance = ${marks[12]}, archived = ${marks[13]}, version = ${marks[14]}, updated_at = ${marks[15]} WHERE id = ${marks[16]}`,
      updateValues as never[],
    );
  } else {
    const marks = insertValues.map((_, index) => ph(index + 1)).join(", ");
    await executor.execute(
      `INSERT INTO accounts (id, company_id, book_id, code, name, account_type, commodity_id, commodity_scu, non_std_scu, parent_id, description, hidden, placeholder, normal_balance, archived, version, created_at, updated_at) VALUES (${marks})`,
      insertValues as never[],
    );
  }
}

async function upsertPeriodSnapshot(
  executor: StoreExecutor,
  period: Record<string, unknown>,
  occurredAt: string,
): Promise<void> {
  const ph = (index: number) => placeholderFor(executor as never, index);
  const id = String(period.id);
  const insertValues: Array<string | number | null> = [
    id,
    String(period.companyId ?? "default"),
    String(period.bookId ?? ""),
    String(period.name ?? ""),
    String(period.startDate ?? ""),
    String(period.endDate ?? ""),
    String(period.status ?? "open"),
    period.closedBy == null ? null : String(period.closedBy),
    period.closedAt == null ? null : String(period.closedAt),
    period.closingTxId == null ? null : String(period.closingTxId),
    Number(period.version ?? 1),
  ];
  const existing = await executor.query(`SELECT id FROM accounting_periods WHERE id = ${ph(1)}`, [id]);
  if (existing[0]) {
    // Dedicated UPDATE parameter list matching placeholders 1..11 exactly.
    const updateValues: Array<string | number | null> = [...insertValues.slice(1, 11), id];
    const marks = updateValues.map((_, index) => ph(index + 1));
    await executor.execute(
      `UPDATE accounting_periods SET company_id = ${marks[0]}, book_id = ${marks[1]}, name = ${marks[2]}, start_date = ${marks[3]}, end_date = ${marks[4]}, status = ${marks[5]}, closed_by = ${marks[6]}, closed_at = ${marks[7]}, closing_tx_id = ${marks[8]}, version = ${marks[9]} WHERE id = ${marks[10]}`,
      updateValues as never[],
    );
  } else {
    const marks = insertValues.map((_, index) => ph(index + 1)).join(", ");
    await executor.execute(
      `INSERT INTO accounting_periods (id, company_id, book_id, name, start_date, end_date, status, closed_by, closed_at, closing_tx_id, version) VALUES (${marks})`,
      insertValues as never[],
    );
  }
  void occurredAt;
}

export async function applyReplayedEntry(
  runtime: WormRuntime,
  config: ResolvedWormConfig,
  entry: WormEntry,
): Promise<void> {
  const driver = runtime.driver;
  const payload = (entry.payload && typeof entry.payload === "object" ? entry.payload : {}) as Record<string, unknown>;
  await driver.withTransaction(async (tx) => {
    const ph = (index: number) => placeholderFor(tx as never, index);
    if (entry.eventType === "tx.posted") {
      const txId = String(payload.txId ?? payload.txGuid ?? payload.id ?? entry.streamId);
      const companyId = String(payload.companyId ?? entry.companyId ?? config.companyId);
      const bookId = String(payload.bookId ?? entry.bookId ?? config.bookId);
      const existing = await tx.query(`SELECT id FROM transactions WHERE id = ${ph(1)}`, [txId]);
      if (!existing[0]) {
        const txValues: Array<string | number | bigint | null> = [
          txId,
          companyId,
          bookId,
          String(payload.currencyId ?? ""),
          payload.num == null ? null : String(payload.num),
          String(payload.postDate ?? entry.occurredAt.slice(0, 10)),
          String(payload.enterDate ?? entry.occurredAt),
          payload.description == null ? null : String(payload.description),
          String(payload.status ?? "posted"),
          payload.idempotencyKey == null ? null : String(payload.idempotencyKey),
          payload.reversesTxId == null ? null : String(payload.reversesTxId),
          payload.createdBy == null ? null : String(payload.createdBy),
          payload.approvedBy == null ? null : String(payload.approvedBy),
          payload.postedBy == null ? null : String(payload.postedBy),
          payload.postedAt == null ? null : String(payload.postedAt),
          payload.periodId == null ? null : String(payload.periodId),
          Number(payload.version ?? 1),
          String(payload.createdAt ?? entry.occurredAt),
          String(payload.updatedAt ?? entry.occurredAt),
        ];
        const marks = txValues.map((_, index) => ph(index + 1)).join(", ");
        await tx.execute(
          `INSERT INTO transactions (id, company_id, book_id, currency_id, num, post_date, enter_date, description, status, idempotency_key, reverses_tx_id, created_by, approved_by, posted_by, posted_at, period_id, version, created_at, updated_at) VALUES (${marks})`,
          txValues as never[],
        );
        const splits = Array.isArray(payload.splits) ? payload.splits : [];
        for (const rawSplit of splits) {
          if (!rawSplit || typeof rawSplit !== "object") continue;
          const split = rawSplit as Record<string, unknown>;
          const splitId = String(split.id ?? split.splitId ?? newId());
          const existingSplit = await tx.query(`SELECT id FROM splits WHERE id = ${ph(1)}`, [splitId]);
          if (existingSplit[0]) continue;
          const value = (split.value ?? {}) as Record<string, unknown>;
          const quantity = (split.quantity ?? value) as Record<string, unknown>;
          const splitValues: Array<string | number | bigint | null> = [
            splitId,
            companyId,
            txId,
            String(split.accountId ?? ""),
            split.memo == null ? null : String(split.memo),
            split.action == null ? null : String(split.action),
            String(split.reconcileState ?? "n"),
            split.reconcileDate == null ? null : String(split.reconcileDate),
            BigInt(String(value.num ?? 0)),
            BigInt(String(value.denom ?? 1)),
            BigInt(String(quantity.num ?? value.num ?? 0)),
            BigInt(String(quantity.denom ?? value.denom ?? 1)),
            split.lotId == null ? null : String(split.lotId),
            Number(split.lineOrder ?? 0),
          ];
          const splitMarks = splitValues.map((_, index) => ph(index + 1)).join(", ");
          await tx.execute(
            `INSERT INTO splits (id, company_id, tx_id, account_id, memo, action, reconcile_state, reconcile_date, value_num, value_denom, quantity_num, quantity_denom, lot_id, line_order) VALUES (${splitMarks})`,
            splitValues as never[],
          );
        }
        const attachments = Array.isArray(payload.attachments) ? payload.attachments : [];
        for (const rawSha of attachments) {
          const sha = String(rawSha).toLowerCase();
          const slotKey = `attachment.sha256.${sha}`;
          const existingSlot = await tx.query(
            `SELECT id FROM metadata_slots WHERE obj_type = ${ph(1)} AND obj_id = ${ph(2)} AND slot_key = ${ph(3)}`,
            ["transaction", txId, slotKey],
          );
          if (existingSlot[0]) continue;
          const slotValues: Array<string | null> = [
            newId(),
            companyId,
            "transaction",
            txId,
            slotKey,
            "string",
            null,
            null,
            null,
            sha,
            null,
            null,
          ];
          const slotMarks = slotValues.map((_, index) => ph(index + 1)).join(", ");
          await tx.execute(
            `INSERT INTO metadata_slots (id, company_id, obj_type, obj_id, slot_key, slot_type, int_val, num_val, denom_val, string_val, json_val, guid_val) VALUES (${slotMarks})`,
            slotValues as never[],
          );
        }
      }
    } else if (entry.eventType === "tx.voided") {
      const txId = String(payload.txId ?? payload.txGuid ?? payload.id ?? "");
      if (txId) {
        await tx.execute(
          `UPDATE transactions SET status = ${ph(1)}, updated_at = ${ph(2)} WHERE id = ${ph(3)}`,
          ["voided", String(payload.voidedAt ?? entry.occurredAt), txId],
        );
      }
    } else if (entry.eventType === "account.mutated") {
      const account = (payload.account ?? payload) as Record<string, unknown>;
      if (account && account.id) await upsertAccountSnapshot(tx, driver, account, entry.occurredAt);
    } else if (entry.eventType === "coa.applied") {
      const accounts = (Array.isArray(payload.accounts) ? payload.accounts : [])
        .filter((raw): raw is Record<string, unknown> => Boolean(raw) && typeof raw === "object");
      const byId = new Map<string, Record<string, unknown>>();
      for (const account of accounts) byId.set(String(account.id), account);
      const ordered: Record<string, unknown>[] = [];
      const placed = new Set<string>();
      const place = (account: Record<string, unknown>): void => {
        const id = String(account.id);
        if (placed.has(id)) return;
        const parentId = account.parentId == null ? null : String(account.parentId);
        if (parentId && parentId !== id && byId.has(parentId) && !placed.has(parentId)) {
          place(byId.get(parentId)!);
        }
        if (!placed.has(id)) {
          placed.add(id);
          ordered.push(account);
        }
      };
      for (const account of accounts) place(account);
      for (const account of ordered) {
        await upsertAccountSnapshot(tx, driver, account, entry.occurredAt);
      }
    } else if (entry.eventType === "policy.changed") {
      const next = (payload.next && typeof payload.next === "object" ? payload.next : payload) as Record<string, unknown>;
      const companyId = String(entry.companyId ?? config.companyId);
      if (await tableExistsWithExecutor(tx, "companies")) {
        const sets: string[] = [];
        const params: Array<string | number | boolean | null> = [];
        const set = (column: string, value: string | number | boolean | null): void => {
          params.push(value);
          sets.push(`${column} = ${ph(params.length)}`);
        };
        if (typeof next.enabled === "boolean") set("worm_enabled", boolParam(driver, next.enabled));
        if (next.mode === "strict" || next.mode === "outbox") set("worm_mode", next.mode);
        if (next.bucket === null || typeof next.bucket === "string") set("worm_bucket", next.bucket as string | null);
        if (next.prefix === null || typeof next.prefix === "string") set("worm_prefix", next.prefix as string | null);
        if (next.lockMode === "COMPLIANCE" || next.lockMode === "GOVERNANCE" || next.lockMode === null) {
          set("worm_lock_mode", next.lockMode as string | null);
        }
        if (next.retentionDays === null || typeof next.retentionDays === "number") {
          set("worm_retention_days", next.retentionDays as number | null);
        }
        if (next.backupPolicy === null || (next.backupPolicy && typeof next.backupPolicy === "object")) {
          set(
            "worm_backup_policy_json",
            next.backupPolicy === null ? null : JSON.stringify(next.backupPolicy),
          );
        }
        if (sets.length > 0) {
          params.push(companyId);
          await tx.execute(
            `UPDATE companies SET ${sets.join(", ")} WHERE id = ${ph(params.length)}`,
            params as never[],
          );
        }
      }
    } else if (entry.eventType.startsWith("period.")) {
      const period = (payload.period ?? payload) as Record<string, unknown>;
      if (period && period.id) await upsertPeriodSnapshot(tx, period, entry.occurredAt);
    } else if (entry.eventType === "attachment.sealed") {
      const attachment = (payload.attachment ?? payload) as Record<string, unknown>;
      if (payload.referenceOnly === true) {
        // Transaction attachment digest reference only; the blob itself is
        // content-addressed in S3 and already referenced by tx.posted.
      } else {
      const id = String(attachment.attachmentId ?? attachment.id ?? newId());
      const existing = await tx.query(`SELECT id FROM attachments WHERE id = ${ph(1)}`, [id]);
      if (!existing[0]) {
        const values: Array<string | number | bigint | null> = [
          id,
          String(attachment.companyId ?? entry.companyId ?? config.companyId),
          String(attachment.objType ?? "transaction"),
          String(attachment.objId ?? payload.objId ?? ""),
          String(attachment.filename ?? "attachment"),
          String(attachment.mimeType ?? "application/octet-stream"),
          BigInt(String(attachment.byteSize ?? 0)),
          String(attachment.sha256 ?? ""),
          attachment.storageUri == null
            ? `blobs/sha256/${String(attachment.sha256 ?? "").slice(0, 2)}/${String(attachment.sha256 ?? "").slice(2, 4)}/${String(attachment.sha256 ?? "")}`
            : String(attachment.storageUri),
          attachment.wormKey == null ? null : String(attachment.wormKey),
          String(attachment.source ?? "cli"),
          attachment.createdBy == null ? null : String(attachment.createdBy),
          String(attachment.createdAt ?? entry.occurredAt),
        ];
        const marks = values.map((_, index) => ph(index + 1)).join(", ");
        await tx.execute(
          `INSERT INTO attachments (id, company_id, obj_type, obj_id, filename, mime_type, byte_size, sha256, storage_uri, worm_key, source, created_by, created_at) VALUES (${marks})`,
          values as never[],
        );
      }
      }
    }
    const companyId = String(entry.companyId ?? config.companyId);
    const bookId = String(entry.bookId ?? config.bookId);
    const existingWorm = await tx.query(
      `SELECT id FROM worm_archives WHERE book_id = ${ph(1)} AND seq_no = ${ph(2)}`,
      [bookId, BigInt(entry.seqNo)],
    );
    const retainUntil =
      typeof payload.retainUntil === "string" ? payload.retainUntil : retentionUntil(config, new Date(entry.occurredAt));
    const resolveObjId = (): string | null => {
      const txId = payload.txId ?? payload.txGuid ?? payload.id;
      switch (entry.eventType) {
        case "tx.posted":
        case "tx.voided":
          return txId == null ? null : String(txId);
        case "attachment.sealed": {
          const attachment = (payload.attachment ?? payload) as Record<string, unknown>;
          return String(attachment.attachmentId ?? attachment.id ?? payload.objId ?? txId ?? "") || null;
        }
        case "account.mutated": {
          const account = (payload.account ?? payload) as Record<string, unknown>;
          return account.id == null ? null : String(account.id);
        }
        case "coa.applied":
          return payload.templateId == null ? null : String(payload.templateId);
        case "policy.changed":
          return companyId;
        case "key.rotated":
          return payload.newKeyId == null ? null : String(payload.newKeyId);
        default: {
          if (entry.eventType.startsWith("period.")) {
            const period = (payload.period ?? payload) as Record<string, unknown>;
            return period.id == null ? null : String(period.id);
          }
          return payload.documentId == null ? (txId == null ? null : String(txId)) : String(payload.documentId);
        }
      }
    };
    const streamId = entry.streamId ?? config.streamId;
    const s3Key = `${config.prefix}/streams/${encodeURIComponent(streamId)}/entries/${String(entry.seqNo).padStart(12, "0")}.json`;
    const archivedAt = new Date().toISOString();
    if (!existingWorm[0]) {
      const values: Array<string | number | bigint | null> = [
        newId(),
        companyId,
        bookId,
        BigInt(entry.seqNo),
        entry.eventType,
        resolveObjId(),
        entry.payloadSha256,
        entry.prevEntryHash,
        entry.entryHash,
        entry.occurredAt,
        JSON.stringify(entry),
        JSON.stringify(entry.signatures),
        config.bucket,
        s3Key,
        null,
        null,
        null,
        config.lockMode,
        retainUntil,
        "archived",
        null,
        archivedAt,
        null,
      ];
      const marks = values.map((_, index) => ph(index + 1)).join(", ");
      await tx.execute(
        `INSERT INTO worm_archives (id, company_id, book_id, seq_no, event_type, obj_id, payload_sha256, prev_entry_hash, entry_hash, occurred_at, entry_json, signatures_json, s3_bucket, s3_key, s3_version_id, s3_etag, s3_last_modified, retention_mode, retain_until, status, last_error, archived_at, verified_at) VALUES (${marks})`,
        values as never[],
      );
    } else {
      await tx.execute(
        `UPDATE worm_archives SET status = ${ph(1)}, s3_bucket = COALESCE(s3_bucket, ${ph(2)}), s3_key = COALESCE(s3_key, ${ph(3)}), obj_id = COALESCE(obj_id, ${ph(4)}), entry_json = ${ph(5)}, signatures_json = ${ph(6)}, archived_at = COALESCE(archived_at, ${ph(7)}), last_error = NULL WHERE id = ${ph(8)}`,
        [
          "archived",
          config.bucket,
          s3Key,
          resolveObjId(),
          JSON.stringify(entry),
          JSON.stringify(entry.signatures),
          archivedAt,
          String(existingWorm[0].id),
        ],
      );
    }
    await tx.execute(
      `UPDATE books SET worm_seq_no = ${ph(1)}, worm_head_hash = ${ph(2)} WHERE id = ${ph(3)} AND company_id = ${ph(4)} AND worm_seq_no < ${ph(5)}`,
      [BigInt(entry.seqNo), entry.entryHash, bookId, companyId, BigInt(entry.seqNo)],
    );
    const promoteTxId =
      entry.eventType === "tx.posted" || entry.eventType === "tx.voided"
        ? resolveObjId()
        : entry.eventType === "attachment.sealed"
          ? payload.referenceOnly === true
            ? payload.txId == null
              ? null
              : String(payload.txId)
            : null
          : null;
    if (promoteTxId) {
      await promotePendingTransactionWithExecutor(tx, driver, {
        companyId,
        bookId,
        txId: promoteTxId,
        timestamp: archivedAt,
      });
    }
  });
}

export interface WormRestoreInput {
  manifestId: string;
  replay?: boolean;
  companyId?: string;
  bookId?: string;
  secretKey?: BackupSecretKey;
  secretKeyPath?: string | null;
  verifyKeyPath?: string | null;
  now?: () => Date;
}

export async function restoreWormBackup(
  runtime: WormRuntime,
  input: WormRestoreInput,
): Promise<Record<string, unknown>> {
  const lib = await loadWormLib();
  const driver = runtime.driver;
  if (!input.manifestId || input.manifestId.trim().length === 0) {
    throw new AccountingError("E_CLI_ARGS", "restore requires a manifest id");
  }
  const manifestId = validateWormBackupId(input.manifestId, "manifestId");
  const now = input.now ?? runtime.now ?? runtime.options?.now ?? (() => new Date());
  // Resolve store/key config from explicit scope or the current default book.
  let companyId = input.companyId;
  let bookId = input.bookId;
  if (!companyId || !bookId) {
    const rows = await driver
      .query("SELECT id, company_id FROM books ORDER BY created_at LIMIT 1")
      .catch(() => []);
    if (rows[0]) {
      bookId = bookId ?? String(rows[0].id);
      companyId = companyId ?? String(rows[0].company_id);
    }
  }
  companyId = companyId ?? "default";
  bookId = bookId ?? "default";
  const config = await resolveWormConfig(runtime, companyId, bookId);
  const store = await resolveWormStore(config, runtime.options);
  let verifyKeys: HybridSignaturePublicKey[];
  {
    const keyring = await loadSigningKeyring(config, runtime.options);
    verifyKeys = [...keyring.verifyKeys];
    if (input.verifyKeyPath) {
      const parsed = readJsonFileIfExists<HybridSignaturePublicKey | HybridSignaturePublicKey[]>(input.verifyKeyPath);
      if (!parsed) {
        throw new AccountingError("E_WORM_BACKUP_FAILED", "verify key not found at the supplied offline key path");
      }
      verifyKeys = dedupeVerifyKeys([...verifyKeys, ...parseVerifyKeyringValue(parsed, "verify-key")]);
    }
  }
  const secretKey = input.secretKey ?? (await loadBackupSecretKey(config, runtime.options, input.secretKeyPath));
  let restored;
  try {
    restored = await lib.restoreBackup({
      store,
      manifestId,
      secretKey,
      verifyKeys,
    });
  } catch (error) {
    throw wrapWormError(error, "E_WORM_BACKUP_FAILED");
  }
  if (restored.manifest.snapshot.chunkCount > WORM_MAX_RESTORE_CHUNKS) {
    throw new AccountingError(
      "E_WORM_BACKUP_FAILED",
      `backup manifest exceeds the ${WORM_MAX_RESTORE_CHUNKS} chunk restore limit`,
    );
  }
  if (restored.bytes.byteLength > WORM_MAX_RESTORE_BYTES) {
    throw new AccountingError(
      "E_WORM_BACKUP_FAILED",
      `backup snapshot exceeds the ${WORM_MAX_RESTORE_BYTES} byte restore limit`,
    );
  }
  let snapshotInfo: { tables: string[]; rows: number; modules: SnapshotModuleName[] };
  try {
    snapshotInfo = await restoreDatabaseSnapshot(runtime, restored.bytes);
  } catch (error) {
    throw wrapWormError(error, "E_WORM_BACKUP_FAILED");
  }
  const manifest = restored.manifest;
  const seededHeadMap: Record<string, { seqNo: number; hash: string }> = {};
  if (await tableExistsWithExecutor(driver, "books")) {
    const restoredBooks = await driver.query(
      "SELECT id, company_id, worm_seq_no, worm_head_hash FROM books ORDER BY id",
    );
    for (const row of restoredBooks) {
      const streamId = resolveStreamId(String(row.company_id), String(row.id));
      seededHeadMap[streamId] = {
        seqNo: Number(row.worm_seq_no ?? 0),
        hash:
          typeof row.worm_head_hash === "string" && /^[0-9a-f]{64}$/.test(row.worm_head_hash)
            ? row.worm_head_hash
            : lib.GENESIS_HASH,
      };
    }
  }
  const headMap = Object.keys(seededHeadMap).length > 0
    ? seededHeadMap
    : { [config.streamId]: { seqNo: manifest.wormAnchor.seqNo, hash: manifest.wormAnchor.hash } };
  await upsertEpochAndManifest(driver, manifest, restored.manifestKey, {
    engine: driver.engineName,
    bucket: config.bucket,
    prefix: config.prefix,
    snapshotKind: manifest.mode === "baseline" ? "full" : "incremental",
    plaintextSha256: lib.sha256Hex(restored.bytes),
    headMap,
    uploadedChunks: manifest.snapshot.chunkCount,
  });
  let replayResult: Record<string, unknown> | null = null;
  if (input.replay) {
    const bookRows = await driver.query("SELECT id, company_id FROM books ORDER BY created_at");
    if (bookRows.length === 0) {
      throw new AccountingError("E_WORM_BACKUP_FAILED", "restore --replay found no restored books to anchor");
    }
    const replayBooks = bookRows.map((row) => ({
      bookId: String(row.id),
      companyId: String(row.company_id),
    }));
    // Multi-book snapshots must have every book anchored and replayed; a
    // partial single-book replay would leave the other chains inconsistent.
    for (const book of replayBooks) {
      const streamId = resolveStreamId(book.companyId, book.bookId);
      if (!headMap[streamId] && replayBooks.length > 1) {
        throw new AccountingError(
          "E_WORM_BACKUP_FAILED",
          "restore --replay refused: multi-book snapshot is missing a per-book WORM anchor",
          { streamId },
        );
      }
    }
    const perBookResults: Array<Record<string, unknown>> = [];
    let totalReplayed = 0;
    let totalSkipped = 0;
    let lastSeqNo = manifest.wormAnchor.seqNo;
    let lastHash = manifest.wormAnchor.hash;
    for (const book of replayBooks) {
      const replayConfig = await resolveWormConfig(runtime, book.companyId, book.bookId);
      const anchor = headMap[replayConfig.streamId] ?? {
        seqNo: manifest.wormAnchor.seqNo,
        hash: manifest.wormAnchor.hash,
      };
      if (!replayConfig.enabled && anchor.seqNo === 0) continue;
      const bookStore = await resolveWormStore(replayConfig, runtime.options);
      const archive = archiveFor(replayConfig, bookStore, lib, retentionUntil(replayConfig, now()));
      let entries: WormEntry[];
      try {
        entries = await archive.listEntries(replayConfig.streamId);
      } catch (error) {
        throw new AccountingError(
          "E_WORM_BACKUP_FAILED",
          "post-snapshot WORM replay could not read archive entries",
          { streamId: replayConfig.streamId },
          { cause: error },
        );
      }
      const replay = await lib.replayEvents({
        entries,
        afterSeqNo: anchor.seqNo,
        afterHash: anchor.hash,
        verifyKeys,
        streamId: replayConfig.streamId,
        apply: async (entry) => {
          await applyReplayedEntry(runtime, replayConfig, entry);
        },
      });
      if (!replay.ok) {
        throw new AccountingError("E_WORM_BACKUP_FAILED", "post-snapshot WORM replay failed", {
          replay,
          streamId: replayConfig.streamId,
        });
      }
      totalReplayed += replay.replayed;
      totalSkipped += replay.skipped;
      lastSeqNo = replay.lastSeqNo;
      lastHash = replay.lastHash;
      perBookResults.push({
        ok: replay.ok,
        replayed: replay.replayed,
        skipped: replay.skipped,
        lastSeqNo: replay.lastSeqNo,
        lastHash: replay.lastHash,
        streamId: replayConfig.streamId,
        companyId: book.companyId,
        bookId: book.bookId,
        afterSeqNo: anchor.seqNo,
      });
    }
    replayResult = {
      ok: true,
      replayed: totalReplayed,
      skipped: totalSkipped,
      lastSeqNo,
      lastHash,
      streamId: replayBooks.length === 1 ? (perBookResults[0]?.streamId ?? "multi-book") : "multi-book",
      ...(replayBooks.length > 1 ? { books: perBookResults } : {}),
    };
  }
  const ph = (index: number) => placeholderFor(driver, index);
  await driver.execute(
    `UPDATE worm_backup_manifests SET status = ${ph(1)}, verified_at = ${ph(2)} WHERE id = ${ph(3)}`,
    ["verified", now().toISOString(), manifest.backupId],
  );
  return {
    restored: true,
    manifestId: manifest.backupId,
    manifestKey: restored.manifestKey,
    epochKey: manifest.epochKey,
    granularity: manifest.granularity,
    mode: manifest.mode,
    retainUntil: manifest.retainUntil,
    bytes: restored.bytes.length,
    chunksRestored: restored.chunksRestored,
    plaintextSha256: lib.sha256Hex(restored.bytes),
    tables: snapshotInfo.tables,
    rows: snapshotInfo.rows,
    modules: snapshotInfo.modules,
    replay: replayResult,
  };
}

export async function rotateWormSigningKey(
  runtime: WormRuntime,
  config: ResolvedWormConfig,
  onRotated?: (info: { previousKeyId: string; newKeyId: string; newPublicKey: HybridSignaturePublicKey }) => Promise<void>,
): Promise<{ previousKeyId: string; newKeyId: string; newPublicKey: HybridSignaturePublicKey }> {
  const lib = await loadWormLib();
  if (runtime.options?.signingKeyPair || runtime.options?.signingKeys) {
    throw new AccountingError(
      "E_WORM_BACKUP_FAILED",
      "signing key rotation requires file-backed keys in the WORM key directory",
    );
  }
  const keyFile = join(config.keyDir, "signing-key.json");
  const oldFile = join(config.keyDir, "signing-keys-old.json");
  const current = keyCache.get(keyFile) ?? readJsonFileIfExists<SigningKeyPair>(keyFile);
  if (!current) {
    throw new AccountingError("E_WORM_BACKUP_FAILED", "no current signing key to rotate");
  }
  const previousOldKeys = readJsonFileIfExists<HybridSignaturePublicKey[]>(oldFile) ?? [];
  const oldKeys = [...previousOldKeys];
  if (!oldKeys.some((key) => key.ed25519.keyId === current.publicKey.ed25519.keyId)) {
    oldKeys.push(current.publicKey);
  }
  const next = await lib.generateSigningKeyPair();
  // Atomic rotate: write old-key ring and new signing key via temp files +
  // chmod 0600 + rename; roll back both files if the key.rotated event fails.
  writeKeyFile(oldFile, oldKeys);
  writeKeyFile(keyFile, next);
  keyCache.set(keyFile, next);
  const result = {
    previousKeyId: current.publicKey.ed25519.keyId,
    newKeyId: next.publicKey.ed25519.keyId,
    newPublicKey: next.publicKey,
  };
  try {
    await onRotated?.(result);
  } catch (error) {
    try {
      writeKeyFile(keyFile, current);
      if (previousOldKeys.length === 0) {
        try {
          unlinkSync(oldFile);
        } catch {
          // old file may not have existed before rotation
        }
      } else {
        writeKeyFile(oldFile, previousOldKeys);
      }
      keyCache.set(keyFile, current);
    } catch {
      // preserve original rotation error
    }
    throw error;
  }
  return result;
}

export function wormStoreTableExists(driver: StoreDriver): Promise<boolean> {
  return tableExistsWithExecutor(driver, "worm_archives");
}

export function isWormTableSpec(table: TableSpec): boolean {
  return table.module === "worm";
}
