// SPDX-License-Identifier: MIT
// Generic standalone vertical host SDK: Ed25519 delegated SSO handoff,
// strict/standard live authorization modes, SQL public-route middleware and
// capability-scoped ports. Contains zero vertical-specific business logic.

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { StoreDriver } from "@shing.wong/sure-store";
import {
  assertHostCompatibility,
  validateVerticalManifest,
  type SureVerticalManifest,
} from "@shing.wong/sure-accounting-model/plugin";
import { AccountingError } from "./errors.js";
import { readSecretEnv } from "./secret-env.js";
import { openDriver, type OpenDriverOptions } from "./driver.js";
import { applySchema } from "./schema.js";
import { applyVerticalMigrations } from "./vertical-migrations.js";
import { assertTransactionScoped, runInExecutionContext, type ExecutionContext } from "./tx-context.js";
import { appendAuditEventInTransaction } from "./audit-chain.js";
import {
  claimOutboxBatch,
  enqueueOutboxJournal,
  HttpAccountingAdapter,
  processOutboxEntry,
  type OutboxAdapter,
} from "./vertical-outbox.js";
import {
  SsoKeyRing,
  consumeSsoJti,
  type SsoAssertionClaims,
  type SsoKeyEntry,
} from "./vertical-sso.js";
import {
  handleVerticalPublicRequest,
  type VerticalPublicMiddlewareOptions,
} from "./vertical-public.js";
import { HOST_LICENSE, HOST_PACKAGE_VERSION, HOST_SOURCE_URL } from "./vertical-kernel.js";

const STANDALONE_SESSION_COOKIE = "sure_vertical_session";
const STANDALONE_CSRF_COOKIE = "sure_vertical_csrf";
const MAX_STANDALONE_BODY_BYTES = 2 * 1024 * 1024;

export interface StandaloneSsoOptions {
  readonly keyring?:
    | SsoKeyRing
    | readonly SsoKeyEntry[]
    | { readonly keys: readonly SsoKeyEntry[]; readonly clockSkewSeconds?: number; readonly now?: () => number | Date | string };
  readonly keys?: readonly SsoKeyEntry[];
  readonly issuer?: string;
  readonly audience?: string;
  readonly ssoCheckUrl?: string;
  readonly ssoRedeemUrl?: string;
  readonly checkUrl?: string;
  readonly redeemUrl?: string;
  readonly serviceToken?: string;
  readonly fallbackCheckIntervalMs?: number;
  readonly mfaMaxAgeSeconds?: number;
  readonly clockSkewSeconds?: number;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
  readonly now?: () => number | Date | string;
  readonly expectedCompanyId?: string;
  readonly allowedOrigins?: readonly string[];
}

export interface StandaloneAccountingAdapterOptions {
  readonly baseUrl: string;
  readonly serviceToken?: string;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
}

export interface StandaloneVerticalHostOptions extends OpenDriverOptions {
  readonly manifest: unknown;
  readonly driver?: StoreDriver;
  readonly host?: string;
  readonly port?: number;
  readonly noOpen?: boolean;
  readonly sso?: StandaloneSsoOptions;
  readonly keyring?:
    | SsoKeyRing
    | readonly SsoKeyEntry[]
    | { readonly keys: readonly SsoKeyEntry[]; readonly clockSkewSeconds?: number; readonly now?: () => number | Date | string };
  readonly keys?: readonly SsoKeyEntry[];
  readonly ssoKeyring?:
    | SsoKeyRing
    | readonly SsoKeyEntry[]
    | { readonly keys: readonly SsoKeyEntry[]; readonly clockSkewSeconds?: number; readonly now?: () => number | Date | string };
  readonly ssoKeyRing?:
    | SsoKeyRing
    | readonly SsoKeyEntry[]
    | { readonly keys: readonly SsoKeyEntry[]; readonly clockSkewSeconds?: number; readonly now?: () => number | Date | string };
  readonly ssoCheckUrl?: string;
  readonly ssoRedeemUrl?: string;
  readonly serviceToken?: string;
  readonly issuer?: string;
  readonly audience?: string;
  readonly fallbackCheckIntervalMs?: number;
  readonly mfaMaxAgeSeconds?: number;
  readonly clockSkewSeconds?: number;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
  readonly expectedCompanyId?: string;
  readonly now?: () => number | Date | string;
  readonly bookId?: string;
  readonly accounting?: StandaloneAccountingAdapterOptions;
  readonly accountingUrl?: string;
  readonly accountingAdapter?: OutboxAdapter;
  readonly outboxAdapter?: OutboxAdapter;
  readonly adapter?: OutboxAdapter;
  readonly publicRouteAllowedOrigins?: readonly string[];
  readonly allowedOrigins?: readonly string[];
  readonly log?: (message: string) => void;
  readonly trustProxy?: boolean;
}

export interface StandaloneVerticalHostHandle {
  readonly url: string;
  readonly host: string;
  readonly port: number;
  readonly manifest: SureVerticalManifest;
  readonly driver: StoreDriver;
  readonly accountingAdapter: OutboxAdapter | null;
  readonly fallbackCheckIntervalMs: number;
  readonly mfaMaxAgeSeconds: number;
  flushOutbox(): Promise<readonly Record<string, unknown>[]>;
  close(): Promise<void>;
}

interface ResolvedStandaloneSsoConfig {
  readonly keyring: SsoKeyRing;
  readonly issuer: string;
  readonly audience: string;
  readonly ssoCheckUrl?: string;
  readonly ssoRedeemUrl?: string;
  readonly serviceToken?: string;
  readonly fallbackCheckIntervalMs: number;
  readonly mfaMaxAgeSeconds: number;
  readonly clockSkewSeconds: number;
  readonly timeoutMs: number;
  readonly fetchImpl: typeof fetch;
  readonly now: () => Date;
  readonly expectedCompanyId?: string;
  readonly allowedOrigins: readonly string[];
}

interface StandaloneSessionRecord {
  tokenHash: string;
  csrfToken: string;
  userId: string;
  companyId: string;
  verticalId: string;
  roles: string[];
  scopes: Record<string, string[]>;
  roleScopes: Record<string, Record<string, string[]>>;
  portalOnly: boolean;
  mfaVerified: boolean;
  mfaVerifiedAt: number | null;
  issuedAt: number;
  lastCheckedAt: number;
  revoked: boolean;
}

function normalizeEpochMs(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return Number.NaN;
    return Math.abs(value) < 1e11 ? value * 1000 : value;
  }
  if (typeof value === "string") return Date.parse(value);
  if (typeof value === "function") return normalizeEpochMs((value as () => unknown)());
  return Date.now();
}

function createNowFn(raw: (() => number | Date | string) | undefined): () => Date {
  const source = raw ?? (() => Date.now());
  return () => {
    const ms = normalizeEpochMs(source());
    if (!Number.isFinite(ms)) throw new AccountingError("E_CLI_ARGS", "invalid standalone host clock value");
    return new Date(ms);
  };
}

function isSsoKeyRing(value: unknown): value is SsoKeyRing {
  return value instanceof SsoKeyRing;
}

function buildSsoKeyRing(
  raw:
    | SsoKeyRing
    | readonly SsoKeyEntry[]
    | { readonly keys: readonly SsoKeyEntry[]; readonly clockSkewSeconds?: number; readonly now?: () => number | Date | string }
    | undefined,
  keys: readonly SsoKeyEntry[] | undefined,
  options: { readonly clockSkewSeconds?: number; readonly now?: () => number | Date | string },
): SsoKeyRing | undefined {
  if (isSsoKeyRing(raw)) return raw;
  if (Array.isArray(raw)) return new SsoKeyRing(raw as readonly SsoKeyEntry[], options);
  if (raw && typeof raw === "object" && Array.isArray((raw as { keys?: unknown }).keys)) {
    return new SsoKeyRing(raw as { keys: readonly SsoKeyEntry[]; clockSkewSeconds?: number; now?: () => number | Date | string });
  }
  if (Array.isArray(keys)) return new SsoKeyRing(keys, options);
  return undefined;
}

