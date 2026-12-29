// SPDX-License-Identifier: MIT
// Payroll PII vault: AES-256-GCM v2:<keyId> envelope, key ring, rotation and
// backup-aware retirement guard. SSN and ABA routing validators fail closed.

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { AccountingError } from "./errors.js";
import { engineOf, ph, tableExists, type Executor } from "./sql.js";

export const PII_CIPHERTEXT_VERSION = "v2";
export const PII_KEY_ENV = "SURE_ACCOUNTING_PII_KEY";
export const PII_OLD_KEYS_ENV = "SURE_ACCOUNTING_PII_OLD_KEYS";
export const PAYROLL_NACHA_ARTIFACT_SLOT = "payroll.nacha_artifact_enc";
export const PAYROLL_NACHA_ARTIFACT_FIELD = "nacha_artifact";
export const PII_FIELDS = Object.freeze({
  ssn: Object.freeze({ column: "ssn_enc", field: "ssn", last4Column: "ssn_last4" }),
  bankRouting: Object.freeze({ column: "bank_routing_enc", field: "bank_routing" }),
  bankAccount: Object.freeze({
    column: "bank_account_enc",
    field: "bank_account",
    last4Column: "bank_last4",
  }),
});

const PII_FIELD_LIST = [PII_FIELDS.ssn, PII_FIELDS.bankRouting, PII_FIELDS.bankAccount] as const;

export interface PiiKey {
  readonly keyId: string;
  readonly key: Buffer;
}

export interface PiiKeyRing {
  readonly primary: PiiKey;
  readonly keys: ReadonlyMap<string, PiiKey>;
  readonly oldKeys: readonly PiiKey[];
}

type RawKeyInput = string | Buffer | Uint8Array;

function keyError(message: string, options?: { cause?: unknown }): AccountingError {
  return new AccountingError("E_PII_KEY_CONFIG", message, undefined, options);
}

export function piiKeyId(keyBytes: Uint8Array): string {
  if (keyBytes.length !== 32) throw keyError("PII key must be exactly 32 bytes");
  return createHash("sha256").update(Buffer.from(keyBytes)).digest("hex").slice(0, 32);
}

export function parsePiiKey(value: unknown, label = PII_KEY_ENV): PiiKey {
  let key: Buffer;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    key = Buffer.from(value);
  } else if (typeof value === "string") {
    const text = value.trim();
    if (/^[0-9a-fA-F]{64}$/.test(text)) {
      key = Buffer.from(text, "hex");
    } else if (text.length === 44 && /^[A-Za-z0-9+/]{43}=$/.test(text)) {
      key = Buffer.from(text, "base64");
    } else {
      throw keyError(`${label} must be 64 hex characters or 44 base64 characters`);
    }
  } else {
    throw keyError(`${label} is required and must be a 32-byte key`);
  }
  if (key.length !== 32) throw keyError(`${label} must decode to exactly 32 bytes`);
  return Object.freeze({ keyId: piiKeyId(key), key });
}

export function createPiiKeyRing(
  primaryInput: RawKeyInput,
  oldKeyInputs: readonly RawKeyInput[] = [],
): PiiKeyRing {
  const primary = parsePiiKey(primaryInput, PII_KEY_ENV);
  const keys = new Map<string, PiiKey>([[primary.keyId, primary]]);
  const oldKeys: PiiKey[] = [];
  for (let index = 0; index < oldKeyInputs.length; index += 1) {
    const oldKey = parsePiiKey(oldKeyInputs[index], `${PII_OLD_KEYS_ENV}[${index}]`);
    if (keys.has(oldKey.keyId)) {
      throw keyError(`duplicate PII key id "${oldKey.keyId}" in key ring`);
    }
    keys.set(oldKey.keyId, oldKey);
    oldKeys.push(oldKey);
  }
  return Object.freeze({
    primary,
    keys,
    oldKeys: Object.freeze(oldKeys),
  });
}

function readPiiSecretFile(filePath: string, label: string, allowGroupRead: boolean): string {
  const resolved = resolve(filePath);
  let stats;
  try {
    stats = statSync(resolved);
  } catch (error) {
    throw keyError(`${label} secret file could not be read`, { cause: error });
  }
  if (!stats.isFile()) throw keyError(`${label} secret path must be a regular file`);
  if (process.platform !== "win32") {
    const mask = allowGroupRead ? 0o007 : 0o077;
    if ((stats.mode & mask) !== 0) {
      throw keyError(`${label} secret file permissions are too open (require 0600 or 0400)`);
    }
  }
  return readFileSync(resolved, "utf8").trim();
}

