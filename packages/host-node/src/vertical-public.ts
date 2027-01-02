// SPDX-License-Identifier: MIT
// Host-owned SQL public-route security middleware (strict manifest route
// enforcement, streaming body caps, SQL rate limits/nonces, no-cookie/no-CORS
// defaults and PII-redacted audit logging).

import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { StoreDriver } from "@shing.wong/sure-store";
import type {
  SureVerticalManifest,
  VerticalPublicRouteSpec,
} from "@shing.wong/sure-accounting-model/plugin";
import { AccountingError } from "./errors.js";
import { placeholderFor } from "./driver.js";
import { appendAuditEventInTransaction } from "./audit-chain.js";

const PUBLIC_SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
});

const SENSITIVE_FIELD_KEYS = new Set([
  "email",
  "phone",
  "ssn",
  "tin",
  "routingnumber",
  "accountnumber",
  "message",
  "notes",
  "note",
  "body",
  "cardnumber",
]);

interface PublicHandlerValue {
  readonly handler?: (req: Record<string, unknown>, ports: Record<string, unknown>) => unknown;
  readonly run?: (req: Record<string, unknown>, ports: Record<string, unknown>) => unknown;
}

function normalizePath(value: string): string {
  const trimmed = String(value ?? "").trim();
  if (!trimmed.startsWith("/")) return `/${trimmed}`;
  if (trimmed.length > 1 && trimmed.endsWith("/")) return trimmed.slice(0, -1);
  return trimmed;
}

function publicHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { ...PUBLIC_SECURITY_HEADERS, ...extra };
}

function sendPublicJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  if (res.headersSent) return;
  res.removeHeader("set-cookie");
  const payload = JSON.stringify(body, (_key, value) => (typeof value === "bigint" ? value.toString() : value));
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    ...publicHeaders(extraHeaders),
  });
  res.end(payload);
}

function publicError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  extraHeaders: Record<string, string> = {},
): void {
  sendPublicJson(res, status, { ok: false, code, error: message }, extraHeaders);
}

const FORBIDDEN_RESPONSE_HEADERS = new Set([
  "set-cookie",
  "content-security-policy",
  "content-type",
  "x-frame-options",
  "x-content-type-options",
  "referrer-policy",
  "cache-control",
  "access-control-allow-origin",
]);

function sanitizeHandlerHeaders(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const lower = key.toLowerCase();
    if (FORBIDDEN_RESPONSE_HEADERS.has(lower)) continue;
    if (!/^[a-z0-9-]+$/.test(lower)) continue;
    if (typeof value === "string" && !/[\r\n]/.test(value)) out[lower] = value;
  }
  return out;
}

function sendPublicHtml(
  res: ServerResponse,
  status: number,
  html: string,
  cspPolicy: string,
  extraHeaders: Record<string, string> = {},
  handlerHeaders: Record<string, string> = {},
): void {
  if (res.headersSent) return;
  res.removeHeader("set-cookie");
  const headers: Record<string, string> = {
    ...PUBLIC_SECURITY_HEADERS,
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": cspPolicy,
    ...sanitizeHandlerHeaders(handlerHeaders),
    ...extraHeaders,
  };
  delete headers["set-cookie"];
  delete headers["Set-Cookie"];
  res.writeHead(status, headers);
  res.end(html);
}

function nowDateFrom(value: unknown): Date {
  if (value instanceof Date) return new Date(value.getTime());
  if (typeof value === "function") {
    const result = (value as () => unknown)();
    if (result instanceof Date) return new Date(result.getTime());
    if (typeof result === "number") return new Date(Math.abs(result) < 1e11 ? result * 1000 : result);
    if (typeof result === "string") {
      const parsed = Date.parse(result);
      if (Number.isFinite(parsed)) return new Date(parsed);
    }
    return new Date();
  }
  if (typeof value === "number") return new Date(Math.abs(value) < 1e11 ? value * 1000 : value);
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed);
  }
  return new Date();
}