function resolveStandaloneSsoConfig(options: StandaloneVerticalHostOptions, manifest: SureVerticalManifest): ResolvedStandaloneSsoConfig {
  const cfg = options.sso ?? {};
  const now = createNowFn(cfg.now ?? options.now);
  const clockSkewSeconds = Math.max(0, Number(cfg.clockSkewSeconds ?? options.clockSkewSeconds ?? 30));
  const keyring = buildSsoKeyRing(
    cfg.keyring ?? options.keyring ?? options.ssoKeyring ?? options.ssoKeyRing,
    cfg.keys ?? options.keys,
    {
      ...(clockSkewSeconds !== undefined ? { clockSkewSeconds } : {}),
      now: cfg.now ?? options.now ?? (() => Date.now()),
    },
  );
  if (!keyring) {
    throw new AccountingError("E_CLI_ARGS", "standalone host requires an Ed25519 SsoKeyRing");
  }
  const issuer = String(cfg.issuer ?? options.issuer ?? "sure-accounting").trim();
  const audience = String(cfg.audience ?? options.audience ?? manifest.id).trim();
  if (!issuer || issuer.length > 512) throw new AccountingError("E_CLI_ARGS", "invalid standalone SSO issuer");
  if (!audience || audience.length > 512) throw new AccountingError("E_CLI_ARGS", "invalid standalone SSO audience");
  const requestedFallback = Number(cfg.fallbackCheckIntervalMs ?? options.fallbackCheckIntervalMs ?? 30_000);
  const fallbackCheckIntervalMs = Math.min(
    60_000,
    Math.max(1, Number.isFinite(requestedFallback) ? Math.trunc(requestedFallback) : 30_000),
  );
  const mfaMaxAgeSeconds = Math.max(1, Math.trunc(Number(cfg.mfaMaxAgeSeconds ?? options.mfaMaxAgeSeconds ?? 900)));
  const timeoutMs = Math.max(1, Math.trunc(Number(cfg.timeoutMs ?? options.timeoutMs ?? 5000)));
  const ssoCheckUrl = cfg.ssoCheckUrl ?? cfg.checkUrl ?? options.ssoCheckUrl;
  const ssoRedeemUrl = cfg.ssoRedeemUrl ?? cfg.redeemUrl ?? options.ssoRedeemUrl;
  const serviceToken = cfg.serviceToken ?? options.serviceToken;
  const expectedCompanyId = cfg.expectedCompanyId ?? options.expectedCompanyId;
  const allowedOrigins = Object.freeze([
    ...new Set([
      ...(options.allowedOrigins ?? []),
      ...(options.publicRouteAllowedOrigins ?? []),
      ...(cfg.allowedOrigins ?? []),
    ]),
  ]);
  return {
    keyring,
    issuer,
    audience,
    ...(ssoCheckUrl ? { ssoCheckUrl } : {}),
    ...(ssoRedeemUrl ? { ssoRedeemUrl } : {}),
    ...(serviceToken ? { serviceToken } : {}),
    fallbackCheckIntervalMs,
    mfaMaxAgeSeconds,
    clockSkewSeconds,
    timeoutMs,
    fetchImpl: cfg.fetch ?? options.fetch ?? globalThis.fetch.bind(globalThis),
    now,
    ...(expectedCompanyId ? { expectedCompanyId } : {}),
    allowedOrigins,
  };
}

function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function standaloneHasCopyleft(manifest: SureVerticalManifest): boolean {
  const upper = manifest.license.toUpperCase();
  return upper.includes("AGPL") || upper.includes("GPL-3");
}

function standaloneLicensePayload(manifest: SureVerticalManifest): Record<string, unknown> {
  const hasCopyleft = standaloneHasCopyleft(manifest);
  return {
    schema: "sure-standalone-license/1",
    distributionMode: hasCopyleft ? "agpl-vertical" : "vertical",
    hasCopyleft,
    vertical: {
      id: manifest.id,
      displayName: manifest.displayName,
      packageName: manifest.packageName,
      version: manifest.version,
      ...(manifest.commitSha ? { commitSha: manifest.commitSha } : {}),
      license: manifest.license,
      sourceUrl: manifest.sourceUrl,
    },
    host: {
      name: "sure-accounting-standalone-host-sdk",
      packageName: "@shing.wong/sure-accounting-host-node",
      version: HOST_PACKAGE_VERSION,
      license: HOST_LICENSE,
      sourceUrl: HOST_SOURCE_URL,
    },
    notices: [
      `Host SDK: sure-accounting host-node ${HOST_PACKAGE_VERSION} (${HOST_LICENSE}, ${HOST_SOURCE_URL})`,
      `Vertical: ${manifest.packageName}@${manifest.version} (${manifest.license}, ${manifest.sourceUrl})`,
    ],
    agplSection13: hasCopyleft
      ? {
          correspondingSourceUrl: manifest.sourceUrl,
          notice:
            "This standalone distribution combines the MIT host SDK with an AGPL/GPL-3 vertical component; the vertical Corresponding Source is available at the listed source URL.",
        }
      : null,
  };
}

function renderStandaloneLicenseHtml(manifest: SureVerticalManifest): string {
  const payload = standaloneLicensePayload(manifest);
  const vertical = payload.vertical as Record<string, unknown>;
  const host = payload.host as Record<string, unknown>;
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    `<title>${escapeHtml(manifest.displayName)} License &amp; Source</title>`,
    "</head>",
    "<body>",
    "<main>",
    `<h1>${escapeHtml(manifest.displayName)} License &amp; Corresponding Source</h1>`,
    `<h2>Host SDK</h2><p>${escapeHtml(host.packageName)} ${escapeHtml(host.version)} — ${escapeHtml(host.license)} — <a href="${escapeHtml(host.sourceUrl)}">${escapeHtml(host.sourceUrl)}</a></p>`,
    `<h2>Vertical</h2><p>${escapeHtml(vertical.packageName)} ${escapeHtml(vertical.version)} — ${escapeHtml(vertical.license)} — <a href="${escapeHtml(vertical.sourceUrl)}">Corresponding Source</a></p>`,
    payload.agplSection13
      ? `<p>${escapeHtml((payload.agplSection13 as Record<string, unknown>).notice)}</p>`
      : "<p>No copyleft vertical license is declared.</p>",
    `<p><a href="/">Back to ${escapeHtml(manifest.displayName)}</a></p>`,
    "</main>",
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

function renderStandaloneShell(manifest: SureVerticalManifest): string {
  const footer = standaloneHasCopyleft(manifest)
    ? '<footer class="sa-license-footer"><a href="/legal/license">License &amp; Source</a></footer>'
    : "";
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    `<title>${escapeHtml(manifest.displayName)}</title>`,
    "</head>",
    "<body>",
    `<main><h1>${escapeHtml(manifest.displayName)}</h1><p>Standalone vertical host.</p>${footer}</main>`,
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

function sendStandaloneJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  if (res.headersSent) return;
  const payload = JSON.stringify(body, (_key, value) => (typeof value === "bigint" ? value.toString() : value));
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    ...extraHeaders,
  });
  res.end(payload);
}

function sendStandaloneError(res: ServerResponse, error: unknown, log?: (message: string) => void): void {
  if (res.headersSent) {
    if (!res.writableEnded) res.end();
    return;
  }
  if (error instanceof AccountingError) {
    const status =
      error.httpStatus >= 400
        ? error.httpStatus
        : error.code === "E_CLI_ARGS" || error.code === "E_CLI_AGENT"
          ? 400
          : 500;
    sendStandaloneJson(res, status, {
      ok: false,
      code: error.code,
      error: error.message,
      ...(error.details !== undefined ? { details: error.details } : {}),
    });
    return;
  }
  log?.(`standalone internal error: ${error instanceof Error ? error.message : String(error)}`);
  sendStandaloneJson(res, 500, { ok: false, code: "E_CLI_FAILED", error: "internal standalone host error" });
}

function parseCookies(req: IncomingMessage): Record<string, string> {
  const header = req.headers.cookie;
  if (!header) return {};
  const out: Record<string, string> = {};
  for (const part of header.split(";")) {
    const at = part.indexOf("=");
    if (at <= 0) continue;
    const key = part.slice(0, at).trim();
    const raw = part.slice(at + 1).trim();
    try {
      out[key] = decodeURIComponent(raw);
    } catch {
      out[key] = raw;
    }
  }
  return out;
}