function resolvePiiEnv(name: string, env: Record<string, string | undefined>): string | undefined {
  const filePath = env[`${name}_FILE`];
  if (typeof filePath === "string" && filePath.trim().length > 0) {
    return readPiiSecretFile(filePath.trim(), `${name}_FILE`, false);
  }
  const credDir = env.CREDENTIALS_DIRECTORY;
  if (typeof credDir === "string" && credDir.trim().length > 0) {
    const candidate = join(credDir.trim(), name);
    if (existsSync(candidate)) {
      return readPiiSecretFile(candidate, `CREDENTIALS_DIRECTORY/${name}`, true);
    }
  }
  return env[name];
}

export function loadPiiKeyRingFromEnv(
  env: Record<string, string | undefined> = process.env,
): PiiKeyRing {
  const primary = resolvePiiEnv(PII_KEY_ENV, env);
  if (!primary || primary.trim().length === 0) {
    throw keyError(`${PII_KEY_ENV} is required`);
  }
  const oldRaw = resolvePiiEnv(PII_OLD_KEYS_ENV, env) ?? "";
  const oldKeys = oldRaw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  return createPiiKeyRing(primary, oldKeys);
}

export interface PiiFieldScope {
  readonly keyRing: PiiKeyRing;
  readonly companyId: string;
  readonly employeeId: string;
  readonly field: string;
  readonly key?: PiiKey;
}

export interface ParsedPiiEnvelope {
  readonly version: "v2";
  readonly keyId: string;
  readonly iv: Buffer;
  readonly tag: Buffer;
  readonly ciphertext: Buffer;
}

function assertScope(scope: Omit<PiiFieldScope, "keyRing" | "key">): void {
  if (typeof scope.companyId !== "string" || scope.companyId.length === 0) {
    throw new AccountingError("E_CLI_ARGS", "PII scope companyId is required");
  }
  if (typeof scope.employeeId !== "string" || scope.employeeId.length === 0) {
    throw new AccountingError("E_CLI_ARGS", "PII scope employeeId is required");
  }
  if (typeof scope.field !== "string" || scope.field.length === 0) {
    throw new AccountingError("E_CLI_ARGS", "PII scope field is required");
  }
}

function aadFor(scope: { companyId: string; employeeId: string; field: string }): Buffer {
  return Buffer.from(`${scope.companyId}:${scope.employeeId}:${scope.field}`, "utf8");
}

export function encryptPiiField(plaintext: string, scope: PiiFieldScope): string {
  if (typeof plaintext !== "string") {
    throw new AccountingError("E_CLI_ARGS", "PII plaintext must be a string");
  }
  if (plaintext.length > 4096) {
    throw new AccountingError("E_CLI_ARGS", "PII plaintext exceeds 4096 characters");
  }
  assertScope(scope);
  const key = scope.key ?? scope.keyRing.primary;
  if (!scope.keyRing.keys.has(key.keyId)) {
    throw keyError("PII encryption key is not in the active key ring");
  }
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key.key, iv, { authTagLength: 16 });
  cipher.setAAD(aadFor(scope));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    PII_CIPHERTEXT_VERSION,
    key.keyId,
    iv.toString("base64"),
    tag.toString("base64"),
    ciphertext.toString("base64"),
  ].join(":");
}

export const encryptPii = encryptPiiField;