function hashText(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function normalizeFieldKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE_RE = /(?:\+?1[-.\s]?)?(?:\(?\d{3}\)?[-.\s]?)\d{3}[-.\s]?\d{4}\b/g;
const SSN_TIN_RE = /\b(?:\d{3}[-.\s]?\d{2}[-.\s]?\d{4}|\d{2}[-.\s]?\d{7})\b/g;
const LONG_DIGITS_RE = /(?:\d[ -]?){9,}\d/g;

function redactString(value: string): string {
  return value
    .replace(EMAIL_RE, "[REDACTED_EMAIL]")
    .replace(SSN_TIN_RE, "[REDACTED_TAX_ID]")
    .replace(PHONE_RE, "[REDACTED_PHONE]")
    .replace(LONG_DIGITS_RE, "[REDACTED_ACCOUNT]");
}

/**
 * Recursively redact email addresses, phone numbers, SSN/TIN patterns, 9+
 * digit account/routing/card sequences and sensitive field keys before writing
 * any public-route audit/log record.
 */
export function redactPublicPayload(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") return redactString(value);
  if (typeof value === "number" || typeof value === "bigint") {
    const text = String(value);
    if (text.replace(/\D/g, "").length >= 9) return "[REDACTED_ACCOUNT]";
    return typeof value === "bigint" ? value.toString() : value;
  }
  if (typeof value === "boolean" || value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    if (seen.has(value)) return "[REDACTED_CYCLE]";
    seen.add(value);
    const result = value.map((entry) => redactPublicPayload(entry, seen));
    seen.delete(value);
    return result;
  }
  if (typeof value === "object") {
    if (seen.has(value)) return "[REDACTED_CYCLE]";
    seen.add(value);
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_FIELD_KEYS.has(normalizeFieldKey(key))) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = redactPublicPayload(child, seen);
      }
    }
    seen.delete(value);
    return out;
  }
  return value;
}

export interface PublicRouteAuditInput {
  readonly eventType?: string;
  readonly objType?: string;
  readonly objId?: string | null;
  readonly summary?: Record<string, unknown>;
}

export interface VerticalPublicMiddlewareOptions {
  readonly driver: StoreDriver;
  readonly now?: () => number | Date | string;
  readonly log?: (message: string) => void;
  readonly allowedOrigins?: readonly string[];
  readonly trustProxy?: boolean;
  readonly nonceTtlMs?: number;
  readonly auditCompanyId?: string;
}

export interface VerticalPublicRequestContext {
  readonly method: string;
  readonly path: string;
  readonly subPath: string;
  readonly params: Readonly<Record<string, string>>;
  readonly verticalId: string;
  readonly query: Record<string, string>;
  readonly headers: Record<string, string | undefined>;
  readonly body: Record<string, unknown>;
  readonly rawBody: Buffer;
  readonly clientIpHash: string;
  readonly audit: (input?: PublicRouteAuditInput) => Promise<void>;
}

export interface HandleVerticalPublicRequestInput {
  readonly manifest: SureVerticalManifest;
  readonly method: string;
  readonly pathname: string;
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly url?: URL;
  readonly options: VerticalPublicMiddlewareOptions;
}

interface ClaimedHandler {
  readonly handler: (req: Record<string, unknown>, ports: Record<string, unknown>) => unknown;
  readonly metadata?: Record<string, unknown>;
}

function resolvePublicHandler(table: unknown, method: string, routePath: string): ClaimedHandler | null {
  const check = (value: unknown): ClaimedHandler | null => {
    if (typeof value === "function") {
      const fn = value as ((req: Record<string, unknown>, ports: Record<string, unknown>) => unknown) & Record<string, unknown>;
      return { handler: fn, ...(Object.keys(fn).length > 0 ? { metadata: { ...fn } } : {}) };
    }
    if (value && typeof value === "object") {
      const record = value as PublicHandlerValue & Record<string, unknown>;
      const handler = record.handler ?? record.run;
      if (typeof handler === "function") {
        const fn = handler as ((req: Record<string, unknown>, ports: Record<string, unknown>) => unknown) & Record<string, unknown>;
        return { handler: fn, metadata: { ...fn, ...record } };
      }
    }
    return null;
  };
  if (!table) return null;
  const direct = check(table);
  if (direct && typeof table === "function") {
    return {
      handler: (req, ports) =>
        (table as (method: string, subPath: string, req: Record<string, unknown>, ports: Record<string, unknown>) => unknown)(
          method,
          routePath,
          req,
          ports,
        ),
    };
  }
  if (Array.isArray(table)) {
    for (const entry of table) {
      if (!entry || typeof entry !== "object") continue;
      const record = entry as Record<string, unknown>;
      if (String(record.method ?? "").toUpperCase() !== method) continue;
      const entryPath = normalizePath(String(record.path ?? record.subPath ?? ""));
      if (entryPath !== normalizePath(routePath)) continue;
      const found = check(record);
      if (found) return found;
    }
    return null;
  }
  if (typeof table === "object") {
    const record = table as Record<string, unknown>;
    for (const key of [`${method} ${routePath}`, `${method} ${normalizePath(routePath)}`]) {
      if (key in record) {
        const found = check(record[key]);
        if (found) return found;
      }
    }
    const methodMap = record[method] ?? record[method.toLowerCase()];
    if (methodMap && typeof methodMap === "object" && !Array.isArray(methodMap)) {
      const nested = methodMap as Record<string, unknown>;
      for (const key of [routePath, normalizePath(routePath)]) {
        if (key in nested) {
          const found = check(nested[key]);
          if (found) return found;
        }
      }
    }
    if (typeof record.handle === "function") {
      const fn = record.handle as (method: string, subPath: string, req: Record<string, unknown>, ports: Record<string, unknown>) => unknown;
      return { handler: (req, ports) => fn(method, routePath, req, ports) };
    }
  }
  return null;
}