function cookieString(
  name: string,
  value: string,
  options: { readonly maxAge?: number; readonly httpOnly?: boolean; readonly sameSite?: string } = {},
): string {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    "Path=/",
    `SameSite=${options.sameSite ?? "Lax"}`,
  ];
  if (options.maxAge !== undefined) parts.push(`Max-Age=${Math.max(0, Math.floor(options.maxAge))}`);
  if (options.httpOnly) parts.push("HttpOnly");
  return parts.join("; ");
}

function sameOrigin(req: IncomingMessage, trustProxy = false): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  const host = req.headers.host;
  if (!host) return false;
  const rawProto = req.headers["x-forwarded-proto"];
  const forwarded = Array.isArray(rawProto) ? rawProto[0] : rawProto;
  const proto = trustProxy && forwarded?.split(",")[0]?.trim() === "https" ? "https" : "http";
  return origin === `${proto}://${host}`;
}

function safeEqualText(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function readRawBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const cleanup = () => {
      req.removeListener("data", onData);
      req.removeListener("end", onEnd);
      req.removeListener("error", onError);
      req.removeListener("aborted", onAborted);
    };
    const finish = (error: unknown, value?: Buffer) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(value ?? Buffer.alloc(0));
    };
    const onData = (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > limit) {
        req.pause();
        req.resume();
        finish(new AccountingError("E_CLI_ARGS", `request body exceeds ${limit} bytes`));
        return;
      }
      chunks.push(buffer);
    };
    const onEnd = () => finish(undefined, chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks));
    const onError = (error: Error) => finish(error);
    const onAborted = () => finish(new AccountingError("E_CLI_ARGS", "request aborted"));
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
  });
}

async function readJsonObject(req: IncomingMessage, limit = MAX_STANDALONE_BODY_BYTES): Promise<Record<string, unknown>> {
  const raw = await readRawBody(req, limit);
  if (raw.length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new AccountingError("E_CLI_ARGS", "request body must be valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AccountingError("E_CLI_ARGS", "request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

async function readExchangeBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readRawBody(req, 64 * 1024);
  const rawContentType = req.headers["content-type"];
  const contentType = Array.isArray(rawContentType) ? String(rawContentType[0] ?? "") : String(rawContentType ?? "");
  const base = contentType.split(";")[0]!.trim().toLowerCase();
  if (base !== "application/json" && base !== "application/x-www-form-urlencoded") {
    throw new AccountingError(
      "E_CLI_ARGS",
      "SSO exchange requires application/json or application/x-www-form-urlencoded body",
    );
  }
  if (base === "application/x-www-form-urlencoded") {
    return Object.fromEntries(new URLSearchParams(raw.toString("utf8")).entries());
  }
  if (raw.length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new AccountingError("E_CLI_ARGS", "SSO exchange body must be valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AccountingError("E_CLI_ARGS", "SSO exchange body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("request timed out"));
    }, timeoutMs);
  });
  try {
    return await Promise.race([fetchImpl(url, { ...init, signal: controller.signal }), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function postJsonToHost(
  cfg: ResolvedStandaloneSsoConfig,
  url: string | undefined,
  payload: Record<string, unknown>,
  label: string,
): Promise<Record<string, unknown>> {
  if (!url) {
    throw new AccountingError("E_AUTH_UNAVAILABLE", `${label} URL is not configured`);
  }
  if (!cfg.serviceToken) {
    throw new AccountingError("E_AUTH_UNAVAILABLE", `${label} requires a service principal token`);
  }
  let response: Response;
  try {
    response = await fetchWithTimeout(
      cfg.fetchImpl,
      url,
      {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          authorization: `Bearer ${cfg.serviceToken}`,
        },
        body: JSON.stringify(payload),
      },
      cfg.timeoutMs,
    );
  } catch (error) {
    throw new AccountingError("E_AUTH_UNAVAILABLE", `sure-accounting ${label} unavailable`, undefined, {
      cause: error,
    });
  }
  if (response.status >= 500) {
    throw new AccountingError("E_AUTH_UNAVAILABLE", `sure-accounting ${label} failed (HTTP ${response.status})`);
  }
  let parsed: Record<string, unknown> = {};
  try {
    const json = await response.json();
    if (json && typeof json === "object" && !Array.isArray(json)) parsed = json as Record<string, unknown>;
  } catch {
    parsed = {};
  }
  if (!response.ok) {
    const code = typeof parsed.code === "string" ? parsed.code : "E_AUTH_DENIED";
    const message = typeof parsed.error === "string" ? parsed.error : `sure-accounting ${label} failed (HTTP ${response.status})`;
    if (code === "E_AUTH_UNAVAILABLE") throw new AccountingError("E_AUTH_UNAVAILABLE", message);
    if (code === "E_MFA_REQUIRED") throw new AccountingError("E_MFA_REQUIRED", message);
    if (response.status === 401 || response.status === 403) throw new AccountingError("E_AUTH_DENIED", message);
    if (response.status === 400 || response.status === 422 || response.status === 404) {
      throw new AccountingError("E_CLI_ARGS", message);
    }
    throw new AccountingError("E_AUTH_UNAVAILABLE", message);
  }
  return parsed.data && typeof parsed.data === "object" && !Array.isArray(parsed.data)
    ? (parsed.data as Record<string, unknown>)
    : parsed;
}

function normalizeScopes(value: unknown): Record<string, string[]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string[]> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!Array.isArray(raw)) continue;
    const values = raw.filter((entry): entry is string => typeof entry === "string");
    if (values.length > 0) out[key] = [...new Set(values)];
  }
  return out;
}

function normalizeRoles(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "").map((entry) => entry.trim()))];
}

function normalizeRoleScopes(value: unknown): Record<string, Record<string, string[]>> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, Record<string, string[]>> = {};
  for (const [roleId, rawScopes] of Object.entries(value as Record<string, unknown>)) {
    if (!roleId || !rawScopes || typeof rawScopes !== "object" || Array.isArray(rawScopes)) continue;
    const scopes = normalizeScopes(rawScopes);
    if (Object.keys(scopes).length > 0) out[roleId] = scopes;
    else out[roleId] = {};
  }
  return out;
}

function normalizeRequestedScope(resourceScope: Record<string, unknown>): Map<string, string[]> {
  const out = new Map<string, string[]>();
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
    if (values.length > 0) out.set(key, [...new Set(values)]);
  }
  return out;
}