export function parsePiiEnvelope(ciphertext: string): ParsedPiiEnvelope {
  if (typeof ciphertext !== "string") {
    throw keyError("PII ciphertext must be a string");
  }
  const parts = ciphertext.split(":");
  if (parts.length !== 5 || parts[0] !== PII_CIPHERTEXT_VERSION) {
    throw keyError("PII ciphertext has an unsupported or malformed envelope");
  }
  const [, keyId, ivB64, tagB64, ctB64] = parts;
  if (!keyId || !/^[0-9a-f]{32}$/.test(keyId)) {
    throw keyError("PII ciphertext key id is malformed");
  }
  if (!ivB64 || !tagB64 || ctB64 === undefined || !/^[A-Za-z0-9+/]*={0,2}$/.test(ivB64) || !/^[A-Za-z0-9+/]*={0,2}$/.test(tagB64) || !/^[A-Za-z0-9+/]*={0,2}$/.test(ctB64)) {
    throw keyError("PII ciphertext envelope contains invalid base64 data");
  }
  const iv = Buffer.from(ivB64, "base64");
  const tag = Buffer.from(tagB64, "base64");
  const encrypted = Buffer.from(ctB64, "base64");
  if (iv.length !== 12 || tag.length !== 16) {
    throw keyError("PII ciphertext IV or authentication tag length is invalid");
  }
  return { version: "v2", keyId, iv, tag, ciphertext: encrypted };
}

export function piiCiphertextKeyId(ciphertext: string): string {
  return parsePiiEnvelope(ciphertext).keyId;
}

export function decryptPiiField(ciphertext: string, scope: PiiFieldScope): string {
  assertScope(scope);
  const envelope = parsePiiEnvelope(ciphertext);
  const key = scope.keyRing.keys.get(envelope.keyId);
  if (!key) {
    throw keyError(`unknown payroll PII key id "${envelope.keyId}"`);
  }
  try {
    const decipher = createDecipheriv("aes-256-gcm", key.key, envelope.iv, {
      authTagLength: 16,
    });
    decipher.setAAD(aadFor(scope));
    decipher.setAuthTag(envelope.tag);
    return Buffer.concat([decipher.update(envelope.ciphertext), decipher.final()]).toString(
      "utf8",
    );
  } catch (error) {
    throw keyError("payroll PII ciphertext authentication failed", { cause: error });
  }
}

export const decryptPii = decryptPiiField;

export async function listReferencedPiiKeyIds(
  executor: Executor,
  companyId: string,
): Promise<string[]> {
  if (typeof companyId !== "string" || companyId.length === 0) {
    throw new AccountingError("E_CLI_ARGS", "companyId is required");
  }
  const ids = new Set<string>();
  if (await tableExists(executor, engineOf(executor), "payroll_employees", "payroll_employees")) {
    const rows = await executor.query(
      `SELECT ssn_enc, bank_routing_enc, bank_account_enc FROM payroll_employees WHERE company_id = ${ph(executor, 1)}`,
      [companyId],
    );
    for (const row of rows) {
      for (const column of ["ssn_enc", "bank_routing_enc", "bank_account_enc"] as const) {
        const value = row[column];
        if (value === null || value === undefined || value === "") continue;
        if (typeof value !== "string") {
          throw keyError("payroll PII column is not a ciphertext string");
        }
        ids.add(parsePiiEnvelope(value).keyId);
      }
    }
  }
  if (await tableExists(executor, engineOf(executor), "metadata_slots", "metadata_slots")) {
    const params: unknown[] = [companyId, PAYROLL_NACHA_ARTIFACT_SLOT];
    let sql =
      `SELECT string_val FROM metadata_slots WHERE company_id = ${ph(executor, 1)} ` +
      `AND slot_key = ${ph(executor, 2)}`;
    const slotRows = await executor.query(sql, params as never[]);
    for (const row of slotRows) {
      const value = row.string_val;
      if (value === null || value === undefined || value === "") continue;
      if (typeof value !== "string") {
        throw keyError("payroll NACHA artifact slot is not a ciphertext string");
      }
      ids.add(parsePiiEnvelope(value).keyId);
    }
  }
  return [...ids].sort();
}

export function assertPayrollTransactionScoped(tx: unknown): asserts tx is Executor {
  if (!tx || typeof tx !== "object") {
    throw new AccountingError("E_CLI_ARGS", "payroll mutation requires a transaction-bound context tx");
  }
  const handle = tx as Record<string, unknown>;
  if (typeof handle.query !== "function" || typeof handle.execute !== "function") {
    throw new AccountingError("E_CLI_ARGS", "payroll context tx must expose query() and execute()");
  }
  if (
    typeof handle.withTransaction === "function" ||
    typeof handle.schemaVersion === "function" ||
    typeof handle.close === "function"
  ) {
    throw new AccountingError(
      "E_CLI_ARGS",
      "payroll mutation requires a transaction-bound handle, not the root StoreDriver",
    );
  }
}

