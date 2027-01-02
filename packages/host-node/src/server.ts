// SPDX-License-Identifier: MIT
// Server-hosted Web UI + JSON/WS host. Built on @shing.wong/sure-wasm-helper's
// createLoopbackHost (static asset serving + single-port WS) with same-origin
// and CSRF enforcement, HttpOnly sessions, durable RBAC/MFA, and lazy opt-in
// imports (GnuCash bridge is loaded only for its routes).

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { StoreDriver } from "@shing.wong/sure-store";
import { AccountingError, type AccountingErrorCode } from "./errors.js";
import { readSecretEnv } from "./secret-env.js";
import {
  getVerticalByApiPath,
  getVerticalManifestById,
  getVerticalReport,
  licensePayload,
  loadVerticalRegistry,
  renderLicenseHtml,
  type VerticalRegistryState,
} from "./vertical-kernel.js";
import { applyVerticalMigrations } from "./vertical-migrations.js";
import { createAccountingAuth, type AccountingAuth, type RoleIdentity, type ServicePrincipalContext } from "./auth.js";
import {
  SsoKeyRing,
  deliverSsoRevocationBatch,
  type SsoAssertionClaims,
  type SsoKeyEntry,
  type SsoRevocationEventInput,
  type SsoRevocationTarget,
} from "./vertical-sso.js";
import {
  handleVerticalPublicRequest,
  type VerticalPublicMiddlewareOptions,
} from "./vertical-public.js";
import { placeholderFor } from "./driver.js";
import {
  applyOptionalSchema,
  applySchema,
  createCompany,
  initCoreBook,
  listCompanies as discoverCompanies,
  readBool,
  type CompanySummary,
} from "./schema.js";
import { createAccountingStore, type AccountRecord, type PeriodRecord, type TransactionRecord, type SplitRecordInput } from "./store.js";
import { resolveInvoicePaymentLinkFromProviders, type InvoicePaymentLinkProvider } from "./payment-link.js";
import { createVerticalHostPorts } from "./vertical-ports.js";
import {
  findServiceJournalByKey,
  postServiceJournalInTransaction,
  normalizeServiceJournalRequest,
} from "./service-journals.js";
import { runInExecutionContext } from "./tx-context.js";
import { appendAuditEventInTransaction } from "./audit-chain.js";
import { openDriver, type OpenDriverOptions } from "./driver.js";
import { listCoaTemplates, applyCoaTemplate } from "./coa.js";
import {
  BUILD_FLAGS,
  OPTIONAL_MODULE_NAMES,
  OPTIONAL_REPORT_IDS,
  getOptionalReportCatalog,
  handleOptionalApiRoute,
  isOptionalReportEnabled,
  loadEnterpriseDemoSuite,
  loadInventoryPackage,
  renderOptionalReport,
} from "./generated/optional-registry.js";
import {
  DEFAULT_COMPANY_OPTIONAL_MODULES,
  assertModuleDisableAllowed,
  buildFlagForModule,
  parseCompanyOptionalModules,
  readStoredCompanyModules,
  resolveEffectiveModules,
  validateCompanyModulePatch,
  writeStoredCompanyModules,
  type CompanyModuleKey,
  type CompanyOptionalModules,
  type OptionalBuildFlags,
} from "./modules-policy.js";
import { buildOwnerPortfolio } from "./portfolio.js";
import {
  sanitizeWormText,
  validateWormBackupId,
  validateWormBucket,
  validateWormChunkSize,
  validateWormPrefix,
  validateWormRetentionDays,
  type WormStoreOptions,
} from "./worm.js";

const SESSION_COOKIE = "sure_accounting_session";
const CSRF_COOKIE = "sure_accounting_csrf";
const SESSION_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_IMPORT_BYTES = 64 * 1024 * 1024;

export interface AccountingServerSsoOptions {
  readonly keyring?:
    | SsoKeyRing
    | readonly SsoKeyEntry[]
    | { readonly keys: readonly SsoKeyEntry[]; readonly clockSkewSeconds?: number; readonly now?: () => number | Date | string };
  readonly keys?: readonly SsoKeyEntry[];
  readonly issuer?: string;
  readonly audience?: string;
  readonly allowedAudiences?: readonly string[];
  readonly codeTtlSeconds?: number;
  readonly assertionTtlSeconds?: number;
  readonly mfaMaxAgeSeconds?: number;
  readonly clockSkewSeconds?: number;
  readonly now?: () => number | Date | string;
  readonly revocationTargets?:
    | readonly SsoRevocationTarget[]
    | ((event: SsoRevocationEventInput) => readonly SsoRevocationTarget[]);
  readonly allowedOrigins?: readonly string[];
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
}

export interface AccountingServerOptions extends OpenDriverOptions {
  uiDir: string;
  host?: string;
  port?: number;
  noOpen?: boolean;
  allowRemote?: boolean;
  profile?: "simple" | "all";
  modules?: readonly string[];
  bookName?: string;
  baseCurrency?: string;
  dataDir?: string;
  secureCookies?: boolean;
  trustProxy?: boolean;
  bootstrapSecret?: string;
  adminEmail?: string;
  adminPassword?: string;
  worm?: WormStoreOptions;
  wormAppendHook?: (info: any) => Promise<unknown> | unknown;
  serviceJournal?: {
    readonly wormAppendHook?: (info: any) => Promise<unknown> | unknown;
  };
  sso?: AccountingServerSsoOptions;
  ssoKeyring?:
    | SsoKeyRing
    | readonly SsoKeyEntry[]
    | { readonly keys: readonly SsoKeyEntry[]; readonly clockSkewSeconds?: number; readonly now?: () => number | Date | string };
  ssoKeyRing?:
    | SsoKeyRing
    | readonly SsoKeyEntry[]
    | { readonly keys: readonly SsoKeyEntry[]; readonly clockSkewSeconds?: number; readonly now?: () => number | Date | string };
  keyring?:
    | SsoKeyRing
    | readonly SsoKeyEntry[]
    | { readonly keys: readonly SsoKeyEntry[]; readonly clockSkewSeconds?: number; readonly now?: () => number | Date | string };
  ssoRevocationTargets?:
    | readonly SsoRevocationTarget[]
    | ((event: SsoRevocationEventInput) => readonly SsoRevocationTarget[]);
  publicRouteAllowedOrigins?: readonly string[];
  paymentLinkProviders?: readonly InvoicePaymentLinkProvider[];
  log?: (message: string) => void;
}

export type StartAccountingServerOptions = AccountingServerOptions;

export interface AccountingServerHandle {
  uiUrl: string;
  relayUrl: string;
  host: string;
  port: number;
  close(): Promise<void>;
  flushSsoRevocations?: () => Promise<unknown>;
}

interface WebSession {
  token: string;
  identity: RoleIdentity;
  expiresAt: number;
  mfaVerified?: boolean;
  mfaAuthenticated?: boolean;
  mfaMethod?: string;
  mfaVerifiedAt?: number;
}

interface RequestContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  csrfToken: string;
  session: WebSession | null;
  authActive: boolean;
  simpleMode: boolean;
  scope?: { companyId: string; bookId: string; roles: string[] };
}

interface WsClient {
  connectionId: string;
  send: (payload: unknown) => void;
  companyId: string | undefined;
  bookId: string | undefined;
  token: string | undefined;
  userId: string | undefined;
}

interface RateEntry {
  count: number;
  resetAt: number;
}

interface ServerSsoRuntime {
  readonly keyring: SsoKeyRing;
  readonly issuer: string;
  readonly allowedAudiences: readonly string[] | null;
  readonly codeTtlSeconds: number;
  readonly assertionTtlSeconds: number;
  readonly mfaMaxAgeSeconds: number;
  readonly clockSkewSeconds: number;
  readonly now: () => Date;
  readonly timeoutMs: number;
  readonly fetchImpl: typeof fetch;
  readonly allowedOrigins: readonly string[];
  readonly revocationTargets?:
    | readonly SsoRevocationTarget[]
    | ((event: SsoRevocationEventInput) => readonly SsoRevocationTarget[]);
}

interface ServerState {
  driver: StoreDriver;
  store: ReturnType<typeof createAccountingStore>;
  auth: AccountingAuth | null;
  authActive: boolean;
  modules: Record<string, boolean>;
  verticalRegistry: VerticalRegistryState;
  companies: CompanySummary[];
  coreInfo: { abiVersion: number; bytes: number; imports: number };
  indexHtml: string;
  uiIndexPath: string;
  secureCookies: boolean;
  trustProxy: boolean;
  loopbackBind: boolean;
  remoteBootstrapSecret?: string;
  wsClients: Set<WsClient>;
  rateLimits: Map<string, RateEntry>;
  wormAppendHook?: (info: any) => Promise<unknown> | unknown;
  sso?: ServerSsoRuntime;
  publicRouteAllowedOrigins: readonly string[];
  paymentLinkProviders: readonly InvoicePaymentLinkProvider[];
  log: (message: string) => void;
}

function serverPaymentLinkResolver(
  state: Pick<ServerState, "driver" | "paymentLinkProviders">,
): { resolveInvoicePaymentLink: (input: Parameters<typeof resolveInvoicePaymentLinkFromProviders>[1]) => Promise<import("./payment-link.js").InvoicePaymentLinkResult | null> } | null {
  if (state.paymentLinkProviders.length === 0) return null;
  return {
    resolveInvoicePaymentLink: (input) =>
      resolveInvoicePaymentLinkFromProviders(state.paymentLinkProviders, { ...input, driver: input.driver ?? state.driver }),
  };
}

function normalizeServerEpochMs(value: number | Date | string): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return Number.NaN;
    return Math.abs(value) < 1e11 ? value * 1000 : value;
  }
  return Date.parse(value);
}

function buildServerSsoRuntime(options: AccountingServerOptions): ServerSsoRuntime | undefined {
  const cfg = options.sso ?? {};
  const rawKeyring = cfg.keyring ?? options.ssoKeyring ?? options.ssoKeyRing ?? options.keyring;
  let keyring: SsoKeyRing | undefined;
  if (rawKeyring instanceof SsoKeyRing) {
    keyring = rawKeyring;
  } else if (Array.isArray(rawKeyring)) {
    keyring = new SsoKeyRing(rawKeyring as readonly SsoKeyEntry[], {
      ...(cfg.clockSkewSeconds !== undefined ? { clockSkewSeconds: cfg.clockSkewSeconds } : {}),
      ...(cfg.now ? { now: cfg.now } : {}),
    });
  } else if (rawKeyring && typeof rawKeyring === "object" && Array.isArray((rawKeyring as { keys?: unknown }).keys)) {
    keyring = new SsoKeyRing(rawKeyring as { keys: readonly SsoKeyEntry[]; clockSkewSeconds?: number; now?: () => number | Date | string });
  } else if (Array.isArray(cfg.keys)) {
    keyring = new SsoKeyRing(cfg.keys, {
      ...(cfg.clockSkewSeconds !== undefined ? { clockSkewSeconds: cfg.clockSkewSeconds } : {}),
      ...(cfg.now ? { now: cfg.now } : {}),
    });
  }
  const issuer = String(cfg.issuer ?? "sure-accounting").trim();
  if (!issuer || issuer.length > 512) throw new AccountingError("E_CLI_ARGS", "invalid SSO issuer");
  const codeTtlSeconds = Math.min(300, Math.max(1, Math.trunc(Number(cfg.codeTtlSeconds ?? 30))));
  const assertionTtlSeconds = Math.min(60, Math.max(1, Math.trunc(Number(cfg.assertionTtlSeconds ?? 60))));
  const mfaMaxAgeSeconds = Math.max(1, Math.trunc(Number(cfg.mfaMaxAgeSeconds ?? 900)));
  const clockSkewSeconds = Math.max(0, Number(cfg.clockSkewSeconds ?? keyring?.clockSkewSeconds ?? 30));
  const nowSource = cfg.now ?? (() => Date.now());
  const now = (): Date => {
    const raw = nowSource();
    const ms = normalizeServerEpochMs(raw);
    if (!Number.isFinite(ms)) throw new AccountingError("E_CLI_ARGS", "invalid SSO clock value");
    return new Date(ms);
  };
  const allowedAudiences =
    cfg.allowedAudiences && cfg.allowedAudiences.length > 0
      ? Object.freeze([...cfg.allowedAudiences])
      : cfg.audience !== undefined
        ? Object.freeze([String(cfg.audience)])
        : null;
  const timeoutMs = Math.max(1, Math.trunc(Number(cfg.timeoutMs ?? 5000)));
  const fetchImpl = cfg.fetch ?? globalThis.fetch.bind(globalThis);
  const revocationTargets = cfg.revocationTargets ?? options.ssoRevocationTargets;
  const allowedOrigins = Object.freeze([
    ...new Set([
      ...(options.publicRouteAllowedOrigins ?? []),
      ...(cfg.allowedOrigins ?? []),
    ]),
  ]);
  if (!keyring) return undefined;
  return {
    keyring,
    issuer,
    allowedAudiences,
    codeTtlSeconds,
    assertionTtlSeconds,
    mfaMaxAgeSeconds,
    clockSkewSeconds,
    now,
    timeoutMs,
    fetchImpl,
    allowedOrigins,
    ...(revocationTargets ? { revocationTargets } : {}),
  };
}

function containerRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
}

function defaultUiDir(): string {
  try {
    if (typeof import.meta.resolve === "function") {
      const uiPackage = fileURLToPath(import.meta.resolve("@shing.wong/sure-accounting-ui/package.json"));
      const packaged = join(dirname(uiPackage), "dist");
      if (existsSync(join(packaged, "index.html"))) return packaged;
    }
  } catch {
    // fall through to the repository-relative path
  }
  return join(containerRoot(), "ui", "dist");
}

function wireRational(value: { num: bigint; denom: bigint }): { num: string; denom: string } {
  return { num: value.num.toString(), denom: value.denom.toString() };
}

function wireAccount(account: AccountRecord): Record<string, unknown> {
  return {
    id: account.id,
    companyId: account.companyId,
    bookId: account.bookId,
    code: account.code,
    name: account.name,
    accountType: account.accountType,
    commodityId: account.commodityId,
    commodityScu: account.commodityScu.toString(),
    nonStdScu: account.nonStdScu,
    parentId: account.parentId,
    description: account.description,
    hidden: account.hidden,
    placeholder: account.placeholder,
    normalBalance: account.normalBalance,
    archived: account.archived,
    version: account.version,
  };
}

function wireTransaction(tx: TransactionRecord): Record<string, unknown> {
  return {
    id: tx.id,
    companyId: tx.companyId,
    bookId: tx.bookId,
    currencyId: tx.currencyId,
    num: tx.num,
    postDate: tx.postDate,
    enterDate: tx.enterDate,
    description: tx.description,
    status: tx.status,
    idempotencyKey: tx.idempotencyKey,
    reversesTxId: tx.reversesTxId,
    createdBy: tx.createdBy,
    approvedBy: tx.approvedBy,
    postedBy: tx.postedBy,
    postedAt: tx.postedAt,
    periodId: tx.periodId,
    version: tx.version,
    createdAt: tx.createdAt,
    updatedAt: tx.updatedAt,
    attachments: tx.attachments,
    splits: tx.splits.map((split) => ({
      id: split.id,
      txId: split.txId,
      accountId: split.accountId,
      memo: split.memo,
      action: split.action,
      reconcileState: split.reconcileState,
      reconcileDate: split.reconcileDate,
      value: wireRational({ num: split.valueNum, denom: split.valueDenom }),
      quantity: wireRational({ num: split.quantityNum, denom: split.quantityDenom }),
      lineOrder: split.lineOrder,
    })),
  };
}

function wirePeriod(period: PeriodRecord): Record<string, unknown> {
  return {
    id: period.id,
    companyId: period.companyId,
    bookId: period.bookId,
    name: period.name,
    startDate: period.startDate,
    endDate: period.endDate,
    status: period.status,
    closedBy: period.closedBy,
    closedAt: period.closedAt,
    closingTxId: period.closingTxId,
    version: period.version,
  };
}

function parseCookies(req: IncomingMessage): Record<string, string> {
  const header = req.headers.cookie;
  if (!header) return {};
  const result: Record<string, string> = {};
  for (const part of header.split(";")) {
    const at = part.indexOf("=");
    if (at <= 0) continue;
    const key = part.slice(0, at).trim();
    const raw = part.slice(at + 1).trim();
    try {
      result[key] = decodeURIComponent(raw);
    } catch {
      result[key] = raw;
    }
  }
  return result;
}

function decodePathParam(raw: string, label = "path parameter"): string {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 500) {
    throw new AccountingError("E_CLI_ARGS", `invalid ${label}`);
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw new AccountingError("E_CLI_ARGS", `invalid ${label} encoding`);
  }
  if (decoded.length === 0 || decoded.length > 300 || /[\u0000-\u001f\u007f]/.test(decoded)) {
    throw new AccountingError("E_CLI_ARGS", `invalid ${label}`);
  }
  return decoded;
}

function appendCookie(res: ServerResponse, name: string, value: string, options: {
  maxAge?: number;
  httpOnly?: boolean;
  secure?: boolean;
} = {}): void {
  const parts = [`${name}=${encodeURIComponent(value)}`, "Path=/", "SameSite=Strict"];
  if (options.maxAge !== undefined) parts.push(`Max-Age=${Math.max(0, Math.floor(options.maxAge))}`);
  if (options.httpOnly) parts.push("HttpOnly");
  if (options.secure) parts.push("Secure");
  const existing = res.getHeader("set-cookie");
  const list = existing === undefined ? [] : Array.isArray(existing) ? existing.map(String) : [String(existing)];
  list.push(parts.join("; "));
  res.setHeader("set-cookie", list);
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  if (res.headersSent) return;
  const payload = JSON.stringify(body, (_key, value) => (typeof value === "bigint" ? value.toString() : value));
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...extraHeaders,
  });
  res.end(payload);
}

function redactHostValue(value: unknown): unknown {
  if (typeof value === "string") return sanitizeWormText(value);
  if (Array.isArray(value)) return value.map(redactHostValue);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (/^(path|keyDir|storeDir|file|dbPath|databasePath)$/i.test(key)) continue;
      out[key] = redactHostValue(child);
    }
    return out;
  }
  return value;
}

function sendError(res: ServerResponse, error: unknown, log?: (message: string) => void): void {
  if (res.headersSent) return;
  if (error instanceof AccountingError) {
    const status = error.httpStatus >= 400 ? error.httpStatus : error.code === "E_CLI_ARGS" || error.code === "E_CLI_AGENT" ? 400 : 500;
    const wormError = error.code.startsWith("E_WORM_");
    sendJson(res, status, {
      ok: false,
      code: error.code,
      error: wormError ? (sanitizeWormText(error.message) ?? error.message) : error.message,
      ...(error.details !== undefined
        ? { details: wormError ? redactHostValue(error.details) : error.details }
        : {}),
    });
    return;
  }
  if (error && typeof error === "object" && "code" in error) {
    const raw = error as { code?: unknown; message?: unknown; details?: unknown; httpStatus?: unknown };
    const code = String(raw.code ?? "");
    if (code === "CONFLICT") {
      sendJson(res, 409, { ok: false, code: "E_CONFLICT", error: String(raw.message ?? "conflict") });
      return;
    }
    if (code.startsWith("E_")) {
      const status = typeof raw.httpStatus === "number" && raw.httpStatus >= 400 ? raw.httpStatus : 400;
      const wormError = code.startsWith("E_WORM_");
      sendJson(res, status, {
        ok: false,
        code,
        error: wormError ? (sanitizeWormText(raw.message ?? code) ?? code) : String(raw.message ?? code),
        ...(raw.details !== undefined
          ? { details: wormError ? redactHostValue(raw.details) : raw.details }
          : {}),
      });
      return;
    }
  }
  // Unexpected internal failures are logged server-side and never leak
  // stack/internal paths or database details to clients.
  log?.(`internal error: ${error instanceof Error ? error.message : String(error)}`);
  sendJson(res, 500, {
    ok: false,
    code: "E_CLI_FAILED",
    error: "internal server error",
  });
}

async function readJsonBody(req: IncomingMessage, limit = MAX_JSON_BYTES): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.from(chunk as Buffer);
    total += buffer.length;
    if (total > limit) {
      throw new AccountingError("E_CLI_ARGS", `request body exceeds ${limit} bytes`);
    }
    chunks.push(buffer);
  }
  if (total === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (error) {
    throw new AccountingError("E_CLI_ARGS", `invalid JSON body: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new AccountingError("E_CLI_ARGS", "request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

async function readRawBody(req: IncomingMessage, limit = MAX_IMPORT_BYTES): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.from(chunk as Buffer);
    total += buffer.length;
    if (total > limit) {
      throw new AccountingError("E_IMPORT_INVALID", `upload exceeds the ${limit} byte limit`);
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function asString(value: unknown, label: string, optional = false): string | undefined {
  if (value === undefined || value === null) {
    if (optional) return undefined;
    throw new AccountingError("E_CLI_ARGS", `${label} is required`);
  }
  if (typeof value !== "string") throw new AccountingError("E_CLI_ARGS", `${label} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length === 0 && !optional) throw new AccountingError("E_CLI_ARGS", `${label} is required`);
  return trimmed;
}

function asOptionalString(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new AccountingError("E_CLI_ARGS", "value must be a string");
  return value;
}

function parsePositiveInt(value: unknown, label: string): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const num = typeof value === "number" ? value : Number(String(value));
  if (!Number.isInteger(num) || num < 0) throw new AccountingError("E_CLI_ARGS", `${label} must be a non-negative integer`);
  return num;
}

function booleanValue(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") return value === "true" || value === "1" || value.toLowerCase() === "yes";
  return false;
}

function gcd(left: bigint, right: bigint): bigint {
  let a = left < 0n ? -left : left;
  let b = right < 0n ? -right : right;
  while (b !== 0n) {
    const next = a % b;
    a = b;
    b = next;
  }
  return a === 0n ? 1n : a;
}

const MAX_DECIMAL_DIGITS = 32;

function assertDigitCap(digits: string, label: string): void {
  const count = digits.startsWith("-") ? digits.length - 1 : digits.length;
  if (count > MAX_DECIMAL_DIGITS) {
    throw new AccountingError("E_CLI_ARGS", `${label} exceeds ${MAX_DECIMAL_DIGITS} digits`);
  }
}

function exactScalar(value: unknown, label: string): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new AccountingError("E_CLI_ARGS", `${label} must be an exact safe integer, decimal string or rational`);
    }
    return BigInt(value);
  }
  if (typeof value === "string") {
    const text = value.trim();
    if (/^-?\d+$/.test(text)) {
      assertDigitCap(text, label);
      return BigInt(text);
    }
  }
  throw new AccountingError("E_CLI_ARGS", `${label} must be an exact integer`);
}

function parseRational(value: unknown, label: string): { num: bigint; denom: bigint } {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const num = exactScalar(record.num, `${label}.num`);
    const denom = exactScalar(record.denom ?? 1, `${label}.denom`);
    return normalizeRationalParts(num, denom, label);
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new AccountingError("E_CLI_ARGS", `${label} must not use floating-point numbers; pass an exact decimal string`);
    }
    return { num: BigInt(value), denom: 1n };
  }
  if (typeof value === "bigint") return { num: value, denom: 1n };
  if (typeof value === "string") {
    const text = value.trim();
    if (text === "") return { num: 0n, denom: 1n };
    if (/^-?\d+$/.test(text)) {
      assertDigitCap(text, label);
      return { num: BigInt(text), denom: 1n };
    }
    if (/^-?\d+\.\d+$/.test(text)) {
      const negative = text.startsWith("-");
      const unsigned = negative ? text.slice(1) : text;
      const [whole, fraction] = unsigned.split(".");
      assertDigitCap(`${whole}${fraction}`, label);
      const num = BigInt(`${whole}${fraction}`);
      const denom = 10n ** BigInt(fraction!.length);
      return normalizeRationalParts(negative ? -num : num, denom, label);
    }
    const slash = /^(-?\d+)\s*\/\s*(-?\d+)$/.exec(text);
    if (slash) {
      assertDigitCap(slash[1]!, `${label}.num`);
      assertDigitCap(slash[2]!, `${label}.denom`);
      return normalizeRationalParts(BigInt(slash[1]!), BigInt(slash[2]!), label);
    }
  }
  throw new AccountingError("E_CLI_ARGS", `${label} is not a valid exact rational amount`);
}

function normalizeRationalParts(num: bigint, denom: bigint, label: string): { num: bigint; denom: bigint } {
  if (denom === 0n) throw new AccountingError("E_CLI_ARGS", `${label} denominator must be non-zero`);
  let n = num;
  let d = denom;
  if (d < 0n) {
    n = -n;
    d = -d;
  }
  if (n === 0n) return { num: 0n, denom: 1n };
  const divisor = gcd(n, d);
  return { num: n / divisor, denom: d / divisor };
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1" || normalized === "[::1]";
}

function formatUrlHost(host: string): string {
  if (host === "0.0.0.0") return "127.0.0.1";
  if (host === "::") return "[::1]";
  if (host.includes(":") && !host.startsWith("[")) return `[${host}]`;
  return host;
}

function safeEqualText(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function requestProto(req: IncomingMessage, trustProxy: boolean): string {
  if (!trustProxy) return "http";
  const protoHeader = req.headers["x-forwarded-proto"];
  const raw = Array.isArray(protoHeader) ? protoHeader[0] : protoHeader;
  const first = raw?.split(",")[0]?.trim().toLowerCase();
  return first === "https" ? "https" : "http";
}

/**
 * Safely decode and normalize a raw request-target pathname. Rejects malformed
 * percent-encoding, NUL/backslash bytes, traversal segments and non-absolute
 * targets so alternate spellings (`//`, `/./`, `/index.html`) cannot bypass
 * the index shell security headers.
 */
function normalizedRequestPath(rawUrl: string): string | null {
  let pathPart = rawUrl || "/";
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(pathPart)) {
    try {
      pathPart = new URL(pathPart).pathname;
    } catch {
      return null;
    }
  }
  const queryAt = pathPart.search(/[?#]/);
  if (queryAt >= 0) pathPart = pathPart.slice(0, queryAt);
  if (!pathPart.startsWith("/")) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathPart);
  } catch {
    return null;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return null;
  if (decoded.split("/").includes("..")) return null;
  const normalized = posix.normalize(decoded);
  return normalized.startsWith("/") ? normalized : null;
}

const badPathRequests = new WeakSet<IncomingMessage>();

function sameOrigin(req: IncomingMessage, trustProxy: boolean): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  const proto = requestProto(req, trustProxy);
  const host = req.headers.host;
  if (!host) return false;
  return origin === `${proto}://${host}`;
}

function validateHostHeader(
  req: IncomingMessage,
  loopbackBind: boolean,
): { ok: true } | { ok: false; status: number; error: string } {
  const rawHeader = req.headers.host;
  if (!rawHeader) return { ok: false, status: 400, error: "missing Host header" };
  const value = String(rawHeader).trim().toLowerCase();
  const parsed = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?$/.exec(value);
  if (!parsed) return { ok: false, status: 400, error: "malformed Host header" };
  if (!loopbackBind) return { ok: true };
  const hostname = parsed[1]!;
  const port = parsed[2];
  const allowed = hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]";
  if (!allowed) {
    return { ok: false, status: 403, error: "Host header is not allowed for a loopback bind" };
  }
  const expectedPort = String(req.socket.localPort ?? "");
  if (!port || port !== expectedPort) {
    return { ok: false, status: 403, error: "Host header port is not allowed" };
  }
  return { ok: true };
}

function rateLimitKeysForLogin(req: IncomingMessage, email: string): string[] {
  const ip = req.socket.remoteAddress ?? "unknown";
  return [`ip:${ip}`, `account:${email.trim().toLowerCase()}`];
}

function rateLimitThreshold(key: string): number {
  return key.startsWith("ip:") ? 20 : 5;
}

function checkRateLimit(state: ServerState, keys: string[]): void {
  const now = Date.now();
  for (const key of keys) {
    const entry = state.rateLimits.get(key);
    if (entry && entry.resetAt > now && entry.count >= rateLimitThreshold(key)) {
      throw new AccountingError(
        "E_RATE_LIMITED",
        "too many failed login attempts; try again later",
        { retryAfterMs: entry.resetAt - now },
      );
    }
  }
}

function recordRateLimitFailure(state: ServerState, keys: string[]): void {
  const now = Date.now();
  const windowMs = 15 * 60 * 1000;
  for (const key of keys) {
    const existing = state.rateLimits.get(key);
    if (!existing || existing.resetAt <= now) {
      state.rateLimits.set(key, { count: 1, resetAt: now + windowMs });
    } else {
      existing.count += 1;
    }
  }
}

function clearRateLimit(state: ServerState, keys: string[]): void {
  for (const key of keys) state.rateLimits.delete(key);
}

function secureCookieForRequest(state: ServerState, req: IncomingMessage): boolean {
  return state.secureCookies || (state.trustProxy && requestProto(req, true) === "https");
}

function issueCsrfToken(res: ServerResponse, req: IncomingMessage, state: ServerState): string {
  const token = randomBytes(24).toString("hex");
  appendCookie(res, CSRF_COOKIE, token, {
    maxAge: SESSION_MAX_AGE_MS / 1000,
    secure: secureCookieForRequest(state, req),
  });
  return token;
}

function contextUser(authActive: boolean, session: WebSession | null): {
  id: string;
  email: string;
  displayName: string;
  roles: string[];
  mfaVerified: boolean;
  mfaAuthenticated: boolean;
  mfaMethod: string | null;
} | null {
  if (!authActive) {
    return {
      id: "local",
      email: "local@localhost",
      displayName: "Local User",
      roles: ["company_owner", "controller", "bookkeeper"],
      mfaVerified: true,
      mfaAuthenticated: false,
      mfaMethod: null,
    };
  }
  if (!session) return null;
  const metadata = session.identity.metadata ?? {};
  return {
    id: session.identity.id,
    email: typeof metadata.email === "string" ? metadata.email : "",
    displayName: typeof metadata.displayName === "string" ? metadata.displayName : "",
    roles: session.identity.roles ?? [],
    mfaVerified: session.mfaVerified !== false,
    mfaAuthenticated: session.mfaAuthenticated === true,
    mfaMethod: session.mfaMethod ?? null,
  };
}

async function refreshCompanies(state: ServerState): Promise<CompanySummary[]> {
  state.companies = await discoverCompanies(state.driver);
  return state.companies;
}