function authorizeManifestLocal(
  manifest: SureVerticalManifest,
  session: StandaloneSessionRecord,
  action: string,
  resourceScope: Record<string, unknown>,
  mfaFresh: boolean,
): void {
  if (!action || action.trim() === "") {
    throw new AccountingError("E_AUTH_DENIED", "vertical route action metadata is required");
  }
  const roles = new Set(session.roles);
  const requestedByKey = normalizeRequestedScope(resourceScope);
  const requiredScopeKeys = manifest.rbac.userScopeFields
    ?.filter((field) => field.required === true)
    .map((field) => field.key) ?? [];
  for (const role of manifest.rbac.roles) {
    if (!roles.has(role.id) || !role.actions.includes(action)) continue;
    const sodConflict = (role.sodPairs ?? []).some(([left, right]) => {
      const peer = left === role.id ? right : right === role.id ? left : null;
      return peer !== null && roles.has(peer);
    });
    if (sodConflict) continue;
    if ((role.mfaStepUpActions ?? []).includes(action) && !mfaFresh) {
      throw new AccountingError(
        "E_MFA_REQUIRED",
        `action "${action}" requires fresh MFA step-up for role "${role.id}"`,
      );
    }
    if (!role.unscopedInternal) {
      const roleScopeMap = session.roleScopes[role.id] ?? {};
      let ok = true;
      for (const requiredKey of requiredScopeKeys) {
        const requested = requestedByKey.get(requiredKey);
        const allowed = roleScopeMap[requiredKey];
        if (!requested || requested.length === 0 || !allowed || requested.some((value) => !allowed.includes(value))) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      for (const [key, values] of requestedByKey) {
        const allowed = roleScopeMap[key];
        if (!allowed || values.some((value) => !allowed.includes(value))) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
    }
    return;
  }
  throw new AccountingError("E_AUTH_DENIED", `vertical action "${action}" is not authorized`);
}

function parseVaultKey(raw: string, label: string): Buffer {
  const trimmed = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return Buffer.from(trimmed, "hex");
  try {
    const decoded = Buffer.from(trimmed, "base64");
    if (decoded.length === 32) return decoded;
  } catch {
    // fall through
  }
  if (Buffer.byteLength(trimmed, "utf8") === 32) return Buffer.from(trimmed, "utf8");
  throw new AccountingError("E_CLI_ARGS", `${label} must be a 32-byte key (64 hex, base64 or 32 chars)`);
}

function standaloneVaultKeys(): Map<string, Buffer> {
  const rawPrimary = readSecretEnv("SURE_ACCOUNTING_VAULT_KEY") ?? readSecretEnv("SURE_ACCOUNTING_MFA_KEY");
  if (!rawPrimary || rawPrimary.trim().length === 0) {
    throw new AccountingError(
      "E_CLI_ARGS",
      "vault.seal requires SURE_ACCOUNTING_VAULT_KEY (or SURE_ACCOUNTING_MFA_KEY) configured",
    );
  }
  const keys = new Map<string, Buffer>();
  const add = (raw: string, label: string) => {
    const key = parseVaultKey(raw, label);
    keys.set(createHash("sha256").update(key).digest("hex").slice(0, 16), key);
  };
  add(rawPrimary, "SURE_ACCOUNTING_VAULT_KEY");
  const old = readSecretEnv("SURE_ACCOUNTING_VAULT_OLD_KEYS") ?? "";
  for (const [index, part] of old.split(",").map((item) => item.trim()).filter(Boolean).entries()) {
    add(part, `SURE_ACCOUNTING_VAULT_OLD_KEYS[${index}]`);
  }
  return keys;
}

function standaloneVaultEncrypt(value: string | Uint8Array): string {
  const keys = standaloneVaultKeys();
  const [keyId, key] = [...keys.entries()][0]!;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(keyId, "utf8"));
  const plaintext = typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v2:${keyId}:${iv.toString("base64")}:${tag.toString("base64")}:${ciphertext.toString("base64")}`;
}

function standaloneVaultDecrypt(envelope: string, options: { asBytes?: boolean } = {}): string | Uint8Array {
  if (typeof envelope !== "string") throw new AccountingError("E_CLI_ARGS", "vault envelope must be a string");
  const parts = envelope.split(":");
  if (parts.length !== 5 || parts[0] !== "v2") {
    throw new AccountingError("E_CLI_ARGS", "vault envelope must use v2:<keyId>:<iv>:<tag>:<ciphertext>");
  }
  const [, keyId, ivText, tagText, cipherText] = parts as [string, string, string, string, string];
  const key = standaloneVaultKeys().get(keyId);
  if (!key) throw new AccountingError("E_CLI_ARGS", "vault key id is not configured");
  try {
    const iv = Buffer.from(ivText, "base64");
    const tag = Buffer.from(tagText, "base64");
    const ciphertext = Buffer.from(cipherText, "base64");
    if (iv.length !== 12 || tag.length !== 16) throw new Error("invalid v2 envelope lengths");
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(Buffer.from(keyId, "utf8"));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return options.asBytes ? new Uint8Array(plaintext) : plaintext.toString("utf8");
  } catch (error) {
    throw new AccountingError("E_CLI_ARGS", "vault envelope authentication failed", undefined, { cause: error });
  }
}

function resolveStandaloneRoute(
  table: unknown,
  method: string,
  subPath: string,
): { readonly handler: (req: Record<string, unknown>, ports: Record<string, unknown>) => unknown; readonly metadata: Record<string, unknown> } | null {
  const normalize = (value: string) => {
    const trimmed = String(value ?? "").trim();
    if (!trimmed.startsWith("/")) return `/${trimmed}`;
    return trimmed.length > 1 && trimmed.endsWith("/") ? trimmed.slice(0, -1) : trimmed;
  };
  const extract = (value: unknown): { handler: (req: Record<string, unknown>, ports: Record<string, unknown>) => unknown; metadata: Record<string, unknown> } | null => {
    if (typeof value === "function") {
      const fn = value as ((req: Record<string, unknown>, ports: Record<string, unknown>) => unknown) & Record<string, unknown>;
      return { handler: fn, metadata: { ...fn } };
    }
    if (value && typeof value === "object") {
      const record = value as Record<string, unknown>;
      const handler = record.handler ?? record.run;
      if (typeof handler === "function") {
        const fn = handler as ((req: Record<string, unknown>, ports: Record<string, unknown>) => unknown) & Record<string, unknown>;
        return { handler: fn, metadata: { ...fn, ...record } };
      }
    }
    return null;
  };
  const normalizedSub = normalize(subPath);
  if (typeof table === "function") {
    const fn = table as (method: string, subPath: string, req: Record<string, unknown>, ports: Record<string, unknown>) => unknown;
    return { handler: (req, ports) => fn(method, normalizedSub, req, ports), metadata: {} };
  }
  if (Array.isArray(table)) {
    for (const entry of table) {
      if (!entry || typeof entry !== "object") continue;
      const record = entry as Record<string, unknown>;
      if (String(record.method ?? "").toUpperCase() !== method) continue;
      if (normalize(String(record.path ?? record.subPath ?? "")) !== normalizedSub) continue;
      const extracted = extract(record);
      if (extracted) return extracted;
    }
    return null;
  }
  if (table && typeof table === "object") {
    const record = table as Record<string, unknown>;
    for (const key of [`${method} ${normalizedSub}`, `${method} ${subPath}`]) {
      if (key in record) {
        const found = extract(record[key]);
        if (found) return found;
      }
    }
    const methodMap = record[method] ?? record[method.toLowerCase()];
    if (methodMap && typeof methodMap === "object" && !Array.isArray(methodMap)) {
      const nested = methodMap as Record<string, unknown>;
      for (const key of [normalizedSub, subPath, normalizedSub.slice(1)]) {
        if (key in nested) {
          const found = extract(nested[key]);
          if (found) return found;
        }
      }
    }
    if (typeof record.handle === "function") {
      const fn = record.handle as (method: string, subPath: string, req: Record<string, unknown>, ports: Record<string, unknown>) => unknown;
      return { handler: (req, ports) => fn(method, normalizedSub, req, ports), metadata: {} };
    }
  }
  return null;
}

export async function startStandaloneVerticalHost(
  options: StandaloneVerticalHostOptions,
): Promise<StandaloneVerticalHostHandle> {
  // Validate manifest before opening a driver or binding any port.
  const manifest = assertHostCompatibility(validateVerticalManifest(options.manifest));
  const sso = resolveStandaloneSsoConfig(options, manifest);
  const log = options.log ?? (() => undefined);
  const trustProxy = options.trustProxy === true;

  let driver: StoreDriver;
  let ownsDriver = false;
  if (options.driver) {
    driver = options.driver;
  } else {
    driver = await openDriver(options);
    ownsDriver = true;
  }
  let server: http.Server | undefined;
  try {
    await applySchema(driver, { modules: ["auth"] });
    await applyVerticalMigrations(driver, [manifest], {
      appVersion: HOST_PACKAGE_VERSION,
      now: () => sso.now(),
    });

    const sessions = new Map<string, StandaloneSessionRecord>();
    const tokenHash = (token: string) => createHash("sha256").update(token, "utf8").digest("hex");
    const getSession = (req: IncomingMessage): { readonly session: StandaloneSessionRecord; readonly token: string } | null => {
      const token = parseCookies(req)[STANDALONE_SESSION_COOKIE];
      if (!token) return null;
      const session = sessions.get(tokenHash(token));
      if (!session || session.revoked) return null;
      return { session, token };
    };

    let adapter: OutboxAdapter | null =
      options.accountingAdapter ?? options.outboxAdapter ?? options.adapter ?? null;
    if (!adapter && (options.accounting || options.accountingUrl)) {
      const accounting = options.accounting;
      const baseUrl = accounting?.baseUrl ?? options.accountingUrl ?? "";
      const serviceToken = accounting?.serviceToken ?? sso.serviceToken ?? options.serviceToken ?? "";
      if (baseUrl && serviceToken) {
        adapter = new HttpAccountingAdapter({
          baseUrl,
          serviceToken,
          ...(accounting?.timeoutMs !== undefined ? { timeoutMs: accounting.timeoutMs } : {}),
          ...(accounting?.fetch ? { fetch: accounting.fetch } : {}),
        });
      }
    }

    const flushOutbox = async (): Promise<readonly Record<string, unknown>[]> => {
      if (!adapter) return [];
      const workerId = `standalone-outbox-${randomBytes(6).toString("hex")}`;
      const claimed = await claimOutboxBatch(driver, {
        workerId,
        leaseMs: 10_000,
        limit: 50,
        now: () => sso.now(),
      });
      const results: Record<string, unknown>[] = [];
      for (const entry of claimed) {
        try {
          const processed = await processOutboxEntry(driver, entry, adapter, {
            workerId,
            now: () => sso.now(),
          });
          results.push(processed as unknown as Record<string, unknown>);
        } catch (error) {
          results.push({
            id: entry.id,
            status: "lease_lost_or_error",
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      return results;
    };

    const publicOptions: VerticalPublicMiddlewareOptions = {
      driver,
      now: () => sso.now(),
      log,
      trustProxy,
      allowedOrigins: sso.allowedOrigins,
    };

    const buildPorts = (
      sessionGetter: () => StandaloneSessionRecord,
      nowSecGetter: () => number,
    ): Record<string, unknown> => {
      const declared = new Set<string>([
        ...manifest.compatibility.requiredCapabilities,
        ...(manifest.compatibility.optionalCapabilities ?? []),
      ]);
      const authorize = async (
        reqArg: {
          readonly action?: unknown;
          readonly resourceScope?: unknown;
          readonly session?: unknown;
          readonly mfaState?: { readonly verified?: boolean; readonly verifiedAt?: number | null };
        } | null | undefined,
        input: { readonly action?: unknown; readonly resourceScope?: unknown } = {},
      ): Promise<void> => {
        const action = String(input?.action ?? reqArg?.action ?? "");
        const scope =
          input?.resourceScope && typeof input.resourceScope === "object" && !Array.isArray(input.resourceScope)
            ? (input.resourceScope as Record<string, unknown>)
            : reqArg?.resourceScope && typeof reqArg.resourceScope === "object" && !Array.isArray(reqArg.resourceScope)
              ? (reqArg.resourceScope as Record<string, unknown>)
              : {};
        const session = sessionGetter();
        const nowSec = nowSecGetter();
        const age = session.mfaVerifiedAt === null ? Number.NaN : nowSec - session.mfaVerifiedAt;
        const mfaFresh =
          session.mfaVerified === true &&
          Number.isFinite(age) &&
          age >= -sso.clockSkewSeconds &&
          age <= sso.mfaMaxAgeSeconds;
        authorizeManifestLocal(manifest, session, action, scope, mfaFresh);
      };

      const enqueueOutboxJournalBinding = async (ctx: ExecutionContext, input: Record<string, unknown>) => {
        assertTransactionScoped(ctx.tx);
        return enqueueOutboxJournal(ctx, {
          ...input,
          verticalId: input.verticalId ?? manifest.id,
          companyId: input.companyId ?? ctx.companyId,
          bookId: input.bookId ?? ctx.bookId,
        });
      };
      const enqueueOutboxJournalPort = Object.freeze(
        Object.assign(enqueueOutboxJournalBinding, { enqueue: enqueueOutboxJournalBinding }),
      );
      const bindings: Record<string, unknown> = {
        authorize,
        enqueueOutboxJournal: enqueueOutboxJournalPort,
      };
      if (declared.has("audit.append")) {
        bindings.auditAppend = Object.freeze({
          async append(
            ctx: ExecutionContext,
            input: {
              eventType: string;
              objType?: string | null;
              objId?: string | null;
              summary?: Record<string, unknown>;
            },
          ) {
            assertTransactionScoped(ctx.tx);
            if (typeof input?.eventType !== "string" || input.eventType.trim() === "") {
              throw new AccountingError("E_CLI_ARGS", "eventType is required");
            }
            return appendAuditEventInTransaction(ctx.tx, {
              companyId: ctx.companyId,
              actorUserId: ctx.actorId ?? null,
              actorRole: "vertical_port",
              eventType: input.eventType.trim(),
              objType: input.objType ?? null,
              objId: input.objId ?? null,
              summary: input.summary ?? {},
              occurredAt: new Date(ctx.now).toISOString(),
            });
          },
          async appendAuditEvent(ctx: ExecutionContext, input: Parameters<typeof appendAuditEventInTransaction>[1]) {
            assertTransactionScoped(ctx.tx);
            return appendAuditEventInTransaction(ctx.tx, {
              ...input,
              companyId: ctx.companyId,
              occurredAt: input.occurredAt ?? new Date(ctx.now).toISOString(),
            });
          },
        });
      }
      if (declared.has("documents.render")) {
        bindings.documentsRender = Object.freeze({
          async renderDocument(input: unknown) {
            const mod = await import("@shing.wong/sure-document");
            return mod.renderDocument(input as never);
          },
          async render(input: unknown) {
            const mod = await import("@shing.wong/sure-document");
            return mod.renderDocument(input as never);
          },
        });
      }
      if (declared.has("vault.seal")) {
        bindings.vaultSeal = Object.freeze({
          encrypt: standaloneVaultEncrypt,
          decrypt: standaloneVaultDecrypt,
          seal: standaloneVaultEncrypt,
          unseal: (envelope: string) => standaloneVaultDecrypt(envelope),
        });
      }
      return Object.freeze(bindings);
    };

    const callSsoCheck = async (
      session: StandaloneSessionRecord,
      payload: {
        readonly requestedAction: string;
        readonly resourceScope: Record<string, unknown>;
        readonly requireMfa: boolean;
        readonly mode: "strict" | "standard";
      },
      nowSec: number,
    ): Promise<Record<string, unknown>> => {
      const authorizingRoles = manifest.rbac.roles
        .filter((role) => role.actions.includes(payload.requestedAction))
        .map((role) => role.id);
      const unscopedRoles = manifest.rbac.roles
        .filter((role) => role.actions.includes(payload.requestedAction) && role.unscopedInternal === true)
        .map((role) => role.id);
      return await postJsonToHost(
        sso,
        sso.ssoCheckUrl,
        {
          sub: session.userId,
          companyId: session.companyId,
          verticalId: manifest.id,
          requestedAction: payload.requestedAction,
          resourceScope: payload.resourceScope,
          requireMfa: payload.requireMfa,
          mfaMaxAgeSeconds: sso.mfaMaxAgeSeconds,
          sessionMfaVerifiedAt: session.mfaVerified === true ? session.mfaVerifiedAt : null,
          authorizingRoles,
          unscopedRoles,
          mode: payload.mode,
        },
        "sso-check",
      );
    };

    const updateSessionFromCheck = (session: StandaloneSessionRecord, result: Record<string, unknown>, nowMs: number) => {
      if (Array.isArray(result.roles)) session.roles = normalizeRoles(result.roles);
      if (result.scopes && typeof result.scopes === "object" && !Array.isArray(result.scopes)) {
        session.scopes = normalizeScopes(result.scopes);
      }
      if (result.roleScopes && typeof result.roleScopes === "object" && !Array.isArray(result.roleScopes)) {
        session.roleScopes = normalizeRoleScopes(result.roleScopes);
      }
      if (typeof result.portalOnly === "boolean") session.portalOnly = result.portalOnly;
      session.lastCheckedAt = nowMs;
    };

    const refreshSessionFromHost = async (
      session: StandaloneSessionRecord,
      nowDate: Date,
    ): Promise<boolean> => {
      const result = await postJsonToHost(
        sso,
        sso.ssoCheckUrl,
        {
          sub: session.userId,
          companyId: session.companyId,
          verticalId: manifest.id,
          requireMfa: false,
          mfaMaxAgeSeconds: sso.mfaMaxAgeSeconds,
          sessionMfaVerifiedAt: session.mfaVerified === true ? session.mfaVerifiedAt : null,
          mode: "standard",
        },
        "sso-check",
      );
      if (result.allowed !== true) {
        session.revoked = true;
        sessions.delete(session.tokenHash);
        return false;
      }
      updateSessionFromCheck(session, result, nowDate.getTime());
      return true;
    };

    const ensureActiveSession = async (
      req: IncomingMessage,
      session: StandaloneSessionRecord,
      meta: Record<string, unknown>,
      method: string,
      body: Record<string, unknown>,
      query: Record<string, string>,
      nowDate: Date,
    ): Promise<{ readonly action: string; readonly resourceScope: Record<string, unknown>; readonly mode: "strict" | "standard" }> => {
      const rawMode = meta.ssoMode === "standard" ? "standard" : "strict";
      const defaultAction = (): string => {
        const actions = [...manifest.rbac.actions];
        const mutating = method === "POST" || method === "PATCH" || method === "PUT" || method === "DELETE";
        const preferred = mutating
          ? actions.find((entry) => /:write$/.test(entry)) ?? actions.find((entry) => entry.includes("write"))
          : actions.find((entry) => /:read$/.test(entry)) ?? actions.find((entry) => entry.includes("read"));
        return preferred ?? actions[0] ?? `${manifest.id}:${method.toLowerCase()}`;
      };
      const action =
        typeof meta.action === "string" && meta.action.trim() !== ""
          ? meta.action.trim()
          : defaultAction();
      let resourceScope: Record<string, unknown> = {};
      if (typeof meta.resourceScope === "function") {
        const built = (meta.resourceScope as (input: Record<string, unknown>) => unknown)({
          body,
          query,
          method,
          session: {
            userId: session.userId,
            companyId: session.companyId,
            roles: [...session.roles],
            scopes: session.scopes,
            roleScopes: session.roleScopes,
            mfaVerified: session.mfaVerified,
            mfaVerifiedAt: session.mfaVerifiedAt,
          },
        });
        if (built && typeof built === "object" && !Array.isArray(built)) {
          resourceScope = { ...(built as Record<string, unknown>) };
        }
      } else if (meta.resourceScope && typeof meta.resourceScope === "object" && !Array.isArray(meta.resourceScope)) {
        resourceScope = { ...(meta.resourceScope as Record<string, unknown>) };
      } else {
        for (const field of manifest.rbac.userScopeFields ?? []) {
          const fromBody = body[field.key];
          const fromQuery = query[field.key];
          if (fromBody !== undefined && fromBody !== null) resourceScope[field.key] = fromBody;
          else if (fromQuery !== undefined && fromQuery !== null) resourceScope[field.key] = fromQuery;
        }
      }
      const requireMfa = meta.requireMfa === true;
      const nowMs = nowDate.getTime();
      if (rawMode === "strict") {
        const result = await callSsoCheck(
          session,
          { requestedAction: action, resourceScope, requireMfa, mode: "strict" },
          nowMs / 1000,
        );
        if (result.allowed !== true) {
          const code = typeof result.code === "string" ? result.code : "E_AUTH_DENIED";
          const reason =
            typeof result.reason === "string" ? result.reason : "strict live SSO authorization denied";
          if (result.active === false || code === "E_AUTH_UNAUTHENTICATED") {
            session.revoked = true;
            sessions.delete(session.tokenHash);
            throw new AccountingError("E_AUTH_UNAUTHENTICATED", reason);
          }
          if (code === "E_MFA_REQUIRED") throw new AccountingError("E_MFA_REQUIRED", reason);
          throw new AccountingError("E_AUTH_DENIED", reason);
        }
        updateSessionFromCheck(session, result, nowMs);
      } else {
        const due = nowMs - session.lastCheckedAt > sso.fallbackCheckIntervalMs;
        if (due) {
          const result = await callSsoCheck(
            session,
            { requestedAction: action, resourceScope, requireMfa, mode: "standard" },
            nowMs / 1000,
          );
          if (result.allowed !== true) {
            const code = typeof result.code === "string" ? result.code : "E_AUTH_DENIED";
            const reason =
              typeof result.reason === "string" ? result.reason : "live SSO refresh denied";
            if (result.active === false || code === "E_AUTH_UNAUTHENTICATED") {
              session.revoked = true;
              sessions.delete(session.tokenHash);
              throw new AccountingError("E_AUTH_UNAUTHENTICATED", reason);
            }
            if (code === "E_MFA_REQUIRED") throw new AccountingError("E_MFA_REQUIRED", reason);
            throw new AccountingError("E_AUTH_DENIED", reason);
          }
          updateSessionFromCheck(session, result, nowMs);
        }
      }
      const nowSec = nowMs / 1000;
      const age = session.mfaVerifiedAt === null ? Number.NaN : nowSec - session.mfaVerifiedAt;
      const mfaFresh =
        session.mfaVerified === true &&
        Number.isFinite(age) &&
        age >= -sso.clockSkewSeconds &&
        age <= sso.mfaMaxAgeSeconds;
      if (meta.requireMfa === true && !mfaFresh) {
        throw new AccountingError("E_MFA_REQUIRED", "MFA verification is missing or older than mfaMaxAgeSeconds");
      }
      authorizeManifestLocal(manifest, session, action, resourceScope, mfaFresh);
      return { action, resourceScope, mode: rawMode };
    };

    const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
      const pathname = url.pathname;
      const method = (req.method ?? "GET").toUpperCase();

      if (method === "GET" && pathname === "/api/license") {
        const payload = standaloneLicensePayload(manifest);
        sendStandaloneJson(res, 200, { ok: true, ...payload, data: payload });
        return;
      }
      if (method === "GET" && pathname === "/legal/license") {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
          "x-frame-options": "DENY",
          "content-security-policy":
            "default-src 'none'; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        });
        res.end(renderStandaloneLicenseHtml(manifest));
        return;
      }
      if ((method === "GET" || method === "HEAD") && (pathname === "/" || pathname.toLowerCase() === "/index.html")) {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
          "x-frame-options": "DENY",
          "content-security-policy":
            "default-src 'none'; style-src 'self'; base-uri 'none'; frame-ancestors 'none'",
        });
        res.end(method === "HEAD" ? undefined : renderStandaloneShell(manifest));
        return;
      }
      if (method === "GET" && pathname === "/api/session") {
        let loaded = getSession(req);
        if (
          loaded &&
          sso.ssoCheckUrl &&
          sso.now().getTime() - loaded.session.lastCheckedAt > sso.fallbackCheckIntervalMs
        ) {
          const live = await refreshSessionFromHost(loaded.session, sso.now());
          if (!live) loaded = null;
        }
        const sessionInfo = loaded
          ? {
              authenticated: true,
              user: { id: loaded.session.userId },
              userId: loaded.session.userId,
              companyId: loaded.session.companyId,
              roles: [...loaded.session.roles],
              scopes: loaded.session.scopes,
              roleScopes: loaded.session.roleScopes,
              portalOnly: loaded.session.portalOnly,
              verticalId: manifest.id,
              mfaVerified: loaded.session.mfaVerified,
              mfaVerifiedAt: loaded.session.mfaVerifiedAt,
              licenses: standaloneLicensePayload(manifest),
              csrfToken: loaded.session.csrfToken,
            }
          : {
              authenticated: false,
              user: null,
              userId: null,
              companyId: null,
              roles: [],
              scopes: {},
              roleScopes: {},
              portalOnly: false,
              verticalId: manifest.id,
              mfaVerified: false,
              mfaVerifiedAt: null,
              licenses: standaloneLicensePayload(manifest),
              csrfToken: null,
            };
        sendStandaloneJson(res, 200, { ok: true, ...sessionInfo, data: sessionInfo });
        return;
      }
      if (method === "POST" && pathname === "/api/auth/logout") {
        if (!sameOrigin(req, trustProxy)) {
          sendStandaloneJson(res, 403, { ok: false, code: "E_AUTH_DENIED", error: "cross-origin request refused" });
          return;
        }
        const loaded = getSession(req);
        if (loaded) {
          const header = req.headers["x-csrf-token"];
          const supplied = Array.isArray(header) ? header[0] : header;
          if (!supplied || !safeEqualText(supplied, loaded.session.csrfToken)) {
            sendStandaloneJson(res, 403, { ok: false, code: "E_AUTH_DENIED", error: "missing or invalid CSRF token" });
            return;
          }
          loaded.session.revoked = true;
          sessions.delete(loaded.session.tokenHash);
        }
        res.setHeader("set-cookie", [
          cookieString(STANDALONE_SESSION_COOKIE, "", { maxAge: 0, httpOnly: true }),
          cookieString(STANDALONE_CSRF_COOKIE, "", { maxAge: 0 }),
        ]);
        sendStandaloneJson(res, 200, {
          ok: true,
          authenticated: false,
          data: { ok: true, authenticated: false },
        });
        return;
      }
      if (pathname === "/api/auth/sso-exchange") {
        const hasUrlSecret =
          url.searchParams.has("assertion") || url.searchParams.has("token") || url.searchParams.has("code");
        if (method !== "POST" || hasUrlSecret) {
          sendStandaloneJson(
            res,
            400,
            { ok: false, code: "E_CLI_ARGS", error: "SSO exchange accepts body-only POST credentials" },
            { "referrer-policy": "no-referrer", "cache-control": "no-store" },
          );
          return;
        }
        try {
          const body = await readExchangeBody(req);
          const hasCode = typeof body.code === "string" && body.code.trim() !== "";
          const hasAssertion = typeof body.assertion === "string" && body.assertion.trim() !== "";
          if (hasCode === hasAssertion) {
            throw new AccountingError("E_CLI_ARGS", "supply exactly one of code or assertion in the POST body");
          }
          let assertion = hasAssertion ? String(body.assertion) : "";
          if (hasCode) {
            const redeemed = await postJsonToHost(
              sso,
              sso.ssoRedeemUrl,
              { code: String(body.code), verticalId: manifest.id },
              "sso-redeem",
            );
            if (typeof redeemed.assertion !== "string" || redeemed.assertion.trim() === "") {
              throw new AccountingError("E_AUTH_DENIED", "sure-accounting did not return an assertion");
            }
            assertion = redeemed.assertion;
          }
          const nowDate = sso.now();
          let claims: SsoAssertionClaims;
          try {
            claims = sso.keyring.verifyAssertion(assertion, {
              expectedIss: sso.issuer,
              expectedAud: sso.audience,
              expectedVerticalId: manifest.id,
              ...(sso.expectedCompanyId ? { expectedCompanyId: sso.expectedCompanyId } : {}),
              now: nowDate,
              clockSkewSeconds: sso.clockSkewSeconds,
              maxLifetimeSeconds: 60,
            });
          } catch (error) {
            if (error instanceof AccountingError) throw error;
            throw new AccountingError("E_AUTH_DENIED", "invalid SSO assertion", undefined, { cause: error });
          }
          await consumeSsoJti(driver, {
            jti: claims.jti,
            issuer: claims.iss,
            audience: claims.aud,
            expiresAt: claims.exp,
            now: nowDate,
          });
          const nowMs = nowDate.getTime();
          const token = randomBytes(32).toString("base64url");
          const csrfToken = randomBytes(24).toString("hex");
          let roleScopes = normalizeRoleScopes(claims.roleScopes);
          if (Object.keys(roleScopes).length === 0 && claims.roles.length === 1) {
            const flatScopes = normalizeScopes(claims.scopes);
            if (Object.keys(flatScopes).length > 0) roleScopes = { [claims.roles[0]!]: flatScopes };
          }
          const session: StandaloneSessionRecord = {
            tokenHash: tokenHash(token),
            csrfToken,
            userId: claims.sub,
            companyId: claims.companyId,
            verticalId: claims.verticalId,
            roles: [...claims.roles],
            scopes: normalizeScopes(claims.scopes),
            roleScopes,
            portalOnly: claims.portalOnly,
            mfaVerified: claims.mfaVerified,
            mfaVerifiedAt: claims.mfaVerifiedAt,
            issuedAt: nowMs,
            lastCheckedAt: nowMs,
            revoked: false,
          };
          sessions.set(session.tokenHash, session);
          res.setHeader("set-cookie", [
            cookieString(STANDALONE_SESSION_COOKIE, token, { httpOnly: true }),
            cookieString(STANDALONE_CSRF_COOKIE, csrfToken),
          ]);
          const info = {
            authenticated: true,
            user: { id: session.userId },
            userId: session.userId,
            companyId: session.companyId,
            roles: [...session.roles],
            scopes: session.scopes,
            roleScopes: session.roleScopes,
            portalOnly: session.portalOnly,
            verticalId: session.verticalId,
            mfaVerified: session.mfaVerified,
            mfaVerifiedAt: session.mfaVerifiedAt,
            licenses: standaloneLicensePayload(manifest),
            csrfToken,
          };
          sendStandaloneJson(
            res,
            200,
            { ok: true, ...info, data: info },
            { "cache-control": "no-store", "referrer-policy": "no-referrer" },
          );
          return;
        } catch (error) {
          if (
            error instanceof AccountingError &&
            (error.code === "E_AUTH_DENIED" ||
              error.code === "E_AUTH_UNAUTHENTICATED" ||
              error.code === "E_MFA_REQUIRED")
          ) {
            sendStandaloneJson(
              res,
              401,
              { ok: false, code: error.code, error: error.message },
              { "cache-control": "no-store", "referrer-policy": "no-referrer" },
            );
            return;
          }
          throw error;
        }
      }
      if (pathname === "/api/auth/sso-revoke") {
        if (method !== "POST") {
          sendStandaloneJson(res, 405, { ok: false, code: "E_AUTH_DENIED", error: "POST required" });
          return;
        }
        try {
          const rawBody = await readRawBody(req, 64 * 1024);
          const nowDate = sso.now();
          const verification = sso.keyring.verifyCallback({
            rawBody: rawBody.toString("utf8"),
            headers: req.headers,
            now: nowDate,
            clockSkewSeconds: sso.clockSkewSeconds,
          });
          await consumeSsoJti(driver, {
            jti: verification.nonce,
            issuer: `sso-revoke:${verification.keyId}`,
            audience: manifest.id,
            expiresAt: new Date(nowDate.getTime() + (sso.clockSkewSeconds * 2 + 5) * 1000).toISOString(),
            now: nowDate,
          });
          let payload: Record<string, unknown>;
          try {
            const parsed = JSON.parse(rawBody.toString("utf8"));
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("bad payload");
            payload = parsed as Record<string, unknown>;
          } catch {
            throw new AccountingError("E_CLI_ARGS", "invalid SSO revocation payload");
          }
          const companyId = typeof payload.companyId === "string" ? payload.companyId.trim() : "";
          const userId = typeof payload.userId === "string" ? payload.userId.trim() : "";
          if (!companyId || !userId) {
            throw new AccountingError("E_CLI_ARGS", "SSO revocation payload requires companyId and userId");
          }
          if (payload.verticalId !== undefined && payload.verticalId !== null && payload.verticalId !== "") {
            if (String(payload.verticalId) !== manifest.id) {
              throw new AccountingError("E_CLI_ARGS", "SSO revocation verticalId mismatch");
            }
          }
          let revokedSessions = 0;
          for (const [hash, session] of [...sessions.entries()]) {
            if (session.companyId === companyId && session.userId === userId) {
              session.revoked = true;
              sessions.delete(hash);
              revokedSessions += 1;
            }
          }
          sendStandaloneJson(res, 200, {
            ok: true,
            revokedSessions,
            data: { ok: true, revokedSessions },
          });
          return;
        } catch (error) {
          if (error instanceof AccountingError) {
            const status = error.code === "E_CLI_ARGS" ? 400 : 401;
            sendStandaloneJson(res, status, { ok: false, code: error.code, error: error.message });
            return;
          }
          throw error;
        }
      }
      if (pathname === manifest.routes.publicPrefix || pathname.startsWith(`${manifest.routes.publicPrefix ?? "/__none__"}/`)) {
        const handled = await handleVerticalPublicRequest({
          manifest,
          method,
          pathname,
          req,
          res,
          url,
          options: publicOptions,
        });
        if (handled) return;
      }
      if (pathname === manifest.routes.apiPrefix || pathname.startsWith(`${manifest.routes.apiPrefix}/`)) {
        const subPath = pathname.slice(manifest.routes.apiPrefix.length) || "/";
        const loaded = getSession(req);
        if (!loaded) {
          sendStandaloneJson(res, 401, {
            ok: false,
            code: "E_AUTH_UNAUTHENTICATED",
            error: "standalone authentication is required",
          });
          return;
        }
        if (loaded.session.verticalId !== manifest.id) {
          sendStandaloneJson(res, 403, { ok: false, code: "E_AUTH_DENIED", error: "vertical mismatch" });
          return;
        }
        const holder = { session: loaded.session };
        const nowDate = sso.now();
        const ports = buildPorts(
          () => holder.session,
          () => nowDate.getTime() / 1000,
        );
        if (typeof manifest.createRoutes !== "function") {
          sendStandaloneJson(res, 404, { ok: false, code: "E_NOT_FOUND", error: "vertical does not mount API routes" });
          return;
        }
        const routeTable = manifest.createRoutes(ports);
        const resolved = resolveStandaloneRoute(routeTable, method, subPath);
        if (!resolved) {
          sendStandaloneJson(res, 404, { ok: false, code: "E_NOT_FOUND", error: `unknown vertical route ${method} ${subPath}` });
          return;
        }
        const mutating = method === "POST" || method === "PATCH" || method === "PUT" || method === "DELETE";
        if (!sameOrigin(req, trustProxy)) {
          sendStandaloneJson(res, 403, { ok: false, code: "E_AUTH_DENIED", error: "cross-origin request refused" });
          return;
        }
        if (mutating) {
          const header = req.headers["x-csrf-token"];
          const supplied = Array.isArray(header) ? header[0] : header;
          if (!supplied || !safeEqualText(supplied, holder.session.csrfToken)) {
            sendStandaloneJson(res, 403, { ok: false, code: "E_AUTH_DENIED", error: "missing or invalid CSRF token" });
            return;
          }
          const hasDeleteBody =
            method === "DELETE" &&
            (Number(req.headers["content-length"] ?? "0") > 0 || req.headers["transfer-encoding"] !== undefined);
          if (!(method === "DELETE" && !hasDeleteBody)) {
            const rawContentType = req.headers["content-type"];
            const contentType = Array.isArray(rawContentType) ? String(rawContentType[0] ?? "") : String(rawContentType ?? "");
            if (!contentType.toLowerCase().startsWith("application/json")) {
              sendStandaloneJson(res, 415, { ok: false, code: "E_CLI_ARGS", error: "Content-Type must be application/json" });
              return;
            }
          }
        }
        const body = mutating ? await readJsonObject(req) : {};
        const query = Object.fromEntries(url.searchParams.entries());
        try {
          const authz = await ensureActiveSession(req, holder.session, resolved.metadata, method, body, query, nowDate);
          const bookIdRaw =
            options.bookId ??
            (typeof body.bookId === "string" ? body.bookId : undefined) ??
            (typeof query.bookId === "string" ? query.bookId : undefined) ??
            "default";
          const bookId = String(bookIdRaw).trim() || "default";
          const result = await runInExecutionContext(
            driver,
            {
              companyId: holder.session.companyId,
              bookId,
              actorId: holder.session.userId,
              now: nowDate,
            },
            async (execCtx) => {
              const txPorts = buildPorts(
                () => holder.session,
                () => nowDate.getTime() / 1000,
              );
              const reqCtx: Record<string, unknown> = {
                req,
                res,
                url,
                method,
                path: pathname,
                subPath,
                query,
                body,
                companyId: holder.session.companyId,
                bookId,
                roles: [...holder.session.roles],
                actorId: holder.session.userId,
                userId: holder.session.userId,
                session: {
                  userId: holder.session.userId,
                  companyId: holder.session.companyId,
                  roles: [...holder.session.roles],
                  scopes: holder.session.scopes,
                  roleScopes: holder.session.roleScopes,
                  portalOnly: holder.session.portalOnly,
                  mfaVerified: holder.session.mfaVerified,
                  mfaVerifiedAt: holder.session.mfaVerifiedAt,
                  mfaAuthenticated:
                    holder.session.mfaVerified === true && holder.session.mfaVerifiedAt !== null,
                },
                mfaState: {
                  verified: holder.session.mfaVerified === true,
                  mfaVerified: holder.session.mfaVerified === true,
                  mfaAuthenticated:
                    holder.session.mfaVerified === true && holder.session.mfaVerifiedAt !== null,
                  verifiedAt: holder.session.mfaVerifiedAt,
                  now: nowDate.getTime() / 1000,
                },
                resourceScope: authz.resourceScope,
                action: authz.action,
                executionContext: execCtx,
                ctx: execCtx,
                tx: execCtx.tx,
                verticalId: manifest.id,
              };
              return await resolved.handler(reqCtx, txPorts);
            },
          );
          if (adapter) {
            try {
              await flushOutbox();
            } catch (error) {
              log(`standalone outbox flush failed: ${error instanceof Error ? error.message : String(error)}`);
            }
          }
          if (res.headersSent || res.writableEnded) return;
          if (result === undefined || result === null || result === false) {
            sendStandaloneJson(res, 200, { ok: true, data: {} });
            return;
          }
          if (typeof result === "object" && !Array.isArray(result)) {
            const record = result as Record<string, unknown>;
            const status = typeof record.status === "number" ? record.status : 200;
            if (record.body !== undefined) {
              sendStandaloneJson(res, status, record.body);
              return;
            }
            if (record.data !== undefined) {
              sendStandaloneJson(res, status, { ok: true, data: record.data });
              return;
            }
          }
          sendStandaloneJson(res, 200, { ok: true, data: result });
          return;
        } catch (error) {
          sendStandaloneError(res, error, log);
          return;
        }
      }
      if (pathname === "/public" || pathname.startsWith("/public/")) {
        sendStandaloneJson(res, 404, { ok: false, code: "E_NOT_FOUND", error: "public vertical route not found" });
        return;
      }
      sendStandaloneJson(res, 404, { ok: false, code: "E_NOT_FOUND", error: "route not found" });
    };

    const host = options.host ?? "127.0.0.1";
    server = http.createServer((req, res) => {
      void handleRequest(req, res).catch((error) => {
        sendStandaloneError(res, error, log);
      });
    });
    await new Promise<void>((resolve, reject) => {
      const serverRef = server!;
      serverRef.once("error", reject);
      serverRef.listen(options.port ?? 0, host, () => {
        serverRef.removeListener("error", reject);
        resolve();
      });
    });
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : Number(options.port ?? 0);
    const connectHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
    const url = `http://${connectHost.includes(":") ? `[${connectHost}]` : connectHost}:${port}/`;
    const startedServer = server;
    let closed = false;
    const close = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      await new Promise<void>((resolve) => {
        startedServer.close(() => resolve());
        startedServer.closeAllConnections?.();
      });
      if (ownsDriver) await driver.close().catch(() => undefined);
    };
    return {
      url,
      host,
      port,
      manifest,
      driver,
      accountingAdapter: adapter,
      fallbackCheckIntervalMs: sso.fallbackCheckIntervalMs,
      mfaMaxAgeSeconds: sso.mfaMaxAgeSeconds,
      flushOutbox,
      close,
    };
  } catch (error) {
    if (server) {
      try {
        await new Promise<void>((resolve) => {
          server!.close(() => resolve());
          server!.closeAllConnections?.();
        });
      } catch {
        // ignore cleanup failure
      }
    }
    if (ownsDriver) await driver.close().catch(() => undefined);
    throw error;
  }
}