export interface PiiRotationContext {
  readonly tx: Executor;
  readonly companyId: string;
  readonly bookId?: string;
  readonly now?: Date;
  readonly actorId?: string | null;
}

export interface PiiRotationResult {
  readonly scanned: number;
  readonly rotated: number;
  readonly remainingByKeyId: Record<string, number>;
}

export async function rotateEmployeePiiKeys(
  ctx: PiiRotationContext,
  keyRing: PiiKeyRing,
): Promise<PiiRotationResult> {
  if (!ctx || typeof ctx !== "object" || !ctx.tx) {
    throw new AccountingError("E_CLI_ARGS", "rotateEmployeePiiKeys requires a transaction context");
  }
  assertPayrollTransactionScoped(ctx.tx);
  if (typeof ctx.companyId !== "string" || ctx.companyId.length === 0) {
    throw new AccountingError("E_CLI_ARGS", "rotateEmployeePiiKeys companyId is required");
  }
  const remainingByKeyId: Record<string, number> = {};
  for (const keyId of keyRing.keys.keys()) remainingByKeyId[keyId] = 0;
  let scanned = 0;
  let rotated = 0;
  const now = (ctx.now ?? new Date()).toISOString();

  if (await tableExists(ctx.tx, engineOf(ctx.tx), "payroll_employees", "payroll_employees")) {
    const params: unknown[] = [ctx.companyId];
    let sql =
      `SELECT id, ssn_enc, bank_routing_enc, bank_account_enc FROM payroll_employees ` +
      `WHERE company_id = ${ph(ctx.tx, 1)}`;
    if (ctx.bookId !== undefined) {
      params.push(ctx.bookId);
      sql += ` AND book_id = ${ph(ctx.tx, params.length)}`;
    }
    sql += " ORDER BY id";
    const rows = await ctx.tx.query(sql, params as never[]);
    for (const row of rows) {
      scanned += 1;
      const employeeId = String(row.id ?? "");
      if (!employeeId) continue;
      const nextValues: Record<string, string | null> = {};
      let rowRotated = false;
      for (const fieldDef of PII_FIELD_LIST) {
        const current = row[fieldDef.column];
        if (current === null || current === undefined || current === "") {
          nextValues[fieldDef.column] = null;
          continue;
        }
        if (typeof current !== "string") {
          throw keyError("payroll PII column is not a ciphertext string");
        }
        const envelope = parsePiiEnvelope(current);
        if (!(envelope.keyId in remainingByKeyId)) remainingByKeyId[envelope.keyId] = 0;
        let stored = current;
        if (envelope.keyId !== keyRing.primary.keyId) {
          const plaintext = decryptPiiField(current, {
            keyRing,
            companyId: ctx.companyId,
            employeeId,
            field: fieldDef.field,
          });
          stored = encryptPiiField(plaintext, {
            keyRing,
            companyId: ctx.companyId,
            employeeId,
            field: fieldDef.field,
          });
          rowRotated = true;
        }
        const storedKeyId = parsePiiEnvelope(stored).keyId;
        remainingByKeyId[storedKeyId] = (remainingByKeyId[storedKeyId] ?? 0) + 1;
        nextValues[fieldDef.column] = stored;
      }
      if (rowRotated) {
        const updateParams: unknown[] = [
          nextValues.ssn_enc ?? null,
          nextValues.bank_routing_enc ?? null,
          nextValues.bank_account_enc ?? null,
          now,
        ];
        let where = `WHERE id = ${ph(ctx.tx, 5)} AND company_id = ${ph(ctx.tx, 6)}`;
        updateParams.push(employeeId, ctx.companyId);
        if (ctx.bookId !== undefined) {
          where += ` AND book_id = ${ph(ctx.tx, 7)}`;
          updateParams.push(ctx.bookId);
        }
        await ctx.tx.execute(
          `UPDATE payroll_employees SET ssn_enc = ${ph(ctx.tx, 1)}, bank_routing_enc = ${ph(ctx.tx, 2)}, ` +
            `bank_account_enc = ${ph(ctx.tx, 3)}, updated_at = ${ph(ctx.tx, 4)}, version = version + 1 ${where}`,
          updateParams as never[],
        );
        rotated += 1;
      }
    }
  }

  if (await tableExists(ctx.tx, engineOf(ctx.tx), "metadata_slots", "metadata_slots")) {
    const slotRows = await ctx.tx.query(
      `SELECT id, obj_id, string_val FROM metadata_slots WHERE company_id = ${ph(ctx.tx, 1)} ` +
        `AND slot_key = ${ph(ctx.tx, 2)} ORDER BY id`,
      [ctx.companyId, PAYROLL_NACHA_ARTIFACT_SLOT],
    );
    for (const row of slotRows) {
      scanned += 1;
      const current = row.string_val;
      if (current === null || current === undefined || current === "") continue;
      if (typeof current !== "string") {
        throw keyError("payroll NACHA artifact slot is not a ciphertext string");
      }
      const runId = String(row.obj_id ?? "");
      if (!runId) continue;
      const envelope = parsePiiEnvelope(current);
      if (!(envelope.keyId in remainingByKeyId)) remainingByKeyId[envelope.keyId] = 0;
      let stored = current;
      let slotRotated = false;
      if (envelope.keyId !== keyRing.primary.keyId) {
        const plaintext = decryptPiiField(current, {
          keyRing,
          companyId: ctx.companyId,
          employeeId: runId,
          field: PAYROLL_NACHA_ARTIFACT_FIELD,
        });
        stored = encryptPiiField(plaintext, {
          keyRing,
          companyId: ctx.companyId,
          employeeId: runId,
          field: PAYROLL_NACHA_ARTIFACT_FIELD,
        });
        slotRotated = true;
      }
      const storedKeyId = parsePiiEnvelope(stored).keyId;
      remainingByKeyId[storedKeyId] = (remainingByKeyId[storedKeyId] ?? 0) + 1;
      if (slotRotated) {
        await ctx.tx.execute(
          `UPDATE metadata_slots SET string_val = ${ph(ctx.tx, 1)} WHERE id = ${ph(ctx.tx, 2)} AND company_id = ${ph(ctx.tx, 3)}`,
          [stored, String(row.id), ctx.companyId],
        );
        rotated += 1;
      }
    }
  }
  return { scanned, rotated, remainingByKeyId };
}

