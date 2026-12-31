// SPDX-License-Identifier: MIT
// Shared transaction-bound execution context, deterministic step idempotency
// keys, payload-consistency checks and serialization-conflict retry helpers for
// cross-module financial mutations. Business mutations must execute inside a
// single driver transaction using the transaction-bound handle from `ctx.tx`.

import { createHash, randomUUID } from "node:crypto";
import type { StoreDriver, StoreTransaction } from "@shing.wong/sure-store";
import { AccountingError } from "./errors.js";

export interface ExecutionContext {
  /** MUST be the transaction-bound handle from driver.withTransaction(tx => ...), never the root driver. */
  readonly tx: StoreTransaction;
  readonly companyId: string;
  readonly bookId: string;
  readonly actorId: string | null;
  /** Stable caller-supplied idempotency key, independent of per-call tracing operationId. */
  readonly idempotencyKey?: string;
  /** Per-call tracing/operation identifier (defaults to a fresh UUID). */
  readonly operationId: string;
  readonly now: Date;
  /** Portal-only execution must bind hostCustomerId and scope reads to that customer. */
  readonly portalOnly?: boolean;
  readonly hostCustomerId?: string | null;
  readonly actorRoles?: readonly string[];
  readonly actorScopes?: Readonly<Record<string, readonly string[]>>;
}

export interface CreateExecutionContextInput {
  readonly companyId: string;
  readonly bookId: string;
  readonly actorId?: string | null;
  readonly idempotencyKey?: string | null;
  readonly operationId?: string | null;
  readonly now?: Date;
  readonly portalOnly?: boolean;
  readonly hostCustomerId?: string | null;
  readonly actorRoles?: readonly string[];
  readonly actorScopes?: Readonly<Record<string, readonly string[]>>;
}

export interface ExecutionContextRunInput extends Omit<CreateExecutionContextInput, "now"> {
  readonly now?: Date | (() => Date);
}

export interface SerializationRetryOptions {
  /** Total attempts including the first attempt. Defaults to 3. */
  readonly maxAttempts?: number;
  /** Base delay in milliseconds; multiplied by attempt number. Defaults to 10. */
  readonly backoffMs?: number;
  /** Injectable sleep for deterministic tests. */
  readonly sleep?: (ms: number) => Promise<void>;
}

function requireIdentifier(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new AccountingError("E_CLI_ARGS", `${label} is required`);
  }
  return value.trim();
}