async function recordAuditEvent(
  state: ServerState,
  ctx: RequestContext,
  companyId: string,
  eventType: string,
  objType: string,
  objId: string | null,
  summary: Record<string, unknown>,
): Promise<void> {
  if (!(await tableExists(state.driver, "audit_events"))) return;
  const now = new Date().toISOString();
  try {
    await state.driver.withTransaction(async (tx) => {
      const p = (index: number) => placeholderFor(tx as never, index);
      const prevRows = await tx.query(
        `SELECT audit_hash FROM audit_events WHERE company_id = ${p(1)} ORDER BY created_at DESC, id DESC LIMIT 1`,
        [companyId],
      );
      const prev = prevRows[0]?.audit_hash ? String(prevRows[0].audit_hash) : "";
      const id = randomBytes(16).toString("hex");
      const hash = createHash("sha256")
        .update(`${prev}|${companyId}|${eventType}|${objType}|${objId ?? ""}|${JSON.stringify(summary)}|${now}`, "utf8")
        .digest("hex");
      const values = [
        id,
        companyId,
        ctx.session?.identity.id ?? null,
        ctx.session ? (ctx.scope?.roles?.[0] ?? null) : "local",
        eventType,
        objType,
        objId,
        JSON.stringify(summary),
        prev || null,
        hash,
        now,
      ];
      const marks = values.map((_, index) => p(index + 1)).join(", ");
      await tx.execute(
        `INSERT INTO audit_events (id, company_id, actor_user_id, actor_role, event_type, obj_type, obj_id, summary_json, prev_audit_hash, audit_hash, created_at) VALUES (${marks})`,
        values as never[],
      );
    });
  } catch (error) {
    state.log(`audit event failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function reportQueryBool(url: URL, ...names: string[]): boolean | undefined {
  for (const name of names) {
    const raw = url.searchParams.get(name);
    if (raw === null || raw === "") continue;
    const normalized = raw.toLowerCase();
    if (["1", "true", "yes", "on"].includes(normalized)) return true;
    if (["0", "false", "no", "off"].includes(normalized)) return false;
    throw new AccountingError("E_CLI_ARGS", `${name} must be true or false`);
  }
  return undefined;
}

function reportQueryString(url: URL, ...names: string[]): string | undefined {
  for (const name of names) {
    const raw = url.searchParams.get(name);
    if (raw !== null && raw !== "") return raw;
  }
  return undefined;
}

function parseReportOptionsFromUrl(url: URL): Record<string, unknown> {
  const options: Record<string, unknown> = {};
  const currency = reportQueryString(url, "currency", "commodity");
  if (currency) options.currency = currency;
  const asOf = reportQueryString(url, "asOf", "as-of");
  if (asOf) options.asOf = asOf;
  const fromDate = reportQueryString(url, "fromDate", "from");
  if (fromDate) options.fromDate = fromDate;
  const toDate = reportQueryString(url, "toDate", "to");
  if (toDate) options.toDate = toDate;
  const period = reportQueryString(url, "period");
  if (period) options.period = period;
  const basis = reportQueryString(url, "basis");
  if (basis) options.basis = basis;
  const comparative = reportQueryBool(url, "comparative");
  if (comparative !== undefined) options.comparative = comparative;
  const comparativeAsOf = reportQueryString(url, "comparativeAsOf", "comparative-as-of");
  if (comparativeAsOf) options.comparativeAsOf = comparativeAsOf;
  const comparativeFrom = reportQueryString(url, "comparativeFromDate", "comparative-from");
  if (comparativeFrom) options.comparativeFromDate = comparativeFrom;
  const comparativeTo = reportQueryString(url, "comparativeToDate", "comparative-to");
  if (comparativeTo) options.comparativeToDate = comparativeTo;
  const fiscalYearStart = reportQueryString(url, "fiscalYearStart", "fiscal-year-start");
  if (fiscalYearStart) options.fiscalYearStart = fiscalYearStart;
  const includeZero = reportQueryBool(url, "includeZero", "include-zero");
  if (includeZero !== undefined) options.includeZero = includeZero;
  const includePending = reportQueryBool(url, "includePending", "include-pending");
  if (includePending !== undefined) options.includePending = includePending;
  const account = reportQueryString(url, "account");
  if (account) options.account = account;
  const accountsRaw = reportQueryString(url, "accounts");
  if (accountsRaw) {
    if (accountsRaw.length > 100 * 201) {
      throw new AccountingError("E_CLI_ARGS", "accounts query parameter exceeds the allowed size");
    }
    const accounts = accountsRaw.split(",").map((item) => item.trim()).filter(Boolean);
    if (accounts.length > 100) {
      throw new AccountingError("E_CLI_ARGS", "accounts query parameter accepts at most 100 entries");
    }
    if (accounts.some((item) => item.length > 200 || /[\u0000-\u001f\u007f]/.test(item))) {
      throw new AccountingError("E_CLI_ARGS", "accounts query parameter contains an invalid account reference");
    }
    if (accounts.length === 1) options.account = accounts[0];
    else if (accounts.length > 1) options.accounts = accounts;
  }
  const statusesRaw = reportQueryString(url, "statuses", "status");
  if (statusesRaw) {
    options.statuses = statusesRaw.split(",").map((item) => item.trim()).filter(Boolean);
  }
  const generatedAt = reportQueryString(url, "generatedAt", "generated-at");
  if (generatedAt) options.generatedAt = generatedAt;
  const title = reportQueryString(url, "title");
  if (title) options.title = title;
  const budgetId = reportQueryString(url, "budgetId", "budget-id");
  if (budgetId) options.budgetId = budgetId;
  const year = reportQueryString(url, "year");
  if (year) {
    if (!/^\d{4}$/.test(year.trim())) throw new AccountingError("E_CLI_ARGS", "year must be a four-digit year");
    options.year = Number(year.trim());
  }
  return options;
}

async function tableExists(driver: StoreDriver, table: string): Promise<boolean> {
  try {
    await driver.query(`SELECT 1 AS ok FROM ${table} LIMIT 0`);
    return true;
  } catch {
    return false;
  }
}

async function authenticate(req: IncomingMessage, state: ServerState): Promise<WebSession | null> {
  if (!state.authActive || !state.auth) return null;
  const cookies = parseCookies(req);
  const token = cookies[SESSION_COOKIE];
  if (!token) return null;
  const session = await state.auth.getSession(token);
  if (!session) return null;
  return {
    token,
    identity: session.identity,
    expiresAt: session.expiresAt,
    ...(session.mfaVerified !== undefined ? { mfaVerified: session.mfaVerified } : {}),
    ...(session.mfaAuthenticated !== undefined ? { mfaAuthenticated: session.mfaAuthenticated === true } : {}),
    ...(session.mfaMethod ? { mfaMethod: session.mfaMethod } : {}),
    ...(typeof session.mfaVerifiedAt === "number" ? { mfaVerifiedAt: session.mfaVerifiedAt } : {}),
  };
}

function roleOptions(authActive: boolean, roles: string[]): { actorRoles?: string[] } {
  return authActive ? { actorRoles: roles } : {};
}

async function requireAuthorized(
  state: ServerState,
  ctx: RequestContext,
  action: string,
  companyId: string,
  extra: { creatorId?: string | null; resource?: string } = {},
): Promise<void> {
  if (!state.authActive) return;
  if (!state.auth || !ctx.session) {
    throw new AccountingError("E_AUTH_UNAUTHENTICATED", "login is required");
  }
  if (ctx.session.mfaVerified === false) {
    throw new AccountingError("E_MFA_REQUIRED", "MFA verification is required before this action");
  }
  if (!state.auth.isMfaEnabled(ctx.session.identity.id)) {
    const requirement = await state.auth.mfaRequirement(ctx.session.identity.id, companyId);
    if (requirement.required) {
      throw new AccountingError(
        "E_MFA_REQUIRED",
        requirement.reason ?? "MFA enrollment is required by company policy",
      );
    }
  }
  await state.auth.authorize(ctx.session.identity, action, {
    companyId,
    ...(extra.creatorId ? { creatorId: extra.creatorId } : {}),
    ...(extra.resource ? { resource: extra.resource } : {}),
  });
}

function requireGlobalWormAdmin(
  state: ServerState,
  scope: { roles: string[] },
  action: string,
): void {
  if (!state.authActive) return;
  const multiCompany = Boolean(state.modules["multi-company"]) || state.companies.length > 1;
  if (!multiCompany) return;
  if (!scope.roles.includes("system_admin")) {
    throw new AccountingError(
      "E_AUTH_DENIED",
      `${action} requires system_admin in an auth-active multi-company instance`,
    );
  }
}

function isMultiCompanyState(state: ServerState): boolean {
  return Boolean(state.modules["multi-company"]) || state.companies.length > 1;
}

const ROSTER_ROLE_VALUES = new Set<string>([
  "system_admin",
  "company_owner",
  "controller",
  "bookkeeper",
  "ap_ar_clerk",
  "auditor",
  "agent_scoped",
  "payroll_clerk",
  "payroll_approver",
]);

function buildFlagsPayload(): Required<OptionalBuildFlags> {
  return {
    inventory: BUILD_FLAGS.inventory === true,
    payroll: BUILD_FLAGS.payroll === true,
    projects: BUILD_FLAGS.projects === true,
    enterpriseDemo: BUILD_FLAGS.enterpriseDemo === true,
  };
}

function emptyCompanyModules(): CompanyOptionalModules {
  return { ...DEFAULT_COMPANY_OPTIONAL_MODULES };
}

function wireCompanyModules(modules: CompanyOptionalModules): Record<string, unknown> {
  return {
    inventory: modules.inventory,
    payroll: modules.payroll,
    projects: modules.projects,
    selfEmployedTax: modules.selfEmployedTax,
    verticals: { ...(modules.verticals ?? {}) },
  };
}

async function effectiveCompanyModules(
  state: ServerState,
  companyId: string | null | undefined,
): Promise<CompanyOptionalModules> {
  if (!companyId) return emptyCompanyModules();
  const stored = await readStoredCompanyModules(state.driver, companyId);
  return resolveEffectiveModules({
    buildFlags: {
      ...BUILD_FLAGS,
      verticals: state.verticalRegistry.manifests.map((manifest) => manifest.id),
    },
    companyModules: stored,
    installedModules: state.modules,
    registeredVerticalIds: state.verticalRegistry.manifests.map((manifest) => manifest.id),
  });
}

function parseRosterRoles(
  body: Record<string, unknown>,
  auth?: AccountingAuth | null,
): string[] {
  let raw: unknown[];
  if (body.roles !== undefined) {
    if (!Array.isArray(body.roles)) {
      throw new AccountingError("E_CLI_ARGS", "roles must be an array of role names", { field: "roles" });
    }
    raw = body.roles;
  } else if (body.role !== undefined) {
    raw = [asString(body.role, "role")!];
  } else {
    throw new AccountingError("E_CLI_ARGS", "role or roles is required");
  }
  const roles: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      throw new AccountingError("E_CLI_ARGS", "each role must be a string", { field: "roles" });
    }
    const role = item.trim();
    const known = ROSTER_ROLE_VALUES.has(role) || (auth ? auth.roleAudience(role) !== undefined : false);
    if (!known) {
      throw new AccountingError("E_CLI_ARGS", `unknown role "${role}"`, { field: "roles" });
    }
    if (!roles.includes(role)) roles.push(role);
  }
  if (roles.length === 0) {
    throw new AccountingError("E_CLI_ARGS", "at least one role is required", { field: "roles" });
  }
  return roles;
}

async function isDemoCompanyId(state: ServerState, companyId: string | undefined): Promise<boolean> {
  if (!companyId) return false;
  try {
    const rows = await state.driver.query(
      `SELECT is_demo FROM companies WHERE id = ${placeholderFor(state.driver, 1)} LIMIT 1`,
      [companyId],
    );
    return rows[0] ? readBool(rows[0].is_demo) : false;
  } catch {
    return false;
  }
}

async function sessionGlobalSystemAdmin(state: ServerState, ctx: RequestContext): Promise<boolean> {
  if (!state.authActive) return true;
  if (!state.auth || !ctx.session) return false;
  const user = await state.auth.getUser(ctx.session.identity.id);
  if (!user || user.status !== "active") return false;
  if (user.isSystemAdmin) return true;
  const memberships = await state.auth.membershipsForUser(user.id);
  for (const membership of memberships) {
    if (!membership.roles.includes("system_admin")) continue;
    // Never derive global administration from a demo company membership or
    // from the caller-selected X-Company-Id scope.
    if (await isDemoCompanyId(state, membership.companyId)) continue;
    return true;
  }
  return false;
}

async function requireSystemAdmin(state: ServerState, ctx: RequestContext, action: string): Promise<void> {
  if (!state.authActive) return;
  if (!state.auth || !ctx.session) {
    throw new AccountingError("E_AUTH_UNAUTHENTICATED", "login is required");
  }
  if (ctx.session.mfaVerified === false) {
    throw new AccountingError("E_MFA_REQUIRED", "MFA verification is required before this action");
  }
  const user = await state.auth.getUser(ctx.session.identity.id);
  if (!user || user.status !== "active") {
    throw new AccountingError("E_AUTH_UNAUTHENTICATED", "invalid or expired session");
  }
  if (!state.auth.isMfaEnabled(user.id)) {
    const requirement = await state.auth.mfaRequirement(user.id);
    if (requirement.required) {
      throw new AccountingError("E_MFA_REQUIRED", requirement.reason ?? "MFA enrollment is required by company policy");
    }
  }
  if (!(await sessionGlobalSystemAdmin(state, ctx))) {
    throw new AccountingError("E_AUTH_DENIED", `${action} requires system_admin`);
  }
}

async function nonDemoAuditCompany(state: ServerState, preferred: string): Promise<string> {
  if (preferred && preferred !== "example-company" && !(await isDemoCompanyId(state, preferred))) return preferred;
  const companies = state.companies.length > 0 ? state.companies : await discoverCompanies(state.driver, state.store);
  return companies.find((entry) => !entry.isDemo && entry.id !== "example-company")?.id ?? companies.find((entry) => !entry.isDemo)?.id ?? "default";
}

async function resolveScope(state: ServerState, ctx: RequestContext): Promise<{ companyId: string; bookId: string; roles: string[] }> {
  if (ctx.scope) return ctx.scope;
  const allowsQueryScope =
    ctx.url.pathname === "/api/reports" ||
    ctx.url.pathname.startsWith("/api/reports/") ||
    /^\/api\/(?:invoices|bills)\/[^/]+\/document$/.test(ctx.url.pathname);
  const queryCompany = allowsQueryScope ? ctx.url.searchParams.get("companyId")?.trim() || undefined : undefined;
  const queryBook = allowsQueryScope ? ctx.url.searchParams.get("bookId")?.trim() || undefined : undefined;
  const headerCompany = (ctx.req.headers["x-company-id"] as string | undefined)?.trim();
  const headerBook = (ctx.req.headers["x-book-id"] as string | undefined)?.trim();
  if (headerCompany && queryCompany && headerCompany !== queryCompany) {
    throw new AccountingError("E_CLI_ARGS", "companyId query parameter conflicts with x-company-id header");
  }
  if (headerBook && queryBook && headerBook !== queryBook) {
    throw new AccountingError("E_CLI_ARGS", "bookId query parameter conflicts with x-book-id header");
  }
  const requestedCompany = headerCompany || queryCompany;
  const requestedBook = headerBook || queryBook;
  for (const [label, value] of [
    ["companyId", requestedCompany],
    ["bookId", requestedBook],
  ] as const) {
    if (value && (value.length > 200 || /[\u0000-\u001f\u007f]/.test(value))) {
      throw new AccountingError("E_CLI_ARGS", `${label} contains an invalid scope identifier`);
    }
  }
  const companies = await discoverCompanies(state.driver, state.store);
  let companyId: string | undefined;
  let resolvedRoles: string[] = [];
  if (state.authActive && state.auth && ctx.session) {
    const userId = ctx.session.identity.id;
    const [memberships, user] = await Promise.all([
      state.auth.membershipsForUser(userId),
      state.auth.getUser(userId),
    ]);
    const isAdmin = Boolean(user?.isSystemAdmin);
    const membershipMap = new Map(memberships.map((entry) => [entry.companyId, entry.roles]));
    const available: Array<{ companyId: string; roles: string[] }> = [];
    for (const company of companies) {
      const roles = membershipMap.get(company.id) ?? [];
      if (roles.length > 0 || isAdmin) {
        const effective = [...roles];
        if (isAdmin && !effective.includes("system_admin")) effective.push("system_admin");
        available.push({ companyId: company.id, roles: effective });
      }
    }
    if (requestedCompany) {
      const match = available.find((entry) => entry.companyId === requestedCompany);
      if (!match) throw new AccountingError("E_COMPANY_NOT_FOUND", `company "${requestedCompany}" is not available to this user`);
      companyId = match.companyId;
      resolvedRoles = match.roles;
    } else {
      companyId = available[0]?.companyId;
      resolvedRoles = available[0]?.roles ?? [];
    }
    if (!companyId) {
      throw new AccountingError("E_COMPANY_NOT_FOUND", "no company membership is available to this user");
    }
  } else {
    companyId = requestedCompany || companies[0]?.id || "default";
    if (!companies.some((entry) => entry.id === companyId)) {
      throw new AccountingError("E_COMPANY_NOT_FOUND", `company "${companyId}" does not exist`);
    }
  }
  let bookId: string;
  if (requestedBook) {
    const book = await state.store.getBook(requestedBook, companyId);
    if (!book) throw new AccountingError("E_COMPANY_NOT_FOUND", `book "${requestedBook}" does not exist in company "${companyId}"`);
    bookId = book.id;
  } else {
    const book = await state.store.getBook(undefined, companyId);
    if (!book) throw new AccountingError("E_COMPANY_NOT_FOUND", `no active book found for company "${companyId}"`);
    bookId = book.id;
  }
  const scope = { companyId, bookId, roles: resolvedRoles };
  ctx.scope = scope;
  return scope;
}

function invalidateWsClients(
  state: ServerState,
  predicate: (client: WsClient) => boolean,
  reason = "session revoked",
): void {
  for (const client of [...state.wsClients]) {
    if (!predicate(client)) continue;
    state.wsClients.delete(client);
    try {
      client.send({ ok: false, type: "session-revoked", code: "E_AUTH_UNAUTHENTICATED", error: reason });
    } catch {
      // socket already closed
    }
  }
}

async function broadcast(state: ServerState, payload: {
  entityType: string;
  type: string;
  entity?: Record<string, unknown>;
  companyId: string;
  bookId?: string;
}): Promise<void> {
  if (!payload.companyId) return;
  const message = {
    entityType: payload.entityType,
    type: payload.type,
    ...(payload.entity ? { entity: payload.entity } : {}),
    ...(payload.bookId ? { bookId: payload.bookId } : {}),
    companyId: payload.companyId,
  };
  for (const client of [...state.wsClients]) {
    if (!client.companyId) {
      // Fail closed: a connection that never established a company scope must
      // never receive unscoped broadcasts.
      state.wsClients.delete(client);
      continue;
    }
    if (client.companyId !== payload.companyId) continue;
    if (payload.bookId && client.bookId && client.bookId !== payload.bookId) continue;
    if (state.authActive && state.auth) {
      if (!client.token) {
        state.wsClients.delete(client);
        continue;
      }
      const session = await state.auth.getSession(client.token);
      if (!session || session.mfaVerified === false) {
        invalidateWsClients(state, (entry) => entry === client, "session expired or revoked");
        continue;
      }
      const [roles, user] = await Promise.all([
        state.auth.rolesFor(session.identity.id, client.companyId),
        state.auth.getUser(session.identity.id),
      ]);
      if (roles.length === 0 && !user?.isSystemAdmin) {
        invalidateWsClients(state, (entry) => entry === client, "company membership revoked");
        continue;
      }
      if (payload.entityType === "period") {
        const allowed = await state.auth.can(session.identity, "period:read", {
          companyId: client.companyId,
        });
        if (!allowed) continue;
      }
      if (payload.entityType === "worm") {
        const allowed = await state.auth.can(session.identity, "worm:verify", {
          companyId: client.companyId,
        });
        if (!allowed) continue;
      }
      if (payload.entityType === "ai") {
        const allowed = await state.auth.can(session.identity, "ai:read", {
          companyId: client.companyId,
        });
        if (!allowed) continue;
      }
      if (payload.entityType === "subledger") {
        const allowed = await state.auth.can(session.identity, "report:read", {
          companyId: client.companyId,
        });
        if (!allowed) continue;
      }
    }
    try {
      client.send(message);
    } catch {
      // socket closed; close handler cleans up
    }
  }
}

async function parseUiSplits(
  state: ServerState,
  bookId: string,
  companyId: string,
  input: unknown,
): Promise<SplitRecordInput[]> {
  if (!Array.isArray(input)) throw new AccountingError("E_CLI_ARGS", "splits/lines must be an array");
  if (input.length > 256) throw new AccountingError("E_CLI_ARGS", "splits/lines exceeds the 256-line limit");
  const splits: SplitRecordInput[] = [];
  for (let index = 0; index < input.length; index += 1) {
    const raw = input[index];
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new AccountingError("E_CLI_ARGS", `splits[${index}] must be an object`);
    }
    const line = raw as Record<string, unknown>;
    const accountRef = asString(line.accountId ?? line.accountCode ?? line.account, `splits[${index}].account`);
    const account = await state.store.resolveAccount(bookId, accountRef!, companyId);
    if (!account) {
      throw new AccountingError("E_ACCOUNT_NOT_FOUND", `account "${accountRef}" does not exist in the active book`);
    }
    const debitRaw = line.debit;
    const creditRaw = line.credit;
    const debit = debitRaw === undefined || debitRaw === null || debitRaw === "" ? { num: 0n, denom: 1n } : parseRational(debitRaw, `splits[${index}].debit`);
    const credit = creditRaw === undefined || creditRaw === null || creditRaw === "" ? { num: 0n, denom: 1n } : parseRational(creditRaw, `splits[${index}].credit`);
    if (debit.num < 0n || credit.num < 0n) {
      throw new AccountingError("E_CLI_ARGS", `splits[${index}] debit/credit must be non-negative`);
    }
    if (debit.num !== 0n && credit.num !== 0n) {
      throw new AccountingError("E_CLI_ARGS", `splits[${index}] cannot set both debit and credit`);
    }
    const value = credit.num !== 0n ? { num: -credit.num, denom: credit.denom } : debit;
    if (value.num === 0n) continue;
    const memo = asOptionalString(line.memo);
    splits.push({
      accountId: account.id,
      valueNum: value.num,
      valueDenom: value.denom,
      quantityNum: value.num,
      quantityDenom: value.denom,
      ...(memo !== undefined ? { memo } : {}),
      lineOrder: index,
    });
  }
  if (splits.length < 2) throw new AccountingError("E_UNBALANCED_TX", "transaction requires at least two non-zero splits");
  return splits;
}

function parseStatusList(value: unknown): string[] | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (Array.isArray(value)) return value.map(String).map((item) => item.trim()).filter(Boolean);
  return String(value).split(",").map((item) => item.trim()).filter(Boolean);
}

async function sessionPayload(
  state: ServerState,
  ctx: RequestContext,
): Promise<Record<string, unknown>> {
  const user = contextUser(state.authActive, ctx.session);
  if (state.authActive && !user) {
    return {
      authActive: true,
      authenticated: false,
      registrationOpen: await registrationOpen(state),
      csrfToken: ctx.csrfToken,
      modules: state.modules,
      buildFlags: buildFlagsPayload(),
      companyModules: wireCompanyModules(emptyCompanyModules()),
      portalOnly: false,
      verticals: state.verticalRegistry.manifests.map((manifest) => ({
        id: manifest.id,
        displayName: manifest.displayName,
        packageName: manifest.packageName,
        version: manifest.version,
        license: manifest.license,
        sourceUrl: manifest.sourceUrl,
        enabled: false,
      })),
      verticalScopes: {},
      licenses: licensePayload(state.verticalRegistry),
      version: "0.1.0-rc.6",
    };
  }
  if (state.authActive && ctx.session?.mfaVerified === false) {
    const enrollmentRequired =
      state.auth && !state.auth.isMfaEnabled(ctx.session.identity.id);
    return {
      authActive: true,
      authenticated: false,
      mfaRequired: true,
      ...(enrollmentRequired ? { mfaEnrollmentRequired: true } : {}),
      registrationOpen: false,
      user: user ? { email: user.email, displayName: user.displayName } : null,
      csrfToken: ctx.csrfToken,
      modules: state.modules,
      buildFlags: buildFlagsPayload(),
      companyModules: wireCompanyModules(emptyCompanyModules()),
      portalOnly: false,
      verticals: state.verticalRegistry.manifests.map((manifest) => ({
        id: manifest.id,
        displayName: manifest.displayName,
        packageName: manifest.packageName,
        version: manifest.version,
        license: manifest.license,
        sourceUrl: manifest.sourceUrl,
        enabled: false,
      })),
      verticalScopes: {},
      licenses: licensePayload(state.verticalRegistry),
      version: "0.1.0-rc.6",
    };
  }
  const companies = await discoverCompanies(state.driver, state.store);
  const available: Array<CompanySummary & { roles: string[] }> = [];
  if (state.authActive && state.auth && ctx.session) {
    const [memberships, account] = await Promise.all([
      state.auth.membershipsForUser(ctx.session.identity.id),
      state.auth.getUser(ctx.session.identity.id),
    ]);
    const membershipMap = new Map(memberships.map((entry) => [entry.companyId, entry.roles]));
    const isAdmin = Boolean(account?.isSystemAdmin);
    for (const company of companies) {
      const roles = [...(membershipMap.get(company.id) ?? [])];
      if (isAdmin && !roles.includes("system_admin")) roles.push("system_admin");
      if (roles.length > 0) available.push({ ...company, roles });
    }
  } else {
    for (const company of companies) available.push({ ...company, roles: ["company_owner", "controller", "bookkeeper"] });
  }
  const requestedCompany = (ctx.req.headers["x-company-id"] as string | undefined)?.trim();
  const activeCompany = available.find((entry) => entry.id === requestedCompany) ?? available[0];
  let activeCompanyId = activeCompany?.id ?? null;
  let activeBookId: string | null = null;
  let activeCompanyName = activeCompany?.name ?? null;
  let baseCurrency = activeCompany?.baseCurrency ?? null;
  let baseCurrencyId: string | null = null;
  if (activeCompanyId) {
    const book = await state.store.getBook(undefined, activeCompanyId);
    if (book) {
      activeBookId = book.id;
      activeCompanyName = activeCompany?.name ?? book.name;
      try {
        const commodity = await state.store.getDefaultCommodity(activeCompanyId);
        baseCurrency = commodity.mnemonic;
        baseCurrencyId = commodity.id;
      } catch {
        // ignore missing commodity
      }
    }
  }
  const companyModules = activeCompanyId
    ? await effectiveCompanyModules(state, activeCompanyId)
    : emptyCompanyModules();
  const activeRoles = activeCompany?.roles ?? [];
  const portalOnly = Boolean(
    state.authActive && state.auth && activeRoles.length > 0 && state.auth.isPortalOnly(activeRoles),
  );
  let verticalScopes: Record<string, Record<string, string[]>> = {};
  if (state.authActive && state.auth && ctx.session && activeCompanyId) {
    try {
      const scopeRows = await state.driver.query(
        `SELECT urs.vertical_id, urs.scope_key, urs.scope_value ` +
          `FROM user_role_scopes urs JOIN company_memberships cm ON cm.id = urs.membership_id ` +
          `WHERE urs.company_id = ${placeholderFor(state.driver, 1)} AND urs.user_id = ${placeholderFor(state.driver, 2)} ` +
          `AND cm.company_id = ${placeholderFor(state.driver, 3)} AND cm.user_id = ${placeholderFor(state.driver, 4)} ` +
          `AND cm.revoked_at IS NULL ORDER BY urs.vertical_id, urs.scope_key, urs.scope_value, urs.membership_id`,
        [activeCompanyId, ctx.session.identity.id, activeCompanyId, ctx.session.identity.id],
      );
      for (const row of scopeRows) {
        const verticalId = String(row.vertical_id);
        const map = verticalScopes[verticalId] ?? {};
        const key = String(row.scope_key);
        const values = map[key] ?? [];
        const value = String(row.scope_value);
        if (!values.includes(value)) values.push(value);
        map[key] = values;
        verticalScopes[verticalId] = map;
      }
    } catch {
      verticalScopes = {};
    }
  }
  const verticalsPayload = state.verticalRegistry.manifests.map((manifest) => ({
    id: manifest.id,
    displayName: manifest.displayName,
    packageName: manifest.packageName,
    version: manifest.version,
    license: manifest.license,
    sourceUrl: manifest.sourceUrl,
    enabled: companyModules.verticals[manifest.id] === true,
    roles: manifest.rbac.roles.map((role) => ({ id: role.id, audience: role.audience })),
    actions: [...manifest.rbac.actions],
    ...(manifest.demoContributor
      ? {
          demoContributor: {
            id: manifest.demoContributor.id,
            reservedCompanyIds: [...manifest.demoContributor.reservedCompanyIds],
          },
        }
      : {}),
  }));
  const publicCompanies = portalOnly
    ? available.map((company) => ({
        id: company.id,
        slug: company.slug ?? company.id,
        legalName: company.name,
        isDemo: company.isDemo,
      }))
    : available;
  return {
    authActive: state.authActive,
    authenticated: true,
    registrationOpen: false,
    csrfToken: ctx.csrfToken,
    user,
    companies: publicCompanies,
    activeCompanyId,
    activeCompanyName,
    activeBookId,
    baseCurrency,
    baseCurrencyId,
    modules: state.modules,
    buildFlags: buildFlagsPayload(),
    companyModules: wireCompanyModules(companyModules),
    portalOnly,
    verticals: verticalsPayload,
    verticalScopes,
    licenses: licensePayload(state.verticalRegistry),
    version: "0.1.0-rc.6",
  };
}

async function registrationOpen(state: ServerState): Promise<boolean> {
  if (!state.authActive) return false;
  try {
    const rows = await state.driver.query("SELECT COUNT(*) AS count FROM users");
    const count = Number(rows[0]?.count ?? 0);
    return count === 0;
  } catch {
    return false;
  }
}

function sendInvoiceArtifact(
  res: ServerResponse,
  artifact: {
    format: string;
    content: string;
    json: string;
    payload: { number: string; generatedAt: string };
    contentSha256: string;
    htmlSha256: string;
    sheetCount: number;
    guards: string[];
  },
  download: boolean,
): void {
  const format = artifact.format;
  if (download || format !== "json") {
    const contentType = format === "html" ? "text/html; charset=utf-8" : "application/json; charset=utf-8";
    const stamp = artifact.payload.generatedAt.slice(0, 10).replace(/[^0-9A-Za-z-]/g, "-");
    const safeNumber = artifact.payload.number.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
    res.writeHead(200, {
      "content-type": contentType,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "content-disposition": `${download ? "attachment" : "inline"}; filename="invoice-${safeNumber || "document"}-${stamp}.${format}"`,
      "x-sure-report-type": "invoice",
      "x-sure-report-sha256": artifact.contentSha256,
      "x-sure-report-sheets": String(artifact.sheetCount),
      "x-sure-report-guards": String(artifact.guards.length),
      ...(format === "html"
        ? {
            "content-security-policy":
              "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox",
            "x-frame-options": "DENY",
            "referrer-policy": "no-referrer",
            "cross-origin-opener-policy": "same-origin",
          }
        : {}),
    });
    res.end(artifact.content);
    return;
  }
  const parsed = JSON.parse(artifact.json) as Record<string, unknown>;
  sendJson(res, 200, {
    ok: true,
    data: {
      ...parsed,
      htmlSha256: artifact.htmlSha256,
      sheetCount: artifact.sheetCount,
    },
  });
}

async function requireMfaStepUp(state: ServerState, ctx: RequestContext): Promise<void> {
  if (!state.authActive) return;
  if (!state.auth || !ctx.session) {
    throw new AccountingError("E_AUTH_UNAUTHENTICATED", "login is required");
  }
  if (ctx.session.mfaVerified === false || ctx.session.mfaAuthenticated !== true) {
    throw new AccountingError("E_MFA_REQUIRED", "MFA step-up verification is required for this action");
  }
}

function requireOwnerOrSystemAdmin(roles: readonly string[], action: string): void {
  if (!roles.some((role) => role === "company_owner" || role === "system_admin")) {
    throw new AccountingError("E_AUTH_DENIED", `${action} requires company_owner or system_admin`);
  }
}

function mapServicePrincipalRow(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: String(row.id),
    companyId: String(row.company_id),
    name: String(row.name),
    keyId: String(row.key_id),
    allowedVerticalIds: (() => {
      try {
        const parsed = JSON.parse(String(row.allowed_vertical_ids_json ?? "[]"));
        return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
      } catch {
        return [];
      }
    })(),
    status: String(row.status),
    rotatedFromId: row.rotated_from_id == null ? null : String(row.rotated_from_id),
    expiresAt: row.expires_at == null ? null : String(row.expires_at),
    createdBy: row.created_by == null ? null : String(row.created_by),
    createdAt: String(row.created_at),
    revokedAt: row.revoked_at == null ? null : String(row.revoked_at),
    revokedBy: row.revoked_by == null ? null : String(row.revoked_by),
  };
}

function mapScopeRow(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: String(row.id),
    membershipId: String(row.membership_id),
    companyId: String(row.company_id),
    userId: String(row.user_id),
    verticalId: String(row.vertical_id),
    scopeKey: String(row.scope_key),
    scopeValue: String(row.scope_value),
    createdBy: row.created_by == null ? null : String(row.created_by),
    createdAt: String(row.created_at),
  };
}

type VerticalRouteHandler = (reqCtx: Record<string, unknown>, ports: Record<string, unknown>) => unknown;

function resolveVerticalRoute(table: unknown, method: string, subPath: string): VerticalRouteHandler | null {
  if (!table) return null;
  if (typeof table === "function") {
    return table as VerticalRouteHandler;
  }
  if (Array.isArray(table)) {
    for (const entry of table) {
      if (!entry || typeof entry !== "object") continue;
      const record = entry as Record<string, unknown>;
      if (String(record.method ?? "").toUpperCase() !== method) continue;
      const routePath = String(record.path ?? record.subPath ?? "");
      if (routePath === subPath || routePath === `/api/v/${record.verticalId ?? ""}${subPath}`) {
        const handler = record.handler ?? record.run;
        if (typeof handler === "function") return handler as VerticalRouteHandler;
      }
    }
    return null;
  }
  if (typeof table !== "object") return null;
  const record = table as Record<string, unknown>;
  const directKeys = [
    `${method} ${subPath}`,
    `${method} ${subPath.replace(/\/$/, "") || "/"}`,
  ];
  for (const key of directKeys) {
    const handler = record[key];
    if (typeof handler === "function") return handler as VerticalRouteHandler;
  }
  if (Array.isArray(record.routes)) {
    const found = resolveVerticalRoute(record.routes, method, subPath);
    if (found) return found;
  }
  const methodMap = record[method] ?? record[method.toLowerCase()];
  if (methodMap && typeof methodMap === "object" && !Array.isArray(methodMap)) {
    const handler = (methodMap as Record<string, unknown>)[subPath] ??
      (methodMap as Record<string, unknown>)[subPath.replace(/\/$/, "") || "/"];
    if (typeof handler === "function") return handler as VerticalRouteHandler;
  }
  const generic = record.handle;
  if (typeof generic === "function") {
    return ((reqCtx: Record<string, unknown>, ports: Record<string, unknown>) =>
      (generic as (...args: unknown[]) => unknown)(method, subPath, reqCtx, ports)) as VerticalRouteHandler;
  }
  return null;
}

async function requireServicePrincipalBearer(
  state: ServerState,
  ctx: RequestContext,
  req: IncomingMessage,
): Promise<ServicePrincipalContext> {
  const cookieHeader = req.headers.cookie;
  if ((typeof cookieHeader === "string" && cookieHeader.includes(`${SESSION_COOKIE}=`)) || ctx.session) {
    throw new AccountingError(
      "E_AUTH_DENIED",
      "interactive human sessions cannot access service-principal endpoints",
    );
  }
  const authHeaderRaw = req.headers.authorization;
  const authHeader = Array.isArray(authHeaderRaw) ? authHeaderRaw[0] : authHeaderRaw;
  if (!authHeader || !/^Bearer\s+\S+/i.test(authHeader)) {
    throw new AccountingError("E_SERVICE_AUTH_FAILED", "service principal bearer token is required");
  }
  if (!state.auth || !state.authActive) {
    throw new AccountingError("E_SERVICE_AUTH_FAILED", "service principals require the auth schema module");
  }
  return state.auth.authenticateServicePrincipal(authHeader);
}

async function loadLiveVerticalAccess(
  state: ServerState,
  companyId: string,
  userId: string,
  verticalId: string,
): Promise<{
  readonly allActive: Array<{ readonly id: string; readonly role: string; readonly verticalId: string | null }>;
  readonly activeAssignments: Array<{ readonly id: string; readonly role: string; readonly verticalId: string }>;
  readonly roles: string[];
  readonly scopes: Record<string, string[]>;
  readonly roleScopes: Record<string, Record<string, string[]>>;
  readonly membershipScopes: Map<string, Map<string, Set<string>>>;
  readonly portalOnly: boolean;
}> {
  const p = (index: number) => placeholderFor(state.driver, index);
  const membershipRows = await state.driver.query(
    `SELECT id, company_id, user_id, role, vertical_id, revoked_at FROM company_memberships WHERE company_id = ${p(1)} AND user_id = ${p(2)} AND revoked_at IS NULL ORDER BY role, id`,
    [companyId, userId],
  );
  const allActive = membershipRows.map((row) => ({
    id: String(row.id),
    role: String(row.role),
    verticalId: row.vertical_id == null ? null : String(row.vertical_id),
  }));
  const activeAssignments = allActive
    .filter((entry): entry is { readonly id: string; readonly role: string; readonly verticalId: string } =>
      entry.verticalId === verticalId,
    )
    .map((entry) => ({ id: entry.id, role: entry.role, verticalId: entry.verticalId }));
  const roles = [...new Set(activeAssignments.map((entry) => entry.role))].sort();
  const scopeRows = await state.driver.query(
    `SELECT urs.membership_id, urs.scope_key, urs.scope_value ` +
      `FROM user_role_scopes urs JOIN company_memberships cm ON cm.id = urs.membership_id ` +
      `WHERE urs.company_id = ${p(1)} AND urs.user_id = ${p(2)} AND urs.vertical_id = ${p(3)} ` +
      `AND cm.company_id = ${p(4)} AND cm.user_id = ${p(5)} AND cm.vertical_id = ${p(6)} AND cm.revoked_at IS NULL ` +
      `ORDER BY urs.membership_id, urs.scope_key, urs.scope_value`,
    [companyId, userId, verticalId, companyId, userId, verticalId],
  );
  const membershipScopes = new Map<string, Map<string, Set<string>>>();
  const scopesOut = new Map<string, Set<string>>();
  for (const row of scopeRows) {
    const membershipId = String(row.membership_id);
    const key = String(row.scope_key);
    const value = String(row.scope_value);
    const byMembership = membershipScopes.get(membershipId) ?? new Map<string, Set<string>>();
    const memberSet = byMembership.get(key) ?? new Set<string>();
    memberSet.add(value);
    byMembership.set(key, memberSet);
    membershipScopes.set(membershipId, byMembership);
    const globalSet = scopesOut.get(key) ?? new Set<string>();
    globalSet.add(value);
    scopesOut.set(key, globalSet);
  }
  const scopes: Record<string, string[]> = {};
  for (const key of [...scopesOut.keys()].sort()) {
    scopes[key] = [...scopesOut.get(key)!].sort();
  }
  const roleScopes: Record<string, Record<string, string[]>> = {};
  for (const assignment of activeAssignments) {
    const target = roleScopes[assignment.role] ?? (roleScopes[assignment.role] = {});
    const held = membershipScopes.get(assignment.id);
    if (!held) continue;
    for (const [key, values] of held) {
      target[key] = [...new Set([...(target[key] ?? []), ...values])].sort();
    }
  }
  const portalOnly =
    allActive.length > 0 && state.auth ? state.auth.isPortalOnly(allActive.map((entry) => entry.role)) : false;
  return { allActive, activeAssignments, roles, scopes, roleScopes, membershipScopes, portalOnly };
}

async function companyVerticalAllowedForSso(
  state: ServerState,
  companyId: string,
  verticalId: string,
): Promise<boolean> {
  const p = (index: number) => placeholderFor(state.driver, index);
  let rows: Record<string, unknown>[];
  try {
    rows = await state.driver.query(
      `SELECT enabled_modules_json FROM companies WHERE id = ${p(1)} LIMIT 1`,
      [companyId],
    );
  } catch {
    return true;
  }
  const row = rows[0];
  if (!row) return false;
  let parsed: unknown = row.enabled_modules_json;
  if (typeof parsed === "string") {
    try {
      parsed = parsed.trim() === "" ? {} : JSON.parse(parsed);
    } catch {
      parsed = {};
    }
  }
  const verticals =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>).verticals
      : undefined;
  const explicit =
    verticals && typeof verticals === "object" && !Array.isArray(verticals)
      ? (verticals as Record<string, unknown>)[verticalId]
      : undefined;
  if (explicit === false) return false;
  const compiled = Boolean(getVerticalManifestById(state.verticalRegistry, verticalId));
  if (compiled) {
    try {
      const effective = await effectiveCompanyModules(state, companyId);
      return effective.verticals[verticalId] === true;
    } catch {
      return false;
    }
  }
  return true;
}

function normalizeRequestedScopeMap(resourceScope: Record<string, unknown>): Map<string, string[]> {
  const requestedByKey = new Map<string, string[]>();
  for (const [key, raw] of Object.entries(resourceScope ?? {})) {
    if (raw === undefined || raw === null) continue;
    const values: string[] = [];
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (item !== undefined && item !== null) values.push(String(item));
      }
    } else if (raw instanceof Set) {
      for (const item of raw) {
        if (item !== undefined && item !== null) values.push(String(item));
      }
    } else {
      values.push(String(raw));
    }
    if (values.length > 0) requestedByKey.set(key, [...new Set(values)]);
  }
  return requestedByKey;
}

async function handleSsoApi(
  state: ServerState,
  ctx: RequestContext,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  path: string,
): Promise<boolean> {
  if (!state.auth || !state.authActive) {
    throw new AccountingError("E_AUTH_DENIED", "SSO requires the auth schema module");
  }
  if (!state.sso) {
    throw new AccountingError("E_AUTH_UNAVAILABLE", "SSO is not configured for this host");
  }
  const runtime = state.sso;

  if (path === "/api/auth/sso-code") {
    if (method !== "POST") throw new AccountingError("E_NOT_FOUND", `unknown SSO route ${method} ${path}`);
    if (!ctx.session) throw new AccountingError("E_AUTH_UNAUTHENTICATED", "login is required");
    if (ctx.session.mfaVerified === false) {
      throw new AccountingError("E_MFA_REQUIRED", "MFA verification is required before issuing an SSO code");
    }
    const body = await readJsonBody(req);
    const verticalId = asString(body.verticalId, "verticalId")!;
    if (!/^[a-z][a-z0-9-]{1,31}$/.test(verticalId)) {
      throw new AccountingError("E_CLI_ARGS", "invalid verticalId");
    }
    const audience = asString(body.audience, "audience")!;
    if (audience.length > 512 || /[\u0000-\u001f\u007f]/.test(audience)) {
      throw new AccountingError("E_CLI_ARGS", "invalid audience");
    }
    if (runtime.allowedAudiences && !runtime.allowedAudiences.includes(audience)) {
      throw new AccountingError("E_AUTH_DENIED", "requested SSO audience is not allowed");
    }
    const requestedCompany = asString(body.companyId, "companyId", true);
    const companyId = requestedCompany ?? (await resolveScope(state, ctx)).companyId;
    if (!(await companyVerticalAllowedForSso(state, companyId, verticalId))) {
      throw new AccountingError("E_AUTH_DENIED", "vertical is not enabled for this company", {
        verticalId,
        companyId,
      });
    }
    const userId = ctx.session.identity.id;
    const access = await loadLiveVerticalAccess(state, companyId, userId, verticalId);
    if (access.activeAssignments.length === 0) {
      throw new AccountingError(
        "E_AUTH_DENIED",
        "user has no active role membership for the requested vertical and company",
      );
    }
    const nowDate = runtime.now();
    const iat = Math.floor(nowDate.getTime() / 1000);
    const nbf = iat;
    const exp = iat + runtime.assertionTtlSeconds;
    if (exp - iat > 60) {
      throw new AccountingError("E_AUTH_UNAVAILABLE", "SSO assertion lifetime exceeds 60 seconds");
    }
    const mfaVerified = ctx.session.mfaAuthenticated === true && ctx.session.mfaVerified === true;
    const mfaVerifiedAt =
      mfaVerified && typeof ctx.session.mfaVerifiedAt === "number" && Number.isFinite(ctx.session.mfaVerifiedAt)
        ? Math.floor(ctx.session.mfaVerifiedAt / 1000)
        : null;
    const claims: SsoAssertionClaims = Object.freeze({
      iss: runtime.issuer,
      aud: audience,
      sub: userId,
      companyId,
      verticalId,
      roles: Object.freeze(access.roles),
      scopes: Object.freeze(access.scopes),
      roleScopes: Object.freeze(access.roleScopes),
      portalOnly: access.portalOnly,
      mfaVerified,
      mfaVerifiedAt,
      iat,
      nbf,
      exp,
      jti: randomBytes(16).toString("hex"),
    });
    let assertion: string;
    try {
      assertion = runtime.keyring.signAssertion(claims, { now: nowDate });
    } catch (error) {
      if (error instanceof AccountingError) throw error;
      throw new AccountingError("E_AUTH_UNAVAILABLE", "SSO assertion signing failed", undefined, { cause: error });
    }
    const code = randomBytes(32).toString("base64url");
    const codeHash = createHash("sha256").update(code, "utf8").digest("hex");
    const expiresAt = new Date(nowDate.getTime() + runtime.codeTtlSeconds * 1000).toISOString();
    await state.driver.withTransaction(async (tx) => {
      const p = (index: number) => placeholderFor(tx as never, index);
      const values = [
        codeHash,
        verticalId,
        companyId,
        userId,
        assertion,
        expiresAt,
        null,
        nowDate.toISOString(),
      ];
      const marks = values.map((_, index) => p(index + 1)).join(", ");
      await tx.execute(
        `INSERT INTO sso_exchange_codes (code_hash, vertical_id, company_id, user_id, assertion_jws, expires_at, consumed_at, created_at) VALUES (${marks})`,
        values as never[],
      );
      await appendAuditEventInTransaction(tx, {
        companyId,
        actorUserId: userId,
        actorRole: access.roles[0] ?? "user",
        eventType: "sso.code_issued",
        objType: "sso_exchange_code",
        objId: codeHash,
        summary: { verticalId, audience, expiresAt },
        occurredAt: nowDate.toISOString(),
      });
    });
    sendJson(res, 200, { ok: true, data: { code, expiresAt } });
    return true;
  }

  if (path === "/api/auth/sso-redeem") {
    if (method !== "POST") throw new AccountingError("E_NOT_FOUND", `unknown SSO route ${method} ${path}`);
    const principal = await requireServicePrincipalBearer(state, ctx, req);
    const body = await readJsonBody(req);
    const code = asString(body.code, "code")!;
    const verticalId = asString(body.verticalId, "verticalId")!;
    if (!/^[a-z][a-z0-9-]{1,31}$/.test(verticalId)) {
      throw new AccountingError("E_CLI_ARGS", "invalid verticalId");
    }
    if (!principal.allowedVerticalIds.includes(verticalId)) {
      throw new AccountingError("E_AUTH_DENIED", "service principal is not allowed for this vertical");
    }
    const codeHash = createHash("sha256").update(code, "utf8").digest("hex");
    const nowIso = runtime.now().toISOString();
    const p = (index: number) => placeholderFor(state.driver, index);
    const existingCodeRows = await state.driver.query(
      `SELECT company_id FROM sso_exchange_codes WHERE code_hash = ${p(1)} AND vertical_id = ${p(2)} LIMIT 1`,
      [codeHash, verticalId],
    );
    if (
      existingCodeRows[0] &&
      String(existingCodeRows[0].company_id) !== principal.companyId
    ) {
      throw new AccountingError("E_AUTH_DENIED", "service principal company mismatch for SSO exchange code");
    }
    const updated = await state.driver.execute(
      `UPDATE sso_exchange_codes SET consumed_at = ${p(1)} WHERE code_hash = ${p(2)} AND vertical_id = ${p(3)} AND company_id = ${p(4)} AND consumed_at IS NULL AND expires_at > ${p(5)}`,
      [nowIso, codeHash, verticalId, principal.companyId, nowIso] as never[],
    );
    if (updated.affectedRows !== 1) {
      sendJson(res, 401, {
        ok: false,
        code: "E_AUTH_DENIED",
        error: "SSO exchange code is invalid, expired, or already consumed",
      }, { "referrer-policy": "no-referrer", "cache-control": "no-store" });
      return true;
    }
    const rows = await state.driver.query(
      `SELECT assertion_jws, expires_at FROM sso_exchange_codes WHERE code_hash = ${p(1)} AND vertical_id = ${p(2)} AND company_id = ${p(3)} LIMIT 1`,
      [codeHash, verticalId, principal.companyId],
    );
    const row = rows[0];
    if (!row) {
      sendJson(res, 401, { ok: false, code: "E_AUTH_DENIED", error: "SSO exchange code not found" }, {
        "referrer-policy": "no-referrer",
        "cache-control": "no-store",
      });
      return true;
    }
    sendJson(
      res,
      200,
      { ok: true, data: { assertion: String(row.assertion_jws), expiresAt: String(row.expires_at) } },
      { "referrer-policy": "no-referrer", "cache-control": "no-store" },
    );
    return true;
  }

  if (path === "/api/auth/sso-check") {
    if (method !== "POST") throw new AccountingError("E_NOT_FOUND", `unknown SSO route ${method} ${path}`);
    const principal = await requireServicePrincipalBearer(state, ctx, req);
    const body = await readJsonBody(req);
    const sub = asString(body.sub, "sub")!;
    const companyId = asString(body.companyId, "companyId")!;
    const verticalId = asString(body.verticalId, "verticalId")!;
    if (principal.companyId !== companyId) {
      throw new AccountingError("E_AUTH_DENIED", "service principal company mismatch");
    }
    if (!principal.allowedVerticalIds.includes(verticalId)) {
      throw new AccountingError("E_AUTH_DENIED", "service principal is not allowed for this vertical");
    }
    const rawMode = body.mode === undefined ? "standard" : body.mode;
    if (rawMode !== "strict" && rawMode !== "standard") {
      throw new AccountingError("E_CLI_ARGS", "mode must be strict or standard");
    }
    const mode = rawMode;
    const requestedAction = asString(body.requestedAction, "requestedAction", true);
    if (mode === "strict" && !requestedAction) {
      throw new AccountingError("E_CLI_ARGS", "requestedAction is required in strict mode");
    }
    if (body.resourceScope !== undefined && body.resourceScope !== null) {
      if (typeof body.resourceScope !== "object" || Array.isArray(body.resourceScope)) {
        throw new AccountingError("E_CLI_ARGS", "resourceScope must be an object");
      }
    }
    const resourceScope =
      body.resourceScope && typeof body.resourceScope === "object" && !Array.isArray(body.resourceScope)
        ? (body.resourceScope as Record<string, unknown>)
        : {};
    const requireMfa = body.requireMfa === undefined ? false : body.requireMfa;
    if (typeof requireMfa !== "boolean") throw new AccountingError("E_CLI_ARGS", "requireMfa must be a boolean");
    const mfaMaxAgeSeconds =
      body.mfaMaxAgeSeconds === undefined
        ? runtime.mfaMaxAgeSeconds
        : Number(body.mfaMaxAgeSeconds);
    if (!Number.isFinite(mfaMaxAgeSeconds) || mfaMaxAgeSeconds <= 0) {
      throw new AccountingError("E_CLI_ARGS", "mfaMaxAgeSeconds must be a positive number");
    }
    let sessionMfaVerifiedAt: number | null = null;
    if (body.sessionMfaVerifiedAt !== undefined && body.sessionMfaVerifiedAt !== null) {
      if (typeof body.sessionMfaVerifiedAt !== "number" || !Number.isFinite(body.sessionMfaVerifiedAt)) {
        throw new AccountingError("E_CLI_ARGS", "sessionMfaVerifiedAt must be epoch seconds or null");
      }
      sessionMfaVerifiedAt = body.sessionMfaVerifiedAt;
    }
    let requiredScopeKeys: string[] = [];
    if (body.requiredScopeKeys !== undefined) {
      if (!Array.isArray(body.requiredScopeKeys) || body.requiredScopeKeys.some((key) => typeof key !== "string")) {
        throw new AccountingError("E_CLI_ARGS", "requiredScopeKeys must be an array of strings");
      }
      requiredScopeKeys = (body.requiredScopeKeys as string[]).map((key) => key.trim()).filter(Boolean);
    }
    let authorizingRoles: string[] | null = null;
    if (body.authorizingRoles !== undefined) {
      if (!Array.isArray(body.authorizingRoles) || body.authorizingRoles.some((role) => typeof role !== "string")) {
        throw new AccountingError("E_CLI_ARGS", "authorizingRoles must be an array of strings");
      }
      authorizingRoles = (body.authorizingRoles as string[]).map((role) => role.trim()).filter(Boolean);
    }
    let unscopedRoles: string[] = [];
    if (body.unscopedRoles !== undefined) {
      if (!Array.isArray(body.unscopedRoles) || body.unscopedRoles.some((role) => typeof role !== "string")) {
        throw new AccountingError("E_CLI_ARGS", "unscopedRoles must be an array of strings");
      }
      unscopedRoles = (body.unscopedRoles as string[]).map((role) => role.trim()).filter(Boolean);
    }
    const nowDate = runtime.now();
    const nowMs = nowDate.getTime();
    const nowSec = nowMs / 1000;
    const checkedAt = nowDate.toISOString();
    const p = (index: number) => placeholderFor(state.driver, index);
    let userActive = true;
    try {
      const userRows = await state.driver.query(`SELECT status FROM users WHERE id = ${p(1)} LIMIT 1`, [sub]);
      if (userRows[0] && String(userRows[0].status ?? "") !== "active") userActive = false;
    } catch {
      // Auth-only or external-IdP deployments may not carry a local users row.
    }
    const access = await loadLiveVerticalAccess(state, companyId, sub, verticalId);
    const verticalAllowed = await companyVerticalAllowedForSso(state, companyId, verticalId);
    const active = verticalAllowed && userActive && access.activeAssignments.length > 0;
    const ageSeconds = sessionMfaVerifiedAt === null ? Number.NaN : nowSec - sessionMfaVerifiedAt;
    const mfaFresh =
      Number.isFinite(ageSeconds) &&
      ageSeconds >= -runtime.clockSkewSeconds &&
      ageSeconds <= mfaMaxAgeSeconds;
    const mfaValid = mfaFresh;
    const deny = (code: string, reason: string): boolean => {
      sendJson(res, 200, {
        ok: true,
        data: {
          allowed: false,
          active,
          code,
          reason,
          roles: access.roles,
          scopes: access.scopes,
          roleScopes: access.roleScopes,
          portalOnly: access.portalOnly,
          mfaValid,
          checkedAt,
        },
      });
      return true;
    };
    if (!verticalAllowed) return deny("E_AUTH_DENIED", "vertical is not enabled for this company");
    if (!userActive) return deny("E_AUTH_DENIED", "user is not active");
    if (access.activeAssignments.length === 0) {
      return deny("E_AUTH_DENIED", "no active vertical role membership");
    }
    if (requireMfa && !mfaFresh) {
      return deny("E_MFA_REQUIRED", "MFA verification is missing or older than mfaMaxAgeSeconds");
    }
    if (requestedAction && state.auth.hasVerticalPolicy(verticalId)) {
      try {
        await state.auth.authorizeVertical({
          principal: { id: sub, userId: sub, roles: access.roles },
          userId: sub,
          companyId,
          verticalId,
          verticalEnabled: verticalAllowed,
          action: requestedAction,
          resourceScope,
          mfaState: {
            verified: mfaFresh,
            mfaVerified: mfaFresh,
            mfaAuthenticated: mfaFresh,
            verifiedAt: sessionMfaVerifiedAt,
            now: nowSec,
          },
        });
      } catch (error) {
        if (error instanceof AccountingError) {
          if (error.code === "E_MFA_REQUIRED") return deny("E_MFA_REQUIRED", error.message);
          return deny("E_AUTH_DENIED", error.message);
        }
        throw error;
      }
    } else if (requestedAction || requiredScopeKeys.length > 0 || Object.keys(resourceScope).length > 0) {
      const manifest = getVerticalManifestById(state.verticalRegistry, verticalId);
      const requiredKeys = new Set<string>([
        ...requiredScopeKeys,
        ...(manifest?.rbac.userScopeFields?.filter((field) => field.required === true).map((field) => field.key) ?? []),
      ]);
      const requestedByKey = normalizeRequestedScopeMap(resourceScope);
      const candidateAssignments =
        authorizingRoles !== null
          ? access.activeAssignments.filter((assignment) => authorizingRoles!.includes(assignment.role))
          : access.activeAssignments;
      const unscopedRoleSet = new Set(unscopedRoles);
      let matched = false;
      for (const assignment of candidateAssignments) {
        if (unscopedRoleSet.has(assignment.role)) {
          matched = true;
          break;
        }
        const held = access.membershipScopes.get(assignment.id) ?? new Map<string, Set<string>>();
        let ok = true;
        for (const requiredKey of requiredKeys) {
          const values = requestedByKey.get(requiredKey);
          const allowed = held.get(requiredKey);
          if (!values || values.length === 0 || !allowed || values.some((value) => !allowed.has(value))) {
            ok = false;
            break;
          }
        }
        if (!ok) continue;
        for (const [key, values] of requestedByKey) {
          const allowed = held.get(key);
          if (!allowed || values.some((value) => !allowed.has(value))) {
            ok = false;
            break;
          }
        }
        if (ok) {
          matched = true;
          break;
        }
      }
      if (!matched) {
        return deny(
          "E_AUTH_DENIED",
          authorizingRoles !== null && candidateAssignments.length === 0
            ? "no active assignment authorizes the requested action"
            : "no active membership matches the requested F2 scopes",
        );
      }
    }
    sendJson(res, 200, {
      ok: true,
      data: {
        allowed: true,
        active: true,
        roles: access.roles,
        scopes: access.scopes,
        roleScopes: access.roleScopes,
        portalOnly: access.portalOnly,
        mfaValid,
        checkedAt,
      },
    });
    return true;
  }

  throw new AccountingError("E_NOT_FOUND", `unknown SSO route ${method} ${path}`);
}

async function handleServiceJournalApi(
  state: ServerState,
  ctx: RequestContext,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  path: string,
  url: URL,
): Promise<boolean> {
  try {
    const cookieHeader = req.headers.cookie;
    if ((typeof cookieHeader === "string" && cookieHeader.includes(`${SESSION_COOKIE}=`)) || ctx.session) {
      throw new AccountingError(
        "E_AUTH_DENIED",
        "interactive human sessions cannot access service-principal endpoints",
      );
    }
    const authHeaderRaw = req.headers.authorization;
    const authHeader = Array.isArray(authHeaderRaw) ? authHeaderRaw[0] : authHeaderRaw;
    if (!authHeader || !/^Bearer\s+\S+/i.test(authHeader)) {
      throw new AccountingError("E_SERVICE_AUTH_FAILED", "service principal bearer token is required");
    }
    if (!state.auth || !state.authActive) {
      throw new AccountingError("E_SERVICE_AUTH_FAILED", "service principals require the auth schema module");
    }
    const principal = await state.auth.authenticateServicePrincipal(authHeader);

    if (method === "POST" && path === "/api/v1/service-journals") {
      const body = await readJsonBody(req);
      if (
        typeof body.companyId !== "string" ||
        body.companyId !== principal.companyId ||
        typeof body.verticalId !== "string" ||
        !principal.allowedVerticalIds.includes(body.verticalId)
      ) {
        throw new AccountingError(
          "E_AUTH_DENIED",
          "service principal is not authorized for the requested company or vertical",
        );
      }
      const requestedVerticalId = body.verticalId;
      const bookId = typeof body.bookId === "string" ? body.bookId.trim() : "";
      if (!bookId) throw new AccountingError("E_CLI_ARGS", "bookId is required");
      const book = await state.store.getBook(bookId, principal.companyId);
      if (!book) {
        throw new AccountingError(
          "E_AUTH_DENIED",
          `book "${bookId}" does not belong to company "${principal.companyId}"`,
        );
      }
      const normalized = normalizeServiceJournalRequest(
        { ...body, companyId: principal.companyId, bookId, verticalId: requestedVerticalId },
        { companyId: principal.companyId, bookId, verticalId: requestedVerticalId },
      );
      const receipt = await runInExecutionContext(
        state.driver,
        {
          companyId: principal.companyId,
          bookId,
          actorId: principal.id,
          idempotencyKey: normalized.idempotencyKey,
          now: new Date(),
        },
        async (execCtx) =>
          postServiceJournalInTransaction(
            execCtx,
            { ...body, companyId: principal.companyId, bookId, verticalId: requestedVerticalId },
            {
              store: state.store,
              servicePrincipalId: principal.id,
              expectedCompanyId: principal.companyId,
              expectedBookId: bookId,
              expectedVerticalId: requestedVerticalId,
              wormSchema: Boolean(state.modules.worm),
              ...(state.wormAppendHook ? { wormAppendHook: state.wormAppendHook } : {}),
            },
          ),
      );
      if (!receipt.replayed) {
        await broadcast(state, {
          entityType: "transaction",
          type: "created",
          companyId: principal.companyId,
          bookId,
        });
      }
      sendJson(res, receipt.replayed ? 200 : 201, { ok: true, data: receipt });
      return true;
    }

    const getMatch = /^\/api\/v1\/service-journals\/([^/]+)$/.exec(path);
    if (method === "GET" && getMatch) {
      const idempotencyKey = decodePathParam(getMatch[1]!);
      const queryVertical = url.searchParams.get("verticalId") ?? undefined;
      if (queryVertical !== undefined && !principal.allowedVerticalIds.includes(queryVertical)) {
        throw new AccountingError("E_NOT_FOUND", "service journal posting not found");
      }
      const queryBook = url.searchParams.get("bookId") ?? undefined;
      const posting = await findServiceJournalByKey(state.driver, {
        companyId: principal.companyId,
        ...(queryBook ? { bookId: queryBook } : {}),
        idempotencyKey,
        verticalIds: queryVertical ? [queryVertical] : principal.allowedVerticalIds,
      });
      if (!posting) throw new AccountingError("E_NOT_FOUND", "service journal posting not found");
      sendJson(res, 200, {
        ok: true,
        data: {
          transactionId: posting.transactionId,
          status: posting.status,
          companyId: posting.companyId,
          bookId: posting.bookId,
          verticalId: posting.verticalId,
          sourceEventId: posting.sourceEventId,
          idempotencyKey: posting.idempotencyKey,
          payloadSha256: posting.payloadSha256,
          wormEntryHash: posting.wormEntryHash,
          createdAt: posting.createdAt,
        },
      });
      return true;
    }
    throw new AccountingError("E_NOT_FOUND", `unknown service journal route ${method} ${path}`);
  } catch (error) {
    if (error instanceof AccountingError && error.code === "E_CLI_ARGS") {
      sendJson(res, 422, {
        ok: false,
        code: error.code,
        error: error.message,
        ...(error.details !== undefined ? { details: error.details } : {}),
      });
      return true;
    }
    throw error;
  }
}

async function handleModeAVerticalApi(
  state: ServerState,
  ctx: RequestContext,
  req: IncomingMessage,
  res: ServerResponse,
  scope: { companyId: string; bookId: string; roles: string[] },
  method: string,
  path: string,
  url: URL,
  match: NonNullable<ReturnType<typeof getVerticalByApiPath>>,
  portalOnly: boolean,
  mutating: boolean,
): Promise<boolean> {
  const manifest = match.manifest;
  if (typeof manifest.createRoutes !== "function") {
    sendJson(res, 404, {
      ok: false,
      code: "E_NOT_FOUND",
      error: `vertical "${manifest.id}" does not mount Mode A routes`,
    });
    return true;
  }
  const createRoutes = manifest.createRoutes.bind(manifest);
  const effective = await effectiveCompanyModules(state, scope.companyId);
  if (effective.verticals[manifest.id] !== true) {
    sendJson(res, 403, {
      ok: false,
      code: "E_MODULE_DISABLED",
      error: `vertical "${manifest.id}" is not enabled for this company`,
    });
    return true;
  }
  const body = mutating ? await readJsonBody(req) : {};
  const actorId = state.authActive && ctx.session ? ctx.session.identity.id : null;
  let hostCustomerId: string | null = null;
  if (portalOnly && state.authActive && ctx.session) {
    const p = (index: number) => placeholderFor(state.driver, index);
    const scopeRows = await state.driver.query(
      `SELECT DISTINCT scope_value FROM user_role_scopes WHERE company_id = ${p(1)} AND user_id = ${p(2)} AND vertical_id = ${p(3)} AND scope_key = ${p(4)} ORDER BY scope_value`,
      [scope.companyId, ctx.session.identity.id, manifest.id, "host_customer_id"],
    );
    if (scopeRows.length > 1) {
      throw new AccountingError("E_AUTH_DENIED", "portal customer scope is ambiguous");
    }
    if (scopeRows[0]) hostCustomerId = String(scopeRows[0].scope_value);
  }
  const mfaState = {
    verified: state.authActive
      ? ctx.session?.mfaAuthenticated === true && ctx.session?.mfaVerified !== false
      : true,
    mfaVerified: state.authActive ? ctx.session?.mfaVerified !== false : true,
    mfaAuthenticated: state.authActive ? ctx.session?.mfaAuthenticated === true : true,
    verifiedAt: null,
  };
  let routeFound = true;
  const result = await runInExecutionContext(
    state.driver,
    {
      companyId: scope.companyId,
      bookId: scope.bookId,
      actorId,
      ...(portalOnly ? { portalOnly: true } : {}),
      ...(hostCustomerId !== null ? { hostCustomerId } : {}),
      now: new Date(),
    },
    async (execCtx) => {
      const ports = createVerticalHostPorts({
        manifest,
        driver: state.driver,
        store: state.store,
        auth: state.auth,
        worm: {
          schema: Boolean(state.modules.worm),
          ...(state.wormAppendHook ? { appendHook: state.wormAppendHook } : {}),
        },
        effectiveModules: effective,
        companyId: scope.companyId,
        bookId: scope.bookId,
        actorId,
        roles: scope.roles,
        mfaState,
        portalOnly,
        ...(hostCustomerId !== null ? { hostCustomerId } : {}),
        executor: execCtx.tx,
      });
      const routeTable = createRoutes(ports);
      const handler = resolveVerticalRoute(routeTable, method, match.subPath);
      if (!handler) {
        routeFound = false;
        return undefined;
      }
      const reqCtx: Record<string, unknown> = {
        req,
        res,
        url,
        method,
        path,
        subPath: match.subPath,
        query: Object.fromEntries(url.searchParams.entries()),
        body,
        companyId: scope.companyId,
        bookId: scope.bookId,
        roles: [...scope.roles],
        actorId,
        userId: actorId,
        session: ctx.session
          ? {
              userId: ctx.session.identity.id,
              mfaVerified: ctx.session.mfaVerified,
              mfaAuthenticated: ctx.session.mfaAuthenticated === true,
              mfaMethod: ctx.session.mfaMethod ?? null,
            }
          : null,
        mfaState,
        executionContext: execCtx,
        tx: execCtx.tx,
        verticalId: manifest.id,
      };
      return await handler(reqCtx, ports);
    },
  );
  if (!routeFound) {
    sendJson(res, 404, {
      ok: false,
      code: "E_NOT_FOUND",
      error: `unknown vertical route ${method} ${match.subPath}`,
    });
    return true;
  }
  if (res.headersSent) return true;
  if (result === undefined || result === null || result === false) {
    sendJson(res, 200, { ok: true, data: {} });
    return true;
  }
  if (typeof result === "object" && !Array.isArray(result)) {
    const record = result as Record<string, unknown>;
    const status = typeof record.status === "number" ? record.status : 200;
    if (record.body !== undefined) {
      sendJson(res, status, record.body);
      return true;
    }
    if (record.data !== undefined) {
      sendJson(res, status, { ok: true, data: record.data });
      return true;
    }
  }
  sendJson(res, 200, { ok: true, data: result });
  return true;
}

async function handleRequest(state: ServerState, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const hostCheck = validateHostHeader(req, state.loopbackBind);
  if (!hostCheck.ok) {
    sendJson(res, hostCheck.status, { ok: false, code: "E_AUTH_DENIED", error: hostCheck.error });
    return true;
  }
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
  if (!url.pathname.startsWith("/api")) return false;

  // Same-origin only; never emit CORS wildcard headers.
  if (!sameOrigin(req, state.trustProxy)) {
    sendJson(res, 403, { ok: false, code: "E_AUTH_DENIED", error: "cross-origin request refused" });
    return true;
  }
  if (req.method === "OPTIONS") {
    res.writeHead(204, { allow: "GET, HEAD, POST, PATCH, PUT, DELETE, OPTIONS" });
    res.end();
    return true;
  }

  let cookies = parseCookies(req);
  let csrfToken = cookies[CSRF_COOKIE];
  if (!csrfToken) {
    csrfToken = issueCsrfToken(res, req, state);
    cookies = { ...cookies, [CSRF_COOKIE]: csrfToken };
  }
  const session = await authenticate(req, state);
  const ctx: RequestContext = {
    req,
    res,
    url,
    csrfToken,
    session,
    authActive: state.authActive,
    simpleMode: !state.authActive,
  };
  const rotateCsrf = (): void => {
    ctx.csrfToken = issueCsrfToken(res, req, state);
  };

  const method = req.method ?? "GET";
  const mutating = method === "POST" || method === "PATCH" || method === "PUT" || method === "DELETE";
  const serviceJournalEndpoint =
    url.pathname === "/api/v1/service-journals" || url.pathname.startsWith("/api/v1/service-journals/");
  const serviceBearerEndpoint =
    serviceJournalEndpoint || url.pathname === "/api/auth/sso-redeem" || url.pathname === "/api/auth/sso-check";
  if (mutating) {
    if (!serviceBearerEndpoint) {
      const headerToken = req.headers["x-csrf-token"];
      const supplied = Array.isArray(headerToken) ? headerToken[0] : headerToken;
      if (!supplied || !safeEqualText(supplied, csrfToken)) {
        sendJson(res, 403, { ok: false, code: "E_AUTH_DENIED", error: "missing or invalid CSRF token" });
        return true;
      }
    }
    const contentType = req.headers["content-type"] ?? "";
    const hasDeleteBody =
      method === "DELETE" &&
      (Number(req.headers["content-length"] ?? "0") > 0 || req.headers["transfer-encoding"] !== undefined);
    if (
      url.pathname !== "/api/gnucash/import" &&
      url.pathname !== "/api/quickbooks/import" &&
      (!contentType.toLowerCase().startsWith("application/json")) &&
      !(method === "DELETE" && !hasDeleteBody)
    ) {
      sendJson(res, 415, { ok: false, code: "E_CLI_ARGS", error: "Content-Type must be application/json" });
      return true;
    }
  }

  try {
    const path = url.pathname;

    if (method === "GET" && path === "/api/health") {
      sendJson(res, 200, {
        ok: true,
        service: "sure-accounting",
        core: state.coreInfo,
        db: { engine: state.driver.engineName },
        authActive: state.authActive,
        ui: true,
      });
      return true;
    }

    if (method === "GET" && path === "/api/license") {
      sendJson(res, 200, { ok: true, data: licensePayload(state.verticalRegistry) });
      return true;
    }

    if (method === "GET" && path === "/api/auth/status") {
      sendJson(res, 200, {
        ok: true,
        data: {
          authActive: state.authActive,
          registrationOpen: await registrationOpen(state),
          csrfToken,
          modules: state.modules,
          version: "0.1.0-rc.6",
        },
      });
      return true;
    }

    if (method === "GET" && path === "/api/session") {
      sendJson(res, 200, { ok: true, data: await sessionPayload(state, ctx) });
      return true;
    }

    if (method === "POST" && path === "/api/auth/register") {
      if (!state.auth || !state.authActive) {
        throw new AccountingError("E_AUTH_DENIED", "auth is not enabled for this instance");
      }
      if (!state.loopbackBind) {
        const suppliedSecret = req.headers["x-bootstrap-secret"];
        const secretText = Array.isArray(suppliedSecret) ? suppliedSecret[0] : suppliedSecret;
        if (
          !state.remoteBootstrapSecret ||
          !secretText ||
          !safeEqualText(secretText, state.remoteBootstrapSecret)
        ) {
          throw new AccountingError(
            "E_AUTH_DENIED",
            "remote bootstrap requires the configured bootstrap secret header",
          );
        }
      }
      const body = await readJsonBody(req);
      const email = asString(body.email, "email");
      const password = asString(body.password, "password");
      const displayName = asOptionalString(body.displayName);
      const defaultCompanyId = (await discoverCompanies(state.driver, state.store))[0]?.id ?? "default";
      // First-run bootstrap is atomic, always company_owner in the server-side
      // default company; client role/companyId are ignored.
      const registered = await state.auth.bootstrapOwner({
        email: email!,
        password: password!,
        ...(displayName !== undefined ? { displayName } : {}),
        companyId: defaultCompanyId,
      });
      rotateCsrf();
      appendCookie(res, SESSION_COOKIE, registered.token, {
        maxAge: SESSION_MAX_AGE_MS / 1000,
        httpOnly: true,
        secure: secureCookieForRequest(state, req),
      });
      ctx.session = {
        token: registered.token,
        identity: registered.identity,
        expiresAt: registered.expiresAt,
        mfaVerified: registered.mfaVerified ?? true,
        mfaAuthenticated: registered.mfaAuthenticated === true,
        ...(registered.mfaMethod ? { mfaMethod: registered.mfaMethod } : {}),
      };
      sendJson(res, 200, { ok: true, data: await sessionPayload(state, ctx) });
      return true;
    }

    if (method === "POST" && path === "/api/auth/login") {
      if (!state.auth || !state.authActive) {
        sendJson(res, 200, { ok: true, data: await sessionPayload(state, ctx) });
        return true;
      }
      const body = await readJsonBody(req);
      const email = asString(body.email, "email");
      const password = asString(body.password, "password");
      const limitKeys = rateLimitKeysForLogin(req, email!);
      checkRateLimit(state, limitKeys);
      const mfaCode = asOptionalString(body.mfaCode);
      const recoveryCode = asOptionalString(body.recoveryCode);
      let loggedIn;
      try {
        loggedIn = await state.auth.login(
          email!,
          password!,
          {
            ...(mfaCode ? { code: mfaCode } : {}),
            ...(recoveryCode ? { recoveryCode } : {}),
          },
        );
      } catch (error) {
        if (
          error instanceof AccountingError &&
          (error.code === "E_AUTH_UNAUTHENTICATED" || error.code === "E_MFA_INVALID")
        ) {
          recordRateLimitFailure(state, limitKeys);
        }
        throw error;
      }
      clearRateLimit(state, limitKeys);
      rotateCsrf();
      appendCookie(res, SESSION_COOKIE, loggedIn.token, {
        maxAge: SESSION_MAX_AGE_MS / 1000,
        httpOnly: true,
        secure: secureCookieForRequest(state, req),
      });
      ctx.session = {
        token: loggedIn.token,
        identity: loggedIn.identity,
        expiresAt: loggedIn.expiresAt,
        mfaVerified: loggedIn.mfaVerified ?? true,
        mfaAuthenticated: loggedIn.mfaAuthenticated === true,
        ...(loggedIn.mfaMethod ? { mfaMethod: loggedIn.mfaMethod } : {}),
      };
      sendJson(res, 200, { ok: true, data: await sessionPayload(state, ctx) });
      return true;
    }

    if (method === "POST" && (path === "/api/auth/password" || path === "/api/auth/change-password")) {
      if (!state.auth || !state.authActive) throw new AccountingError("E_AUTH_DENIED", "auth is not enabled");
      if (!ctx.session) throw new AccountingError("E_AUTH_UNAUTHENTICATED", "login is required");
      const body = await readJsonBody(req);
      const currentPassword = asString(body.currentPassword, "currentPassword");
      const newPassword = asString(body.newPassword, "newPassword");
      await state.auth.changePassword(ctx.session.token, currentPassword!, newPassword!);
      rotateCsrf();
      sendJson(res, 200, { ok: true, data: await sessionPayload(state, ctx) });
      return true;
    }

    if (method === "POST" && path === "/api/auth/mfa/verify") {
      if (!state.auth || !state.authActive) throw new AccountingError("E_AUTH_DENIED", "auth is not enabled");
      if (!ctx.session) throw new AccountingError("E_AUTH_UNAUTHENTICATED", "login is required");
      const body = await readJsonBody(req);
      const code = asString(body.code, "code");
      const methodRaw = body.method;
      const verifyMethod = methodRaw === "recovery" ? "recovery" : methodRaw === "totp" ? "totp" : undefined;
      const verified = await state.auth.verifyMfa(
        ctx.session.token,
        code!,
        verifyMethod ? { method: verifyMethod } : {},
      );
      const newToken = verified.token;
      appendCookie(res, SESSION_COOKIE, newToken, {
        maxAge: SESSION_MAX_AGE_MS / 1000,
        httpOnly: true,
        secure: secureCookieForRequest(state, req),
      });
      rotateCsrf();
      const refreshed = await state.auth.getSession(newToken);
      if (refreshed) {
        ctx.session = {
          token: newToken,
          identity: refreshed.identity,
          expiresAt: refreshed.expiresAt,
          ...(refreshed.mfaVerified !== undefined ? { mfaVerified: refreshed.mfaVerified } : {}),
          ...(refreshed.mfaAuthenticated !== undefined ? { mfaAuthenticated: refreshed.mfaAuthenticated === true } : {}),
          ...(refreshed.mfaMethod ? { mfaMethod: refreshed.mfaMethod } : {}),
        };
      }
      sendJson(res, 200, { ok: true, data: await sessionPayload(state, ctx) });
      return true;
    }

    if (method === "POST" && path === "/api/auth/logout") {
      if (state.auth && ctx.session) {
        const token = ctx.session.token;
        await state.auth.logout(token);
        invalidateWsClients(state, (client) => client.token === token, "logged out");
      }
      rotateCsrf();
      appendCookie(res, SESSION_COOKIE, "", { maxAge: 0, httpOnly: true, secure: secureCookieForRequest(state, req) });
      ctx.session = null;
      sendJson(res, 200, { ok: true, data: await sessionPayload(state, ctx) });
      return true;
    }

    if (path === "/api/auth/sso-code" || path === "/api/auth/sso-redeem" || path === "/api/auth/sso-check") {
      return await handleSsoApi(state, ctx, req, res, method, path);
    }

    if (path === "/api/v1/service-journals" || path.startsWith("/api/v1/service-journals/")) {
      return await handleServiceJournalApi(state, ctx, req, res, method, path, url);
    }

    // Everything below requires an authenticated session in auth mode.
    if (state.authActive) {
      if (!ctx.session) throw new AccountingError("E_AUTH_UNAUTHENTICATED", "login is required");
      if (
        ctx.session.mfaVerified === false &&
        path !== "/api/mfa/enroll" &&
        path !== "/api/mfa/confirm"
      ) {
        throw new AccountingError("E_MFA_REQUIRED", "MFA verification is required");
      }
    }
    const scope = await resolveScope(state, ctx);
    if (
      state.authActive &&
      state.auth &&
      ctx.session &&
      ctx.session.mfaVerified !== false &&
      !state.auth.isMfaEnabled(ctx.session.identity.id)
    ) {
      const requirement = await state.auth.mfaRequirement(ctx.session.identity.id, scope.companyId);
      if (requirement.required) {
        throw new AccountingError(
          "E_MFA_REQUIRED",
          requirement.reason ?? "MFA enrollment is required by company policy",
        );
      }
    }

    const portalOnly = Boolean(
      state.authActive && state.auth && ctx.session && state.auth.isPortalOnly(scope.roles),
    );
    if (portalOnly && state.auth && ctx.session) {
      const allowSelfService =
        path === "/api/session" ||
        path === "/api/auth/logout" ||
        path === "/api/auth/password" ||
        path === "/api/auth/change-password" ||
        path.startsWith("/api/mfa/") ||
        path.startsWith("/api/auth/mfa/") ||
        (method === "GET" && (path === "/api/license" || path === "/api/branding" || path === "/api/companies"));
      let allowVertical = false;
      if (path.startsWith("/api/v/")) {
        const match = getVerticalByApiPath(state.verticalRegistry, path);
        if (match) {
          const effective = await effectiveCompanyModules(state, scope.companyId);
          if (effective.verticals[match.manifest.id] === true) {
            const assignments = await state.auth.activeMembershipsForUser(ctx.session.identity.id, scope.companyId);
            allowVertical = assignments.some(
              (entry) =>
                entry.verticalId === match.manifest.id &&
                state.auth!.roleAudience(entry.role) === "portal",
            );
          }
        }
      }
      let allowReport = false;
      const portalReportMatch = /^\/api\/reports\/([^/]+)$/.exec(path);
      if (method === "GET" && portalReportMatch) {
        let reportType = "";
        try {
          reportType = decodePathParam(portalReportMatch[1]!);
        } catch {
          reportType = "";
        }
        const found = getVerticalReport(state.verticalRegistry, reportType);
        if (found && found.report.portalAllowed) {
          const effective = await effectiveCompanyModules(state, scope.companyId);
          if (effective.verticals[found.manifest.id] === true) {
            const assignments = await state.auth.activeMembershipsForUser(ctx.session.identity.id, scope.companyId);
            allowReport = assignments.some(
              (entry) =>
                entry.verticalId === found.manifest.id &&
                state.auth!.roleAudience(entry.role) === "portal",
            );
          }
        }
      }
      if (!allowSelfService && !allowVertical && !allowReport) {
        throw new AccountingError("E_AUTH_DENIED", "portal role cannot access core accounting routes");
      }
    }

    if (path.startsWith("/api/v/")) {
      const match = getVerticalByApiPath(state.verticalRegistry, path);
      if (match) {
        return await handleModeAVerticalApi(
          state,
          ctx,
          req,
          res,
          scope,
          method,
          path,
          url,
          match,
          portalOnly,
          mutating,
        );
      }
    }

    if (path === "/api/service-principals" || /^\/api\/service-principals\/[^/]+\/(rotate|revoke)$/.test(path)) {
      if (!state.auth || !state.authActive) {
        throw new AccountingError("E_AUTH_DENIED", "service principals require the auth schema module");
      }
      await requireAuthorized(state, ctx, "user:manage", scope.companyId);
      requireOwnerOrSystemAdmin(scope.roles, "service principal management");
      await requireMfaStepUp(state, ctx);
      const actorId = ctx.session?.identity.id ?? null;
      if (path === "/api/service-principals") {
        if (method === "GET") {
          const principals = await state.auth.listServicePrincipals(scope.companyId);
          sendJson(res, 200, {
            ok: true,
            data: { servicePrincipals: principals, principals },
          });
          return true;
        }
        if (method === "POST") {
          const body = await readJsonBody(req);
          const name = asString(body.name, "name")!;
          if (!Array.isArray(body.allowedVerticalIds)) {
            throw new AccountingError("E_CLI_ARGS", "allowedVerticalIds must be a non-empty array");
          }
          const expiresAtRaw = body.expiresAt;
          if (expiresAtRaw !== undefined && expiresAtRaw !== null && typeof expiresAtRaw !== "string") {
            throw new AccountingError("E_CLI_ARGS", "expiresAt must be an ISO timestamp string");
          }
          const created = await state.auth.createServicePrincipal({
            companyId: scope.companyId,
            name,
            allowedVerticalIds: body.allowedVerticalIds as string[],
            ...(typeof expiresAtRaw === "string" ? { expiresAt: expiresAtRaw } : {}),
            actorId,
          });
          sendJson(res, 201, {
            ok: true,
            data: { servicePrincipal: created, ...created },
          });
          return true;
        }
      }
      const spAction = /^\/api\/service-principals\/([^/]+)\/(rotate|revoke)$/.exec(path);
      if (method === "POST" && spAction) {
        const id = decodePathParam(spAction[1]!);
        if (spAction[2] === "rotate") {
          const body = await readJsonBody(req);
          if (body.expiresAt !== undefined && body.expiresAt !== null && typeof body.expiresAt !== "string") {
            throw new AccountingError("E_CLI_ARGS", "expiresAt must be an ISO timestamp string");
          }
          const rotated = await state.auth.rotateServicePrincipalSecret({
            id,
            companyId: scope.companyId,
            actorId,
            ...(typeof body.expiresAt === "string" ? { expiresAt: body.expiresAt } : {}),
          });
          sendJson(res, 200, {
            ok: true,
            data: { servicePrincipal: rotated, ...rotated },
          });
          return true;
        }
        await state.auth.revokeServicePrincipal({ id, companyId: scope.companyId, actorId });
        sendJson(res, 200, { ok: true, data: { id, status: "revoked" } });
        return true;
      }
    }

    const userMembershipsMatch = /^\/api\/users\/([^/]+)\/memberships$/.exec(path);
    if (method === "GET" && userMembershipsMatch) {
      if (!state.auth || !state.authActive) {
        throw new AccountingError("E_AUTH_DENIED", "auth is not enabled");
      }
      await requireAuthorized(state, ctx, "user:manage", scope.companyId);
      requireOwnerOrSystemAdmin(scope.roles, "viewing assignment-level scopes");
      await requireMfaStepUp(state, ctx);
      const userId = decodePathParam(userMembershipsMatch[1]!);
      const memberships = await state.driver.query(
        `SELECT id, company_id, user_id, role, vertical_id, revoked_at, created_at FROM company_memberships WHERE company_id = ${placeholderFor(state.driver, 1)} AND user_id = ${placeholderFor(state.driver, 2)} ORDER BY created_at`,
        [scope.companyId, userId],
      );
      const result: Array<Record<string, unknown>> = [];
      for (const membership of memberships) {
        const scopes = await state.driver.query(
          `SELECT * FROM user_role_scopes WHERE company_id = ${placeholderFor(state.driver, 1)} AND membership_id = ${placeholderFor(state.driver, 2)} ORDER BY created_at, id`,
          [scope.companyId, String(membership.id)],
        );
        result.push({
          id: String(membership.id),
          companyId: String(membership.company_id),
          userId: String(membership.user_id),
          role: String(membership.role),
          verticalId: membership.vertical_id == null ? null : String(membership.vertical_id),
          revokedAt: membership.revoked_at == null ? null : String(membership.revoked_at),
          scopes: scopes.map(mapScopeRow),
        });
      }
      sendJson(res, 200, { ok: true, data: { memberships: result } });
      return true;
    }

    const scopeRouteMatch = /^\/api\/users\/([^/]+)\/memberships\/([^/]+)\/scopes(?:\/([^/]+))?$/.exec(path);
    if (scopeRouteMatch) {
      if (!state.auth || !state.authActive) {
        throw new AccountingError("E_AUTH_DENIED", "auth is not enabled");
      }
      await requireAuthorized(state, ctx, "user:manage", scope.companyId);
      requireOwnerOrSystemAdmin(scope.roles, "assignment-level scope administration");
      await requireMfaStepUp(state, ctx);
      const userId = decodePathParam(scopeRouteMatch[1]!);
      const membershipId = decodePathParam(scopeRouteMatch[2]!);
      const scopeId = scopeRouteMatch[3] ? decodePathParam(scopeRouteMatch[3]) : null;
      const membershipRows = await state.driver.query(
        `SELECT id, company_id, user_id, role, vertical_id, revoked_at FROM company_memberships WHERE id = ${placeholderFor(state.driver, 1)} AND user_id = ${placeholderFor(state.driver, 2)} AND company_id = ${placeholderFor(state.driver, 3)} LIMIT 1`,
        [membershipId, userId, scope.companyId],
      );
      const membership = membershipRows[0];
      if (!membership) throw new AccountingError("E_NOT_FOUND", "membership not found");
      const actorId = ctx.session?.identity.id ?? null;
      if (method === "GET" && !scopeId) {
        const rows = await state.driver.query(
          `SELECT * FROM user_role_scopes WHERE membership_id = ${placeholderFor(state.driver, 1)} AND company_id = ${placeholderFor(state.driver, 2)} ORDER BY created_at, id`,
          [membershipId, scope.companyId],
        );
        sendJson(res, 200, { ok: true, data: { scopes: rows.map(mapScopeRow) } });
        return true;
      }
      if (method === "POST" && !scopeId) {
        if (membership.revoked_at !== null && membership.revoked_at !== undefined) {
          throw new AccountingError("E_CONFLICT", "cannot add assignment-level scopes to a revoked membership");
        }
        const body = await readJsonBody(req);
        const scopeKey = asString(body.scopeKey ?? body.key, "scopeKey")!;
        const scopeValue = asString(body.scopeValue ?? body.value, "scopeValue")!;
        const verticalId = membership.vertical_id == null ? null : String(membership.vertical_id);
        if (!verticalId) {
          throw new AccountingError("E_CLI_ARGS", "assignment-level scopes require a vertical role membership");
        }
        const id = randomBytes(16).toString("hex");
        const nowIso = new Date().toISOString();
        try {
          await state.driver.withTransaction(async (tx) => {
            const p = (index: number) => placeholderFor(tx as never, index);
            const values = [id, membershipId, scope.companyId, userId, verticalId, scopeKey, scopeValue, actorId, nowIso];
            const marks = values.map((_, index) => p(index + 1)).join(", ");
            await tx.execute(
              `INSERT INTO user_role_scopes (id, membership_id, company_id, user_id, vertical_id, scope_key, scope_value, created_by, created_at) VALUES (${marks})`,
              values as never[],
            );
            await appendAuditEventInTransaction(tx, {
              companyId: scope.companyId,
              actorUserId: actorId,
              actorRole: scope.roles[0] ?? "company_owner",
              eventType: "user.scope_added",
              objType: "user_role_scope",
              objId: id,
              summary: { id, userId, membershipId, verticalId, scopeKey, scopeValue },
              occurredAt: nowIso,
            });
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (/unique constraint|duplicate key/i.test(message)) {
            throw new AccountingError("E_CONFLICT", "scope assignment already exists");
          }
          throw error;
        }
        const rows = await state.driver.query(
          `SELECT * FROM user_role_scopes WHERE id = ${placeholderFor(state.driver, 1)}`,
          [id],
        );
        sendJson(res, 201, { ok: true, data: { scope: rows[0] ? mapScopeRow(rows[0]) : null } });
        return true;
      }
      if (method === "DELETE" && scopeId) {
        const rows = await state.driver.query(
          `SELECT * FROM user_role_scopes WHERE id = ${placeholderFor(state.driver, 1)} AND membership_id = ${placeholderFor(state.driver, 2)} AND company_id = ${placeholderFor(state.driver, 3)} LIMIT 1`,
          [scopeId, membershipId, scope.companyId],
        );
        if (!rows[0]) throw new AccountingError("E_NOT_FOUND", "scope assignment not found");
        const deleted = rows[0];
        const nowIso = new Date().toISOString();
        await state.driver.withTransaction(async (tx) => {
          const p = (index: number) => placeholderFor(tx as never, index);
          await tx.execute(
            `DELETE FROM user_role_scopes WHERE id = ${p(1)} AND membership_id = ${p(2)} AND company_id = ${p(3)}`,
            [scopeId, membershipId, scope.companyId] as never[],
          );
          await appendAuditEventInTransaction(tx, {
            companyId: scope.companyId,
            actorUserId: actorId,
            actorRole: scope.roles[0] ?? "company_owner",
            eventType: "user.scope_removed",
            objType: "user_role_scope",
            objId: scopeId,
            summary: {
              id: scopeId,
              userId,
              membershipId,
              scopeKey: String(deleted.scope_key),
              scopeValue: String(deleted.scope_value),
            },
            occurredAt: nowIso,
          });
        });
        sendJson(res, 200, { ok: true, data: { id: scopeId, deleted: true } });
        return true;
      }
      throw new AccountingError("E_CLI_UNSUPPORTED", `unsupported scope operation ${method} ${path}`);
    }

    if (method === "GET" && path === "/api/companies") {
      const companies = await refreshCompanies(state);
      let visible: CompanySummary[] = companies;
      if (state.authActive && state.auth && ctx.session) {
        const [memberships, account] = await Promise.all([
          state.auth.membershipsForUser(ctx.session.identity.id),
          state.auth.getUser(ctx.session.identity.id),
        ]);
        const isAdmin = Boolean(account?.isSystemAdmin);
        const allowed = new Set(memberships.map((entry) => entry.companyId));
        visible = isAdmin ? companies : companies.filter((company) => allowed.has(company.id));
      }
      const responseCompanies = portalOnly
        ? visible.map((company) => ({
            id: company.id,
            slug: company.slug ?? company.id,
            legalName: company.name,
            isDemo: company.isDemo,
          }))
        : visible;
      sendJson(res, 200, { ok: true, data: { companies: responseCompanies, count: responseCompanies.length } });
      return true;
    }
    if (method === "POST" && path === "/api/companies") {
      await requireAuthorized(state, ctx, "company:manage", scope.companyId);
      if (state.authActive) {
        await requireSystemAdmin(state, ctx, "creating a company");
      }
      const body = await readJsonBody(req);
      if (
        Object.prototype.hasOwnProperty.call(body, "isDemo") ||
        Object.prototype.hasOwnProperty.call(body, "is_demo")
      ) {
        throw new AccountingError(
          "E_CLI_ARGS",
          "is_demo is immutable and cannot be supplied through the company API",
        );
      }
      const created = await createCompany(state.driver, {
        ...(asOptionalString(body.id) ? { id: asOptionalString(body.id)! } : {}),
        ...(asOptionalString(body.slug) ? { slug: asOptionalString(body.slug)! } : {}),
        ...(asOptionalString(body.legalName ?? body.name) ? { legalName: asOptionalString(body.legalName ?? body.name)! } : {}),
        ...(asOptionalString(body.baseCurrency) ? { baseCurrency: asOptionalString(body.baseCurrency)! } : {}),
        ...(body.fiscalYearStartMonth !== undefined
          ? { fiscalYearStartMonth: parsePositiveInt(body.fiscalYearStartMonth, "fiscalYearStartMonth")! }
          : {}),
        ...(asOptionalString(body.bookName) ? { bookName: asOptionalString(body.bookName)! } : {}),
      });
      if (state.authActive && state.auth && ctx.session) {
        await state.auth.assignRole({
          companyId: created.company.id,
          userId: ctx.session.identity.id,
          role: "company_owner",
        }).catch(() => undefined);
      }
      state.modules["multi-company"] = true;
      await refreshCompanies(state);
      await broadcast(state, { entityType: "company", type: "reload", companyId: scope.companyId, bookId: scope.bookId });
      sendJson(res, 200, { ok: true, data: created });
      return true;
    }

    const companyPatchMatch = /^\/api\/companies\/([^/]+)$/.exec(path);
    if (method === "PATCH" && companyPatchMatch) {
      const targetId = decodePathParam(companyPatchMatch[1]!);
      await requireAuthorized(state, ctx, "company:manage", targetId);
      const body = await readJsonBody(req);
      if (
        Object.prototype.hasOwnProperty.call(body, "isDemo") ||
        Object.prototype.hasOwnProperty.call(body, "is_demo")
      ) {
        throw new AccountingError(
          "E_CLI_ARGS",
          "is_demo is immutable and cannot be supplied through the company API",
        );
      }
      throw new AccountingError(
        "E_CLI_UNSUPPORTED",
        `PATCH /api/companies/${targetId} is not supported; use PATCH /api/companies/${targetId}/modules`,
      );
    }

    const companyModulesMatch = /^\/api\/companies\/([^/]+)\/modules$/.exec(path);
    if (method === "PATCH" && companyModulesMatch) {
      const targetId = decodePathParam(companyModulesMatch[1]!);
      await requireAuthorized(state, ctx, "company:manage", targetId);
      const allCompanies = await discoverCompanies(state.driver, state.store);
      if (!allCompanies.some((company) => company.id === targetId)) {
        throw new AccountingError("E_COMPANY_NOT_FOUND", `company "${targetId}" does not exist`);
      }
      if (!state.modules.subledgers && (await tableExists(state.driver, "customers"))) {
        state.modules.subledgers = true;
      }
      if (
        state.authActive &&
        state.auth &&
        ctx.session &&
        state.auth.isMfaEnabled(ctx.session.identity.id) &&
        ctx.session.mfaVerified !== true
      ) {
        throw new AccountingError(
          "E_MFA_REQUIRED",
          "MFA verification is required before changing company modules",
        );
      }
      const body = await readJsonBody(req);
      const registeredIds = state.verticalRegistry.manifests.map((manifest) => manifest.id);
      const patch = validateCompanyModulePatch(body, registeredIds);
      const current = await readStoredCompanyModules(state.driver, targetId);
      const nextVerticals: Record<string, boolean> = { ...current.verticals };
      for (const [verticalId, enabled] of Object.entries(patch.verticals ?? {})) {
        nextVerticals[verticalId] = enabled;
      }
      const storedNext = parseCompanyOptionalModules({
        inventory: patch.inventory ?? current.inventory,
        payroll: patch.payroll ?? current.payroll,
        projects: patch.projects ?? current.projects,
        selfEmployedTax: patch.selfEmployedTax ?? current.selfEmployedTax,
        verticals: nextVerticals,
      });
      const next: CompanyOptionalModules = resolveEffectiveModules({
        buildFlags: { ...BUILD_FLAGS, verticals: registeredIds },
        companyModules: storedNext,
        installedModules: state.modules,
        registeredVerticalIds: registeredIds,
      });
      for (const key of ["inventory", "payroll", "projects", "selfEmployedTax"] as CompanyModuleKey[]) {
        if (patch[key] !== true) continue;
        if (!buildFlagForModule(key, BUILD_FLAGS)) {
          throw new AccountingError(
            "E_MODULE_DISABLED",
            `optional module "${key}" is not compiled into this build`,
          );
        }
        if (key === "inventory" || key === "payroll" || key === "projects") {
          if (state.modules.subledgers !== true) {
            throw new AccountingError(
              "E_MODULE_DISABLED",
              `optional module "${key}" requires the subledgers schema module`,
            );
          }
        }
      }
      for (const [verticalId, enabled] of Object.entries(patch.verticals ?? {})) {
        if (!registeredIds.includes(verticalId)) {
          throw new AccountingError(
            "E_MODULE_DISABLED",
            `vertical "${verticalId}" is not compiled into this build`,
          );
        }
        if (enabled && state.modules.subledgers !== true) {
          throw new AccountingError(
            "E_MODULE_DISABLED",
            `vertical "${verticalId}" requires the subledgers schema module`,
          );
        }
      }
      await assertModuleDisableAllowed(state.driver, targetId, current, next);
      for (const [verticalId, enabled] of Object.entries(patch.verticals ?? {})) {
        if (!enabled && current.verticals[verticalId] === true) {
          const manifest = getVerticalManifestById(state.verticalRegistry, verticalId);
          if (manifest?.checkDisableBlockers) {
            const book = await state.store.getBook(undefined, targetId);
            const reason = await manifest.checkDisableBlockers(state.driver, {
              companyId: targetId,
              bookId: book?.id ?? "",
            });
            if (reason) {
              throw new AccountingError(
                "E_MODULE_DEPENDENCY_BLOCKED",
                `cannot disable vertical "${verticalId}": ${reason}`,
                { module: verticalId, reason },
              );
            }
          }
        }
      }
      for (const key of ["inventory", "payroll", "projects"] as const) {
        if (patch[key] === true && current[key] !== true) {
          await applyOptionalSchema(state.driver, [key]);
        }
      }
      await writeStoredCompanyModules(state.driver, targetId, storedNext);
      await recordAuditEvent(state, ctx, targetId, "company.modules_updated", "company", targetId, {
        companyId: targetId,
        previous: current,
        next,
        buildFlags: buildFlagsPayload(),
      });
      await broadcast(state, { entityType: "company", type: "reload", companyId: targetId });
      const effective = await effectiveCompanyModules(state, targetId);
      sendJson(res, 200, {
        ok: true,
        data: {
          companyId: targetId,
          companyModules: wireCompanyModules(effective),
          stored: wireCompanyModules(storedNext),
          buildFlags: buildFlagsPayload(),
        },
      });
      return true;
    }

    if (method === "GET" && path === "/api/portfolio") {
      await requireAuthorized(state, ctx, "report:read", scope.companyId);
      const allCompanies = await refreshCompanies(state);
      let visible = allCompanies;
      if (state.authActive && state.auth && ctx.session) {
        const account = await state.auth.getUser(ctx.session.identity.id);
        const isAdmin = Boolean(account?.isSystemAdmin);
        if (!isAdmin) {
          const readable: CompanySummary[] = [];
          for (const company of allCompanies) {
            if (
              await state.auth.can(ctx.session.identity, "report:read", {
                companyId: company.id,
              })
            ) {
              readable.push(company);
            }
          }
          visible = readable;
        }
      }
      const portfolio = await buildOwnerPortfolio({
        driver: state.driver,
        companies: visible.map((company) => ({
          id: company.id,
          name: company.name,
          isDemo: company.isDemo,
        })),
        installedModules: state.modules,
      });
      sendJson(res, 200, { ok: true, data: portfolio });
      return true;
    }

    if (path === "/api/branding" || path === "/api/branding/logo") {
      const branding = await import("./branding.js");
      if (method === "GET" && path === "/api/branding") {
        const isPortalOnly = Boolean(
          state.authActive && state.auth && ctx.session && state.auth.isPortalOnly(scope.roles),
        );
        if (!isPortalOnly) await requireAuthorized(state, ctx, "report:read", scope.companyId);
        const record = await branding.getBranding(state.driver, { companyId: scope.companyId });
        if (isPortalOnly) {
          const recordTyped = record as unknown as Record<string, unknown>;
          sendJson(res, 200, {
            ok: true,
            data: {
              branding: {
                displayName: recordTyped.displayName ?? null,
                wordmark: recordTyped.wordmark ?? recordTyped.displayName ?? null,
                logoSvg: recordTyped.logoSvg ?? null,
                accentColor: recordTyped.accentColor ?? null,
              },
            },
          });
        } else {
          sendJson(res, 200, { ok: true, data: { branding: record } });
        }
        return true;
      }
      if (method === "PUT" && path === "/api/branding") {
        await requireAuthorized(state, ctx, "company:manage", scope.companyId);
        const body = await readJsonBody(req);
        const allowed = new Set([
          "expectedVersion", "displayName", "legalName", "addressLines", "email", "phone", "website", "taxId",
          "invoiceFooter", "invoiceTerms", "paymentInstructions", "invoicePrefix", "invoiceNumberPattern", "accentColor",
        ]);
        for (const key of Object.keys(body)) {
          if (!allowed.has(key)) throw new AccountingError("E_CLI_ARGS", `unknown branding field "${key}"`);
        }
        const expectedVersion = parsePositiveInt(body.expectedVersion, "expectedVersion");
        const brandingText = (value: unknown, label: string): string | null => {
          if (value === null) return null;
          if (typeof value !== "string") throw new AccountingError("E_CLI_ARGS", `${label} must be a string`);
          return value;
        };
        let addressLines: string[] | null | undefined;
        if (body.addressLines !== undefined) {
          if (body.addressLines === null) addressLines = null;
          else if (!Array.isArray(body.addressLines) || body.addressLines.some((item) => typeof item !== "string")) {
            throw new AccountingError("E_CLI_ARGS", "addressLines must be an array of strings");
          } else addressLines = body.addressLines as string[];
        }
        const record = await branding.setBranding(state.driver, {
          companyId: scope.companyId,
          ...(expectedVersion !== undefined ? { expectedVersion } : {}),
          ...(body.displayName !== undefined ? { displayName: brandingText(body.displayName, "displayName") } : {}),
          ...(body.legalName !== undefined ? { legalName: brandingText(body.legalName, "legalName") } : {}),
          ...(addressLines !== undefined ? { addressLines } : {}),
          ...(body.email !== undefined ? { email: brandingText(body.email, "email") } : {}),
          ...(body.phone !== undefined ? { phone: brandingText(body.phone, "phone") } : {}),
          ...(body.website !== undefined ? { website: brandingText(body.website, "website") } : {}),
          ...(body.taxId !== undefined ? { taxId: brandingText(body.taxId, "taxId") } : {}),
          ...(body.invoiceFooter !== undefined ? { invoiceFooter: brandingText(body.invoiceFooter, "invoiceFooter") } : {}),
          ...(body.invoiceTerms !== undefined ? { invoiceTerms: brandingText(body.invoiceTerms, "invoiceTerms") } : {}),
          ...(body.paymentInstructions !== undefined ? { paymentInstructions: brandingText(body.paymentInstructions, "paymentInstructions") } : {}),
          ...(body.invoicePrefix !== undefined ? { invoicePrefix: brandingText(body.invoicePrefix, "invoicePrefix") } : {}),
          ...(body.invoiceNumberPattern !== undefined ? { invoiceNumberPattern: brandingText(body.invoiceNumberPattern, "invoiceNumberPattern") } : {}),
          ...(body.accentColor !== undefined ? { accentColor: brandingText(body.accentColor, "accentColor") } : {}),
        });
        await recordAuditEvent(state, ctx, scope.companyId, "branding.updated", "company_branding", scope.companyId, {
          version: record.version,
          hasLogo: Boolean(record.logoSha256),
        });
        sendJson(res, 200, { ok: true, data: { branding: record } });
        return true;
      }
      if (method === "POST" && path === "/api/branding/logo") {
        await requireAuthorized(state, ctx, "company:manage", scope.companyId);
        const body = await readJsonBody(req);
        for (const forbidden of ["src", "url", "imageUrl", "uri", "href"]) {
          if (body[forbidden] !== undefined) {
            throw new AccountingError("E_BRANDING_INVALID", `logo ${forbidden} is not accepted; supply inline SVG or base64 SVG`);
          }
        }
        const allowed = new Set(["svg", "base64", "alt", "maxHeight", "monochrome", "expectedVersion"]);
        for (const key of Object.keys(body)) {
          if (!allowed.has(key)) throw new AccountingError("E_CLI_ARGS", `unknown logo field "${key}"`);
        }
        if (body.svg === undefined && body.base64 === undefined) {
          throw new AccountingError("E_BRANDING_INVALID", "svg or base64 is required");
        }
        const expectedVersion = parsePositiveInt(body.expectedVersion, "expectedVersion");
        const maxHeight = body.maxHeight === undefined ? undefined : parsePositiveInt(body.maxHeight, "maxHeight");
        const record = await branding.setBrandingLogo(state.driver, {
          companyId: scope.companyId,
          ...(body.svg !== undefined ? { svg: body.svg as string } : {}),
          ...(body.base64 !== undefined ? { base64: body.base64 as string } : {}),
          ...(body.alt !== undefined ? { alt: body.alt === null ? null : asString(body.alt, "alt")! } : {}),
          ...(maxHeight !== undefined ? { maxHeight } : {}),
          ...(body.monochrome !== undefined ? { monochrome: booleanValue(body.monochrome) } : {}),
          ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        });
        await recordAuditEvent(state, ctx, scope.companyId, "branding.logo.updated", "company_branding", scope.companyId, {
          version: record.version,
          logoSha256: record.logoSha256,
          bytes: record.logoSvg ? Buffer.byteLength(record.logoSvg, "utf8") : 0,
        });
        sendJson(res, 200, { ok: true, data: { branding: record } });
        return true;
      }
      if (method === "DELETE" && path === "/api/branding/logo") {
        await requireAuthorized(state, ctx, "company:manage", scope.companyId);
        const body = await readJsonBody(req);
        const expectedVersion = parsePositiveInt(body.expectedVersion, "expectedVersion");
        const record = await branding.clearBrandingLogo(state.driver, {
          companyId: scope.companyId,
          ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        });
        await recordAuditEvent(state, ctx, scope.companyId, "branding.logo.cleared", "company_branding", scope.companyId, {
          version: record.version,
        });
        sendJson(res, 200, { ok: true, data: { branding: record } });
        return true;
      }
    }

    if (path === "/api/demo" || path === "/api/demo/status" || path === "/api/demo/create" || path === "/api/demo/reset") {
      if (BUILD_FLAGS.enterpriseDemo === true) {
        const suite = await loadEnterpriseDemoSuite();
        if (suite) {
          const requireDemoAdmin = async (): Promise<void> => {
            if (state.authActive) {
              await requireSystemAdmin(state, ctx, "demo administration");
            } else {
              await requireAuthorized(state, ctx, "company:manage", scope.companyId);
            }
          };
          const demoActor = state.authActive && ctx.session
            ? { actorId: ctx.session.identity.id, actorRoles: ["system_admin"] }
            : {};
          const broadcastSuite = async (): Promise<void> => {
            for (const id of suite.LA_DEMO_COMPANY_IDS) {
              await broadcast(state, { entityType: "company", type: "reload", companyId: id });
            }
            await broadcast(state, { entityType: "company", type: "reload", companyId: scope.companyId, bookId: scope.bookId });
          };
          if (method === "GET" && path === "/api/demo/status") {
            if (state.authActive && !(await sessionGlobalSystemAdmin(state, ctx))) {
              let allowedDemoRead = false;
              if (state.auth && ctx.session) {
                for (const companyId of suite.LA_DEMO_COMPANY_IDS) {
                  if (await state.auth.can(ctx.session.identity, "report:read", { companyId })) {
                    allowedDemoRead = true;
                    break;
                  }
                }
              }
              if (!allowedDemoRead) {
                throw new AccountingError(
                  "E_AUTH_DENIED",
                  "demo status requires system_admin or membership on a demo company",
                );
              }
            }
            const status = await suite.laDemoSuiteStatus(state.driver);
            sendJson(res, 200, { ok: true, data: { status, isDemo: status.isDemo && status.seeded, suite: status } });
            return true;
          }
          if (method === "POST" && path === "/api/demo/create") {
            await requireDemoAdmin();
            const body = await readJsonBody(req);
            const allowed = new Set(["asOf", "assignEmail", "confirm"]);
            for (const key of Object.keys(body)) {
              if (!allowed.has(key)) throw new AccountingError("E_CLI_ARGS", `unknown demo field "${key}"`);
            }
            const asOf = asOptionalString(body.asOf);
            const assignEmail = asOptionalString(body.assignEmail);
            const result = await suite.createLaDemoSuite(state.driver, state.store, {
              ...(asOf ? { asOf } : {}),
              ...(assignEmail ? { assignEmail } : {}),
              ...(body.confirm !== undefined ? { confirm: booleanValue(body.confirm) } : {}),
              ...demoActor,
            });
            state.modules["multi-company"] = true;
            state.modules.subledgers = true;
            state.modules["advanced-gl"] = true;
            state.modules.ai = true;
            await refreshCompanies(state);
            const demoAuditCompany = await nonDemoAuditCompany(state, scope.companyId);
            await recordAuditEvent(state, ctx, demoAuditCompany, "demo.seeded", "company", "la-demo-suite", {
              suite: true,
              created: result.created,
              existing: result.existing,
              companyIds: suite.LA_DEMO_COMPANY_IDS,
              timings: result.timings,
              status: result.status.companyStatus,
            });
            await broadcastSuite();
            sendJson(res, 200, { ok: true, data: { ...result, isDemo: true } });
            return true;
          }
          if (method === "POST" && path === "/api/demo/reset") {
            await requireDemoAdmin();
            const body = await readJsonBody(req);
            const allowed = new Set(["asOf", "assignEmail", "confirm"]);
            for (const key of Object.keys(body)) {
              if (!allowed.has(key)) throw new AccountingError("E_CLI_ARGS", `unknown demo field "${key}"`);
            }
            if (body.confirm !== true) {
              throw new AccountingError("E_CLI_ARGS", "demo reset requires confirm:true");
            }
            const asOf = asOptionalString(body.asOf);
            const assignEmail = asOptionalString(body.assignEmail);
            const result = await suite.resetLaDemoSuite(state.driver, state.store, {
              ...(asOf ? { asOf } : {}),
              ...(assignEmail ? { assignEmail } : {}),
              confirm: true,
              ...demoActor,
            });
            await refreshCompanies(state);
            const demoAuditCompany = await nonDemoAuditCompany(state, scope.companyId);
            await recordAuditEvent(state, ctx, demoAuditCompany, "demo.reset", "company", "la-demo-suite", {
              suite: true,
              companyIds: suite.LA_DEMO_COMPANY_IDS,
              timings: result.timings,
              status: result.status.companyStatus,
            });
            await broadcastSuite();
            sendJson(res, 200, { ok: true, data: { ...result, isDemo: true } });
            return true;
          }
          if (method === "DELETE" && path === "/api/demo") {
            await requireDemoAdmin();
            const body = await readJsonBody(req);
            const allowed = new Set(["confirm"]);
            for (const key of Object.keys(body)) {
              if (!allowed.has(key)) throw new AccountingError("E_CLI_ARGS", `unknown demo field "${key}"`);
            }
            if (body.confirm !== true) {
              throw new AccountingError("E_CLI_ARGS", "demo remove requires confirm:true");
            }
            const result = await suite.removeLaDemoSuite(state.driver, state.store, {
              confirm: true,
              ...demoActor,
            });
            await refreshCompanies(state);
            const demoAuditCompany = await nonDemoAuditCompany(state, scope.companyId);
            await recordAuditEvent(state, ctx, demoAuditCompany, "demo.removed", "company", "la-demo-suite", {
              suite: true,
              removedCompanyIds: result.removedCompanyIds,
              skippedProductionIds: result.skippedProductionIds,
              deletedRows: result.deletedRows,
              deletedUsers: result.deletedUsers,
            });
            await broadcastSuite();
            sendJson(res, 200, { ok: true, data: { ...result, isDemo: false } });
            return true;
          }
        }
      }
      const demo = await import("./demo-company.js");
      const requireDemoAdmin = async (): Promise<void> => {
        if (state.authActive) {
          await requireSystemAdmin(state, ctx, "demo administration");
        } else {
          await requireAuthorized(state, ctx, "company:manage", scope.companyId);
        }
      };
      const demoActor = state.authActive && ctx.session
        ? { actorId: ctx.session.identity.id, actorRoles: ["system_admin"] }
        : {};
      if (method === "GET" && path === "/api/demo/status") {
        if (state.authActive) {
          if (!(await sessionGlobalSystemAdmin(state, ctx))) {
            await requireAuthorized(state, ctx, "report:read", demo.EXAMPLE_COMPANY_ID);
          }
        }
        const status = await demo.demoStatus(state.driver, state.store, { companyId: demo.EXAMPLE_COMPANY_ID });
        sendJson(res, 200, { ok: true, data: { status, isDemo: status.isDemo && status.seeded } });
        return true;
      }
      if (method === "POST" && path === "/api/demo/create") {
        await requireDemoAdmin();
        const body = await readJsonBody(req);
        const allowed = new Set(["asOf", "assignEmail", "confirm"]);
        for (const key of Object.keys(body)) {
          if (!allowed.has(key)) throw new AccountingError("E_CLI_ARGS", `unknown demo field "${key}"`);
        }
        const asOf = asOptionalString(body.asOf);
        const assignEmail = asOptionalString(body.assignEmail);
        const result = await demo.createDemoCompany(state.driver, state.store, {
          companyId: demo.EXAMPLE_COMPANY_ID,
          ...(asOf ? { asOf } : {}),
          ...(assignEmail ? { assignEmail } : {}),
          ...demoActor,
          ...(body.confirm !== undefined ? { confirm: booleanValue(body.confirm) } : {}),
        });
        state.modules["multi-company"] = true;
        state.modules.subledgers = true;
        state.modules["advanced-gl"] = true;
        state.modules.ai = true;
        await refreshCompanies(state);
        const demoAuditCompany = await nonDemoAuditCompany(state, scope.companyId);
        await recordAuditEvent(state, ctx, demoAuditCompany, "demo.seeded", "company", demo.EXAMPLE_COMPANY_ID, {
          created: result.created,
          asOf: result.status.asOf,
          counts: result.status.counts,
        });
        await broadcast(state, { entityType: "company", type: "reload", companyId: scope.companyId, bookId: scope.bookId });
        await broadcast(state, { entityType: "company", type: "reload", companyId: demo.EXAMPLE_COMPANY_ID });
        sendJson(res, 200, { ok: true, data: { ...result, isDemo: true } });
        return true;
      }
      if (method === "POST" && path === "/api/demo/reset") {
        await requireDemoAdmin();
        const body = await readJsonBody(req);
        const allowed = new Set(["asOf", "assignEmail", "confirm"]);
        for (const key of Object.keys(body)) {
          if (!allowed.has(key)) throw new AccountingError("E_CLI_ARGS", `unknown demo field "${key}"`);
        }
        if (body.confirm !== true) {
          throw new AccountingError("E_CLI_ARGS", "demo reset requires confirm:true");
        }
        const asOf = asOptionalString(body.asOf);
        const assignEmail = asOptionalString(body.assignEmail);
        const result = await demo.resetDemoCompany(state.driver, state.store, {
          companyId: demo.EXAMPLE_COMPANY_ID,
          ...(asOf ? { asOf } : {}),
          confirm: true,
          ...(assignEmail ? { assignEmail } : {}),
          ...demoActor,
        });
        await refreshCompanies(state);
        const demoAuditCompany = await nonDemoAuditCompany(state, scope.companyId);
        await recordAuditEvent(state, ctx, demoAuditCompany, "demo.reset", "company", demo.EXAMPLE_COMPANY_ID, {
          asOf: result.status.asOf,
          counts: result.status.counts,
        });
        await broadcast(state, { entityType: "company", type: "reload", companyId: demo.EXAMPLE_COMPANY_ID });
        sendJson(res, 200, { ok: true, data: { ...result, isDemo: true } });
        return true;
      }
      if (method === "DELETE" && path === "/api/demo") {
        await requireDemoAdmin();
        const body = await readJsonBody(req);
        const allowed = new Set(["confirm"]);
        for (const key of Object.keys(body)) {
          if (!allowed.has(key)) throw new AccountingError("E_CLI_ARGS", `unknown demo field "${key}"`);
        }
        if (body.confirm !== true) {
          throw new AccountingError("E_CLI_ARGS", "demo remove requires confirm:true");
        }
        const result = await demo.removeDemoCompany(state.driver, state.store, {
          companyId: demo.EXAMPLE_COMPANY_ID,
          confirm: true,
          ...demoActor,
        });
        await refreshCompanies(state);
        const demoAuditCompany = await nonDemoAuditCompany(state, scope.companyId);
        await recordAuditEvent(state, ctx, demoAuditCompany, "demo.removed", "company", demo.EXAMPLE_COMPANY_ID, {
          removed: result.removed,
          deletedRows: result.deletedRows,
        });
        await broadcast(state, { entityType: "company", type: "reload", companyId: demo.EXAMPLE_COMPANY_ID });
        await broadcast(state, { entityType: "company", type: "reload", companyId: scope.companyId, bookId: scope.bookId });
        sendJson(res, 200, { ok: true, data: { ...result, isDemo: false } });
        return true;
      }
    }

    if (method === "GET" && path === "/api/coa") {
      sendJson(res, 200, { ok: true, data: { templates: listCoaTemplates() } });
      return true;
    }
    if (method === "POST" && path === "/api/coa/apply") {
      const body = await readJsonBody(req);
      const template = asString(body.templateId ?? body.template, "templateId");
      await requireAuthorized(state, ctx, "coa:apply", scope.companyId);
      const result = await applyCoaTemplate(state.store, template!, {
        bookId: scope.bookId,
        companyId: scope.companyId,
      });
      const accounts = await state.store.listAccounts(scope.bookId, { companyId: scope.companyId, includeArchived: true });
      await broadcast(state, { entityType: "account", type: "reload", companyId: scope.companyId, bookId: scope.bookId });
      sendJson(res, 200, { ok: true, data: { ...result, accounts: accounts.map(wireAccount) } });
      return true;
    }

    if (method === "GET" && path === "/api/accounts") {
      await requireAuthorized(state, ctx, "account:read", scope.companyId);
      const includeArchived = url.searchParams.get("includeArchived") !== "false";
      const accounts = await state.store.listAccounts(scope.bookId, {
        companyId: scope.companyId,
        includeArchived,
      });
      sendJson(res, 200, { ok: true, data: { accounts: accounts.map(wireAccount) } });
      return true;
    }
    if (method === "POST" && path === "/api/accounts") {
      const body = await readJsonBody(req);
      await requireAuthorized(state, ctx, "account:manage", scope.companyId);
      const commodityId = asOptionalString(body.commodityId) ?? (await state.store.getDefaultCommodity(scope.companyId)).id;
      const parentRef = asOptionalString(body.parentId ?? body.parent);
      let parentId: string | null = null;
      if (parentRef) {
        const parent = await state.store.resolveAccount(scope.bookId, parentRef, scope.companyId);
        if (!parent) throw new AccountingError("E_ACCOUNT_NOT_FOUND", `parent account "${parentRef}" does not exist`);
        parentId = parent.id;
      }
      const created = await state.store.createAccount({
        companyId: scope.companyId,
        bookId: scope.bookId,
        code: asOptionalString(body.code) ?? null,
        name: asString(body.name, "name")!,
        accountType: asString(body.accountType ?? body.type, "accountType")!,
        commodityId,
        ...(body.commodityScu !== undefined ? { commodityScu: String(body.commodityScu) } : {}),
        parentId,
        description: asOptionalString(body.description) ?? null,
        hidden: body.hidden === undefined ? false : booleanValue(body.hidden),
        placeholder: body.placeholder === undefined ? false : booleanValue(body.placeholder),
        ...(asOptionalString(body.normalBalance) ? { normalBalance: asOptionalString(body.normalBalance)! } : {}),
      });
      const wire = wireAccount(created);
      await broadcast(state, { entityType: "account", type: "created", entity: wire, companyId: scope.companyId, bookId: scope.bookId });
      sendJson(res, 200, { ok: true, data: { account: wire } });
      return true;
    }

    const accountMatch = /^\/api\/accounts\/([^/]+)(?:\/(archive))?$/.exec(path);
    if (accountMatch) {
      const accountId = decodePathParam(accountMatch[1]!);
      if (method === "GET" && !accountMatch[2]) {
        await requireAuthorized(state, ctx, "account:read", scope.companyId);
        const existing = await state.store.getAccount(accountId, { companyId: scope.companyId, bookId: scope.bookId });
        if (!existing) throw new AccountingError("E_ACCOUNT_NOT_FOUND", `account "${accountId}" does not exist`);
        sendJson(res, 200, { ok: true, data: { account: wireAccount(existing) } });
        return true;
      }
      if (method === "PATCH" && !accountMatch[2]) {
        const body = await readJsonBody(req);
        await requireAuthorized(state, ctx, "account:manage", scope.companyId);
        const existing = await state.store.getAccount(accountId, { companyId: scope.companyId, bookId: scope.bookId });
        if (!existing) throw new AccountingError("E_ACCOUNT_NOT_FOUND", `account "${accountId}" does not exist`);
        let parentId: string | null | undefined;
        if (body.parentId !== undefined || body.parent !== undefined) {
          const raw = body.parentId ?? body.parent;
          if (raw === null || raw === "" || raw === "none") parentId = null;
          else {
            const parent = await state.store.resolveAccount(scope.bookId, String(raw), scope.companyId);
            if (!parent) throw new AccountingError("E_ACCOUNT_NOT_FOUND", `parent account "${String(raw)}" does not exist`);
            parentId = parent.id;
          }
        }
        const expectedVersion = parsePositiveInt(body.expectedVersion, "expectedVersion");
        const updated = await state.store.updateAccount({
          id: existing.id,
          companyId: scope.companyId,
          bookId: scope.bookId,
          ...(body.code !== undefined ? { code: body.code === null ? null : String(body.code) } : {}),
          ...(body.name !== undefined ? { name: asString(body.name, "name")! } : {}),
          ...(body.accountType !== undefined || body.type !== undefined
            ? { accountType: asString(body.accountType ?? body.type, "accountType")! }
            : {}),
          ...(body.description !== undefined ? { description: body.description === null ? null : String(body.description) } : {}),
          ...(body.normalBalance !== undefined ? { normalBalance: asString(body.normalBalance, "normalBalance")! } : {}),
          ...(body.hidden !== undefined ? { hidden: booleanValue(body.hidden) } : {}),
          ...(body.placeholder !== undefined ? { placeholder: booleanValue(body.placeholder) } : {}),
          ...(parentId !== undefined ? { parentId } : {}),
          ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        });
        const wire = wireAccount(updated);
        await broadcast(state, { entityType: "account", type: "updated", entity: wire, companyId: scope.companyId, bookId: scope.bookId });
        sendJson(res, 200, { ok: true, data: { account: wire } });
        return true;
      }
      if (method === "POST" && accountMatch[2] === "archive") {
        const body = await readJsonBody(req);
        await requireAuthorized(state, ctx, "account:manage", scope.companyId);
        const existing = await state.store.getAccount(accountId, { companyId: scope.companyId, bookId: scope.bookId });
        if (!existing) throw new AccountingError("E_ACCOUNT_NOT_FOUND", `account "${accountId}" does not exist`);
        const expectedVersion = parsePositiveInt(body.expectedVersion, "expectedVersion");
        const archived = await state.store.archiveAccount(existing.id, {
          companyId: scope.companyId,
          bookId: scope.bookId,
          ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        });
        const wire = wireAccount(archived);
        await broadcast(state, { entityType: "account", type: "updated", entity: wire, companyId: scope.companyId, bookId: scope.bookId });
        sendJson(res, 200, { ok: true, data: { account: wire } });
        return true;
      }
    }

    if (method === "GET" && path === "/api/transactions") {
      await requireAuthorized(state, ctx, "journal:read", scope.companyId);
      const statuses = parseStatusList(url.searchParams.get("status") ?? url.searchParams.get("statuses") ?? undefined);
      const limitRaw = url.searchParams.get("limit");
      const limit = limitRaw ? parsePositiveInt(limitRaw, "limit") : 100;
      const cursor = url.searchParams.get("cursor") ?? undefined;
      const fromDate = url.searchParams.get("from") ?? url.searchParams.get("fromDate") ?? undefined;
      const toDate = url.searchParams.get("to") ?? url.searchParams.get("toDate") ?? undefined;
      const accountRef = url.searchParams.get("account") ?? url.searchParams.get("accountId") ?? undefined;
      let accountId: string | undefined;
      if (accountRef) {
        const account = await state.store.resolveAccount(scope.bookId, accountRef, scope.companyId);
        if (!account) throw new AccountingError("E_ACCOUNT_NOT_FOUND", `account "${accountRef}" does not exist`);
        accountId = account.id;
      }
      const q = url.searchParams.get("q") ?? undefined;
      const currencyId = url.searchParams.get("currency") ?? url.searchParams.get("currencyId") ?? undefined;
      const transactions = await state.store.listTransactions(scope.bookId, {
        companyId: scope.companyId,
        ...(statuses ? { statuses } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(cursor ? { cursor } : {}),
        ...(fromDate ? { fromDate } : {}),
        ...(toDate ? { toDate } : {}),
        ...(accountId ? { accountId } : {}),
        ...(q ? { q } : {}),
        ...(currencyId ? { currencyId } : {}),
      });
      const nextCursor =
        limit !== undefined && transactions.length === limit
          ? Buffer.from(`o:${((cursor ? Number(Buffer.from(cursor, "base64url").toString("utf8").slice(2)) : 0) || 0) + transactions.length}`, "utf8").toString("base64url")
          : undefined;
      sendJson(res, 200, {
        ok: true,
        data: { transactions: transactions.map(wireTransaction), count: transactions.length, ...(nextCursor ? { nextCursor } : {}) },
      });
      return true;
    }

    if (method === "POST" && path === "/api/transactions/draft") {
      const body = await readJsonBody(req);
      await requireAuthorized(state, ctx, "journal:draft", scope.companyId);
      const currencyRef = asOptionalString(body.currency);
      const commodity = currencyRef
        ? await state.store.getCommodity(currencyRef, scope.companyId)
        : await state.store.getDefaultCommodity(scope.companyId);
      if (!commodity) throw new AccountingError("E_COMPANY_NOT_FOUND", `currency "${currencyRef}" does not exist`);
      const splits = await parseUiSplits(state, scope.bookId, scope.companyId, body.splits ?? body.lines);
      const created = await state.store.createTransaction({
        companyId: scope.companyId,
        bookId: scope.bookId,
        currencyId: commodity.id,
        postDate: asOptionalString(body.postDate) ?? new Date().toISOString().slice(0, 10),
        description: asOptionalString(body.description) ?? null,
        num: asOptionalString(body.num) ?? null,
        status: "draft",
        idempotencyKey: asOptionalString(body.idempotencyKey) ?? null,
        createdBy: ctx.session?.identity.id ?? "local",
        splits,
      });
      const wire = wireTransaction(created);
      await broadcast(state, { entityType: "transaction", type: "created", entity: wire, companyId: scope.companyId, bookId: scope.bookId });
      sendJson(res, 200, { ok: true, data: { transaction: wire } });
      return true;
    }

    const txActionMatch = /^\/api\/transactions\/([^/]+)(?:\/(approve|post|reverse|void))?$/.exec(path);
    if (txActionMatch) {
      const txId = decodePathParam(txActionMatch[1]!);
      const action = txActionMatch[2];
      if (method === "GET" && !action) {
        await requireAuthorized(state, ctx, "journal:read", scope.companyId);
        const tx = await state.store.getTransaction(txId, { companyId: scope.companyId, bookId: scope.bookId });
        if (!tx) throw new AccountingError("E_TX_NOT_FOUND", `transaction "${txId}" does not exist`);
        sendJson(res, 200, { ok: true, data: { transaction: wireTransaction(tx) } });
        return true;
      }
      if (method === "PATCH" && !action) {
        await requireAuthorized(state, ctx, "journal:draft", scope.companyId);
        const body = await readJsonBody(req);
        const existing = await state.store.getTransaction(txId, { companyId: scope.companyId, bookId: scope.bookId });
        if (!existing) throw new AccountingError("E_TX_NOT_FOUND", `transaction "${txId}" does not exist`);
        const expectedVersion = parsePositiveInt(body.expectedVersion, "expectedVersion");
        const splits = body.splits !== undefined || body.lines !== undefined
          ? await parseUiSplits(state, scope.bookId, scope.companyId, body.splits ?? body.lines)
          : undefined;
        let currencyId: string | undefined;
        if (body.currency !== undefined || body.currencyId !== undefined) {
          const ref = asOptionalString(body.currencyId ?? body.currency);
          if (ref) {
            const commodity = await state.store.getCommodity(ref, scope.companyId);
            if (!commodity) throw new AccountingError("E_COMPANY_NOT_FOUND", `currency "${ref}" does not exist`);
            currencyId = commodity.id;
          }
        }
        let attachmentList: string[] | undefined;
        if (body.attachments !== undefined) {
          if (!Array.isArray(body.attachments) || body.attachments.some((item) => typeof item !== "string" || !/^[0-9a-f]{64}$/i.test(item))) {
            throw new AccountingError("E_CLI_ARGS", "attachments must be an array of 64-char SHA-256 hex digests");
          }
          attachmentList = body.attachments.map((item) => String(item).toLowerCase());
        }
        const updated = await state.store.updateDraft(
          existing.id,
          {
            ...(body.description !== undefined ? { description: body.description === null ? null : String(body.description) } : {}),
            ...(body.num !== undefined ? { num: body.num === null ? null : String(body.num) } : {}),
            ...(body.postDate !== undefined ? { postDate: asString(body.postDate, "postDate")! } : {}),
            ...(currencyId ? { currencyId } : {}),
            ...(body.idempotencyKey !== undefined ? { idempotencyKey: body.idempotencyKey === null ? null : String(body.idempotencyKey) } : {}),
            ...(attachmentList ? { attachments: attachmentList } : {}),
            ...(splits ? { splits } : {}),
            ...(expectedVersion !== undefined ? { expectedVersion } : {}),
            actor: ctx.session?.identity.id ?? null,
            ...roleOptions(state.authActive, scope.roles),
          },
          { companyId: scope.companyId, bookId: scope.bookId },
        );
        const wire = wireTransaction(updated);
        await broadcast(state, { entityType: "transaction", type: "updated", entity: wire, companyId: scope.companyId, bookId: scope.bookId });
        sendJson(res, 200, { ok: true, data: { transaction: wire } });
        return true;
      }
      if (method === "POST" && action) {
        const actionPermission =
          action === "approve" ? "journal:approve" : action === "void" ? "journal:draft" : "journal:post";
        await requireAuthorized(state, ctx, actionPermission, scope.companyId, { creatorId: "__pending_creator__" });
        const body = await readJsonBody(req);
        const existing = await state.store.getTransaction(txId, { companyId: scope.companyId, bookId: scope.bookId });
        if (!existing) throw new AccountingError("E_TX_NOT_FOUND", `transaction "${txId}" does not exist`);
        if (action === "approve") {
          await requireAuthorized(state, ctx, "journal:approve", scope.companyId, { creatorId: existing.createdBy });
          const expectedVersion = parsePositiveInt(body.expectedVersion, "expectedVersion");
          const approved = await state.store.approveTransaction(existing.id, {
            companyId: scope.companyId,
            bookId: scope.bookId,
            approvedBy: ctx.session?.identity.id ?? null,
            ...roleOptions(state.authActive, scope.roles),
            ...(expectedVersion !== undefined ? { expectedVersion } : {}),
          });
          const wire = wireTransaction(approved);
          await broadcast(state, { entityType: "transaction", type: "updated", entity: wire, companyId: scope.companyId, bookId: scope.bookId });
          sendJson(res, 200, { ok: true, data: { transaction: wire } });
          return true;
        }
        if (action === "post") {
          await requireAuthorized(state, ctx, "journal:post", scope.companyId, { creatorId: existing.createdBy });
          const expectedVersion = parsePositiveInt(body.expectedVersion, "expectedVersion");
          const posted = await state.store.postTransaction(existing.id, {
            companyId: scope.companyId,
            bookId: scope.bookId,
            postedBy: ctx.session?.identity.id ?? null,
            ...roleOptions(state.authActive, scope.roles),
            ...(expectedVersion !== undefined ? { expectedVersion } : {}),
          });
          const wire = wireTransaction(posted);
          await broadcast(state, { entityType: "transaction", type: "updated", entity: wire, companyId: scope.companyId, bookId: scope.bookId });
          sendJson(res, 200, { ok: true, data: { transaction: wire } });
          return true;
        }
        if (action === "reverse") {
          await requireAuthorized(state, ctx, "journal:post", scope.companyId, { creatorId: existing.createdBy });
          const reversal = await state.store.reverseTransaction(existing.id, {
            companyId: scope.companyId,
            bookId: scope.bookId,
            ...(asOptionalString(body.postDate) ? { postDate: asOptionalString(body.postDate)! } : {}),
            ...(asOptionalString(body.description) ? { description: asOptionalString(body.description)! } : {}),
            idempotencyKey: asOptionalString(body.idempotencyKey) ?? null,
            createdBy: ctx.session?.identity.id ?? null,
            postedBy: ctx.session?.identity.id ?? null,
            ...roleOptions(state.authActive, scope.roles),
          });
          await broadcast(state, { entityType: "transaction", type: "created", entity: wireTransaction(reversal), companyId: scope.companyId, bookId: scope.bookId });
          sendJson(res, 200, { ok: true, data: { transaction: wireTransaction(reversal) } });
          return true;
        }
        if (action === "void") {
          await requireAuthorized(state, ctx, "journal:draft", scope.companyId, { creatorId: existing.createdBy });
          const expectedVersion = parsePositiveInt(body.expectedVersion, "expectedVersion");
          const voided = await state.store.voidTransaction(existing.id, {
            companyId: scope.companyId,
            bookId: scope.bookId,
            actor: ctx.session?.identity.id ?? null,
            ...roleOptions(state.authActive, scope.roles),
            ...(expectedVersion !== undefined ? { expectedVersion } : {}),
          });
          const wire = wireTransaction(voided);
          await broadcast(state, { entityType: "transaction", type: "updated", entity: wire, companyId: scope.companyId, bookId: scope.bookId });
          sendJson(res, 200, { ok: true, data: { transaction: wire } });
          return true;
        }
      }
    }

    if (method === "GET" && path === "/api/register") {
      await requireAuthorized(state, ctx, "report:read", scope.companyId);
      const accountRef = url.searchParams.get("account");
      if (!accountRef) throw new AccountingError("E_CLI_ARGS", "account query parameter is required");
      const statuses = parseStatusList(url.searchParams.get("statuses") ?? undefined);
      const report = await state.store.getRegister({
        bookId: scope.bookId,
        companyId: scope.companyId,
        account: accountRef,
        ...(statuses ? { statuses } : {}),
        ...(url.searchParams.get("from") ? { fromDate: url.searchParams.get("from")! } : {}),
        ...(url.searchParams.get("to") ? { toDate: url.searchParams.get("to")! } : {}),
        ...(url.searchParams.get("reconcile") ? { reconcileState: url.searchParams.get("reconcile")! } : {}),
      });
      sendJson(res, 200, {
        ok: true,
        data: {
          account: wireAccount(report.account),
          fromDate: report.fromDate,
          toDate: report.toDate,
          reconcileState: report.reconcileState,
          openingBalance: wireRational(report.openingBalance),
          closingBalance: wireRational(report.closingBalance),
          count: report.entries.length,
          entries: report.entries.map((entry) => ({
            splitId: entry.splitId,
            txId: entry.txId,
            accountId: entry.accountId,
            postDate: entry.postDate,
            description: entry.description,
            num: entry.num,
            txStatus: entry.txStatus,
            memo: entry.memo,
            action: entry.action,
            reconcileState: entry.reconcileState,
            value: wireRational(entry.value),
            quantity: wireRational(entry.quantity),
            runningBalance: wireRational(entry.runningBalance),
          })),
        },
      });
      return true;
    }

    if (method === "GET" && path === "/api/trial-balance") {
      await requireAuthorized(state, ctx, "report:read", scope.companyId);
      const statusesParam = parseStatusList(url.searchParams.get("statuses") ?? undefined);
      const includePending = url.searchParams.get("includePending") === "true";
      const statuses = statusesParam ?? (includePending ? ["posted", "posting_pending_worm"] : ["posted"]);
      const currencyRef = url.searchParams.get("currency");
      let currencyId: string | undefined;
      if (currencyRef) {
        const commodity = await state.store.getCommodity(currencyRef, scope.companyId);
        if (!commodity) throw new AccountingError("E_COMPANY_NOT_FOUND", `commodity "${currencyRef}" does not exist`);
        currencyId = commodity.id;
      }
      const report = await state.store.trialBalanceReport({
        bookId: scope.bookId,
        companyId: scope.companyId,
        ...(currencyId ? { currencyId } : {}),
        asOf: url.searchParams.get("asOf") ?? null,
        statuses,
        includeZero: url.searchParams.get("includeZero") === "true",
      });
      sendJson(res, 200, {
        ok: true,
        data: {
          bookId: report.bookId,
          asOf: report.asOf,
          statuses: report.statuses,
          accounts: report.accounts.map((account) => ({
            accountId: account.accountId,
            code: account.code,
            name: account.name,
            accountType: account.accountType,
            normalBalance: account.normalBalance,
            currencyId: account.currencyId,
            balance: wireRational(account.value),
            debit: wireRational(account.debit),
            credit: wireRational(account.credit),
          })),
          count: report.accounts.length,
          total: wireRational(report.total),
          totalDebit: wireRational(report.totalDebit),
          totalCredit: wireRational(report.totalCredit),
          difference: wireRational(report.difference),
          balanced: report.balanced,
        },
      });
      return true;
    }

    if (method === "GET" && path === "/api/reports") {
      await requireAuthorized(state, ctx, "report:read", scope.companyId);
      const reports = await import("@shing.wong/sure-accounting-reports");
      let canWorm = true;
      if (state.authActive && state.auth && ctx.session) {
        canWorm = await state.auth.can(ctx.session.identity, "worm:verify", { companyId: scope.companyId });
      }
      const effectiveModules = await effectiveCompanyModules(state, scope.companyId);
      const optionalCatalog = await getOptionalReportCatalog(effectiveModules);
      const verticalCatalog = state.verticalRegistry.manifests.flatMap((manifest) =>
        effectiveModules.verticals[manifest.id] === true
          ? (manifest.reports ?? [])
              .filter((report) => !portalOnly || report.portalAllowed)
              .map((report) => ({
                type: report.type,
                title: report.title,
                description: report.description,
                requiresWorm: false,
                formats: report.formats,
              }))
          : [],
      );
      const available = [
        ...reports.REPORT_CATALOG.filter(
          (entry) => !entry.requiresWorm || (Boolean(state.modules.worm) && canWorm),
        ),
        ...optionalCatalog,
        ...verticalCatalog,
      ];
      const commodities = await state.store.listCommodities(scope.companyId);
      const currencies = commodities
        .filter((commodity) => commodity.namespace === "CURRENCY")
        .map((commodity) => ({
          id: commodity.id,
          mnemonic: commodity.mnemonic,
          fraction: commodity.fraction.toString(),
        }));
      let defaultCurrency: string | undefined;
      try {
        const rows = await state.driver.query(
          `SELECT base_currency_code FROM companies WHERE id = ${placeholderFor(state.driver, 1)} LIMIT 1`,
          [scope.companyId],
        );
        if (rows[0]?.base_currency_code) defaultCurrency = String(rows[0].base_currency_code).toUpperCase();
      } catch {
        // multi-company module may be absent
      }
      if (!defaultCurrency) {
        try {
          defaultCurrency = (await state.store.getDefaultCommodity(scope.companyId)).mnemonic;
        } catch {
          // fall through to catalog currency
        }
      }
      defaultCurrency ??= currencies[0]?.mnemonic ?? "USD";
      sendJson(res, 200, {
        ok: true,
        data: {
          reports: available.map((entry) => ({
            type: entry.type,
            title: entry.title,
            description: entry.description,
            requiresWorm: entry.requiresWorm,
            formats: entry.formats,
          })),
          currencies,
          defaultCurrency,
          companyId: scope.companyId,
          bookId: scope.bookId,
        },
      });
      return true;
    }

    if (method === "GET" && path === "/api/reports/invoice") {
      await requireAuthorized(state, ctx, "report:read", scope.companyId);
      const invoiceId = url.searchParams.get("invoiceId") ?? url.searchParams.get("invoice-id") ?? url.searchParams.get("id");
      if (!invoiceId) throw new AccountingError("E_CLI_ARGS", "invoiceId query parameter is required");
      const format = (url.searchParams.get("format") ?? "html").toLowerCase();
      if (format !== "html" && format !== "json") {
        throw new AccountingError("E_CLI_ARGS", "format must be html or json");
      }
      const downloadRaw = (url.searchParams.get("download") ?? "").toLowerCase();
      if (downloadRaw !== "" && !["0", "1", "true", "false"].includes(downloadRaw)) {
        throw new AccountingError("E_CLI_ARGS", "download must be true or false");
      }
      const download = downloadRaw === "1" || downloadRaw === "true";
      const reports = await import("@shing.wong/sure-accounting-reports");
      const linkResolver = serverPaymentLinkResolver(state);
      const artifact = await reports.generateInvoiceDocument({
        driver: state.driver,
        scope: { companyId: scope.companyId, bookId: scope.bookId },
        invoiceId,
        format,
        ...(url.searchParams.get("generatedAt") ?? url.searchParams.get("generated-at")
          ? { generatedAt: (url.searchParams.get("generatedAt") ?? url.searchParams.get("generated-at"))! }
          : {}),
        ...(url.searchParams.get("title") ? { title: url.searchParams.get("title")! } : {}),
        ...(linkResolver ? { paymentLinkProvider: linkResolver } : {}),
      });
      sendInvoiceArtifact(res, artifact, download);
      return true;
    }
    const invoiceDocumentMatch = /^\/api\/(invoices|bills)\/([^/]+)\/document$/.exec(path);
    if (method === "GET" && invoiceDocumentMatch) {
      await requireAuthorized(state, ctx, "report:read", scope.companyId);
      const kind = invoiceDocumentMatch[1] === "bills" ? "bill" : "invoice";
      const invoiceId = decodePathParam(invoiceDocumentMatch[2]!);
      const format = (url.searchParams.get("format") ?? "html").toLowerCase();
      if (format !== "html" && format !== "json") {
        throw new AccountingError("E_CLI_ARGS", "format must be html or json");
      }
      const downloadRaw = (url.searchParams.get("download") ?? "").toLowerCase();
      if (downloadRaw !== "" && !["0", "1", "true", "false"].includes(downloadRaw)) {
        throw new AccountingError("E_CLI_ARGS", "download must be true or false");
      }
      const download = downloadRaw === "1" || downloadRaw === "true";
      const reports = await import("@shing.wong/sure-accounting-reports");
      const linkResolver = serverPaymentLinkResolver(state);
      const artifact = await reports.generateInvoiceDocument({
        driver: state.driver,
        scope: { companyId: scope.companyId, bookId: scope.bookId },
        invoiceId,
        format,
        ...(url.searchParams.get("generatedAt") ?? url.searchParams.get("generated-at")
          ? { generatedAt: (url.searchParams.get("generatedAt") ?? url.searchParams.get("generated-at"))! }
          : {}),
        ...(url.searchParams.get("title") ? { title: url.searchParams.get("title")! } : {}),
        ...(linkResolver ? { paymentLinkProvider: linkResolver } : {}),
      });
      const docType = artifact.payload.documentType;
      const valid = kind === "bill" ? ["bill", "bill_credit"] : ["invoice", "credit_note"];
      if (!valid.includes(docType)) {
        throw new AccountingError("E_SUBLEDGER_NOT_FOUND", "document not found on this route");
      }
      sendInvoiceArtifact(res, artifact, download);
      return true;
    }
    const reportMatch = /^\/api\/reports\/([^/]+)$/.exec(path);
    if (method === "GET" && reportMatch) {
      let reportType: string;
      try {
        reportType = decodePathParam(reportMatch[1]!);
      } catch {
        throw new AccountingError("E_CLI_ARGS", "invalid report type encoding");
      }
      const reports = await import("@shing.wong/sure-accounting-reports");
      const entry = reports.REPORT_CATALOG.find((item) => item.type === reportType);
      const verticalReport = getVerticalReport(state.verticalRegistry, reportType);
      if (!entry && verticalReport) {
        if (!verticalReport.report.portalAllowed && portalOnly) {
          throw new AccountingError("E_AUTH_DENIED", "portal role cannot read this vertical report");
        }
        const effective = await effectiveCompanyModules(state, scope.companyId);
        if (effective.verticals[verticalReport.manifest.id] !== true) {
          throw new AccountingError(
            "E_MODULE_DISABLED",
            `vertical "${verticalReport.manifest.id}" is not enabled for this company`,
          );
        }
        if (state.authActive) {
          if (!state.auth || !ctx.session) {
            throw new AccountingError("E_AUTH_UNAUTHENTICATED", "login is required");
          }
          const action =
            verticalReport.manifest.rbac.actions.find((candidate) =>
              candidate.endsWith(":report:read"),
            ) ?? verticalReport.manifest.rbac.actions[0];
          if (!action) throw new AccountingError("E_AUTH_DENIED", "vertical report action is not declared");
          const resourceScope: Record<string, string> = {};
          for (const field of verticalReport.manifest.rbac.userScopeFields ?? []) {
            const value = url.searchParams.get(field.key);
            if (value !== null) resourceScope[field.key] = value;
          }
          await state.auth.authorizeVertical({
            principal: { id: ctx.session.identity.id, roles: scope.roles },
            userId: ctx.session.identity.id,
            companyId: scope.companyId,
            verticalId: verticalReport.manifest.id,
            verticalEnabled: true,
            action,
            resourceScope,
            mfaState: {
              verified: ctx.session.mfaAuthenticated === true && ctx.session.mfaVerified !== false,
              verifiedAt: null,
            },
          });
        } else {
          await requireAuthorized(state, ctx, "report:read", scope.companyId);
        }
        const verticalFormat = (url.searchParams.get("format") ?? "json").toLowerCase();
        if (!["html", "json", "csv"].includes(verticalFormat)) {
          throw new AccountingError("E_CLI_ARGS", "format must be html, json or csv");
        }
        const generatedAt = new Date().toISOString();
        const payload = {
          schema: "sure-accounting-vertical-report/1",
          reportType: reportType,
          title: verticalReport.report.title,
          description: verticalReport.report.description,
          verticalId: verticalReport.manifest.id,
          companyId: scope.companyId,
          bookId: scope.bookId,
          portalAllowed: verticalReport.report.portalAllowed,
          generatedAt,
        };
        if (verticalFormat === "json") {
          sendJson(res, 200, { ok: true, data: payload });
          return true;
        }
        const content =
          verticalFormat === "csv"
            ? `reportType,verticalId,companyId,bookId,generatedAt\n${reportType},${verticalReport.manifest.id},${scope.companyId},${scope.bookId},${generatedAt}\n`
            : `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${verticalReport.report.title.replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</title></head><body><h1>${verticalReport.report.title.replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</h1><p>${verticalReport.report.description.replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</p></body></html>\n`;
        res.writeHead(200, {
          "content-type": verticalFormat === "csv" ? "text/csv; charset=utf-8" : "text/html; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          ...(verticalFormat === "html"
            ? {
                "content-security-policy": "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
                "x-frame-options": "DENY",
                "referrer-policy": "no-referrer",
              }
            : {}),
        });
        res.end(content);
        return true;
      }
      if (!entry) {
        const effectiveModules = await effectiveCompanyModules(state, scope.companyId);
        if (OPTIONAL_REPORT_IDS.includes(reportType)) {
          if (!isOptionalReportEnabled(reportType, effectiveModules)) {
            throw new AccountingError(
              "E_MODULE_DISABLED",
              `report "${reportType}" is not enabled for this company`,
            );
          }
          await requireAuthorized(state, ctx, "report:read", scope.companyId);
          const optionalFormatRaw = (url.searchParams.get("format") ?? "json").toLowerCase();
          if (
            optionalFormatRaw !== "html" &&
            optionalFormatRaw !== "json" &&
            optionalFormatRaw !== "csv"
          ) {
            throw new AccountingError("E_CLI_ARGS", "format must be html, json or csv");
          }
          const optionalDownloadRaw = (url.searchParams.get("download") ?? "").toLowerCase();
          if (
            optionalDownloadRaw !== "" &&
            !["0", "1", "true", "false"].includes(optionalDownloadRaw)
          ) {
            throw new AccountingError("E_CLI_ARGS", "download must be true or false");
          }
          const optionalDownload =
            optionalDownloadRaw === "1" || optionalDownloadRaw === "true";
          const optionalParams = Object.fromEntries(url.searchParams.entries());
          const optionalResult = await renderOptionalReport(reportType, optionalParams, {
            companyId: scope.companyId,
            bookId: scope.bookId,
            effective: effectiveModules,
            reportType,
            params: optionalParams,
            format: optionalFormatRaw,
            actorRoles: scope.roles,
            driver: state.driver,
            store: state.store,
          });
          if (!optionalResult) {
            throw new AccountingError(
              "E_CLI_ARGS",
              `unknown report type "${reportType}" (expected: ${reports.REPORT_CATALOG.map((item) => item.type).join(", ")})`,
            );
          }
          if (optionalFormatRaw === "json" && !optionalDownload) {
            sendJson(res, 200, {
              ok: true,
              data: optionalResult.jsonData ?? optionalResult.data ?? optionalResult,
            });
            return true;
          }
          if (typeof optionalResult.content === "string") {
            const contentType =
              optionalResult.contentType ??
              (optionalFormatRaw === "html"
                ? "text/html; charset=utf-8"
                : optionalFormatRaw === "csv"
                  ? "text/csv; charset=utf-8"
                  : "application/json; charset=utf-8");
            const stamp = (optionalResult.generatedAt ?? "report").slice(0, 10).replace(/[^0-9A-Za-z-]/g, "-");
            const filename = optionalResult.filename ?? `${reportType}-${stamp}.${optionalFormatRaw}`;
            res.writeHead(200, {
              "content-type": contentType,
              "cache-control": "no-store",
              "x-content-type-options": "nosniff",
              "content-disposition": `${optionalDownload ? "attachment" : "inline"}; filename="${filename}"`,
              ...(optionalResult.sha256 ? { "x-sure-report-sha256": optionalResult.sha256 } : {}),
              ...(optionalResult.sheetCount !== undefined
                ? { "x-sure-report-sheets": String(optionalResult.sheetCount) }
                : {}),
              ...(optionalResult.guards
                ? { "x-sure-report-guards": String(optionalResult.guards.length) }
                : {}),
              ...(optionalFormatRaw === "html"
                ? {
                    "content-security-policy":
                      "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox",
                    "x-frame-options": "DENY",
                    "referrer-policy": "no-referrer",
                    "cross-origin-opener-policy": "same-origin",
                  }
                : {}),
            });
            res.end(optionalResult.content);
            return true;
          }
          sendJson(res, 200, {
            ok: true,
            data: optionalResult.jsonData ?? optionalResult.data ?? optionalResult,
          });
          return true;
        }
        throw new AccountingError(
          "E_CLI_ARGS",
          `unknown report type "${reportType}" (expected: ${reports.REPORT_CATALOG.map((item) => item.type).join(", ")})`,
        );
      }
      if (entry.requiresWorm) {
        await requireAuthorized(state, ctx, "report:read", scope.companyId);
        if (!state.modules.worm) {
          throw new AccountingError("E_CLI_ARGS", "worm-certificate requires the worm schema module");
        }
        await requireAuthorized(state, ctx, "worm:verify", scope.companyId);
      } else {
        await requireAuthorized(state, ctx, "report:read", scope.companyId);
      }
      const formatRaw = (url.searchParams.get("format") ?? "json").toLowerCase();
      if (formatRaw !== "html" && formatRaw !== "json" && formatRaw !== "csv") {
        throw new AccountingError("E_CLI_ARGS", "format must be html, json or csv");
      }
      const downloadRaw = (url.searchParams.get("download") ?? "").toLowerCase();
      if (downloadRaw !== "" && !["0", "1", "true", "false"].includes(downloadRaw)) {
        throw new AccountingError("E_CLI_ARGS", "download must be true or false");
      }
      const download = downloadRaw === "1" || downloadRaw === "true";
      const options = parseReportOptionsFromUrl(url);
      if (reportType === "worm-certificate") {
        options.wormVerify = (target: { companyId: string; bookId: string }) =>
          state.store.wormVerify(target, { mode: "db-vs-s3" });
      }
      const artifact = await reports.generateReport({
        type: reportType,
        driver: state.driver,
        scope: { companyId: scope.companyId, bookId: scope.bookId },
        options,
        format: formatRaw,
      });
      if (download || formatRaw !== "json") {
        const contentType =
          formatRaw === "html"
            ? "text/html; charset=utf-8"
            : formatRaw === "csv"
              ? "text/csv; charset=utf-8"
              : "application/json; charset=utf-8";
        const stamp = (artifact.generatedAt || "report").slice(0, 10).replace(/[^0-9A-Za-z-]/g, "-");
        res.writeHead(200, {
          "content-type": contentType,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "content-disposition": `${download ? "attachment" : "inline"}; filename="${reportType}-${stamp}.${formatRaw}"`,
          "x-sure-report-type": reportType,
          "x-sure-report-sha256": artifact.contentSha256,
          "x-sure-report-sheets": String(artifact.sheetCount),
          "x-sure-report-guards": String(artifact.guards.length),
          ...(formatRaw === "html"
            ? {
                "content-security-policy":
                  "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox",
                "x-frame-options": "DENY",
                "referrer-policy": "no-referrer",
                "cross-origin-opener-policy": "same-origin",
              }
            : {}),
        });
        res.end(artifact.content);
        return true;
      }
      const previewData =
        artifact.jsonData ?? (JSON.parse(artifact.json) as Record<string, unknown>);
      sendJson(res, 200, {
        ok: true,
        data: {
          ...previewData,
          htmlSha256: artifact.htmlSha256,
          sheetCount: artifact.sheetCount,
        },
      });
      return true;
    }

    if (method === "GET" && path === "/api/periods") {
      await requireAuthorized(state, ctx, "period:read", scope.companyId);
      const periods = await state.store.listPeriods(scope.bookId, scope.companyId);
      sendJson(res, 200, { ok: true, data: { periods: periods.map(wirePeriod) } });
      return true;
    }
    if (method === "POST" && path === "/api/periods") {
      const body = await readJsonBody(req);
      const reopen = booleanValue(body.reopen);
      await requireAuthorized(state, ctx, reopen ? "period:reopen" : "period:open", scope.companyId);
      const expectedVersion = parsePositiveInt(body.expectedVersion, "expectedVersion");
      const opened = await state.store.openPeriod({
        companyId: scope.companyId,
        bookId: scope.bookId,
        name: asString(body.name, "name")!,
        startDate: asString(body.startDate, "startDate")!,
        endDate: asString(body.endDate, "endDate")!,
        reopen,
        actor: ctx.session?.identity.id ?? null,
        ...roleOptions(state.authActive, scope.roles),
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      });
      const { created, ...period } = opened;
      const wire = wirePeriod(period as PeriodRecord);
      await broadcast(state, { entityType: "period", type: created ? "created" : "updated", entity: wire, companyId: scope.companyId, bookId: scope.bookId });
      sendJson(res, 200, { ok: true, data: { period: wire, created } });
      return true;
    }
    const periodMatch = /^\/api\/periods\/([^/]+)\/(close|reopen|year-end-close)$/.exec(path);
    if (periodMatch && method === "POST") {
      const periodId = decodePathParam(periodMatch[1]!);
      const action = periodMatch[2];
      const body = await readJsonBody(req);
      // Authorize before looking up the period so unprivileged callers cannot
      // distinguish existing vs nonexistent period ids (404/403 oracle).
      if (action === "year-end-close") {
        await requireAuthorized(state, ctx, "period:year-end-close", scope.companyId);
      } else if (action === "close") {
        const statusRaw = String(body.status ?? "hard_closed");
        if (statusRaw !== "soft_closed" && statusRaw !== "hard_closed") {
          throw new AccountingError("E_CLI_ARGS", "status must be soft_closed or hard_closed");
        }
        await requireAuthorized(
          state,
          ctx,
          statusRaw === "soft_closed" ? "period:soft-close" : "period:hard-close",
          scope.companyId,
        );
      } else {
        await requireAuthorized(state, ctx, "period:reopen", scope.companyId);
      }
      const period = await state.store.getPeriod(periodId, { companyId: scope.companyId, bookId: scope.bookId });
      if (!period) throw new AccountingError("E_PERIOD_NOT_FOUND", `period "${periodId}" does not exist`);
      if (action === "year-end-close") {
        const expectedVersion = parsePositiveInt(body.expectedVersion, "expectedVersion");
        const closingAccountIdRaw = asOptionalString(body.closingAccountId ?? body.closingAccount);
        const closingAccountId = closingAccountIdRaw && closingAccountIdRaw.trim().length > 0 ? closingAccountIdRaw.trim() : null;
        const closed = await state.store.yearEndClose({
          companyId: scope.companyId,
          bookId: scope.bookId,
          periodId: period.id,
          ...(closingAccountId ? { closingAccountId } : {}),
          actor: ctx.session?.identity.id ?? null,
          ...roleOptions(state.authActive, scope.roles),
          ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        });
        const wire = wirePeriod(closed.period);
        await broadcast(state, { entityType: "period", type: "updated", entity: wire, companyId: scope.companyId, bookId: scope.bookId });
        for (const closing of closed.closingTransactions ?? (closed.closingTransaction ? [closed.closingTransaction] : [])) {
          await broadcast(state, {
            entityType: "transaction",
            type: "created",
            entity: wireTransaction(closing),
            companyId: scope.companyId,
            bookId: scope.bookId,
          });
        }
        sendJson(res, 200, {
          ok: true,
          data: {
            period: wire,
            closingTransaction: closed.closingTransaction ? wireTransaction(closed.closingTransaction) : null,
            closingTransactions: (closed.closingTransactions ?? []).map(wireTransaction),
          },
        });
        return true;
      }
      if (action === "close") {
        const statusRaw = String(body.status ?? "hard_closed");
        if (statusRaw !== "soft_closed" && statusRaw !== "hard_closed") {
          throw new AccountingError("E_CLI_ARGS", "status must be soft_closed or hard_closed");
        }
        const expectedVersion = parsePositiveInt(body.expectedVersion, "expectedVersion");
        const closed = await state.store.closePeriod({
          companyId: scope.companyId,
          bookId: scope.bookId,
          periodId: period.id,
          status: statusRaw,
          actor: ctx.session?.identity.id ?? null,
          ...roleOptions(state.authActive, scope.roles),
          ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        });
        const wire = wirePeriod(closed);
        await broadcast(state, { entityType: "period", type: "updated", entity: wire, companyId: scope.companyId, bookId: scope.bookId });
        sendJson(res, 200, { ok: true, data: { period: wire } });
        return true;
      }
      const expectedVersion = parsePositiveInt(body.expectedVersion, "expectedVersion");
      const reopened = await state.store.openPeriod({
        companyId: scope.companyId,
        bookId: scope.bookId,
        name: period.name,
        startDate: period.startDate,
        endDate: period.endDate,
        reopen: true,
        actor: ctx.session?.identity.id ?? null,
        ...roleOptions(state.authActive, scope.roles),
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      });
      const { created: _created, ...periodRecord } = reopened;
      const wire = wirePeriod(periodRecord as PeriodRecord);
      await broadcast(state, { entityType: "period", type: "updated", entity: wire, companyId: scope.companyId, bookId: scope.bookId });
      sendJson(res, 200, { ok: true, data: { period: wire } });
      return true;
    }

    if (method === "GET" && path === "/api/locks") {
      await requireAuthorized(state, ctx, "period:read", scope.companyId);
      let locks: Array<Record<string, unknown>> = [];
      if (await tableExists(state.driver, "sure_state_leases")) {
        const now = Date.now();
        const isSystemAdmin = scope.roles.includes("system_admin");
        const rows = isSystemAdmin
          ? await state.driver.query(
              `SELECT lock_key, owner_id, fence_token, acquired_at, expires_at FROM sure_state_leases WHERE expires_at > ${placeholderFor(state.driver, 1)} ORDER BY lock_key`,
              [now],
            )
          : await state.driver.query(
              `SELECT lock_key, owner_id, fence_token, acquired_at, expires_at FROM sure_state_leases WHERE expires_at > ${placeholderFor(state.driver, 1)} ` +
                `AND (lock_key LIKE ${placeholderFor(state.driver, 2)} OR lock_key LIKE ${placeholderFor(state.driver, 3)} ` +
                `OR lock_key LIKE ${placeholderFor(state.driver, 4)} OR lock_key LIKE ${placeholderFor(state.driver, 5)}) ORDER BY lock_key`,
              [
                now,
                `${scope.companyId}:%`,
                `${scope.companyId}/%`,
                `company:${scope.companyId}:%`,
                `company:${scope.companyId}/%`,
              ],
            );
        locks = rows.map((row) => ({
          key: String(row.lock_key),
          owner: String(row.owner_id),
          fenceToken: Number(row.fence_token),
          acquiredAt: Number(row.acquired_at),
          expiresAt: Number(row.expires_at),
        }));
      }
      sendJson(res, 200, { ok: true, data: { locks } });
      return true;
    }

    if (path === "/api/roster") {
      if (!state.auth || !state.authActive) {
        sendJson(res, 200, { ok: true, data: { users: [] } });
        return true;
      }
      if (method === "GET") {
        await requireAuthorized(state, ctx, "user:manage", scope.companyId);
        const users = scope.roles.includes("system_admin")
          ? await state.auth.listUsers()
          : await state.auth.listUsers(scope.companyId);
        sendJson(res, 200, { ok: true, data: { users } });
        return true;
      }
      if (method === "POST") {
        const body = await readJsonBody(req);
        await requireAuthorized(state, ctx, "user:manage", scope.companyId);
        await requireAuthorized(state, ctx, "role:grant", scope.companyId);
        const isSystemAdmin = scope.roles.includes("system_admin");
        const requestedCompany = asOptionalString(body.companyId);
        const targetCompanyId = requestedCompany ?? scope.companyId;
        if (targetCompanyId !== scope.companyId) {
          if (!isSystemAdmin) {
            throw new AccountingError(
              "E_AUTH_DENIED",
              "cannot grant roles in another company",
            );
          }
          const companies = await discoverCompanies(state.driver, state.store);
          if (!companies.some((entry) => entry.id === targetCompanyId)) {
            throw new AccountingError("E_COMPANY_NOT_FOUND", `company "${targetCompanyId}" does not exist`);
          }
        }
        if (state.authActive && (isMultiCompanyState(state) || (await isDemoCompanyId(state, scope.companyId)))) {
          await requireSystemAdmin(state, ctx, "creating global users");
        }
        const email = asString(body.email, "email");
        const password = asString(body.password, "password");
        const displayName = asOptionalString(body.displayName);
        const requestedRoles = parseRosterRoles(body, state.auth);
        if (requestedRoles.includes("system_admin") && !isSystemAdmin) {
          throw new AccountingError("E_AUTH_DENIED", "only system_admin can grant system_admin");
        }
        const user = await state.auth.createUser(email!, password!, displayName);
        await state.auth.setRoles({
          companyId: targetCompanyId,
          userId: user.id,
          roles: requestedRoles as never[],
          actorId: ctx.session?.identity.id ?? null,
        });
        await state.auth.setUserSystemAdmin(user.id, requestedRoles.includes("system_admin"));
        const users = isSystemAdmin
          ? await state.auth.listUsers()
          : await state.auth.listUsers(scope.companyId);
        sendJson(res, 200, { ok: true, data: { user: users.find((entry) => entry.id === user.id) ?? user } });
        return true;
      }
    }

    const userMatch = /^\/api\/roster\/([^/]+)\/(role|status)$/.exec(path);
    if (userMatch && method === "PATCH") {
      if (!state.auth || !state.authActive) throw new AccountingError("E_AUTH_DENIED", "auth is not enabled");
      const userId = decodePathParam(userMatch[1]!);
      const body = await readJsonBody(req);
      const isSystemAdminActor = scope.roles.includes("system_admin");
      const membershipAction = userMatch[2] === "role" ? "role:grant" : "user:manage";
      // Authorize before inspecting the target user or their memberships so an
      // unprivileged caller cannot probe cross-company roster existence/scope.
      await requireAuthorized(state, ctx, membershipAction, scope.companyId);
      const target = await state.auth.getUser(userId);
      if (!target) {
        throw new AccountingError("E_AUTH_DENIED", "target user does not exist");
      }
      const targetMemberships = await state.auth.membershipsForUser(userId);
      const isTargetMember = targetMemberships.some((entry) => entry.companyId === scope.companyId);
      const targetIsSystemAdmin =
        target.isSystemAdmin ||
        targetMemberships.some((entry) => entry.roles.includes("system_admin"));
      if (!isSystemAdminActor && targetIsSystemAdmin) {
        throw new AccountingError("E_AUTH_DENIED", "only system_admin can modify a system_admin user");
      }
      if (!isSystemAdminActor && userMatch[2] === "status") {
        if (!isTargetMember) {
          throw new AccountingError("E_AUTH_DENIED", "user is not a member of this company");
        }
        // User status is account-global. A single-company owner must never be
        // able to lock/disable a user who also belongs to another company.
        if (targetMemberships.some((entry) => entry.companyId !== scope.companyId)) {
          throw new AccountingError(
            "E_AUTH_DENIED",
            "user also belongs to another company; only system_admin can change global account status",
          );
        }
      }
      if (userMatch[2] === "role") {
        const requestedCompany = asOptionalString(body.companyId);
        const targetCompanyId = requestedCompany ?? scope.companyId;
        if (targetCompanyId !== scope.companyId) {
          if (!isSystemAdminActor) {
            throw new AccountingError("E_AUTH_DENIED", "cannot grant roles in another company");
          }
          const companies = await discoverCompanies(state.driver, state.store);
          if (!companies.some((entry) => entry.id === targetCompanyId)) {
            throw new AccountingError("E_COMPANY_NOT_FOUND", `company "${targetCompanyId}" does not exist`);
          }
        }
        if (!isSystemAdminActor && !targetMemberships.some((entry) => entry.companyId === targetCompanyId)) {
          throw new AccountingError("E_AUTH_DENIED", "user is not a member of this company");
        }
        const requestedRoles = parseRosterRoles(body, state.auth);
        if (requestedRoles.includes("system_admin") && !isSystemAdminActor) {
          throw new AccountingError("E_AUTH_DENIED", "only system_admin can grant system_admin");
        }
        await state.auth.setRoles({
          companyId: targetCompanyId,
          userId,
          roles: requestedRoles as never[],
          actorId: ctx.session?.identity.id ?? null,
        });
        await state.auth.setUserSystemAdmin(userId, requestedRoles.includes("system_admin"));
        invalidateWsClients(state, (client) => client.userId === userId, "role changed");
      } else {
        const status = asString(body.status, "status");
        if (status !== "active" && status !== "locked" && status !== "disabled") {
          throw new AccountingError("E_CLI_ARGS", "status must be active, locked or disabled");
        }
        await state.auth.setUserStatus(userId, status);
        if (status !== "active") {
          invalidateWsClients(state, (client) => client.userId === userId, `user ${status}`);
        }
      }
      const users = isSystemAdminActor
        ? await state.auth.listUsers()
        : await state.auth.listUsers(scope.companyId);
      sendJson(res, 200, { ok: true, data: { user: users.find((entry) => entry.id === userId) ?? null } });
      return true;
    }

    if (method === "POST" && path === "/api/mfa/enroll") {
      if (!state.auth || !state.authActive || !ctx.session) throw new AccountingError("E_AUTH_DENIED", "auth is not enabled");
      const enrollment = await state.auth.enrollMfa(ctx.session.token);
      sendJson(res, 200, { ok: true, data: enrollment });
      return true;
    }
    if (method === "POST" && path === "/api/mfa/confirm") {
      if (!state.auth || !state.authActive || !ctx.session) throw new AccountingError("E_AUTH_DENIED", "auth is not enabled");
      const body = await readJsonBody(req);
      await state.auth.confirmMfa(ctx.session.token, asString(body.code, "code")!);
      const refreshed = await state.auth.getSession(ctx.session.token);
      if (refreshed) {
        ctx.session = {
          token: ctx.session.token,
          identity: refreshed.identity,
          expiresAt: refreshed.expiresAt,
          ...(refreshed.mfaVerified !== undefined ? { mfaVerified: refreshed.mfaVerified } : {}),
          ...(refreshed.mfaAuthenticated !== undefined ? { mfaAuthenticated: refreshed.mfaAuthenticated === true } : {}),
          ...(refreshed.mfaMethod ? { mfaMethod: refreshed.mfaMethod } : {}),
        };
      }
      sendJson(res, 200, { ok: true, data: await sessionPayload(state, ctx) });
      return true;
    }
    if (method === "POST" && path === "/api/mfa/disable") {
      if (!state.auth || !state.authActive || !ctx.session) throw new AccountingError("E_AUTH_DENIED", "auth is not enabled");
      const requirement = await state.auth.mfaRequirement(ctx.session.identity.id, scope.companyId);
      if (requirement.required) {
        throw new AccountingError(
          "E_MFA_REQUIRED",
          requirement.reason ?? "company policy requires MFA; disabling is not allowed",
        );
      }
      const body = await readJsonBody(req);
      await state.auth.disableMfa(ctx.session.token, asString(body.code, "code")!);
      sendJson(res, 200, { ok: true, data: await sessionPayload(state, ctx) });
      return true;
    }

    if (method === "GET" && path === "/api/worm/status") {
      await requireAuthorized(state, ctx, "worm:verify", scope.companyId);
      const status = await state.store.wormStatus({ companyId: scope.companyId, bookId: scope.bookId });
      sendJson(res, 200, { ok: true, data: status });
      return true;
    }
    if (method === "POST" && path === "/api/worm/sync") {
      await requireAuthorized(state, ctx, "worm:configure", scope.companyId);
      const result = await state.store.wormSync({ companyId: scope.companyId, bookId: scope.bookId });
      await broadcast(state, { entityType: "worm", type: "reload", companyId: scope.companyId, bookId: scope.bookId });
      sendJson(res, 200, { ok: true, data: result });
      return true;
    }
    if (method === "POST" && path === "/api/worm/verify") {
      await requireAuthorized(state, ctx, "worm:verify", scope.companyId);
      const body = await readJsonBody(req);
      const modeRaw = asOptionalString(body.mode);
      if (modeRaw && modeRaw !== "s3-only" && modeRaw !== "db-vs-s3") {
        throw new AccountingError("E_CLI_ARGS", "mode must be s3-only or db-vs-s3");
      }
      const result = await state.store.wormVerify(
        { companyId: scope.companyId, bookId: scope.bookId },
        {
          ...(modeRaw ? { mode: modeRaw as "s3-only" | "db-vs-s3" } : {}),
          s3Only: booleanValue(body.s3Only),
          full: booleanValue(body.full),
          ...(body.checkRetention !== undefined ? { checkRetention: booleanValue(body.checkRetention) } : {}),
          ...(body.checkLastModified !== undefined ? { checkLastModified: booleanValue(body.checkLastModified) } : {}),
        },
      );
      sendJson(res, 200, { ok: true, data: result });
      return true;
    }
    if (method === "GET" && (path === "/api/worm/proof" || path.startsWith("/api/worm/proof/"))) {
      await requireAuthorized(state, ctx, "worm:verify", scope.companyId);
      const txGuid =
        path === "/api/worm/proof"
          ? url.searchParams.get("tx") ?? url.searchParams.get("txGuid") ?? ""
          : decodePathParam(path.slice("/api/worm/proof/".length));
      if (!txGuid) throw new AccountingError("E_CLI_ARGS", "transaction id is required");
      const proof = await state.store.wormExportProof(
        { companyId: scope.companyId, bookId: scope.bookId },
        txGuid,
      );
      sendJson(res, 200, { ok: true, data: proof });
      return true;
    }
    if (method === "POST" && path === "/api/worm/backup") {
      await requireAuthorized(state, ctx, "backup:run", scope.companyId);
      requireGlobalWormAdmin(state, scope, "database backup");
      const body = await readJsonBody(req);
      const modeRaw = asOptionalString(body.mode);
      if (modeRaw && !["full", "incremental", "baseline"].includes(modeRaw)) {
        throw new AccountingError("E_CLI_ARGS", "mode must be full, baseline or incremental");
      }
      const granularityRaw = asOptionalString(body.granularity ?? body.epoch);
      if (granularityRaw && granularityRaw !== "monthly" && granularityRaw !== "weekly") {
        throw new AccountingError("E_CLI_ARGS", "granularity must be monthly or weekly");
      }
      const dateRaw = asOptionalString(body.date);
      if (dateRaw !== undefined && Number.isNaN(Date.parse(dateRaw))) {
        throw new AccountingError("E_CLI_ARGS", "date must be a valid ISO date");
      }
      const retentionDays =
        body.retentionDays !== undefined && body.retentionDays !== null
          ? validateWormRetentionDays(body.retentionDays, "retentionDays")
          : undefined;
      if (body.lockMode !== undefined && body.lockMode !== null && body.lockMode !== "COMPLIANCE" && body.lockMode !== "GOVERNANCE") {
        throw new AccountingError("E_CLI_ARGS", "lockMode must be COMPLIANCE or GOVERNANCE");
      }
      const chunkSize =
        body.chunkSize !== undefined && body.chunkSize !== null
          ? validateWormChunkSize(body.chunkSize, "chunkSize", true)
          : undefined;
      const backupId = body.backupId !== undefined && body.backupId !== null ? validateWormBackupId(body.backupId, "backupId") : undefined;
      const result = await state.store.wormBackup({
        companyId: scope.companyId,
        bookId: scope.bookId,
        ...(modeRaw ? { mode: modeRaw as "full" | "incremental" | "baseline" } : {}),
        ...(granularityRaw ? { granularity: granularityRaw as "monthly" | "weekly" } : {}),
        ...(dateRaw ? { date: dateRaw } : {}),
        ...(retentionDays !== undefined ? { retentionDays } : {}),
        ...(body.lockMode === "COMPLIANCE" || body.lockMode === "GOVERNANCE"
          ? { lockMode: body.lockMode }
          : {}),
        ...(chunkSize !== undefined ? { chunkSize } : {}),
        ...(backupId !== undefined ? { backupId } : {}),
      });
      await broadcast(state, { entityType: "worm", type: "reload", companyId: scope.companyId, bookId: scope.bookId });
      sendJson(res, 200, { ok: true, data: result });
      return true;
    }
    if (method === "POST" && path === "/api/worm/restore") {
      await requireAuthorized(state, ctx, "backup:run", scope.companyId);
      requireGlobalWormAdmin(state, scope, "database restore");
      if (process.env.SURE_ACCOUNTING_ALLOW_HTTP_RESTORE !== "1") {
        throw new AccountingError(
          "E_AUTH_DENIED",
          "HTTP backup restore is disabled by default; use the offline CLI restore flow (set SURE_ACCOUNTING_ALLOW_HTTP_RESTORE=1 and system_admin only for explicit remote recovery)",
        );
      }
      if (!scope.roles.includes("system_admin")) {
        throw new AccountingError("E_AUTH_DENIED", "HTTP backup restore requires system_admin");
      }
      const body = await readJsonBody(req);
      const manifestId = asString(body.manifestId, "manifestId");
      const replay = booleanValue(body.replay);
      const secretKeyRaw = body.secretKey;
      if (
        !secretKeyRaw ||
        typeof secretKeyRaw !== "object" ||
        Array.isArray(secretKeyRaw) ||
        typeof (secretKeyRaw as any).x25519?.keyId !== "string" ||
        typeof (secretKeyRaw as any).x25519?.secretKey !== "string" ||
        typeof (secretKeyRaw as any).mlKem768?.keyId !== "string" ||
        typeof (secretKeyRaw as any).mlKem768?.seed !== "string"
      ) {
        throw new AccountingError(
          "E_CLI_ARGS",
          "HTTP restore requires offline-provided secretKey material in the request; server-disk private keys are never read",
        );
      }
      const result = await state.store.wormRestore({
        manifestId: manifestId!,
        replay,
        companyId: scope.companyId,
        bookId: scope.bookId,
        secretKey: secretKeyRaw as import("@shing.wong/sure-worm").BackupSecretKey,
      });
      // Restore invalidates every active session and WebSocket connection.
      try {
        if (await tableExists(state.driver, "sure_state_sessions")) {
          await state.driver.execute("DELETE FROM sure_state_sessions");
        }
      } catch {
        // session store table may not exist
      }
      invalidateWsClients(state, () => true, "database restored; sign in again");
      appendCookie(res, SESSION_COOKIE, "", { maxAge: 0, httpOnly: true, secure: secureCookieForRequest(state, req) });
      ctx.session = null;
      sendJson(res, 200, { ok: true, data: { ...result, sessionsInvalidated: true } });
      return true;
    }
    if (method === "PATCH" && path === "/api/worm/policy") {
      await requireAuthorized(state, ctx, "worm:configure", scope.companyId);
      const body = await readJsonBody(req);
      const modeRaw = asOptionalString(body.mode);
      if (modeRaw && modeRaw !== "strict" && modeRaw !== "outbox") {
        throw new AccountingError("E_CLI_ARGS", "mode must be strict or outbox");
      }
      if (body.bucket !== undefined || body.prefix !== undefined) {
        requireGlobalWormAdmin(state, scope, "WORM bucket/prefix policy changes");
      }
      const bucketRaw = body.bucket === undefined ? undefined : body.bucket === null ? null : validateWormBucket(body.bucket, "bucket");
      const prefixRaw = body.prefix === undefined ? undefined : body.prefix === null ? null : validateWormPrefix(body.prefix, "prefix");
      if (body.lockMode !== undefined && body.lockMode !== null && body.lockMode !== "COMPLIANCE" && body.lockMode !== "GOVERNANCE") {
        throw new AccountingError("E_CLI_ARGS", "lockMode must be COMPLIANCE or GOVERNANCE");
      }
      const retentionDays =
        body.retentionDays === undefined
          ? undefined
          : body.retentionDays === null
            ? null
            : validateWormRetentionDays(body.retentionDays, "retentionDays");
      const result = await state.store.updateWormPolicy({
        companyId: scope.companyId,
        bookId: scope.bookId,
        ...(body.enabled !== undefined ? { enabled: booleanValue(body.enabled) } : {}),
        ...(modeRaw ? { mode: modeRaw as "strict" | "outbox" } : {}),
        ...(bucketRaw !== undefined ? { bucket: bucketRaw } : {}),
        ...(prefixRaw !== undefined ? { prefix: prefixRaw } : {}),
        ...(body.lockMode !== undefined
          ? { lockMode: body.lockMode === "COMPLIANCE" || body.lockMode === "GOVERNANCE" ? body.lockMode : null }
          : {}),
        ...(retentionDays !== undefined ? { retentionDays } : {}),
        ...(body.backupPolicy !== undefined
          ? {
              backupPolicy:
                body.backupPolicy && typeof body.backupPolicy === "object" && !Array.isArray(body.backupPolicy)
                  ? (body.backupPolicy as Record<string, unknown>)
                  : null,
            }
          : {}),
        actor: ctx.session?.identity.id ?? null,
      });
      await broadcast(state, { entityType: "worm", type: "reload", companyId: scope.companyId, bookId: scope.bookId });
      sendJson(res, 200, { ok: true, data: result });
      return true;
    }

    if (method === "GET" && path === "/api/gnucash/export") {
      await requireAuthorized(state, ctx, "report:export", scope.companyId);
      const formatRaw = (url.searchParams.get("format") ?? "xml").toLowerCase();
      if (!["xml", "sqlite", "auto"].includes(formatRaw)) throw new AccountingError("E_CLI_ARGS", "format must be xml, sqlite or auto");
      const includeNonPosted = url.searchParams.get("includeNonPosted") === "true";
      const work = await mkdtemp(join(tmpdir(), "sure-accounting-export-"));
      try {
        const gnc = await import("./gnucash/index.js");
        const ext = formatRaw === "sqlite" ? ".sqlite" : formatRaw === "xml" ? ".gnucash" : ".gnucash";
        const target = join(work, `export${ext}`);
        const result = await gnc.exportGnuCashFile(state.store, {
          path: target,
          format: formatRaw as "xml" | "sqlite" | "auto",
          bookId: scope.bookId,
          companyId: scope.companyId,
          includeNonPosted,
        });
        const bytes = await readFile(target);
        res.writeHead(200, {
          "content-type": result.format === "sqlite" ? "application/vnd.sqlite3" : "application/xml; charset=utf-8",
          "content-disposition": `attachment; filename="sure-accounting-export.${result.format === "sqlite" ? "sqlite" : "gnucash"}"`,
          "content-length": String(bytes.length),
          "cache-control": "no-store",
          "x-sure-export-format": result.format,
          "x-sure-export-accounts": String(result.accounts),
          "x-sure-export-transactions": String(result.transactions),
          "x-sure-export-splits": String(result.splits),
          "x-sure-export-commodities": String(result.commodities),
        });
        res.end(bytes);
      } finally {
        await rm(work, { recursive: true, force: true });
      }
      return true;
    }

    if (method === "POST" && path === "/api/gnucash/import") {
      // GnuCash import creates accounts and posted journal entries, so it
      // requires controller/owner account + posting authority (and period/SoD
      // rules are then enforced inside store.createTransaction via actorRoles).
      await requireAuthorized(state, ctx, "account:manage", scope.companyId);
      await requireAuthorized(state, ctx, "journal:post", scope.companyId, {
        creatorId: "external-gnucash-import",
      });
      const formatRaw = String(req.headers["x-gnucash-format"] ?? "auto").toLowerCase();
      if (!["xml", "sqlite", "auto"].includes(formatRaw)) throw new AccountingError("E_CLI_ARGS", "x-gnucash-format must be xml, sqlite or auto");
      const dryRun = String(req.headers["x-gnucash-dry-run"] ?? "") === "true";
      const filename = String(req.headers["x-gnucash-filename"] ?? "import.gnucash").replace(/[^A-Za-z0-9._-]/g, "_");
      const ext = formatRaw === "sqlite" || /\.sqlite3?$/i.test(filename) ? ".sqlite" : ".gnucash";
      const body = await readRawBody(req);
      if (body.length === 0) throw new AccountingError("E_IMPORT_INVALID", "import body is empty");
      const work = await mkdtemp(join(tmpdir(), "sure-accounting-import-"));
      try {
        const target = join(work, `upload${ext}`);
        await writeFile(target, body, { mode: 0o600 });
        const gnc = await import("./gnucash/index.js");
        const result = await gnc.importGnuCashFile(state.store, {
          path: target,
          format: formatRaw as "xml" | "sqlite" | "auto",
          bookId: scope.bookId,
          companyId: scope.companyId,
          dryRun,
          ...(state.authActive && ctx.session ? { actorId: ctx.session.identity.id } : {}),
          ...(state.authActive ? { actorRoles: scope.roles } : {}),
        });
        if (!dryRun) {
          await broadcast(state, { entityType: "account", type: "reload", companyId: scope.companyId, bookId: scope.bookId });
          await broadcast(state, { entityType: "transaction", type: "reload", companyId: scope.companyId, bookId: scope.bookId });
        }
        // Never leak the temporary upload path back to the client.
        const { path: _privatePath, ...safeResult } = result;
        sendJson(res, 200, { ok: true, data: { ...safeResult, bytes: body.length } });
      } finally {
        await rm(work, { recursive: true, force: true });
      }
      return true;
    }

    if (method === "GET" && path === "/api/quickbooks/export") {
      await requireAuthorized(state, ctx, "report:export", scope.companyId);
      const formatRaw = String(url.searchParams.get("format") ?? "qbo-zip").toLowerCase();
      const includeNonPosted = url.searchParams.get("includeNonPosted") === "true";
      if (formatRaw === "iif" && includeNonPosted) {
        throw new AccountingError(
          "E_CLI_ARGS",
          "QuickBooks Desktop IIF export includes posted transactions only; includeNonPosted is not supported",
        );
      }
      const asOfDate = url.searchParams.get("asOfDate")?.trim() || undefined;
      const qb = await import("./quickbooks/index.js");
      const result = await qb.exportQuickBooks(state.driver, {
        companyId: scope.companyId,
        bookId: scope.bookId,
        format: formatRaw as never,
        includeNonPosted,
        ...(asOfDate ? { asOfDate } : {}),
      });
      const raw = result.format === "qbo-zip" ? result.bytes : result.content;
      const body = typeof raw === "string" ? Buffer.from(raw, "utf8") : Buffer.from(raw ?? new Uint8Array());
      const contentType =
        result.format === "qbo-zip"
          ? "application/zip"
          : result.format === "iif"
            ? "text/tab-separated-values; charset=utf-8"
            : "text/csv; charset=utf-8";
      const ext =
        result.format === "qbo-zip"
          ? "zip"
          : result.format === "iif"
            ? "iif"
            : result.format === "qbo-trial-balance"
              ? "trial-balance.csv"
              : `${result.format.replace(/^qbo-/, "")}.csv`;
      res.writeHead(200, {
        "content-type": contentType,
        "content-disposition": `attachment; filename="sure-accounting-quickbooks-export.${ext}"`,
        "content-length": String(body.length),
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "x-sure-export-format": result.format,
        "x-sure-export-profile": result.compatibilityProfile,
        "x-sure-export-accounts": String(result.accounts),
        "x-sure-export-transactions": String(result.transactions),
        "x-sure-export-splits": String(result.splits),
        "x-sure-export-invoices": String(result.invoices),
        "x-sure-export-bills": String(result.bills),
      });
      res.end(body);
      return true;
    }

    if (method === "POST" && path === "/api/quickbooks/import") {
      await requireAuthorized(state, ctx, "account:manage", scope.companyId);
      await requireAuthorized(state, ctx, "journal:post", scope.companyId, {
        creatorId: "external-quickbooks-import",
      });
      const headerValue = (name: string): string => {
        const raw = req.headers[name];
        return Array.isArray(raw) ? String(raw[0] ?? "") : String(raw ?? "");
      };
      const formatRaw = (headerValue("x-quickbooks-format") || "auto").toLowerCase();
      const allowedFormats = new Set([
        "auto",
        "iif",
        "qbo-csv",
        "qbo-zip",
        "qbo-coa",
        "qbo-customers",
        "qbo-vendors",
        "qbo-journal",
        "qbo-invoices",
        "qbo-bills",
        "qbo-trial-balance",
      ]);
      if (!allowedFormats.has(formatRaw)) {
        throw new AccountingError("E_CLI_ARGS", `unsupported x-quickbooks-format "${formatRaw}"`);
      }
      const dryRun = headerValue("x-quickbooks-dry-run") === "true";
      const filename =
        (headerValue("x-quickbooks-filename") || "import.iif").replace(/[^A-Za-z0-9._-]/g, "_") || "import.iif";
      const sourceId = headerValue("x-quickbooks-source-id").trim() || undefined;
      const expectedPlanFingerprint = headerValue("x-quickbooks-plan-hash").trim() || undefined;
      const encodingRaw = headerValue("x-quickbooks-encoding").trim().toLowerCase();
      if (encodingRaw && encodingRaw !== "utf-8" && encodingRaw !== "windows-1252") {
        throw new AccountingError("E_CLI_ARGS", "x-quickbooks-encoding must be utf-8 or windows-1252");
      }
      const body = await readRawBody(req, 16 * 1024 * 1024);
      if (body.length === 0) throw new AccountingError("E_IMPORT_INVALID", "import body is empty");
      const qb = await import("./quickbooks/index.js");
      const result = await qb.importQuickBooks(state.driver, {
        bytes: new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
        filename,
        format: formatRaw as never,
        companyId: scope.companyId,
        bookId: scope.bookId,
        dryRun,
        ...(sourceId ? { sourceId } : {}),
        ...(expectedPlanFingerprint ? { expectedPlanFingerprint } : {}),
        ...(encodingRaw ? { encoding: encodingRaw as "utf-8" | "windows-1252" } : {}),
      });
      if (!dryRun) {
        await broadcast(state, { entityType: "account", type: "reload", companyId: scope.companyId, bookId: scope.bookId });
        await broadcast(state, { entityType: "transaction", type: "reload", companyId: scope.companyId, bookId: scope.bookId });
        await broadcast(state, { entityType: "subledger", type: "reload", companyId: scope.companyId, bookId: scope.bookId });
      }
      sendJson(res, 200, { ok: true, data: { ...result, bytes: body.length } });
      return true;
    }

    if (/^\/api\/(customers|vendors|invoices|bills|payments|payment-batches|bank|fx|dimensions|budgets|scheduled|ai)(\/|$)/.test(path)) {
      const sub = await import("./subledgers.js");
      const ai = path.startsWith("/api/ai") || /\/email$/.test(path) ? await import("./ai-workflows.js") : null;
      const scope = await resolveScope(state, ctx);
      const actorId = state.authActive && ctx.session ? ctx.session.identity.id : null;
      const approverId = state.authActive && ctx.session ? ctx.session.identity.id : "local-approver";
      const authRoles = state.authActive ? scope.roles : [];
      const effectiveRoles = state.authActive ? scope.roles : ["company_owner", "controller", "bookkeeper"];
      const scopeOpts = { companyId: scope.companyId, bookId: scope.bookId };
      const roleOpts = effectiveRoles.length > 0 ? { actorRoles: effectiveRoles } : {};
      const notify = async (entityType = "subledger"): Promise<void> => {
        await broadcast(state, { entityType, type: "reload", companyId: scope.companyId, bookId: scope.bookId });
      };
      const resolveAccountRef = async (ref: unknown, label: string): Promise<string> => {
        if (typeof ref !== "string" || ref.trim() === "") throw new AccountingError("E_CLI_ARGS", `${label} is required`);
        const account = await state.store.resolveAccount(scope.bookId, ref.trim(), scope.companyId);
        if (!account) throw new AccountingError("E_ACCOUNT_NOT_FOUND", `account "${ref}" not found in active book`);
        return account.id;
      };
      const bodyParam = async (): Promise<Record<string, unknown>> => await readJsonBody(req);
      const optionalString = (value: unknown): string | undefined =>
        typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
      const optionalInteger = (value: unknown): number | undefined => {
        if (value === undefined || value === null || value === "") return undefined;
        const parsed = typeof value === "number" ? value : Number(String(value));
        if (!Number.isInteger(parsed)) throw new AccountingError("E_CLI_ARGS", "expected an integer value");
        return parsed;
      };
      const pagingFromUrl = (defaultLimit = 100, maxLimit = 1000): { limit: number; cursor?: string; offset: number } => {
        const limitRaw = url.searchParams.get("limit");
        const limit = limitRaw === null || limitRaw === "" ? defaultLimit : Number(limitRaw);
        if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit) {
          throw new AccountingError("E_CLI_ARGS", `limit must be an integer between 1 and ${maxLimit}`);
        }
        const cursor = url.searchParams.get("cursor") ?? undefined;
        return { limit, ...(cursor ? { cursor } : {}), offset: sub.decodeListCursor(cursor) };
      };
      const nextCursorFor = (count: number, limit: number, offset: number): string | undefined =>
        count === limit ? sub.encodeListCursor(offset + count) : undefined;
      const cursorFromUrl = (...names: string[]): string | undefined => {
        for (const name of names) {
          const value = url.searchParams.get(name);
          if (value !== null && value !== "") return value;
        }
        return undefined;
      };
      const dateFromUrl = (...names: string[]): string | undefined => cursorFromUrl(...names);
      const resolveOptionalCurrencyId = async (value: unknown): Promise<string | undefined> => {
        const ref = optionalString(value);
        if (!ref) return undefined;
        const commodity = await state.store.getCommodity(ref, scope.companyId);
        if (!commodity) throw new AccountingError("E_COMPANY_NOT_FOUND", `currency "${ref}" does not exist`);
        return commodity.id;
      };

      // ------------------------------------------------------------ customers/vendors
      if (path === "/api/customers") {
        if (method === "GET") {
          await requireAuthorized(state, ctx, "report:read", scope.companyId);
          const page = pagingFromUrl();
          const customers = await sub.listCustomers(state.driver, {
            ...scopeOpts,
            includeArchived: url.searchParams.get("includeArchived") === "true",
            ...(url.searchParams.get("status") ? { status: url.searchParams.get("status")! } : {}),
            ...(url.searchParams.get("q") ? { q: url.searchParams.get("q")! } : {}),
            limit: page.limit,
            ...(page.cursor ? { cursor: page.cursor } : {}),
          });
          const nextCursor = nextCursorFor(customers.length, page.limit, page.offset);
          sendJson(res, 200, { ok: true, data: { customers, count: customers.length, ...(nextCursor ? { nextCursor } : {}) } });
          return true;
        }
        if (method === "POST") {
          await requireAuthorized(state, ctx, "customer:manage", scope.companyId);
          const body = await bodyParam();
          const customer = await sub.createCustomer(state.driver, state.store, {
            companyId: scope.companyId,
            bookId: scope.bookId,
            name: asString(body.name, "name")!,
            email: optionalString(body.email) ?? null,
            phone: optionalString(body.phone) ?? null,
            billingAddress: optionalString(body.billingAddress) ?? optionalString(body.address) ?? null,
            currencyId: optionalString(body.currencyId) ?? null,
            ...(optionalInteger(body.termsDays) !== undefined ? { termsDays: optionalInteger(body.termsDays)! } : {}),
            taxId: optionalString(body.taxId) ?? null,
          });
          await notify();
          sendJson(res, 200, { ok: true, data: { customer } });
          return true;
        }
      }
      const customerAction = /^\/api\/customers\/([^/]+)\/archive$/.exec(path);
      if (method === "POST" && customerAction) {
        await requireAuthorized(state, ctx, "customer:manage", scope.companyId);
        const body = await bodyParam();
        const customer = await sub.archiveContact(state.driver, state.store, "customer", {
          ...scopeOpts,
          id: decodePathParam(customerAction[1]!),
          ...(optionalInteger(body.expectedVersion) !== undefined ? { expectedVersion: optionalInteger(body.expectedVersion)! } : {}),
        });
        await notify();
        sendJson(res, 200, { ok: true, data: { customer } });
        return true;
      }
      const customerPatch = /^\/api\/customers\/([^/]+)$/.exec(path);
      if (method === "PATCH" && customerPatch) {
        await requireAuthorized(state, ctx, "customer:manage", scope.companyId);
        const body = await bodyParam();
        const currencyId = await resolveOptionalCurrencyId(body.currencyId);
        const customer = await sub.updateContact(state.driver, state.store, "customer", {
          ...scopeOpts,
          id: decodePathParam(customerPatch[1]!),
          ...(body.name !== undefined ? { name: asString(body.name, "name")! } : {}),
          ...(body.email !== undefined ? { email: body.email === null ? null : optionalString(body.email) ?? null } : {}),
          ...(body.phone !== undefined ? { phone: body.phone === null ? null : optionalString(body.phone) ?? null } : {}),
          ...(body.billingAddress !== undefined ? { billingAddress: body.billingAddress === null ? null : optionalString(body.billingAddress) ?? null } : {}),
          ...(body.address !== undefined && body.billingAddress === undefined
            ? { billingAddress: body.address === null ? null : optionalString(body.address) ?? null }
            : {}),
          ...(body.currencyId !== undefined ? { currencyId: currencyId ?? null } : {}),
          ...(optionalInteger(body.termsDays) !== undefined ? { termsDays: optionalInteger(body.termsDays)! } : {}),
          ...(body.taxId !== undefined ? { taxId: body.taxId === null ? null : optionalString(body.taxId) ?? null } : {}),
          ...(optionalInteger(body.expectedVersion) !== undefined ? { expectedVersion: optionalInteger(body.expectedVersion)! } : {}),
          actor: actorId,
        });
        await notify();
        sendJson(res, 200, { ok: true, data: { customer } });
        return true;
      }
      if (path === "/api/vendors") {
        if (method === "GET") {
          await requireAuthorized(state, ctx, "report:read", scope.companyId);
          const page = pagingFromUrl();
          const vendors = await sub.listVendors(state.driver, {
            ...scopeOpts,
            includeArchived: url.searchParams.get("includeArchived") === "true",
            only1099: url.searchParams.get("only1099") === "true",
            ...(url.searchParams.get("status") ? { status: url.searchParams.get("status")! } : {}),
            ...(url.searchParams.get("q") ? { q: url.searchParams.get("q")! } : {}),
            limit: page.limit,
            ...(page.cursor ? { cursor: page.cursor } : {}),
          });
          const nextCursor = nextCursorFor(vendors.length, page.limit, page.offset);
          sendJson(res, 200, { ok: true, data: { vendors, count: vendors.length, ...(nextCursor ? { nextCursor } : {}) } });
          return true;
        }
        if (method === "POST") {
          await requireAuthorized(state, ctx, "vendor:manage", scope.companyId);
          const body = await bodyParam();
          const vendor = await sub.createVendor(state.driver, state.store, {
            companyId: scope.companyId,
            bookId: scope.bookId,
            name: asString(body.name, "name")!,
            email: optionalString(body.email) ?? null,
            phone: optionalString(body.phone) ?? null,
            address: optionalString(body.address) ?? null,
            currencyId: optionalString(body.currencyId) ?? null,
            ...(optionalInteger(body.termsDays) !== undefined ? { termsDays: optionalInteger(body.termsDays)! } : {}),
            taxId: optionalString(body.taxId) ?? null,
            is1099: body.is1099 === true || body.is1099 === "true",
            defaultExpenseAccountId: optionalString(body.defaultExpenseAccountId) ?? null,
          });
          await notify();
          sendJson(res, 200, { ok: true, data: { vendor } });
          return true;
        }
      }
      const vendorAction = /^\/api\/vendors\/([^/]+)\/archive$/.exec(path);
      if (method === "POST" && vendorAction) {
        await requireAuthorized(state, ctx, "vendor:manage", scope.companyId);
        const body = await bodyParam();
        const vendor = await sub.archiveContact(state.driver, state.store, "vendor", {
          ...scopeOpts,
          id: decodePathParam(vendorAction[1]!),
          ...(optionalInteger(body.expectedVersion) !== undefined ? { expectedVersion: optionalInteger(body.expectedVersion)! } : {}),
        });
        await notify();
        sendJson(res, 200, { ok: true, data: { vendor } });
        return true;
      }
      const vendorPatch = /^\/api\/vendors\/([^/]+)$/.exec(path);
      if (method === "PATCH" && vendorPatch) {
        await requireAuthorized(state, ctx, "vendor:manage", scope.companyId);
        const body = await bodyParam();
        const currencyId = await resolveOptionalCurrencyId(body.currencyId);
        let defaultExpenseAccountId: string | null | undefined;
        if (body.defaultExpenseAccountId !== undefined) {
          if (body.defaultExpenseAccountId === null || body.defaultExpenseAccountId === "") defaultExpenseAccountId = null;
          else defaultExpenseAccountId = await resolveAccountRef(body.defaultExpenseAccountId, "defaultExpenseAccountId");
        }
        const vendor = await sub.updateContact(state.driver, state.store, "vendor", {
          ...scopeOpts,
          id: decodePathParam(vendorPatch[1]!),
          ...(body.name !== undefined ? { name: asString(body.name, "name")! } : {}),
          ...(body.email !== undefined ? { email: body.email === null ? null : optionalString(body.email) ?? null } : {}),
          ...(body.phone !== undefined ? { phone: body.phone === null ? null : optionalString(body.phone) ?? null } : {}),
          ...(body.address !== undefined ? { address: body.address === null ? null : optionalString(body.address) ?? null } : {}),
          ...(body.currencyId !== undefined ? { currencyId: currencyId ?? null } : {}),
          ...(optionalInteger(body.termsDays) !== undefined ? { termsDays: optionalInteger(body.termsDays)! } : {}),
          ...(body.taxId !== undefined ? { taxId: body.taxId === null ? null : optionalString(body.taxId) ?? null } : {}),
          ...(body.is1099 !== undefined ? { is1099: booleanValue(body.is1099) } : {}),
          ...(defaultExpenseAccountId !== undefined ? { defaultExpenseAccountId } : {}),
          ...(optionalInteger(body.expectedVersion) !== undefined ? { expectedVersion: optionalInteger(body.expectedVersion)! } : {}),
          actor: actorId,
        });
        await notify();
        sendJson(res, 200, { ok: true, data: { vendor } });
        return true;
      }

      // -------------------------------------------------------- invoices and bills
      const documentKind = /^\/api\/bills(\/|$)/.test(path) ? "bill" : /^\/api\/invoices(\/|$)/.test(path) ? "invoice" : null;
      if (documentKind) {
        const baseDocType = documentKind === "bill" ? "bill" : "invoice";
        const requiresDocKind = (invoice: { docType: string }, label = "document"): void => {
          const valid = documentKind === "bill" ? ["bill", "bill_credit"] : ["invoice", "credit_note"];
          if (!valid.includes(invoice.docType)) {
            throw new AccountingError("E_SUBLEDGER_NOT_FOUND", `${label} not found`);
          }
        };
        if (path === `/api/${documentKind}s`) {
          if (method === "GET") {
            await requireAuthorized(state, ctx, "report:read", scope.companyId);
            const docType = url.searchParams.get("docType") ?? baseDocType;
            const allowedDocTypes = documentKind === "bill" ? ["bill", "bill_credit"] : ["invoice", "credit_note"];
            if (!allowedDocTypes.includes(docType)) {
              throw new AccountingError("E_CLI_ARGS", `${documentKind} docType must be one of ${allowedDocTypes.join(", ")}`);
            }
            const page = pagingFromUrl(500, 5000);
            const currencyFilter = await resolveOptionalCurrencyId(url.searchParams.get("currency") ?? url.searchParams.get("currencyId") ?? undefined);
            const invoices = await sub.listInvoices(state.driver, {
              ...scopeOpts,
              docType: docType as never,
              ...(url.searchParams.get("status") ? { status: url.searchParams.get("status")! } : {}),
              ...(url.searchParams.get("contactId") ? { contactId: url.searchParams.get("contactId")! } : {}),
              ...(dateFromUrl("from", "fromDate") ? { fromDate: dateFromUrl("from", "fromDate")! } : {}),
              ...(dateFromUrl("to", "toDate") ? { toDate: dateFromUrl("to", "toDate")! } : {}),
              ...(currencyFilter ? { currencyId: currencyFilter } : {}),
              ...(url.searchParams.get("q") ? { q: url.searchParams.get("q")! } : {}),
              limit: page.limit,
              ...(page.cursor ? { cursor: page.cursor } : {}),
            });
            const nextCursor = nextCursorFor(invoices.length, page.limit, page.offset);
            sendJson(res, 200, { ok: true, data: { invoices, count: invoices.length, ...(nextCursor ? { nextCursor } : {}) } });
            return true;
          }
          if (method === "POST") {
            await requireAuthorized(state, ctx, documentKind === "bill" ? "bill:manage" : "invoice:manage", scope.companyId);
            const body = await bodyParam();
            const linesInput = Array.isArray(body.lines) ? body.lines : [];
            if (linesInput.length === 0) throw new AccountingError("E_CLI_ARGS", "lines must be a non-empty array");
            if (linesInput.length > 256) throw new AccountingError("E_CLI_ARGS", "document exceeds 256 lines");
            const lines: Array<Record<string, unknown>> = [];
            for (let index = 0; index < linesInput.length; index += 1) {
              const line = linesInput[index];
              if (!line || typeof line !== "object" || Array.isArray(line)) throw new AccountingError("E_CLI_ARGS", `lines[${index}] must be an object`);
            }
            for (let index = 0; index < linesInput.length; index += 1) {
              const record = linesInput[index] as Record<string, unknown>;
              const accountRef = record.accountId ?? record.account;
              const accountId = await resolveAccountRef(accountRef, `lines[${index}].account`);
              lines.push({ ...record, accountId });
            }
            const docType = optionalString(body.docType) ?? baseDocType;
            if (documentKind === "bill" && !["bill", "bill_credit"].includes(docType)) {
              throw new AccountingError("E_CLI_ARGS", "bill docType must be bill or bill_credit");
            }
            if (documentKind === "invoice" && !["invoice", "credit_note"].includes(docType)) {
              throw new AccountingError("E_CLI_ARGS", "invoice docType must be invoice or credit_note");
            }
            const contactId = optionalString(body.contactId ?? (documentKind === "bill" ? body.vendorId : body.customerId));
            if (!contactId) throw new AccountingError("E_CLI_ARGS", "contactId is required");
            const currencyId = optionalString(body.currencyId);
            if (!currencyId) throw new AccountingError("E_CLI_ARGS", "currencyId is required");
            const created = await sub.createInvoice(state.driver, state.store, {
              companyId: scope.companyId,
              bookId: scope.bookId,
              docType: docType as never,
              number: asString(body.number, "number")!,
              contactId,
              issueDate: asString(body.issueDate, "issueDate")!,
              ...(optionalString(body.dueDate) ? { dueDate: optionalString(body.dueDate)! } : {}),
              currencyId,
              memo: optionalString(body.memo) ?? null,
              lines: lines as never,
              createdBy: actorId,
              ...(optionalString(body.idempotencyKey) ? { idempotencyKey: optionalString(body.idempotencyKey)! } : {}),
            });
            await notify();
            sendJson(res, 200, { ok: true, data: { invoice: created.invoice, replayed: created.replayed } });
            return true;
          }
        }
        const getDocMatch = new RegExp(`^/api/${documentKind}s/([^/]+)$`).exec(path);
        if (method === "GET" && getDocMatch) {
          await requireAuthorized(state, ctx, "report:read", scope.companyId);
          const invoice = await sub.getInvoice(state.driver, { ...scopeOpts, id: decodePathParam(getDocMatch[1]!) });
          requiresDocKind(invoice, documentKind);
          sendJson(res, 200, { ok: true, data: { invoice } });
          return true;
        }
        if (method === "PATCH" && getDocMatch) {
          await requireAuthorized(state, ctx, documentKind === "bill" ? "bill:manage" : "invoice:manage", scope.companyId);
          const id = decodePathParam(getDocMatch[1]!);
          const existing = await sub.getInvoice(state.driver, { ...scopeOpts, id });
          requiresDocKind(existing, documentKind);
          const body = await bodyParam();
          let lines: Array<Record<string, unknown>> | undefined;
          if (body.lines !== undefined) {
            if (!Array.isArray(body.lines) || body.lines.length === 0) {
              throw new AccountingError("E_CLI_ARGS", "lines must be a non-empty array");
            }
            if (body.lines.length > 256) throw new AccountingError("E_CLI_ARGS", "document exceeds 256 lines");
            lines = [];
            for (let index = 0; index < body.lines.length; index += 1) {
              const record = body.lines[index];
              if (!record || typeof record !== "object" || Array.isArray(record)) {
                throw new AccountingError("E_CLI_ARGS", `lines[${index}] must be an object`);
              }
              const line = record as Record<string, unknown>;
              const accountId = await resolveAccountRef(line.accountId ?? line.account, `lines[${index}].account`);
              lines.push({ ...line, accountId });
            }
          }
          let currencyId: string | undefined;
          if (body.currencyId !== undefined || body.currency !== undefined) {
            currencyId = optionalString(body.currencyId ?? body.currency);
            if (!currencyId) throw new AccountingError("E_CLI_ARGS", "currencyId is required");
          }
          const invoice = await sub.updateInvoice(state.driver, state.store, {
            ...scopeOpts,
            id,
            ...(optionalInteger(body.expectedVersion) !== undefined ? { expectedVersion: optionalInteger(body.expectedVersion)! } : {}),
            ...(body.number !== undefined ? { number: asString(body.number, "number")! } : {}),
            ...(body.contactId !== undefined || (documentKind === "bill" ? body.vendorId !== undefined : body.customerId !== undefined)
              ? { contactId: asString(body.contactId ?? (documentKind === "bill" ? body.vendorId : body.customerId), "contactId")! }
              : {}),
            ...(body.issueDate !== undefined ? { issueDate: asString(body.issueDate, "issueDate")! } : {}),
            ...(body.dueDate !== undefined ? { dueDate: asString(body.dueDate, "dueDate")! } : {}),
            ...(currencyId !== undefined ? { currencyId } : {}),
            ...(body.memo !== undefined ? { memo: body.memo === null ? null : String(body.memo) } : {}),
            ...(lines !== undefined ? { lines: lines as never } : {}),
            actor: actorId,
          });
          await notify();
          sendJson(res, 200, { ok: true, data: { invoice } });
          return true;
        }
        const actionMatch = new RegExp(`^/api/${documentKind}s/([^/]+)/(approve|post|void|email)$`).exec(path);
        if (method === "POST" && actionMatch) {
          const id = decodePathParam(actionMatch[1]!);
          const action = actionMatch[2]!;
          if (action === "email" && documentKind !== "invoice") {
            throw new AccountingError("E_CLI_ARGS", "only AR invoices can be emailed");
          }
          const body = await bodyParam();
          if (action === "approve") {
            await requireAuthorized(state, ctx, "journal:approve", scope.companyId, { creatorId: "__pending_creator__" });
            const existingInvoice = await sub.getInvoice(state.driver, { ...scopeOpts, id });
            requiresDocKind(existingInvoice, documentKind);
            await requireAuthorized(state, ctx, "journal:approve", scope.companyId, {
              ...(existingInvoice.createdBy ? { creatorId: existingInvoice.createdBy } : {}),
            });
            const invoice = await sub.approveInvoice(state.driver, state.store, {
              ...scopeOpts,
              id,
              approvedBy: approverId,
              ...(optionalInteger(body.expectedVersion) !== undefined ? { expectedVersion: optionalInteger(body.expectedVersion)! } : {}),
            });
            await notify();
            sendJson(res, 200, { ok: true, data: { invoice } });
            return true;
          }
          if (action === "post") {
            await requireAuthorized(state, ctx, "journal:post", scope.companyId, { creatorId: "__pending_creator__" });
            const existingInvoice = await sub.getInvoice(state.driver, { ...scopeOpts, id });
            requiresDocKind(existingInvoice, documentKind);
            await requireAuthorized(
              state,
              ctx,
              "journal:post",
              scope.companyId,
              existingInvoice.createdBy ? { creatorId: existingInvoice.createdBy } : {},
            );
            const arAccountId = documentKind === "invoice" && optionalString(body.arAccountId ?? body.arAccount)
              ? await resolveAccountRef(body.arAccountId ?? body.arAccount, "arAccount")
              : undefined;
            const apAccountId = documentKind === "bill" && optionalString(body.apAccountId ?? body.apAccount)
              ? await resolveAccountRef(body.apAccountId ?? body.apAccount, "apAccount")
              : undefined;
            const taxAccountId = optionalString(body.taxAccountId ?? body.taxAccount)
              ? await resolveAccountRef(body.taxAccountId ?? body.taxAccount, "taxAccount")
              : undefined;
            const result = await sub.postInvoice(state.driver, state.store, {
              ...scopeOpts,
              id,
              postedBy: approverId,
              ...(arAccountId ? { arAccountId } : {}),
              ...(apAccountId ? { apAccountId } : {}),
              ...(taxAccountId ? { taxAccountId } : {}),
              ...roleOpts,
            });
            await notify();
            await notify("transaction");
            sendJson(res, 200, { ok: true, data: { invoice: result.invoice, transaction: result.transaction, replayed: result.replayed } });
            return true;
          }
          if (action === "void") {
            await requireAuthorized(state, ctx, documentKind === "bill" ? "bill:manage" : "invoice:manage", scope.companyId);
            const existingInvoice = await sub.getInvoice(state.driver, { ...scopeOpts, id });
            requiresDocKind(existingInvoice, documentKind);
            const invoice = await sub.voidInvoice(state.driver, state.store, {
              ...scopeOpts,
              id,
              actor: actorId,
              ...(optionalInteger(body.expectedVersion) !== undefined ? { expectedVersion: optionalInteger(body.expectedVersion)! } : {}),
            });
            await notify();
            sendJson(res, 200, { ok: true, data: { invoice } });
            return true;
          }
          if (action === "email") {
            if (!ai) throw new AccountingError("E_MAIL_DISABLED", "mail module is unavailable");
            await requireAuthorized(state, ctx, "invoice:manage", scope.companyId);
            const existingInvoice = await sub.getInvoice(state.driver, { ...scopeOpts, id });
            requiresDocKind(existingInvoice, documentKind);
            const includePaymentLink = body.includePaymentLink === true || body.include_payment_link === true;
            const linkProvider = serverPaymentLinkResolver(state);
            const result = await ai.emailInvoice(state.driver, state.store, {
              ...scopeOpts,
              invoiceId: id,
              from: asString(body.from, "from")!,
              to: asString(body.to, "to")!,
              ...(optionalString(body.subject) ? { subject: optionalString(body.subject)! } : {}),
              ...(optionalString(body.body) ? { body: optionalString(body.body)! } : {}),
              ...(includePaymentLink ? { includePaymentLink: true } : {}),
              ...(includePaymentLink && linkProvider ? { paymentLinkProvider: linkProvider } : {}),
              ...(state.authActive ? { actorRoles: scope.roles } : {}),
            });
            sendJson(res, 200, { ok: true, data: result });
            return true;
          }
        }
      }

      // ------------------------------------------------------ payments & batches
      if (path === "/api/payments" && method === "GET") {
        await requireAuthorized(state, ctx, "report:read", scope.companyId);
        const page = pagingFromUrl();
        const payments = await sub.listPayments(state.driver, {
          ...scopeOpts,
          ...(url.searchParams.get("invoiceId") ? { invoiceId: url.searchParams.get("invoiceId")! } : {}),
          ...(url.searchParams.get("batchId") ? { batchId: url.searchParams.get("batchId")! } : {}),
          ...(dateFromUrl("from", "fromDate", "from-date") ? { fromDate: dateFromUrl("from", "fromDate", "from-date")! } : {}),
          ...(dateFromUrl("to", "toDate", "to-date") ? { toDate: dateFromUrl("to", "toDate", "to-date")! } : {}),
          ...(url.searchParams.get("q") ? { q: url.searchParams.get("q")! } : {}),
          limit: page.limit,
          ...(page.cursor ? { cursor: page.cursor } : {}),
        });
        const nextCursor = nextCursorFor(payments.length, page.limit, page.offset);
        sendJson(res, 200, { ok: true, data: { payments, count: payments.length, ...(nextCursor ? { nextCursor } : {}) } });
        return true;
      }
      if (path === "/api/payments" && method === "POST") {
        await requireAuthorized(state, ctx, "journal:post", scope.companyId, { creatorId: "__pending_creator__" });
        await requireAuthorized(state, ctx, "payment:manage", scope.companyId);
        const body = await bodyParam();
        const bankAccountId = optionalString(body.bankAccountId ?? body.bankAccount)
          ? await resolveAccountRef(body.bankAccountId ?? body.bankAccount, "bankAccount")
          : undefined;
        const result = await sub.applyPayment(state.driver, state.store, {
          companyId: scope.companyId,
          bookId: scope.bookId,
          invoiceId: asString(body.invoiceId, "invoiceId")!,
          paymentDate: asString(body.paymentDate, "paymentDate")!,
          ...(body.amount !== undefined ? { amount: body.amount as never } : {}),
          method: optionalString(body.method) ?? null,
          reference: optionalString(body.reference) ?? null,
          ...(bankAccountId ? { bankAccountId } : {}),
          ...(optionalString(body.idempotencyKey) ? { idempotencyKey: optionalString(body.idempotencyKey)! } : {}),
          createdBy: actorId,
          postedBy: approverId,
          ...roleOpts,
        });
        await notify();
        await notify("transaction");
        sendJson(res, 200, { ok: true, data: { payment: result.payment, invoice: result.invoice, transaction: result.transaction, replayed: result.replayed } });
        return true;
      }
      if (path === "/api/payment-batches" && method === "GET") {
        await requireAuthorized(state, ctx, "report:read", scope.companyId);
        const page = pagingFromUrl();
        const batches = await sub.listPaymentBatches(state.driver, {
          ...scopeOpts,
          ...(url.searchParams.get("status") ? { status: url.searchParams.get("status")! } : {}),
          ...(dateFromUrl("from", "fromDate", "from-date") ? { fromDate: dateFromUrl("from", "fromDate", "from-date")! } : {}),
          ...(dateFromUrl("to", "toDate", "to-date") ? { toDate: dateFromUrl("to", "toDate", "to-date")! } : {}),
          ...(url.searchParams.get("q") ? { q: url.searchParams.get("q")! } : {}),
          limit: page.limit,
          ...(page.cursor ? { cursor: page.cursor } : {}),
        });
        const nextCursor = nextCursorFor(batches.length, page.limit, page.offset);
        sendJson(res, 200, { ok: true, data: { batches, count: batches.length, ...(nextCursor ? { nextCursor } : {}) } });
        return true;
      }
      if (path === "/api/payment-batches" && method === "POST") {
        await requireAuthorized(state, ctx, "payment:manage", scope.companyId);
        const body = await bodyParam();
        if (!Array.isArray(body.items)) throw new AccountingError("E_CLI_ARGS", "items must be an array");
        const batch = await sub.createPaymentBatch(state.driver, state.store, {
          companyId: scope.companyId,
          bookId: scope.bookId,
          batchDate: asString(body.batchDate, "batchDate")!,
          items: body.items as never,
          createdBy: actorId,
          memo: optionalString(body.memo) ?? null,
        });
        await notify();
        sendJson(res, 200, { ok: true, data: { batch } });
        return true;
      }
      const batchGet = /^\/api\/payment-batches\/([^/]+)$/.exec(path);
      if (method === "GET" && batchGet) {
        await requireAuthorized(state, ctx, "report:read", scope.companyId);
        const batch = await sub.getPaymentBatch(state.driver, { ...scopeOpts, id: decodePathParam(batchGet[1]!) });
        sendJson(res, 200, { ok: true, data: { batch } });
        return true;
      }
      const batchAction = /^\/api\/payment-batches\/([^/]+)\/(approve|post)$/.exec(path);
      if (method === "POST" && batchAction) {
        const id = decodePathParam(batchAction[1]!);
        const action = batchAction[2]!;
        if (action === "approve") {
          await requireAuthorized(state, ctx, "journal:approve", scope.companyId, { creatorId: "__pending_creator__" });
          await requireAuthorized(state, ctx, "payment:manage", scope.companyId);
          const body = await bodyParam();
          const existingBatch = await sub.getPaymentBatch(state.driver, { ...scopeOpts, id });
          await requireAuthorized(state, ctx, "journal:approve", scope.companyId, {
            ...(existingBatch.createdBy ? { creatorId: existingBatch.createdBy } : {}),
          });
          const batch = await sub.approvePaymentBatch(state.driver, state.store, {
            ...scopeOpts,
            id,
            approvedBy: approverId,
            ...(optionalInteger(body.expectedVersion) !== undefined ? { expectedVersion: optionalInteger(body.expectedVersion)! } : {}),
          });
          await notify();
          sendJson(res, 200, { ok: true, data: { batch } });
          return true;
        }
        await requireAuthorized(state, ctx, "journal:post", scope.companyId, { creatorId: "__pending_creator__" });
        await requireAuthorized(state, ctx, "payment:manage", scope.companyId);
        const body = await bodyParam();
        const existingBatch = await sub.getPaymentBatch(state.driver, { ...scopeOpts, id });
        await requireAuthorized(state, ctx, "journal:post", scope.companyId, {
          ...(existingBatch.createdBy ? { creatorId: existingBatch.createdBy } : {}),
        });
        const bankAccountId = optionalString(body.bankAccountId ?? body.bankAccount)
          ? await resolveAccountRef(body.bankAccountId ?? body.bankAccount, "bankAccount")
          : undefined;
        const result = await sub.postPaymentBatch(state.driver, state.store, {
          ...scopeOpts,
          id,
          postedBy: approverId,
          ...(bankAccountId ? { bankAccountId } : {}),
          ...roleOpts,
        });
        await notify();
        await notify("transaction");
        sendJson(res, 200, { ok: true, data: { batch: result.batch, transaction: result.transaction, replayed: result.replayed } });
        return true;
      }

      // ---------------------------------------------------------------- banking
      if (path === "/api/bank/import" && method === "POST") {
        await requireAuthorized(state, ctx, "bank:import", scope.companyId);
        const body = await bodyParam();
        const accountId = await resolveAccountRef(body.accountId ?? body.account, "account");
        const format = optionalString(body.format);
        const filename = optionalString(body.filename) ?? "statement.txt";
        let content: string | Uint8Array;
        if (typeof body.contentBase64 === "string") content = Buffer.from(body.contentBase64, "base64");
        else if (typeof body.content === "string") content = body.content;
        else throw new AccountingError("E_CLI_ARGS", "content or contentBase64 is required");
        const result = await sub.importBankStatement(state.driver, state.store, {
          companyId: scope.companyId,
          bookId: scope.bookId,
          accountId,
          filename,
          format: format as never,
          content,
          importedBy: actorId,
        });
        await notify();
        sendJson(res, 200, { ok: true, data: { statement: result.statement, parsed: { format: result.parsed.format, lineCount: result.parsed.lines.length } } });
        return true;
      }
      if (path === "/api/bank/statements" && method === "GET") {
        await requireAuthorized(state, ctx, "report:read", scope.companyId);
        const accountRef = url.searchParams.get("accountId") ?? url.searchParams.get("account");
        const accountId = accountRef ? await resolveAccountRef(accountRef, "account") : undefined;
        const page = pagingFromUrl();
        const statements = await sub.listBankStatements(state.driver, {
          ...scopeOpts,
          ...(accountId ? { accountId } : {}),
          ...(url.searchParams.get("status") ? { status: url.searchParams.get("status")! } : {}),
          ...(dateFromUrl("from", "fromDate", "from-date") ? { fromDate: dateFromUrl("from", "fromDate", "from-date")! } : {}),
          ...(dateFromUrl("to", "toDate", "to-date") ? { toDate: dateFromUrl("to", "toDate", "to-date")! } : {}),
          ...(url.searchParams.get("q") ? { q: url.searchParams.get("q")! } : {}),
          limit: page.limit,
          ...(page.cursor ? { cursor: page.cursor } : {}),
        });
        const nextCursor = nextCursorFor(statements.length, page.limit, page.offset);
        sendJson(res, 200, { ok: true, data: { statements, count: statements.length, ...(nextCursor ? { nextCursor } : {}) } });
        return true;
      }
      const statementMatch = /^\/api\/bank\/statements\/([^/]+)$/.exec(path);
      if (method === "GET" && statementMatch) {
        await requireAuthorized(state, ctx, "report:read", scope.companyId);
        const statement = await sub.getBankStatement(state.driver, { ...scopeOpts, id: decodePathParam(statementMatch[1]!) });
        sendJson(res, 200, { ok: true, data: { statement } });
        return true;
      }
      const statementMatchAction = /^\/api\/bank\/statements\/([^/]+)\/match$/.exec(path);
      if (method === "POST" && statementMatchAction) {
        await requireAuthorized(state, ctx, "reconciliation:manage", scope.companyId);
        const result = await sub.matchBankStatement(state.driver, state.store, {
          ...scopeOpts,
          statementId: decodePathParam(statementMatchAction[1]!),
          actor: actorId,
        });
        await notify();
        sendJson(res, 200, { ok: true, data: result });
        return true;
      }
      if (path === "/api/bank/rules") {
        if (method === "GET") {
          await requireAuthorized(state, ctx, "report:read", scope.companyId);
          const rules = await sub.listBankRules(state.driver, scopeOpts);
          sendJson(res, 200, { ok: true, data: { rules, count: rules.length } });
          return true;
        }
        if (method === "POST") {
          await requireAuthorized(state, ctx, "reconciliation:manage", scope.companyId);
          const body = await bodyParam();
          const accountRef = optionalString(body.accountId ?? body.account);
          const accountId = accountRef ? await resolveAccountRef(accountRef, "account") : null;
          const rule = await sub.createBankRule(state.driver, {
            ...scopeOpts,
            name: asString(body.name, "name")!,
            pattern: asString(body.pattern, "pattern")!,
            ...(optionalString(body.matchField) ? { matchField: optionalString(body.matchField) as never } : {}),
            accountId,
            memo: optionalString(body.memo) ?? null,
            ...(optionalInteger(body.priority) !== undefined ? { priority: optionalInteger(body.priority)! } : {}),
          });
          await notify();
          sendJson(res, 200, { ok: true, data: { rule } });
          return true;
        }
      }
      const lineReconcileMatch = /^\/api\/bank\/lines\/([^/]+)\/reconcile$/.exec(path);
      if (method === "POST" && lineReconcileMatch) {
        await requireAuthorized(state, ctx, "reconciliation:manage", scope.companyId);
        const body = await bodyParam();
        const line = await sub.reconcileBankLine(state.driver, state.store, {
          ...scopeOpts,
          lineId: decodePathParam(lineReconcileMatch[1]!),
          txId: asString(body.txId, "txId")!,
          ...(optionalString(body.splitId) ? { splitId: optionalString(body.splitId)! } : {}),
          actor: actorId,
        });
        await notify();
        sendJson(res, 200, { ok: true, data: { line } });
        return true;
      }
      if (path === "/api/bank/sessions" && method === "GET") {
        await requireAuthorized(state, ctx, "report:read", scope.companyId);
        const sessions = await sub.listReconciliationSessions(state.driver, scopeOpts);
        sendJson(res, 200, { ok: true, data: { sessions, count: sessions.length } });
        return true;
      }
      if (path === "/api/bank/sessions" && method === "POST") {
        await requireAuthorized(state, ctx, "reconciliation:manage", scope.companyId);
        const body = await bodyParam();
        const accountId = await resolveAccountRef(body.accountId ?? body.account, "account");
        const session = await sub.startReconciliationSession(state.driver, state.store, {
          companyId: scope.companyId,
          bookId: scope.bookId,
          accountId,
          statementId: optionalString(body.statementId) ?? null,
          startedBy: actorId,
        });
        await notify();
        sendJson(res, 200, { ok: true, data: { session } });
        return true;
      }
      const sessionCompleteMatch = /^\/api\/bank\/sessions\/([^/]+)\/complete$/.exec(path);
      if (method === "POST" && sessionCompleteMatch) {
        await requireAuthorized(state, ctx, "reconciliation:manage", scope.companyId);
        const session = await sub.completeReconciliationSession(state.driver, state.store, {
          ...scopeOpts,
          sessionId: decodePathParam(sessionCompleteMatch[1]!),
          closedBy: approverId,
        });
        await notify();
        sendJson(res, 200, { ok: true, data: { session } });
        return true;
      }

      // --------------------------------------------------------------------- FX
      if (path === "/api/fx/rates") {
        if (method === "GET") {
          await requireAuthorized(state, ctx, "report:read", scope.companyId);
          const rate = await sub.getFxRate(state.driver, {
            companyId: scope.companyId,
            fromCurrency: asString(url.searchParams.get("fromCurrency") ?? url.searchParams.get("from"), "fromCurrency")!,
            toCurrency: asString(url.searchParams.get("toCurrency") ?? url.searchParams.get("to"), "toCurrency")!,
            ...(url.searchParams.get("date") ? { date: url.searchParams.get("date")! } : {}),
          });
          sendJson(res, 200, { ok: true, data: { ...rate, rate: sub.wireRational(rate.rate) } });
          return true;
        }
        if (method === "POST") {
          await requireAuthorized(state, ctx, "fx:manage", scope.companyId);
          const body = await bodyParam();
          const rate = await sub.setFxRate(state.driver, {
            companyId: scope.companyId,
            fromCurrency: asString(body.fromCurrency, "fromCurrency")!,
            toCurrency: asString(body.toCurrency, "toCurrency")!,
            rate: body.rate as never,
            ...(optionalString(body.date) ? { date: optionalString(body.date)! } : {}),
            source: optionalString(body.source) ?? null,
          });
          await notify();
          sendJson(res, 200, { ok: true, data: rate });
          return true;
        }
      }
      if (path === "/api/fx/revalue" && method === "POST") {
        await requireAuthorized(state, ctx, "journal:post", scope.companyId, { creatorId: "__pending_creator__" });
        await requireAuthorized(state, ctx, "fx:manage", scope.companyId);
        const body = await bodyParam();
        const result = await sub.postFxRevaluation(state.driver, state.store, {
          ...scopeOpts,
          ...(optionalString(body.asOf) ? { asOf: optionalString(body.asOf)! } : {}),
          ...(optionalString(body.baseCurrency) ? { baseCurrency: optionalString(body.baseCurrency)! } : {}),
          createdBy: actorId,
          ...roleOpts,
        });
        await notify();
        await notify("transaction");
        sendJson(res, 200, { ok: true, data: result });
        return true;
      }
      if (path === "/api/fx/realized" && method === "POST") {
        await requireAuthorized(state, ctx, "journal:post", scope.companyId, { creatorId: "__pending_creator__" });
        await requireAuthorized(state, ctx, "fx:manage", scope.companyId);
        const body = await bodyParam();
        const result = await sub.postRealizedFx(state.driver, state.store, {
          ...scopeOpts,
          invoiceId: asString(body.invoiceId, "invoiceId")!,
          ...(optionalString(body.settlementDate) ? { settlementDate: optionalString(body.settlementDate)! } : {}),
          ...(body.settlementRate !== undefined ? { settlementRate: body.settlementRate as never } : {}),
          ...(body.issueRate !== undefined ? { issueRate: body.issueRate as never } : {}),
          baseCurrency: asString(body.baseCurrency, "baseCurrency")!,
          createdBy: actorId,
          ...roleOpts,
        });
        await notify();
        await notify("transaction");
        sendJson(res, 200, {
          ok: true,
          data: {
            invoiceId: result.invoiceId,
            baseCurrency: result.baseCurrency,
            gainLoss: sub.wireRational(result.gainLoss),
            transaction: result.transaction,
            replayed: result.replayed,
          },
        });
        return true;
      }
      if (path === "/api/fx/consolidation" && method === "GET") {
        await requireAuthorized(state, ctx, "report:read", scope.companyId);
        const result = await sub.fxConsolidationReport(state.driver, {
          ...scopeOpts,
          ...(url.searchParams.get("asOf") ? { asOf: url.searchParams.get("asOf")! } : {}),
          baseCurrency: asString(url.searchParams.get("baseCurrency"), "baseCurrency")!,
        });
        sendJson(res, 200, { ok: true, data: result });
        return true;
      }

      // ------------------------------------------------------------ dimensions
      if (path === "/api/dimensions/cost-centers") {
        if (method === "GET") {
          await requireAuthorized(state, ctx, "report:read", scope.companyId);
          const costCenters = await sub.listCostCenters(state.driver, {
            ...scopeOpts,
            includeArchived: url.searchParams.get("includeArchived") === "true",
          });
          sendJson(res, 200, { ok: true, data: { costCenters, count: costCenters.length } });
          return true;
        }
        if (method === "POST") {
          await requireAuthorized(state, ctx, "dimension:manage", scope.companyId);
          const body = await bodyParam();
          const costCenter = await sub.createCostCenter(state.driver, {
            companyId: scope.companyId,
            bookId: scope.bookId,
            code: asString(body.code, "code")!,
            name: asString(body.name, "name")!,
            parentId: optionalString(body.parentId) ?? null,
          });
          await notify();
          sendJson(res, 200, { ok: true, data: { costCenter } });
          return true;
        }
      }
      if (path === "/api/dimensions/jobs") {
        if (method === "GET") {
          await requireAuthorized(state, ctx, "report:read", scope.companyId);
          const jobs = await sub.listJobs(state.driver, scopeOpts);
          sendJson(res, 200, { ok: true, data: { jobs, count: jobs.length } });
          return true;
        }
        if (method === "POST") {
          await requireAuthorized(state, ctx, "dimension:manage", scope.companyId);
          const body = await bodyParam();
          const job = await sub.createJob(state.driver, {
            companyId: scope.companyId,
            bookId: scope.bookId,
            code: asString(body.code, "code")!,
            name: asString(body.name, "name")!,
            customerId: optionalString(body.customerId) ?? null,
          });
          await notify();
          sendJson(res, 200, { ok: true, data: { job } });
          return true;
        }
      }
      if (path === "/api/dimensions/tag" && method === "POST") {
        await requireAuthorized(state, ctx, "dimension:manage", scope.companyId);
        const body = await bodyParam();
        const tag = await sub.tagTransactionDimension(state.driver, state.store, {
          ...scopeOpts,
          txId: asString(body.txId, "txId")!,
          costCenterId: optionalString(body.costCenterId) ?? null,
          jobId: optionalString(body.jobId) ?? null,
        });
        await notify();
        sendJson(res, 200, { ok: true, data: { tag } });
        return true;
      }

      // --------------------------------------------------------------- budgets
      if (path === "/api/budgets") {
        if (method === "GET") {
          await requireAuthorized(state, ctx, "report:read", scope.companyId);
          const yearRaw = url.searchParams.get("fiscalYear");
          if (yearRaw !== null && yearRaw !== "") {
            if (!/^\d{4}$/.test(yearRaw.trim())) {
              throw new AccountingError("E_CLI_ARGS", "fiscalYear must be a four-digit year");
            }
            const parsedYear = Number(yearRaw.trim());
            if (!Number.isInteger(parsedYear) || parsedYear < 1900 || parsedYear > 9999) {
              throw new AccountingError("E_CLI_ARGS", "fiscalYear must be between 1900 and 9999");
            }
          }
          const budgets = await sub.listBudgets(state.driver, {
            ...scopeOpts,
            ...(yearRaw ? { fiscalYear: Number(yearRaw.trim()) } : {}),
          });
          sendJson(res, 200, { ok: true, data: { budgets, count: budgets.length } });
          return true;
        }
        if (method === "POST") {
          await requireAuthorized(state, ctx, "budget:manage", scope.companyId);
          const body = await bodyParam();
          const budget = await sub.createBudget(state.driver, {
            companyId: scope.companyId,
            bookId: scope.bookId,
            name: asString(body.name, "name")!,
            fiscalYear: optionalInteger(body.fiscalYear) ?? new Date().getUTCFullYear(),
            ...(optionalString(body.status) ? { status: optionalString(body.status) as never } : {}),
            createdBy: actorId,
          });
          await notify();
          sendJson(res, 200, { ok: true, data: { budget } });
          return true;
        }
      }
      const budgetAmountMatch = /^\/api\/budgets\/([^/]+)\/amounts$/.exec(path);
      if (method === "POST" && budgetAmountMatch) {
        await requireAuthorized(state, ctx, "budget:manage", scope.companyId);
        const body = await bodyParam();
        const accountId = await resolveAccountRef(body.accountId ?? body.account, "account");
        const amount = await sub.setBudgetAmount(state.driver, {
          companyId: scope.companyId,
          bookId: scope.bookId,
          budgetId: decodePathParam(budgetAmountMatch[1]!),
          accountId,
          period: asString(body.period, "period")!,
          amount: body.amount as never,
          costCenterId: optionalString(body.costCenterId) ?? null,
          jobId: optionalString(body.jobId) ?? null,
        });
        await notify();
        sendJson(res, 200, { ok: true, data: { amount: { ...amount, amount: sub.wireRational(amount.amount) } } });
        return true;
      }
      const budgetVarianceMatch = /^\/api\/budgets\/([^/]+)\/variance$/.exec(path);
      if (method === "GET" && budgetVarianceMatch) {
        await requireAuthorized(state, ctx, "report:read", scope.companyId);
        const report = await sub.budgetVarianceReport(state.driver, {
          ...scopeOpts,
          budgetId: decodePathParam(budgetVarianceMatch[1]!),
          ...(url.searchParams.get("fromDate") ? { fromDate: url.searchParams.get("fromDate")! } : {}),
          ...(url.searchParams.get("toDate") ? { toDate: url.searchParams.get("toDate")! } : {}),
          ...(url.searchParams.get("currency") ? { currency: url.searchParams.get("currency")! } : {}),
        });
        sendJson(res, 200, {
          ok: true,
          data: {
            ...report,
            rows: report.rows.map((row) => ({
              ...row,
              budget: sub.wireRational(row.budget),
              actual: sub.wireRational(row.actual),
              variance: sub.wireRational(row.variance),
            })),
            totals: report.totals
              ? {
                  budget: sub.wireRational(report.totals.budget),
                  actual: sub.wireRational(report.totals.actual),
                  variance: sub.wireRational(report.totals.variance),
                }
              : null,
          },
        });
        return true;
      }

      // ------------------------------------------------------- scheduled journals
      if (path === "/api/scheduled") {
        if (method === "GET") {
          await requireAuthorized(state, ctx, "report:read", scope.companyId);
          const scheduled = await sub.listScheduledTransactions(state.driver, {
            ...scopeOpts,
            ...(url.searchParams.get("status") ? { status: url.searchParams.get("status")! } : {}),
          });
          sendJson(res, 200, { ok: true, data: { scheduled, count: scheduled.length } });
          return true;
        }
        if (method === "POST") {
          await requireAuthorized(state, ctx, "scheduled:manage", scope.companyId);
          const body = await bodyParam();
          if (!body.template || typeof body.template !== "object" || Array.isArray(body.template)) {
            throw new AccountingError("E_CLI_ARGS", "template must be an object");
          }
          const template = { ...(body.template as Record<string, unknown>) };
          if (Array.isArray(template.splits)) {
            if (template.splits.length < 2 || template.splits.length > 256) {
              throw new AccountingError("E_CLI_ARGS", "template.splits must contain 2..256 lines");
            }
            template.splits = await Promise.all(
              template.splits.map(async (item) => {
                if (!item || typeof item !== "object" || Array.isArray(item)) return item;
                const record = item as Record<string, unknown>;
                const ref = record.accountId ?? record.account;
                if (typeof ref !== "string") return record;
                return { ...record, accountId: await resolveAccountRef(ref, "template split account") };
              }),
            );
          }
          const scheduled = await sub.createScheduledTransaction(state.driver, state.store, {
            companyId: scope.companyId,
            bookId: scope.bookId,
            name: asString(body.name, "name")!,
            template,
            frequency: asString(body.frequency, "frequency") as never,
            ...(optionalInteger(body.intervalCount) !== undefined ? { intervalCount: optionalInteger(body.intervalCount)! } : {}),
            startDate: asString(body.startDate, "startDate")!,
            endDate: optionalString(body.endDate) ?? null,
            ...(optionalInteger(body.dayOfMonth) !== undefined ? { dayOfMonth: optionalInteger(body.dayOfMonth)! } : {}),
            createdBy: actorId,
          });
          await notify();
          sendJson(res, 200, { ok: true, data: { scheduled } });
          return true;
        }
      }
      if (path === "/api/scheduled/run" && method === "POST") {
        await requireAuthorized(state, ctx, "journal:post", scope.companyId, { creatorId: "__pending_creator__" });
        await requireAuthorized(state, ctx, "scheduled:manage", scope.companyId);
        const body = await bodyParam();
        const result = await sub.runScheduledTransactions(state.driver, state.store, {
          ...scopeOpts,
          ...(optionalString(body.asOf) ? { asOf: optionalString(body.asOf)! } : {}),
          createdBy: actorId,
          postedBy: approverId,
          ...roleOpts,
        });
        await notify();
        await notify("transaction");
        sendJson(res, 200, { ok: true, data: result });
        return true;
      }
      const scheduledMatch = /^\/api\/scheduled\/([^/]+)\/(pause|resume)$/.exec(path);
      if (method === "POST" && scheduledMatch) {
        await requireAuthorized(state, ctx, "scheduled:manage", scope.companyId);
        const scheduled = await sub.setScheduledStatus(state.driver, {
          ...scopeOpts,
          id: decodePathParam(scheduledMatch[1]!),
          status: scheduledMatch[2] === "pause" ? "paused" : "active",
        });
        await notify();
        sendJson(res, 200, { ok: true, data: { scheduled } });
        return true;
      }
      if (path === "/api/scheduled/runs" && method === "GET") {
        await requireAuthorized(state, ctx, "report:read", scope.companyId);
        const runs = await sub.listScheduledRuns(state.driver, {
          ...scopeOpts,
          ...(url.searchParams.get("scheduledId") ? { scheduledId: url.searchParams.get("scheduledId")! } : {}),
        });
        sendJson(res, 200, { ok: true, data: { runs, count: runs.length } });
        return true;
      }

      // ---------------------------------------------------- optional AI workflows
      if (path.startsWith("/api/ai")) {
        if (!ai) throw new AccountingError("E_AI_DISABLED", "AI workflows module is unavailable");
        if (path === "/api/ai/proposals" && method === "GET") {
          await requireAuthorized(state, ctx, "ai:read", scope.companyId);
          const proposals = await ai.listAiProposals(state.driver, {
            companyId: scope.companyId,
            bookId: scope.bookId,
            ...(url.searchParams.get("status") ? { status: url.searchParams.get("status")! } : {}),
            ...(url.searchParams.get("limit") ? { limit: Number(url.searchParams.get("limit")) } : {}),
          });
          sendJson(res, 200, { ok: true, data: { proposals, count: proposals.length } });
          return true;
        }
        if (path === "/api/ai/ingest" && method === "POST") {
          await requireAuthorized(state, ctx, "ai:manage", scope.companyId);
          const body = await bodyParam();
          const filename = asString(body.filename, "filename")!;
          const mimeType = optionalString(body.mimeType) ?? "application/octet-stream";
          let bytes: Buffer;
          if (typeof body.contentBase64 === "string") bytes = Buffer.from(body.contentBase64, "base64");
          else if (typeof body.content === "string") bytes = Buffer.from(body.content, "utf8");
          else throw new AccountingError("E_CLI_ARGS", "content or contentBase64 is required");
          const result = await ai.ingestDocument(state.driver, state.store, {
            companyId: scope.companyId,
            bookId: scope.bookId,
            filename,
            mimeType,
            bytes,
            createdBy: actorId,
            ...(optionalString(body.currencyId) ? { currencyId: optionalString(body.currencyId)! } : {}),
          });
          await notify("ai");
          sendJson(res, 200, { ok: true, data: result });
          return true;
        }
        if (path === "/api/ai/categorize" && method === "POST") {
          await requireAuthorized(state, ctx, "ai:manage", scope.companyId);
          const body = await bodyParam();
          const proposal = await ai.autoCategorizeProposal(state.driver, state.store, {
            companyId: scope.companyId,
            bookId: scope.bookId,
            description: asString(body.description, "description")!,
            contactName: optionalString(body.contactName) ?? null,
            ...(body.amount !== undefined ? { amount: body.amount as never } : {}),
            createdBy: actorId,
          });
          await notify("ai");
          sendJson(res, 200, { ok: true, data: { proposal } });
          return true;
        }
        if (path === "/api/ai/anomalies" && method === "POST") {
          await requireAuthorized(state, ctx, "ai:manage", scope.companyId);
          const body = await bodyParam();
          const proposals = await ai.detectAnomalies(state.driver, state.store, {
            companyId: scope.companyId,
            bookId: scope.bookId,
            ...(optionalString(body.asOf) ? { asOf: optionalString(body.asOf)! } : {}),
            createdBy: actorId,
          });
          await notify("ai");
          sendJson(res, 200, { ok: true, data: { proposals, count: proposals.length } });
          return true;
        }
        const aiAction = /^\/api\/ai\/proposals\/([^/]+)\/(approve|reject)$/.exec(path);
        if (method === "POST" && aiAction) {
          await requireAuthorized(state, ctx, "ai:approve", scope.companyId);
          const body = await bodyParam();
          const proposalId = decodePathParam(aiAction[1]!);
          if (aiAction[2] === "approve") {
            const post = body.post === true || body.post === "true";
            if (post && state.authActive && !scope.roles.includes("controller") && !scope.roles.includes("company_owner") && !scope.roles.includes("system_admin")) {
              throw new AccountingError("E_AUTH_DENIED", "posting an AI proposal requires controller, company_owner or system_admin");
            }
            let mfaVerified = true;
            if (state.authActive) {
              const userId = ctx.session?.identity.id;
              const realMfa = Boolean(
                userId &&
                state.auth?.isMfaEnabled(userId) &&
                ctx.session?.mfaAuthenticated === true &&
                ctx.session?.mfaVerified !== false,
              );
              if (!realMfa) {
                throw new AccountingError("E_MFA_REQUIRED", "AI proposal approval requires a real MFA-verified session (TOTP or recovery)");
              }
              mfaVerified = true;
            } else {
              mfaVerified = true;
            }
            const result = await ai.approveAiProposal(state.driver, state.store, {
              companyId: scope.companyId,
              bookId: scope.bookId,
              proposalId,
              approvedBy: approverId,
              mfaVerified,
              authActive: state.authActive,
              ...(ctx.session?.mfaMethod ? { mfaMethod: ctx.session.mfaMethod } : {}),
              post,
              actorRoles: effectiveRoles,
              ...(effectiveRoles[0] ? { actorRole: effectiveRoles[0] } : {}),
            });
            await notify("ai");
            await notify();
            await notify("transaction");
            sendJson(res, 200, { ok: true, data: result });
            return true;
          }
          const proposal = await ai.rejectAiProposal(state.driver, {
            companyId: scope.companyId,
            bookId: scope.bookId,
            id: proposalId,
            reviewedBy: approverId,
          });
          await notify("ai");
          sendJson(res, 200, { ok: true, data: { proposal } });
          return true;
        }
        if (path === "/api/ai/qa" && method === "POST") {
          await requireAuthorized(state, ctx, "ai:read", scope.companyId);
          const body = await bodyParam();
          const result = await ai.qaFinancial(state.driver, state.store, {
            companyId: scope.companyId,
            bookId: scope.bookId,
            question: asString(body.question, "question")!,
          });
          sendJson(res, 200, { ok: true, data: result });
          return true;
        }
        if (path === "/api/ai/checklist" && method === "GET") {
          await requireAuthorized(state, ctx, "ai:read", scope.companyId);
          const result = await ai.monthEndChecklist(state.driver, state.store, {
            companyId: scope.companyId,
            bookId: scope.bookId,
            ...(url.searchParams.get("asOf") ? { asOf: url.searchParams.get("asOf")! } : {}),
          });
          sendJson(res, 200, { ok: true, data: result });
          return true;
        }
      }
    }

    if (OPTIONAL_MODULE_NAMES.length > 0) {
      const effective = await effectiveCompanyModules(state, scope.companyId);
      const subledgers = await import("./subledgers.js");
      const subledgerPort = {
        createJobInTransaction: subledgers.createJobInTransaction,
        createInvoiceInTransaction: subledgers.createInvoiceInTransaction,
      };
      let inventoryPort: unknown = null;
      if (effective.inventory) {
        const inventoryPackage = await loadInventoryPackage();
        const InventoryStore = (
          inventoryPackage as unknown as {
            InventoryStore?: new (options: Record<string, unknown>) => unknown;
          } | null
        )?.InventoryStore;
        if (typeof InventoryStore === "function") {
          inventoryPort = new InventoryStore({ driver: state.driver, accountingStore: state.store });
        }
      }
      const handled = await handleOptionalApiRoute({
        method,
        path,
        url,
        scope,
        companyModules: effective,
        request: req,
        response: res,
        state,
        context: ctx,
        subledgerPort,
        inventoryPort,
      });
      if (handled) return true;
    }

    sendJson(res, 404, { ok: false, code: "E_CLI_UNSUPPORTED", error: `unknown API route ${method} ${path}` });
    return true;
  } catch (error) {
    sendError(res, error, state.log);
    return true;
  }
}

export async function startAccountingServer(options: AccountingServerOptions): Promise<AccountingServerHandle> {
  const host = options.host ?? "127.0.0.1";
  const loopbackBind = isLoopbackHost(host);
  if (!loopbackBind && !options.allowRemote) {
    throw new AccountingError("E_CLI_ARGS", "refusing to bind a non-loopback address without --allow-remote");
  }
  const uiDir = options.uiDir ? resolve(options.uiDir) : defaultUiDir();
  const uiIndexPath = join(uiDir, "index.html");
  let indexHtml = await readFile(uiIndexPath, "utf8");
  const driver = await openDriver(options);
  let hostHandle:
    | { uiUrl: string; relayUrl: string; uiPort: number; close(): Promise<void> }
    | undefined;
  try {
    const wormOptions: WormStoreOptions = {
      ...(options.worm ?? {}),
      ...(options.worm?.defaultMode ? {} : { defaultMode: "strict" }),
    };
    let needsInit = false;
    try {
      const rows = await driver.query("SELECT id FROM books LIMIT 1");
      if (rows.length === 0) needsInit = true;
    } catch {
      needsInit = true;
    }
    const selection: { profile?: "simple" | "all"; modules?: readonly string[] } = {
      ...(options.profile ? { profile: options.profile } : {}),
      ...(options.modules && options.modules.length > 0 ? { modules: options.modules } : {}),
    };
    const wormRequested =
      selection.profile === "all" || Boolean(selection.modules?.includes("worm"));
    if (selection.modules?.length || selection.profile === "all") {
      await initCoreBook(driver, {
        ...selection,
        ...(options.bookName ? { bookName: options.bookName } : {}),
        ...(options.baseCurrency ? { baseCurrency: options.baseCurrency } : {}),
        ...(wormRequested
          ? {
              wormEnabled: options.worm?.enabled ?? true,
              wormMode: options.worm?.defaultMode ?? options.worm?.mode ?? "strict",
            }
          : {}),
      });
    } else if (needsInit) {
      await initCoreBook(driver, {
        profile: "simple",
        ...(options.bookName ? { bookName: options.bookName } : {}),
        ...(options.baseCurrency ? { baseCurrency: options.baseCurrency } : {}),
      });
    } else {
      // applySchema is idempotent and runs additive column/enum migrations on
      // existing databases even when the schema version number is unchanged.
      await applySchema(driver, {});
    }
    const verticalRegistry = await loadVerticalRegistry();
    if (verticalRegistry.manifests.length > 0) {
      await applyVerticalMigrations(driver, verticalRegistry.manifests, {
        appVersion: "0.1.0-rc.6",
      });
    }
    const manifestPaymentLinkProviders = verticalRegistry.manifests
      .map((manifest) => manifest.paymentLinkProvider)
      .filter((provider): provider is NonNullable<typeof provider> => Boolean(provider)) as unknown as InvoicePaymentLinkProvider[];
    const paymentLinkProviders = Object.freeze([
      ...(options.paymentLinkProviders ?? []),
      ...manifestPaymentLinkProviders,
    ]);
    const store = createAccountingStore(driver, {
      worm: wormOptions,
      ...(paymentLinkProviders.length > 0 ? { paymentLinkProviders } : {}),
    });
    if (verticalRegistry.hasCopyleft && !indexHtml.includes("/legal/license")) {
      indexHtml = indexHtml.replace(
        "</body>",
        '<footer class="sa-license-footer"><a href="/legal/license">License &amp; Source</a></footer></body>',
      );
    }
    const [hasUsers, hasSessions, hasCompanies, hasWorm, hasPrices, hasAi, hasSubledgers] = await Promise.all([
      tableExists(driver, "users"),
      tableExists(driver, "sure_state_sessions"),
      tableExists(driver, "companies"),
      tableExists(driver, "worm_archives"),
      tableExists(driver, "prices"),
      tableExists(driver, "ai_proposals"),
      tableExists(driver, "customers"),
    ]);
    const authActive = hasUsers && hasSessions;
    if (!loopbackBind && !authActive) {
      throw new AccountingError("E_AUTH_DENIED", "a non-loopback bind requires the auth schema module and session authentication");
    }
    const ssoRuntime = authActive ? buildServerSsoRuntime(options) : undefined;
    const ssoRevocationTargets =
      options.ssoRevocationTargets ?? options.sso?.revocationTargets;
    const auth = authActive
      ? await createAccountingAuth({
          driver,
          ...(ssoRevocationTargets ? { ssoRevocationTargets } : {}),
          ...(ssoRuntime
            ? {
                ssoRevocationDelivery: {
                  keyring: ssoRuntime.keyring,
                  fetch: ssoRuntime.fetchImpl,
                  timeoutMs: ssoRuntime.timeoutMs,
                },
              }
            : {}),
        })
      : null;
    if (auth) {
      for (const manifest of verticalRegistry.manifests) {
        auth.registerVerticalPolicy(manifest.id, manifest.rbac);
      }
    }
    const defaultCompanyId = (await discoverCompanies(driver, store))[0]?.id ?? "default";

    // Optional CLI/env-seeded owner (documented in .env.example): consumed
    // once, then removed from the environment so credentials do not linger.
    let userCount = 0;
    if (authActive && auth) {
      try {
        const rows = await driver.query("SELECT COUNT(*) AS count FROM users");
        userCount = Number(rows[0]?.count ?? 0);
      } catch {
        userCount = 0;
      }
      if (userCount === 0) {
        const adminEmail = options.adminEmail ?? process.env.SURE_ACCOUNTING_ADMIN_EMAIL;
        const adminPassword = options.adminPassword ?? readSecretEnv("SURE_ACCOUNTING_ADMIN_PASSWORD");
        if (adminEmail && adminPassword) {
          const seeded = await auth.bootstrapOwner({
            email: adminEmail,
            password: adminPassword,
            companyId: defaultCompanyId,
          });
          void seeded;
          delete process.env.SURE_ACCOUNTING_ADMIN_EMAIL;
          delete process.env.SURE_ACCOUNTING_ADMIN_PASSWORD;
          delete process.env.SURE_ACCOUNTING_ADMIN_PASSWORD_FILE;
          userCount = 1;
        }
      }
    }
    const remoteBootstrapSecret = options.bootstrapSecret ?? readSecretEnv("SURE_ACCOUNTING_BOOTSTRAP_SECRET");
    if (!loopbackBind && userCount === 0 && (!remoteBootstrapSecret || remoteBootstrapSecret.trim().length === 0)) {
      throw new AccountingError(
        "E_AUTH_DENIED",
        "remote first-run bootstrap requires SURE_ACCOUNTING_ADMIN_EMAIL/PASSWORD or SURE_ACCOUNTING_BOOTSTRAP_SECRET",
      );
    }

    const coreModule = await import("@shing.wong/sure-accounting-core");
    const wasmPath = coreModule.defaultCoreWasmPath();
    const bytes = await readFile(wasmPath);
    const core = coreModule.loadCore(new Uint8Array(bytes));
    core.ping();
    const companies = await discoverCompanies(driver, store);
    const log = options.log ?? ((message: string) => console.warn(message));
    const modules: Record<string, boolean> = {
      core: true,
      "multi-company": hasCompanies,
      auth: authActive,
      worm: hasWorm,
      "advanced-gl": hasPrices,
      ai: hasAi,
      subledgers: hasSubledgers,
      mail: Boolean(process.env.SURE_ACCOUNTING_MAIL_ENABLED === "1"),
      gnucash: true,
      quickbooks: true,
      reports: true,
    };
    const wormAppendHook = options.wormAppendHook ?? options.serviceJournal?.wormAppendHook;
    const state: ServerState = {
      driver,
      store,
      auth,
      authActive,
      modules,
      verticalRegistry,
      companies,
      coreInfo: { abiVersion: core.abiVersion, bytes: bytes.length, imports: core.imports.length },
      indexHtml,
      uiIndexPath,
      secureCookies: Boolean(options.secureCookies),
      trustProxy: Boolean(options.trustProxy),
      loopbackBind,
      ...(remoteBootstrapSecret && remoteBootstrapSecret.trim().length > 0
        ? { remoteBootstrapSecret }
        : {}),
      wsClients: new Set(),
      rateLimits: new Map(),
      ...(wormAppendHook ? { wormAppendHook } : {}),
      ...(ssoRuntime ? { sso: ssoRuntime } : {}),
      publicRouteAllowedOrigins: Object.freeze([
        ...new Set([
          ...(options.publicRouteAllowedOrigins ?? []),
          ...(ssoRuntime?.allowedOrigins ?? []),
        ]),
      ]),
      paymentLinkProviders,
      log,
    };
    const helper = await import("@shing.wong/sure-wasm-helper/loopback-host");
    // The upstream loopback host parses `req.url` with WHATWG URL before
    // calling onHttp, which throws on protocol-relative-looking `//` request
    // targets. Prepend a scoped request listener that canonicalises only those
    // raw targets (preserving query strings) so onHttp can apply the same
    // strict shell headers as `/`.
    const mutableHttp = http as unknown as { createServer: (...args: any[]) => any };
    const originalCreateServer = mutableHttp.createServer;
    mutableHttp.createServer = (...args: any[]) => {
      const server = originalCreateServer(...args);
      server.prependListener("request", (req: IncomingMessage) => {
        const raw = req.url ?? "/";
        if (!raw.startsWith("//")) return;
        const normalized = normalizedRequestPath(raw);
        if (!normalized) {
          badPathRequests.add(req);
          req.url = "/__sa_bad_path__";
          return;
        }
        const queryAt = raw.search(/[?#]/);
        req.url = normalized + (queryAt >= 0 ? raw.slice(queryAt) : "");
      });
      return server;
    };
    syncBuiltinESMExports();
    try {
      hostHandle = await helper.createLoopbackHost({
      appName: "sure-accounting",
      uiDir,
      ...(options.host ? { host: options.host } : {}),
      port: options.port ?? 0,
      relayPort: false,
      noOpen: options.noOpen ?? true,
      openBrowser: false,
      log,
      async onHttp(req, res) {
        const hostCheck = validateHostHeader(req, state.loopbackBind);
        if (!hostCheck.ok) {
          res.writeHead(hostCheck.status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
          res.end(JSON.stringify({ ok: false, code: "E_AUTH_DENIED", error: hostCheck.error }));
          return true;
        }
        if (badPathRequests.has(req)) {
          res.writeHead(400, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
          res.end("bad path");
          return true;
        }
        const pathname = normalizedRequestPath(req.url ?? "/");
        if (pathname === null) {
          res.writeHead(400, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
          res.end("bad path");
          return true;
        }
        if (pathname.startsWith("/api")) {
          return handleRequest(state, req, res);
        }
        if (pathname === "/public" || pathname.startsWith("/public/")) {
          const publicManifest = state.verticalRegistry.manifests.find((manifest) => {
            const prefix = manifest.routes.publicPrefix;
            return Boolean(prefix) && (pathname === prefix || pathname.startsWith(`${prefix}/`));
          });
          if (!publicManifest) {
            res.writeHead(404, {
              "content-type": "application/json; charset=utf-8",
              "cache-control": "no-store",
              "x-content-type-options": "nosniff",
              "x-frame-options": "DENY",
              "referrer-policy": "no-referrer",
              "content-security-policy": "default-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
            });
            res.end(JSON.stringify({ ok: false, code: "E_NOT_FOUND", error: "public vertical route not found" }));
            return true;
          }
          const publicOptions: VerticalPublicMiddlewareOptions = {
            driver: state.driver,
            now: () => new Date(),
            log: state.log,
            trustProxy: state.trustProxy,
            allowedOrigins: state.publicRouteAllowedOrigins,
          };
          await handleVerticalPublicRequest({
            manifest: publicManifest,
            method: req.method ?? "GET",
            pathname,
            req,
            res,
            url: new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`),
            options: publicOptions,
          });
          return true;
        }
        if (!sameOrigin(req, state.trustProxy)) {
          res.writeHead(403, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
          res.end(JSON.stringify({ ok: false, code: "E_AUTH_DENIED", error: "cross-origin request refused" }));
          return true;
        }
        if ((req.method === "GET" || req.method === "HEAD") && pathname === "/legal/license") {
          res.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
            "referrer-policy": "no-referrer",
            "x-frame-options": "DENY",
            "content-security-policy": "default-src 'none'; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
          });
          if (req.method === "HEAD") res.end();
          else res.end(renderLicenseHtml(state.verticalRegistry));
          return true;
        }
        if (req.method === "GET" && pathname === "/favicon.ico") {
          res.writeHead(204, { "cache-control": "public, max-age=3600", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
          res.end();
          return true;
        }
        if ((req.method === "GET" || req.method === "HEAD") && (pathname === "/" || pathname.toLowerCase() === "/index.html")) {
          res.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
            "referrer-policy": "no-referrer",
            "x-frame-options": "DENY",
            "cross-origin-opener-policy": "same-origin",
            "cross-origin-embedder-policy": "require-corp",
            "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ws: wss:; base-uri 'none'; frame-ancestors 'none'",
          });
          if (req.method === "HEAD") res.end();
          else res.end(indexHtml);
          return true;
        }
        // Static shell assets are served by the upstream loopback host; merge
        // MIME-sniffing and referrer hardening into its response headers.
        if (req.method === "GET" || req.method === "HEAD") {
          res.setHeader("x-content-type-options", "nosniff");
          res.setHeader("referrer-policy", "no-referrer");
        }
        return false;
      },
      async onWsUpgrade(req) {
        const hostCheck = validateHostHeader(req, state.loopbackBind);
        if (!hostCheck.ok) return { reject: true, status: hostCheck.status, reason: hostCheck.error };
        if (!sameOrigin(req, state.trustProxy)) return { reject: true, status: 403, reason: "cross-origin websocket refused" };
        const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
        if (url.pathname !== "/ws") return { reject: true, status: 404, reason: "not found" };
        if (!state.authActive) {
          return { context: { connectionId: randomBytes(8).toString("hex"), session: null } };
        }
        const session = await authenticate(req, state);
        if (!session) return { reject: true, status: 401, reason: "authentication required" };
        if (session.mfaVerified === false) return { reject: true, status: 401, reason: "MFA required" };
        return { context: { connectionId: randomBytes(8).toString("hex"), session } };
      },
      async onWsMessage(info) {
        const context = info.context as { connectionId: string; session: WebSession | null } | undefined;
        if (!context) return;
        const data = typeof info.data === "object" && info.data !== null ? (info.data as Record<string, unknown>) : null;
        if (data?.type === "hello") {
          const hello = data;
          let companyId = typeof hello.companyId === "string" && hello.companyId ? hello.companyId : undefined;
          let bookId = typeof hello.bookId === "string" && hello.bookId ? hello.bookId : undefined;
          let token: string | undefined;
          let userId: string | undefined;
          if (state.authActive && state.auth) {
            if (!context.session) {
              info.send({ ok: false, code: "E_AUTH_UNAUTHENTICATED", error: "authentication required" });
              return;
            }
            const live = await state.auth.getSession(context.session.token);
            if (!live || live.mfaVerified === false) {
              info.send({ ok: false, code: "E_AUTH_UNAUTHENTICATED", error: "session expired or revoked" });
              return;
            }
            context.session = { ...context.session, identity: live.identity, expiresAt: live.expiresAt };
            token = context.session.token;
            userId = live.identity.id;
            const [companiesList, memberships, account] = await Promise.all([
              discoverCompanies(state.driver, state.store),
              state.auth.membershipsForUser(userId),
              state.auth.getUser(userId),
            ]);
            const isAdmin = Boolean(account?.isSystemAdmin);
            const membershipMap = new Map(memberships.map((entry) => [entry.companyId, entry.roles]));
            const rolesList: Array<{ companyId: string; roles: string[] }> = [];
            for (const company of companiesList) {
              const roles = [...(membershipMap.get(company.id) ?? [])];
              if (isAdmin && !roles.includes("system_admin")) roles.push("system_admin");
              if (roles.length > 0) rolesList.push({ companyId: company.id, roles });
            }
            if (!companyId) companyId = rolesList[0]?.companyId;
            if (!companyId || !rolesList.some((entry) => entry.companyId === companyId)) {
              info.send({ ok: false, code: "E_COMPANY_NOT_FOUND", error: "company not available to this session" });
              return;
            }
            if (!bookId) {
              const book = await state.store.getBook(undefined, companyId);
              bookId = book?.id;
            } else {
              const book = await state.store.getBook(bookId, companyId);
              if (!book) {
                info.send({ ok: false, code: "E_COMPANY_NOT_FOUND", error: "book not available to this session" });
                return;
              }
            }
          } else if (!companyId) {
            companyId = (await discoverCompanies(state.driver, state.store))[0]?.id ?? "default";
            const book = await state.store.getBook(undefined, companyId);
            bookId = book?.id;
          }
          let existing: WsClient | undefined;
          for (const client of state.wsClients) {
            if (client.connectionId === context.connectionId) existing = client;
          }
          if (existing) {
            existing.send = info.send;
            existing.companyId = companyId;
            existing.bookId = bookId;
            existing.token = token;
            existing.userId = userId;
          } else {
            state.wsClients.add({
              connectionId: context.connectionId,
              send: info.send,
              companyId,
              bookId,
              token,
              userId,
            });
          }
          info.send({ ok: true, type: "hello-ack", companyId, bookId });
          return;
        }
        if (data?.type === "ping") {
          if (state.authActive && state.auth && context.session) {
            const live = await state.auth.getSession(context.session.token);
            if (!live || live.mfaVerified === false) {
              info.send({ ok: false, code: "E_AUTH_UNAUTHENTICATED", error: "session expired or revoked" });
              return;
            }
          }
          info.send({ ok: true, type: "pong" });
        }
      },
      onWsClose(info) {
        const context = info.context as { connectionId?: string } | undefined;
        if (!context?.connectionId) return;
        for (const client of state.wsClients) {
          if (client.connectionId === context.connectionId) state.wsClients.delete(client);
        }
      },
      });
    } finally {
      mutableHttp.createServer = originalCreateServer;
      syncBuiltinESMExports();
    }
    const resolvedPort = options.port && options.port > 0 ? options.port : hostHandle.uiPort;
    const urlHost = formatUrlHost(host);
    const uiUrl = `http://${urlHost}:${hostHandle.uiPort}/`;
    const relayUrl = `ws://${urlHost}:${hostHandle.uiPort}/ws`;
    const startedHandle = hostHandle;
    return {
      uiUrl,
      relayUrl,
      host,
      port: resolvedPort,
      ...(state.sso
        ? {
            flushSsoRevocations: async () => {
              const runtime = state.sso!;
              return await deliverSsoRevocationBatch(driver, {
                workerId: `server-flush-${randomBytes(6).toString("hex")}`,
                keyring: runtime.keyring,
                fetch: runtime.fetchImpl,
                timeoutMs: runtime.timeoutMs,
                now: runtime.now,
              });
            },
          }
        : {}),
      async close() {
        await startedHandle.close();
        await driver.close();
      },
    };
  } catch (error) {
    if (hostHandle) await hostHandle.close().catch(() => undefined);
    await driver.close().catch(() => undefined);
    throw error;
  }
}
export { defaultUiDir, isLoopbackHost };