function toKeyIdSet(
  value: readonly string[] | ReadonlySet<string> | undefined,
): ReadonlySet<string> {
  if (!value) return new Set<string>();
  return value instanceof Set ? value : new Set(value);
}

export interface PiiRetirementGuardInput {
  readonly keyId: string;
  readonly referencedKeyIds?: readonly string[] | ReadonlySet<string>;
  readonly liveKeyIds?: readonly string[] | ReadonlySet<string>;
  readonly retainedSnapshotKeyIds?: readonly string[] | ReadonlySet<string>;
  readonly snapshotKeyIds?: readonly string[] | ReadonlySet<string>;
}

export interface PiiRetirementDecision {
  readonly allowed: boolean;
  readonly keyId: string;
  readonly liveReferences: number;
  readonly retainedSnapshots: number;
  readonly reason?: string;
}

export function evaluatePiiKeyRetirement(input: PiiRetirementGuardInput): PiiRetirementDecision {
  const keyId = String(input.keyId ?? "").trim();
  if (!/^[0-9a-f]{32}$/.test(keyId)) {
    throw keyError("retirement keyId must be 32 lowercase hex characters");
  }
  const live = toKeyIdSet(input.referencedKeyIds ?? input.liveKeyIds);
  const snapshots = toKeyIdSet(input.retainedSnapshotKeyIds ?? input.snapshotKeyIds);
  const liveReferences = live.has(keyId) ? 1 : 0;
  const retainedSnapshots = snapshots.has(keyId) ? 1 : 0;
  const allowed = liveReferences === 0 && retainedSnapshots === 0;
  return {
    allowed,
    keyId,
    liveReferences,
    retainedSnapshots,
    ...(!allowed
      ? {
          reason:
            liveReferences > 0 && retainedSnapshots > 0
              ? "live employee ciphertext and retained snapshots still reference this key"
              : liveReferences > 0
                ? "live employee ciphertext still references this key"
                : "retained recoverable snapshots still reference this key",
        }
      : {}),
  };
}