function normalizeOptionalText(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new AccountingError("E_CLI_ARGS", `${label} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new AccountingError("E_CLI_ARGS", `${label} contains control characters`);
  }
  return trimmed;
}

/**
 * Reject root driver handles and other non-transaction objects. A transaction
 * handle has query/execute plus engineName/bindingName and none of the root
 * driver lifecycle methods (withTransaction/schemaVersion/close).
 */
export function assertTransactionScoped(tx: unknown): asserts tx is StoreTransaction {
  if (!tx || typeof tx !== "object") {
    throw new AccountingError("E_CLI_ARGS", "ExecutionContext.tx must be a transaction-scoped handle");
  }
  const handle = tx as Partial<StoreTransaction> & Record<string, unknown>;
  if (typeof handle.query !== "function" || typeof handle.execute !== "function") {
    throw new AccountingError("E_CLI_ARGS", "ExecutionContext.tx must expose query() and execute()");
  }
  if (
    typeof handle.withTransaction === "function" ||
    typeof handle.schemaVersion === "function" ||
    typeof handle.close === "function"
  ) {
    throw new AccountingError(
      "E_CLI_ARGS",
      "ExecutionContext.tx must be a transaction-scoped handle, not the root StoreDriver",
    );
  }
}

export function createExecutionContext(tx: StoreTransaction, input: CreateExecutionContextInput): ExecutionContext {
  assertTransactionScoped(tx);
  const companyId = requireIdentifier(input.companyId, "companyId");
  const bookId = requireIdentifier(input.bookId, "bookId");
  const idempotencyKey = normalizeOptionalText(input.idempotencyKey, "idempotencyKey");
  const explicitOperationId = normalizeOptionalText(input.operationId, "operationId");
  const operationId = explicitOperationId ?? randomUUID();
  const now = input.now instanceof Date ? input.now : new Date();
  const hostCustomerId = normalizeOptionalText(input.hostCustomerId, "hostCustomerId");
  const actorScopes = input.actorScopes === undefined
    ? undefined
    : Object.freeze(
        Object.fromEntries(
          Object.entries(input.actorScopes).map(([key, values]) => [
            key,
            Object.freeze(values.map((value) => String(value))),
          ]),
        ),
      );
  return {
    tx,
    companyId,
    bookId,
    actorId: input.actorId ?? null,
    ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
    operationId,
    now,
    ...(input.portalOnly === true ? { portalOnly: true } : {}),
    ...(hostCustomerId !== undefined ? { hostCustomerId } : {}),
    ...(input.actorRoles !== undefined ? { actorRoles: Object.freeze([...input.actorRoles]) } : {}),
    ...(actorScopes !== undefined ? { actorScopes } : {}),
  };
}

/**
 * Deterministically derive a per-step idempotency key from a stable caller
 * base key (for example `${key}:invoice`, `${key}:stock-issue:<lineNo>`).
 */
export function deriveStepIdempotencyKey(
  baseKey: string | null | undefined,
  step: string,
): string | undefined {
  const base = normalizeOptionalText(baseKey, "baseKey");
  const suffix = requireIdentifier(step, "step");
  if (!base) return undefined;
  if (/[\u0000-\u001f\u007f]/.test(suffix)) {
    throw new AccountingError("E_CLI_ARGS", "step contains control characters");
  }
  return `${base}:${suffix}`;
}

function canonicalValue(value: unknown, seen: Set<unknown>): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return { $bigint: value.toString() };
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return { $number: String(value) };
    return value;
  }
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (value instanceof Date) return { $date: value.toISOString() };
  if (value instanceof Uint8Array) {
    return { $bytes: Buffer.from(value).toString("base64") };
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new AccountingError("E_CLI_ARGS", "idempotency payload contains a cycle");
    seen.add(value);
    const out = value.map((entry) => canonicalValue(entry, seen));
    seen.delete(value);
    return out;
  }
  if (typeof value === "object") {
    if (seen.has(value)) throw new AccountingError("E_CLI_ARGS", "idempotency payload contains a cycle");
    seen.add(value);
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const child = record[key];
      if (child === undefined) continue;
      out[key] = canonicalValue(child, seen);
    }
    seen.delete(value);
    return out;
  }
  return String(value);
}

/** Deterministic canonical JSON for financial payload comparison. */
export function canonicalIdempotencyPayload(payload: unknown): string {
  return JSON.stringify(canonicalValue(payload, new Set()));
}

export function fingerprintIdempotencyPayload(payload: unknown): string {
  return createHash("sha256").update(canonicalIdempotencyPayload(payload), "utf8").digest("hex");
}

/**
 * Enforce stable idempotency-key payload consistency. Reusing a key with
 * different financial inputs fails closed with 409 E_CONFLICT. Callers invoke
 * this after locating an existing row/replay by the same key.
 */
export function assertIdempotencyPayloadConsistency(
  key: string | null | undefined,
  existingPayload: unknown,
  incomingPayload: unknown,
): void {
  if (key === null || key === undefined || key === "") return;
  if (existingPayload === undefined) return;
  const previous = canonicalIdempotencyPayload(existingPayload);
  const incoming = canonicalIdempotencyPayload(incomingPayload);
  if (previous !== incoming) {
    throw new AccountingError(
      "E_CONFLICT",
      `idempotency key "${key}" was reused with a different financial payload`,
      { idempotencyKey: key },
    );
  }
}

export const assertIdempotencyPayloadMatches = assertIdempotencyPayloadConsistency;

function isBusinessError(error: unknown): boolean {
  if (error instanceof AccountingError) return true;
  if (error && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.startsWith("E_")) return true;
    const cause = (error as { cause?: unknown }).cause;
    if (cause !== undefined && cause !== error && isBusinessError(cause)) return true;
  }
  return false;
}

/** True only for transient database serialization/busy conflicts that are safe to retry. */
export function isTransientSerializationConflict(error: unknown): boolean {
  if (!error || isBusinessError(error)) return false;
  const visited = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === "object" && !visited.has(current)) {
    visited.add(current);
    const record = current as {
      code?: unknown;
      errcode?: unknown;
      errno?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    const code = record.code === undefined ? "" : String(record.code);
    if (code.startsWith("E_")) return false;
    if (
      code === "40001" ||
      code === "40P01" ||
      code.includes("SQLITE_BUSY") ||
      code.includes("SQLITE_LOCKED")
    ) {
      return true;
    }
    const numericCode = Number(record.errcode ?? record.errno);
    if (numericCode === 5 || numericCode === 6) return true;
    const message = typeof record.message === "string" ? record.message : "";
    if (
      /SQLITE_BUSY|SQLITE_LOCKED|database (?:table )?is locked|could not serialize access|serialization failure|deadlock detected|restart transaction/i.test(
        message,
      )
    ) {
      return true;
    }
    current = record.cause;
  }
  return false;
}

/**
 * Retry a top-level transactional operation on transient DB serialization/busy
 * conflicts only. Business-rule errors (including AccountingError E_CONFLICT)
 * are never retried.
 */
export async function runWithSerializationRetry<T>(
  operation: (attempt: number) => Promise<T> | T,
  options: SerializationRetryOptions = {},
): Promise<T> {
  const maxAttempts = Math.max(1, Math.trunc(options.maxAttempts ?? 3));
  const backoffMs = Math.max(0, options.backoffMs ?? 10);
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms)));
  let attempt = 0;
  while (true) {
    attempt += 1;
    try {
      return await operation(attempt);
    } catch (error) {
      if (attempt >= maxAttempts || !isTransientSerializationConflict(error)) throw error;
      await sleep(backoffMs * attempt);
    }
  }
}

/** Open one transaction, construct the ExecutionContext and run `fn` with bounded serialization retry. */
export async function runInExecutionContext<T>(
  driver: StoreDriver,
  input: ExecutionContextRunInput,
  fn: (ctx: ExecutionContext) => Promise<T> | T,
  options: SerializationRetryOptions = {},
): Promise<T> {
  return runWithSerializationRetry(
    async () =>
      driver.withTransaction(async (tx) => {
        const nowValue =
          typeof input.now === "function" ? input.now() : input.now instanceof Date ? input.now : new Date();
        const ctx = createExecutionContext(tx, {
          companyId: input.companyId,
          bookId: input.bookId,
          ...(input.actorId !== undefined ? { actorId: input.actorId } : {}),
          ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
          ...(input.operationId !== undefined ? { operationId: input.operationId } : {}),
          ...(input.portalOnly !== undefined ? { portalOnly: input.portalOnly } : {}),
          ...(input.hostCustomerId !== undefined ? { hostCustomerId: input.hostCustomerId } : {}),
          ...(input.actorRoles !== undefined ? { actorRoles: input.actorRoles } : {}),
          ...(input.actorScopes !== undefined ? { actorScopes: input.actorScopes } : {}),
          now: nowValue,
        });
        return fn(ctx);
      }),
    options,
  );
}