class PublicPayloadTooLarge extends Error {
  constructor() {
    super("public request body exceeds configured maxBodyBytes");
    this.name = "PublicPayloadTooLarge";
  }
}

function readBoundedBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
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
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onData = (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > maxBytes) {
        req.pause();
        req.resume();
        fail(new PublicPayloadTooLarge());
        return;
      }
      chunks.push(buffer);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks));
    };
    const onError = (error: Error) => fail(error);
    const onAborted = () => fail(new AccountingError("E_CLI_ARGS", "public request aborted"));
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
  });
}

function parsePublicBody(rawBody: Buffer, contentType: string): Record<string, unknown> {
  if (rawBody.length === 0) return {};
  const text = rawBody.toString("utf8");
  const base = contentType.split(";")[0]!.trim().toLowerCase();
  if (base === "application/x-www-form-urlencoded") {
    const out: Record<string, unknown> = {};
    for (const [key, value] of new URLSearchParams(text).entries()) {
      if (key in out) {
        const existing = out[key];
        out[key] = Array.isArray(existing) ? [...existing, value] : [String(existing), value];
      } else {
        out[key] = value;
      }
    }
    return out;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new AccountingError("E_CLI_ARGS", "public request body must be valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AccountingError("E_CLI_ARGS", "public request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function clientIpFor(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const forwarded = req.headers["x-forwarded-for"];
    const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded;
    const first = raw?.split(",")[0]?.trim();
    if (first) return first;
  }
  return req.socket.remoteAddress ?? "unknown";
}

function hasHoneypot(body: Record<string, unknown>): boolean {
  for (const key of ["_hp", "website_hp"]) {
    if (!(key in body)) continue;
    const value = body[key];
    if (value === undefined || value === null || value === false) continue;
    if (typeof value === "string" && value.trim() === "") continue;
    return true;
  }
  return false;
}

function uniqueConflict(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { code?: unknown; errcode?: unknown; message?: unknown };
  const code = String(record.code ?? "");
  const errcode = Number(record.errcode ?? 0);
  return (
    code === "23505" ||
    code === "SQLITE_CONSTRAINT_PRIMARYKEY" ||
    code === "SQLITE_CONSTRAINT_UNIQUE" ||
    errcode === 1555 ||
    errcode === 2067 ||
    /unique constraint|primary key|duplicate key/i.test(String(record.message ?? ""))
  );
}

async function consumeRateLimit(
  driver: StoreDriver,
  bucketKey: string,
  verticalId: string,
  routePath: string,
  windowStart: Date,
  expiresAt: Date,
  now: Date,
): Promise<{ readonly hitCount: number; readonly expiresAt: Date }> {
  const result = await driver.withTransaction(async (tx) => {
    const tp = (index: number) => placeholderFor(tx as never, index);
    const rows = await tx.query(
      `INSERT INTO vertical_public_rate_limits (bucket_key, vertical_id, window_start, hit_count, expires_at) VALUES (${tp(1)}, ${tp(2)}, ${tp(3)}, ${tp(4)}, ${tp(5)}) ON CONFLICT (bucket_key) DO UPDATE SET vertical_id = EXCLUDED.vertical_id, window_start = EXCLUDED.window_start, hit_count = vertical_public_rate_limits.hit_count + 1, expires_at = EXCLUDED.expires_at RETURNING hit_count, expires_at`,
      [bucketKey, verticalId, windowStart.toISOString(), 1, expiresAt.toISOString()] as never[],
    );
    return rows[0]!;
  });
  void routePath;
  void now;
  const storedExpiry = Date.parse(String(result.expires_at));
  return {
    hitCount: Number(result.hit_count ?? 0),
    expiresAt: Number.isFinite(storedExpiry) ? new Date(storedExpiry) : expiresAt,
  };
}

async function consumePublicNonce(
  driver: StoreDriver,
  nonceHash: string,
  verticalId: string,
  expiresAt: Date,
  now: Date,
): Promise<void> {
  try {
    await driver.withTransaction(async (tx) => {
      const p = (index: number) => placeholderFor(tx as never, index);
      await tx.execute(
        `DELETE FROM vertical_public_nonces WHERE nonce_hash = ${p(1)} AND expires_at <= ${p(2)}`,
        [nonceHash, now.toISOString()] as never[],
      );
      await tx.execute(
        `INSERT INTO vertical_public_nonces (nonce_hash, vertical_id, expires_at) VALUES (${p(1)}, ${p(2)}, ${p(3)})`,
        [nonceHash, verticalId, expiresAt.toISOString()] as never[],
      );
    });
  } catch (error) {
    if (uniqueConflict(error)) {
      throw new AccountingError("E_CONFLICT", "duplicate public request nonce", { nonceHash }, { cause: error });
    }
    throw error;
  }
}

async function appendPublicAudit(
  driver: StoreDriver,
  options: VerticalPublicMiddlewareOptions,
  verticalId: string,
  routeMethod: string,
  routePath: string,
  input: PublicRouteAuditInput,
  occurredAt: Date,
): Promise<void> {
  const summary = redactPublicPayload(
    input.summary && typeof input.summary === "object" && !Array.isArray(input.summary)
      ? input.summary
      : {},
  ) as Record<string, unknown>;
  try {
    await driver.withTransaction(async (tx) => {
      await appendAuditEventInTransaction(tx, {
        companyId: options.auditCompanyId ?? "public",
        actorUserId: null,
        actorRole: "public",
        eventType: input.eventType?.trim() || `${verticalId}.public.${routeMethod.toLowerCase()}`,
        objType: input.objType ?? "public_route",
        objId: input.objId ?? `${verticalId}:${routeMethod}:${routePath}`,
        summary,
        occurredAt: occurredAt.toISOString(),
      });
    });
  } catch {
    // Public route success must not depend on optional audit table presence;
    // never log raw fallback payload.
    options.log?.(`public audit write skipped for ${verticalId} ${routeMethod} ${routePath}`);
  }
}

export async function pruneExpiredPublicGuards(
  driver: StoreDriver,
  now: Date | number | string = new Date(),
): Promise<{ readonly rateLimits: number; readonly nonces: number }> {
  const date = nowDateFrom(now);
  if (!Number.isFinite(date.getTime())) throw new AccountingError("E_CLI_ARGS", "invalid prune timestamp");
  const nowIso = date.toISOString();
  const p = (index: number) => placeholderFor(driver, index);
  const rateLimits = await driver.execute(
    `DELETE FROM vertical_public_rate_limits WHERE expires_at <= ${p(1)}`,
    [nowIso] as never[],
  );
  const nonces = await driver.execute(
    `DELETE FROM vertical_public_nonces WHERE expires_at <= ${p(1)}`,
    [nowIso] as never[],
  );
  return { rateLimits: rateLimits.affectedRows, nonces: nonces.affectedRows };
}

function hasUnsafePublicPath(value: string): boolean {
  return /%(?:2e|2f|5c)/i.test(value) || /[\u0000-\u001f\u007f]/.test(value);
}

function parseRouteSegments(path: string): string[] {
  const normalized = normalizePath(path);
  return normalized === "/" ? [] : normalized.split("/").slice(1);
}

export function resolvePublicRouteSpec(
  manifest: SureVerticalManifest,
  method: string,
  pathname: string,
): {
  readonly route: VerticalPublicRouteSpec;
  readonly subPath: string;
  readonly prefix: string;
  readonly params: Readonly<Record<string, string>>;
} | null {
  const prefix = manifest.routes.publicPrefix;
  if (!prefix || !Array.isArray(manifest.routes.publicRoutes)) return null;
  if (!(pathname === prefix || pathname.startsWith(`${prefix}/`))) return null;
  if (hasUnsafePublicPath(pathname)) return null;
  const subPath = pathname === prefix ? "/" : pathname.slice(prefix.length);
  const normalizedSub = normalizePath(subPath);
  const methodUpper = method.toUpperCase();
  const routes = manifest.routes.publicRoutes.filter((entry) => entry.method.toUpperCase() === methodUpper);
  // Static exact matches always take precedence over parameterized patterns.
  const staticRoute = routes.find(
    (entry) => !normalizePath(entry.path).split("/").some((segment) => segment.startsWith(":")) && normalizePath(entry.path) === normalizedSub,
  );
  if (staticRoute) return { route: staticRoute, subPath, prefix, params: Object.freeze({}) };
  const requestSegments = parseRouteSegments(normalizedSub);
  const parameterized: Array<{ route: VerticalPublicRouteSpec; params: Record<string, string> }> = [];
  for (const entry of routes) {
    const patternSegments = parseRouteSegments(entry.path);
    if (patternSegments.length !== requestSegments.length) continue;
    if (!patternSegments.some((segment) => segment.startsWith(":"))) continue;
    const params: Record<string, string> = {};
    let matched = true;
    for (let index = 0; index < patternSegments.length; index += 1) {
      const pattern = patternSegments[index]!;
      const actual = requestSegments[index]!;
      if (pattern.startsWith(":")) {
        if (
          actual === "." ||
          actual === ".." ||
          !/^[A-Za-z0-9._-]{1,128}$/.test(actual)
        ) {
          matched = false;
          break;
        }
        params[pattern.slice(1)] = actual;
      } else if (pattern !== actual) {
        matched = false;
        break;
      }
    }
    if (matched) parameterized.push({ route: entry, params });
  }
  if (parameterized.length !== 1) return null;
  const matchedRoute = parameterized[0]!;
  return {
    route: matchedRoute.route,
    subPath,
    prefix,
    params: Object.freeze(matchedRoute.params),
  };
}

export async function handleVerticalPublicRequest(input: HandleVerticalPublicRequestInput): Promise<boolean> {
  const { manifest, req, res, options } = input;
  const method = String(input.method ?? req.method ?? "GET").toUpperCase();
  const pathname = input.pathname;
  const prefix = manifest.routes.publicPrefix;
  if (!prefix || !(pathname === prefix || pathname.startsWith(`${prefix}/`))) return false;
  res.removeHeader("set-cookie");
  const url = input.url ?? new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
  if (hasUnsafePublicPath(pathname)) {
    publicError(res, 400, "E_CLI_ARGS", "unsafe public request path");
    return true;
  }
  const resolved = resolvePublicRouteSpec(manifest, method, pathname);
  if (!resolved) {
    publicError(res, 404, "E_NOT_FOUND", "public vertical route not found");
    return true;
  }
  const { route, subPath, params } = resolved;
  const now = nowDateFrom(options.now);
  if (!Number.isFinite(now.getTime())) {
    publicError(res, 400, "E_CLI_ARGS", "invalid server clock");
    return true;
  }
  const originHeader = req.headers.origin;
  const origin = Array.isArray(originHeader) ? originHeader[0] : originHeader;
  let corsOrigin: string | undefined;
  if (origin !== undefined) {
    const host = req.headers.host ?? "";
    const protoHeader = req.headers["x-forwarded-proto"];
    const forwardedProto = Array.isArray(protoHeader) ? protoHeader[0] : protoHeader;
    const proto = options.trustProxy && forwardedProto?.split(",")[0]?.trim() === "https" ? "https" : "http";
    const same = Boolean(host) && origin === `${proto}://${host}`;
    const allowlisted = Array.isArray(options.allowedOrigins) && options.allowedOrigins.includes(origin);
    if (!same && !allowlisted) {
      publicError(res, 403, "E_AUTH_DENIED", "cross-origin public request refused");
      return true;
    }
    if (allowlisted && !same) corsOrigin = origin;
  }
  const extraHeaders: Record<string, string> = corsOrigin
    ? { "access-control-allow-origin": corsOrigin, vary: "Origin" }
    : {};
  if (method !== "GET" && method !== "HEAD") {
    const rawContentType = req.headers["content-type"];
    const contentType = Array.isArray(rawContentType) ? String(rawContentType[0] ?? "") : String(rawContentType ?? "");
    const baseType = contentType.split(";")[0]!.trim().toLowerCase();
    const allowed = route.contentTypes.map((value) => value.trim().toLowerCase());
    if (!baseType || !allowed.includes(baseType)) {
      publicError(res, 415, "E_CLI_ARGS", "unsupported public route Content-Type", extraHeaders);
      return true;
    }
  }
  let rawBody: Buffer;
  if (method === "GET" || method === "HEAD") {
    rawBody = Buffer.alloc(0);
  } else {
    try {
      rawBody = await readBoundedBody(req, route.maxBodyBytes);
    } catch (error) {
      if (error instanceof PublicPayloadTooLarge) {
        publicError(res, 413, "E_CLI_ARGS", "public request payload exceeds maxBodyBytes", extraHeaders);
        return true;
      }
      throw error;
    }
  }
  const ip = clientIpFor(req, options.trustProxy === true);
  const nowMs = now.getTime();
  const windowMs = Math.max(1, Math.trunc(Number(route.rateLimit.windowMs)));
  const windowStartMs = Math.floor(nowMs / windowMs) * windowMs;
  const windowStart = new Date(windowStartMs);
  const expiresAt = new Date(windowStartMs + windowMs);
  const canonicalParams =
    route.rateLimitKey === "ip+params"
      ? JSON.stringify(Object.keys(params).sort().map((key) => [key, params[key]]))
      : "";
  const bucketKey = hashText(
    route.rateLimitKey === "ip+params"
      ? `${manifest.id}|${method}|${normalizePath(route.path)}|${ip}|${canonicalParams}|${windowStart.toISOString()}`
      : `${manifest.id}|${method}|${normalizePath(route.path)}|${ip}|${windowStart.toISOString()}`,
  );
  const limit = await consumeRateLimit(
    options.driver,
    bucketKey,
    manifest.id,
    normalizePath(route.path),
    windowStart,
    expiresAt,
    now,
  );
  if (limit.hitCount > route.rateLimit.max) {
    const retryAfter = Math.max(1, Math.ceil((limit.expiresAt.getTime() - nowMs) / 1000));
    publicError(res, 429, "E_RATE_LIMITED", "public route rate limit exceeded", {
      ...extraHeaders,
      "retry-after": String(retryAfter),
    });
    return true;
  }
  let contentType = "";
  if (method !== "GET" && method !== "HEAD") {
    const raw = req.headers["content-type"];
    contentType = Array.isArray(raw) ? String(raw[0] ?? "") : String(raw ?? "");
  }
  let body: Record<string, unknown>;
  try {
    body = parsePublicBody(rawBody, contentType);
  } catch (error) {
    if (route.passRawBody === true) {
      body = {};
    } else {
      const message = error instanceof Error ? error.message : "invalid public request body";
      publicError(res, 400, "E_CLI_ARGS", message, extraHeaders);
      return true;
    }
  }
  if (route.antiSpam) {
    if (hasHoneypot(body)) {
      publicError(res, 400, "E_CLI_ARGS", "public request rejected", extraHeaders);
      return true;
    }
    const headerNonce = req.headers["x-idempotency-nonce"];
    const headerValue = Array.isArray(headerNonce) ? headerNonce[0] : headerNonce;
    const rawNonce = headerValue ?? body.nonce;
    if (typeof rawNonce !== "string" || rawNonce.length < 16 || rawNonce.length > 128) {
      publicError(res, 400, "E_CLI_ARGS", "public request requires a 16..128 character nonce", extraHeaders);
      return true;
    }
    const nonceExpires = new Date(nowMs + Math.max(1, Math.trunc(options.nonceTtlMs ?? 10 * 60_000)));
    try {
      await consumePublicNonce(
        options.driver,
        hashText(`${manifest.id}|${rawNonce}`),
        manifest.id,
        nonceExpires,
        now,
      );
    } catch (error) {
      if (error instanceof AccountingError && error.code === "E_CONFLICT") {
        publicError(res, 409, "E_CONFLICT", "duplicate public request nonce", extraHeaders);
        return true;
      }
      throw error;
    }
  }
  let auditCalled = false;
  const audit = async (entry: PublicRouteAuditInput = {}): Promise<void> => {
    auditCalled = true;
    await appendPublicAudit(
      options.driver,
      options,
      manifest.id,
      method,
      normalizePath(route.path),
      {
        ...(entry.eventType !== undefined ? { eventType: entry.eventType } : {}),
        ...(entry.objType !== undefined ? { objType: entry.objType } : {}),
        ...(entry.objId !== undefined ? { objId: entry.objId } : {}),
        summary: entry.summary ?? {
          method,
          path: normalizePath(route.path),
          body,
        },
      },
      now,
    );
  };
  const query: Record<string, string> = {};
  for (const key of new Set(url.searchParams.keys())) {
    const value = url.searchParams.get(key);
    if (value !== null) query[key] = value;
  }
  const requestHeaders: Record<string, string | undefined> = {};
  if (route.allowedHeaders !== undefined) {
    for (const headerName of route.allowedHeaders) {
      const lower = headerName.toLowerCase();
      const raw = req.headers[lower];
      const value = Array.isArray(raw) ? raw[0] : raw;
      if (value !== undefined) requestHeaders[lower] = value;
    }
  } else {
    requestHeaders["content-type"] = req.headers["content-type"] as string | undefined;
    requestHeaders["x-idempotency-nonce"] = req.headers["x-idempotency-nonce"] as string | undefined;
    requestHeaders.origin = origin;
    requestHeaders["user-agent"] = req.headers["user-agent"] as string | undefined;
  }
  const reqCtx: VerticalPublicRequestContext = Object.freeze({
    method,
    path: pathname,
    subPath: normalizePath(subPath),
    params,
    verticalId: manifest.id,
    query,
    headers: Object.freeze(requestHeaders),
    body,
    rawBody,
    clientIpHash: hashText(ip),
    audit,
  });
  const publicPorts = Object.freeze({ driver: options.driver, redactPublicPayload, audit });
  let handler: ClaimedHandler | null = null;
  if (typeof manifest.createPublicRoutes === "function") {
    const table = manifest.createPublicRoutes(publicPorts);
    handler = resolvePublicHandler(table, method, normalizePath(route.path));
  }
  let result: unknown;
  try {
    result = handler
      ? await handler.handler(reqCtx as unknown as Record<string, unknown>, publicPorts)
      : { status: 200, data: {} };
    if (!auditCalled) {
      await audit({
        eventType: `${manifest.id}.public.request`,
        summary: { method, path: normalizePath(route.path), body },
      });
    }
  } catch (error) {
    options.log?.(
      `public route error ${manifest.id} ${method} ${normalizePath(route.path)}: ${
        error instanceof AccountingError ? error.code : "E_CLI_FAILED"
      }`,
    );
    if (error instanceof AccountingError) {
      const status = error.httpStatus >= 400 ? error.httpStatus : error.code === "E_CLI_ARGS" ? 400 : 500;
      publicError(res, status, error.code, error.message, extraHeaders);
      return true;
    }
    publicError(res, 500, "E_CLI_FAILED", "internal public route error", extraHeaders);
    return true;
  }
  if (res.headersSent) return true;
  if (result === undefined || result === null) {
    sendPublicJson(res, 200, { ok: true, data: {} }, extraHeaders);
    return true;
  }
  if (typeof result === "object" && !Array.isArray(result)) {
    const record = result as Record<string, unknown>;
    const status = typeof record.status === "number" ? record.status : 200;
    if (route.responseMode === "html" && typeof record.html === "string") {
      sendPublicHtml(
        res,
        status,
        record.html,
        route.cspPolicy ?? PUBLIC_SECURITY_HEADERS["content-security-policy"]!,
        extraHeaders,
        sanitizeHandlerHeaders(record.headers),
      );
      return true;
    }
    if (record.body !== undefined) {
      sendPublicJson(res, status, record.body, extraHeaders);
      return true;
    }
    if (record.data !== undefined) {
      sendPublicJson(res, status, { ok: true, data: record.data }, extraHeaders);
      return true;
    }
  }
  sendPublicJson(res, 200, { ok: true, data: result }, extraHeaders);
  return true;
}