export function canRetirePiiKey(input: PiiRetirementGuardInput): boolean {
  return evaluatePiiKeyRetirement(input).allowed;
}

export function assertPiiKeyRetirementAllowed(input: PiiRetirementGuardInput): void {
  const decision = evaluatePiiKeyRetirement(input);
  if (!decision.allowed) {
    throw new AccountingError("E_PII_KEY_CONFIG", decision.reason ?? "PII key cannot be retired", {
      keyId: decision.keyId,
      liveReferences: decision.liveReferences,
      retainedSnapshots: decision.retainedSnapshots,
    });
  }
}

export const assertPiiKeyRetirable = assertPiiKeyRetirementAllowed;

export async function evaluatePiiKeyRetirementInCompany(
  executor: Executor,
  companyId: string,
  keyId: string,
  retainedSnapshotKeyIds: readonly string[] = [],
): Promise<PiiRetirementDecision> {
  const referenced = await listReferencedPiiKeyIds(executor, companyId);
  return evaluatePiiKeyRetirement({
    keyId,
    referencedKeyIds: referenced,
    retainedSnapshotKeyIds,
  });
}

export async function canRetirePiiKeyInCompany(
  executor: Executor,
  companyId: string,
  keyId: string,
  retainedSnapshotKeyIds: readonly string[] = [],
): Promise<boolean> {
  return (
    await evaluatePiiKeyRetirementInCompany(
      executor,
      companyId,
      keyId,
      retainedSnapshotKeyIds,
    )
  ).allowed;
}

export async function assertPiiKeyRetirementAllowedInCompany(
  executor: Executor,
  companyId: string,
  keyId: string,
  retainedSnapshotKeyIds: readonly string[] = [],
): Promise<void> {
  const decision = await evaluatePiiKeyRetirementInCompany(
    executor,
    companyId,
    keyId,
    retainedSnapshotKeyIds,
  );
  if (!decision.allowed) {
    throw new AccountingError("E_PII_KEY_CONFIG", decision.reason ?? "PII key cannot be retired", {
      keyId: decision.keyId,
      liveReferences: decision.liveReferences,
      retainedSnapshots: decision.retainedSnapshots,
    });
  }
}

export function normalizeSsn(value: string): string | null {
  if (typeof value !== "string") return null;
  const digits = value.replace(/[-\s]/g, "");
  if (!/^\d{9}$/.test(digits)) return null;
  return digits;
}

export function isValidSsn(value: string): boolean {
  const digits = normalizeSsn(value);
  if (!digits) return false;
  const area = digits.slice(0, 3);
  const group = digits.slice(3, 5);
  const serial = digits.slice(5);
  if (area === "000" || area === "666" || area.startsWith("9")) return false;
  if (group === "00" || serial === "0000") return false;
  return true;
}

export function validateSsn(value: string): string {
  if (!isValidSsn(value)) {
    throw new AccountingError("E_CLI_ARGS", "SSN is invalid");
  }
  return normalizeSsn(value)!;
}

export function ssnLast4(value: string): string {
  const digits = validateSsn(value);
  return digits.slice(-4);
}

export function isValidAbaRoutingNumber(value: string): boolean {
  if (typeof value !== "string") return false;
  const digits = value.replace(/[-\s]/g, "");
  if (!/^\d{9}$/.test(digits)) return false;
  if (digits === "000000000") return false;
  const nums = digits.split("").map((char) => Number(char));
  const checksum =
    3 * (nums[0]! + nums[3]! + nums[6]!) +
    7 * (nums[1]! + nums[4]! + nums[7]!) +
    (nums[2]! + nums[5]! + nums[8]!);
  return checksum % 10 === 0;
}

export function validateAbaRoutingNumber(value: string): string {
  if (!isValidAbaRoutingNumber(value)) {
    throw new AccountingError("E_PAYROLL_INVALID_BANK", "ABA routing number failed mod-10 validation");
  }
  return value.replace(/[-\s]/g, "");
}

export function bankAccountLast4(accountNumber: string): string {
  const digits = String(accountNumber ?? "").replace(/\s/g, "");
  if (!/^[0-9A-Za-z-]{1,40}$/.test(digits)) {
    throw new AccountingError("E_PAYROLL_INVALID_BANK", "bank account number is invalid");
  }
  return digits.slice(-4);
}
