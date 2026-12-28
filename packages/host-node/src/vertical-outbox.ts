// SPDX-License-Identifier: MIT
// Transactional Mode B vertical accounting outbox, lease worker, HTTP adapter,
// dead-letter replay and event/control-account reconciliation.

import { createHash } from "node:crypto";
import {
  normalizeRational,
  parseRational,
  subRational,
  type RationalAmount,
} from "@shing.wong/sure-accounting-model";
import type { StoreDriver, StoreExecutor } from "@shing.wong/sure-store";
import { AccountingError } from "./errors.js";
import { placeholderFor } from "./driver.js";
import { newId } from "./schema.js";
import { assertTransactionScoped, type ExecutionContext } from "./tx-context.js";
import { normalizeServiceJournalRequest } from "./service-journals.js";
import { createAccountingStore } from "./store.js";
import { appendAuditEventInTransaction } from "./audit-chain.js";

export interface OutboxEntry {
  readonly id: string;
  readonly companyId: string;
  readonly bookId: string;
  readonly verticalId: string;
  readonly sourceEventId: string;
  readonly idempotencyKey: string;
  readonly payloadSha256: string;
  readonly payload: Record<string, unknown>;
  readonly status: "pending" | "sending" | "posted" | "failed" | "dead_letter";
  readonly attempts: number;
  readonly nextAttemptAt: string;
  readonly leaseOwner: string | null;
  readonly leaseExpiresAt: string | null;
  readonly remoteTxId: string | null;
  readonly lastErrorCode: string | null;
  readonly lastErrorMessage: string | null;
  readonly postedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface OutboxEnqueueResult extends OutboxEntry {
  readonly replayed: boolean;
}

export interface OutboxAdapter {
  postJournal(input: Record<string, unknown>): Promise<Record<string, unknown>>;
  getJournalByIdempotencyKey(input: {
    readonly companyId: string;
    readonly bookId: string;
    readonly idempotencyKey: string;
  }): Promise<Record<string, unknown> | null>;
}

export class OutboxHttpError extends Error {
  readonly status: number | undefined;
  readonly code: string;

  constructor(message: string, status: number | undefined, code: string) {
    super(message);
    this.name = "OutboxHttpError";
    this.status = status;
    this.code = code;
  }
}

const ALLOWED_JOURNAL_KEYS = new Set([
  "companyId",
  "bookId",
  "verticalId",
  "sourceEventId",
  "idempotencyKey",
  "entryDate",
  "currency",
  "description",
  "splits",
]);
const ALLOWED_SPLIT_KEYS = new Set([
  "accountCode",
  "direction",
  "amount",
  "memo",
  "account",
  "value",
  "num",
  "denom",
  "debit",
  "credit",
]);
const PII_PATTERNS: readonly RegExp[] = [
  /\b\d{3}-\d{2}-\d{4}\b/,
  /\b\d{2}-\d{7}\b/,
  /\b\d{9}\b/,
];

function argsError(message: string): never {
  throw new AccountingError("E_CLI_ARGS", message);
}

function scanForPii(value: unknown, path = "payload"): void {
  if (typeof value === "string") {
    for (const pattern of PII_PATTERNS) {
      if (pattern.test(value)) {
        argsError(`${path} appears to contain PII or payment-account identifiers`);
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) scanForPii(value[index], `${path}[${index}]`);
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      scanForPii(child, `${path}.${key}`);
    }
  }
}

function guardMinimalJournalPayload(input: Record<string, unknown>): void {
  for (const key of Object.keys(input)) {
    if (!ALLOWED_JOURNAL_KEYS.has(key)) {
      argsError(`unexpected journal field "${key}"; only minimal non-PII financial fields are allowed`);
    }
  }
  if (!Array.isArray(input.splits)) argsError("splits must be an array");
  for (let index = 0; index < input.splits.length; index += 1) {
    const split = input.splits[index];
    if (!split || typeof split !== "object" || Array.isArray(split)) {
      argsError(`splits[${index}] must be an object`);
    }
    for (const key of Object.keys(split as Record<string, unknown>)) {
      if (!ALLOWED_SPLIT_KEYS.has(key)) {
        argsError(`unexpected split field "${key}" in splits[${index}]`);
      }
    }
  }
  scanForPii({
    description: input.description,
    splits: (input.splits as unknown[]).map((split) => ({
      accountCode: (split as Record<string, unknown>).accountCode ?? (split as Record<string, unknown>).account,
      memo: (split as Record<string, unknown>).memo,
    })),
  });
}

function resolveNow(now: Date | (() => Date) | undefined): Date {
  if (typeof now === "function") return now();
  if (now instanceof Date) return new Date(now.getTime());
  return new Date();
}

function parsePayloadJson(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return { ...(value as Record<string, unknown>) };
  }
  return {};
}

function mapOutboxRow(row: Record<string, unknown>): OutboxEntry {
  const entry: OutboxEntry = {
    id: String(row.id),
    companyId: String(row.company_id),
    bookId: String(row.book_id),
    verticalId: String(row.vertical_id),
    sourceEventId: String(row.source_event_id),
    idempotencyKey: String(row.idempotency_key),
    payloadSha256: String(row.payload_sha256),
    payload: parsePayloadJson(row.payload_json),
    status: String(row.status) as OutboxEntry["status"],
    attempts: Number(row.attempts ?? 0),
    nextAttemptAt: String(row.next_attempt_at),
    leaseOwner: row.lease_owner == null ? null : String(row.lease_owner),
    leaseExpiresAt: row.lease_expires_at == null ? null : String(row.lease_expires_at),
    remoteTxId: row.remote_tx_id == null ? null : String(row.remote_tx_id),
    lastErrorCode: row.last_error_code == null ? null : String(row.last_error_code),
    lastErrorMessage: row.last_error_message == null ? null : String(row.last_error_message),
    postedAt: row.posted_at == null ? null : String(row.posted_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
  return entry;
}

function uniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { code?: unknown; errcode?: unknown; message?: unknown };
  if (String(record.code ?? "") === "23505") return true;
  if (Number(record.errcode ?? 0) === 2067) return true;
  return /unique constraint|duplicate key/i.test(String(record.message ?? ""));
}

export async function enqueueOutboxJournal(
  ctx: ExecutionContext,
  input: Record<string, unknown>,
): Promise<OutboxEnqueueResult> {
  assertTransactionScoped(ctx.tx);
  if (!input || typeof input !== "object" || Array.isArray(input)) argsError("outbox journal input must be an object");
  guardMinimalJournalPayload(input);
  const request = normalizeServiceJournalRequest(input, {
    companyId: ctx.companyId,
    bookId: ctx.bookId,
  });
  const { canonical, idempotencyKey, payloadSha256 } = request;
  const tx = ctx.tx;
  const p = (index: number) => placeholderFor(tx as never, index);
  const nowIso = new Date(ctx.now).toISOString();

  const byKeyRows = await tx.query(
    `SELECT * FROM vertical_accounting_outbox WHERE company_id = ${p(1)} AND book_id = ${p(2)} AND idempotency_key = ${p(3)} LIMIT 1`,
    [canonical.companyId, canonical.bookId, idempotencyKey],
  );
  const bySourceRows = await tx.query(
    `SELECT * FROM vertical_accounting_outbox WHERE company_id = ${p(1)} AND book_id = ${p(2)} AND vertical_id = ${p(3)} AND source_event_id = ${p(4)} LIMIT 1`,
    [canonical.companyId, canonical.bookId, canonical.verticalId, canonical.sourceEventId],
  );
  const byKey = byKeyRows[0];
  const bySource = bySourceRows[0];
  if (byKey) {
    if (
      String(byKey.vertical_id) === canonical.verticalId &&
      String(byKey.source_event_id) === canonical.sourceEventId &&
      String(byKey.payload_sha256) === payloadSha256
    ) {
      return { ...mapOutboxRow(byKey), replayed: true } as OutboxEnqueueResult;
    }
    throw new AccountingError(
      "E_CONFLICT",
      `idempotency key "${idempotencyKey}" was already enqueued with a different payload or source event`,
      { idempotencyKey, verticalId: canonical.verticalId, sourceEventId: canonical.sourceEventId },
    );
  }
  if (bySource) {
    throw new AccountingError(
      "E_CONFLICT",
      `source event "${canonical.sourceEventId}" was already enqueued under a different idempotency key or payload`,
      {
        verticalId: canonical.verticalId,
        sourceEventId: canonical.sourceEventId,
        idempotencyKey: String(bySource.idempotency_key),
      },
    );
  }
  const id = newId();
  try {
    const values = [
      id,
      canonical.companyId,
      canonical.bookId,
      canonical.verticalId,
      canonical.sourceEventId,
      idempotencyKey,
      payloadSha256,
      JSON.stringify(canonical),
      "pending",
      0,
      nowIso,
      null,
      null,
      null,
      null,
      null,
      null,
      nowIso,
      nowIso,
    ];
    const marks = values.map((_, index) => p(index + 1)).join(", ");
    await tx.execute(
      `INSERT INTO vertical_accounting_outbox (id, company_id, book_id, vertical_id, source_event_id, idempotency_key, payload_sha256, payload_json, status, attempts, next_attempt_at, lease_owner, lease_expires_at, remote_tx_id, last_error_code, last_error_message, posted_at, created_at, updated_at) VALUES (${marks})`,
      values as never[],
    );
  } catch (error) {
    if (uniqueViolation(error)) {
      throw new AccountingError(
        "E_CONFLICT",
        "outbox entry violates an idempotency or source-event uniqueness constraint",
        { idempotencyKey, verticalId: canonical.verticalId, sourceEventId: canonical.sourceEventId },
        { cause: error },
      );
    }
    throw error;
  }
  const rows = await tx.query(`SELECT * FROM vertical_accounting_outbox WHERE id = ${p(1)}`, [id]);
  return { ...mapOutboxRow(rows[0]!), replayed: false } as OutboxEnqueueResult;
}

export async function claimOutboxBatch(
  driver: StoreDriver,
  options: {
    readonly workerId: string;
    readonly leaseMs: number;
    readonly limit?: number;
    readonly now?: Date | (() => Date);
  },
): Promise<readonly OutboxEntry[]> {
  const workerId = String(options.workerId ?? "").trim();
  if (!workerId) argsError("workerId is required");
  if (!Number.isInteger(options.leaseMs) || options.leaseMs < 1) argsError("leaseMs must be a positive integer");
  const limit = Math.trunc(options.limit ?? 50);
  if (limit < 1 || limit > 1000) argsError("limit must be between 1 and 1000");
  const nowDate = resolveNow(options.now);
  const nowMs = nowDate.getTime();
  const nowIso = nowDate.toISOString();
  const leaseExpires = new Date(nowMs + options.leaseMs).toISOString();
  const claimedIds = await driver.withTransaction(async (tx) => {
    const p = (index: number) => placeholderFor(tx as never, index);
    const lockClause = driver.engineName === "postgres" ? " FOR UPDATE SKIP LOCKED" : "";
    const candidates = await tx.query(
      `SELECT id FROM vertical_accounting_outbox WHERE (status = ${p(1)}) OR (status = ${p(2)} AND next_attempt_at <= ${p(3)}) OR (status = ${p(4)} AND (lease_expires_at IS NULL OR lease_expires_at <= ${p(5)})) ORDER BY created_at, id LIMIT ${p(6)}${lockClause}`,
      ["pending", "failed", nowIso, "sending", nowIso, limit] as never[],
    );
    const ids: string[] = [];
    for (const row of candidates) {
      const id = String(row.id);
      const updated = await tx.execute(
        `UPDATE vertical_accounting_outbox SET status = ${p(1)}, lease_owner = ${p(2)}, lease_expires_at = ${p(3)}, updated_at = ${p(4)} WHERE id = ${p(5)} AND ((status = ${p(6)}) OR (status = ${p(7)} AND next_attempt_at <= ${p(8)}) OR (status = ${p(9)} AND (lease_expires_at IS NULL OR lease_expires_at <= ${p(10)})))`,
        [
          "sending",
          workerId,
          leaseExpires,
          nowIso,
          id,
          "pending",
          "failed",
          nowIso,
          "sending",
          nowIso,
        ] as never[],
      );
      if (updated.affectedRows === 1) {
        ids.push(id);
        if (ids.length >= limit) break;
      }
    }
    return ids;
  });
  if (claimedIds.length === 0) return [];
  const p = (index: number) => placeholderFor(driver, index);
  const marks = claimedIds.map((id) => p(claimedIds.indexOf(id) + 1)).join(", ");
  const rows = await driver.query(
    `SELECT * FROM vertical_accounting_outbox WHERE id IN (${marks}) ORDER BY created_at, id`,
    claimedIds as never[],
  );
  return rows.map((row) => mapOutboxRow(row));
}

function errorStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const record = error as {
    status?: unknown;
    statusCode?: unknown;
    httpStatus?: unknown;
    response?: { status?: unknown };
  };
  for (const candidate of [record.status, record.statusCode, record.httpStatus, record.response?.status]) {
    if (typeof candidate === "number" && Number.isFinite(candidate)) return candidate;
  }
  return undefined;
}

function errorCode(error: unknown): string {
  if (error && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) return code;
  }
  return "E_OUTBOX_DEAD_LETTER";
}

const PERMANENT_OUTBOX_CODES = new Set([
  "E_CLI_ARGS",
  "E_AUTH_DENIED",
  "E_CONFLICT",
  "E_MODULE_DISABLED",
  "E_ACCOUNT_NOT_FOUND",
  "E_ACCOUNT_ARCHIVED",
  "E_PLACEHOLDER_ACCOUNT",
  "E_UNBALANCED_TX",
  "E_PERIOD_CLOSED",
]);

function isPermanentError(error: unknown): boolean {
  const status = errorStatus(error);
  if (status !== undefined && [400, 403, 404, 409, 422].includes(status)) return true;
  if (error instanceof AccountingError && PERMANENT_OUTBOX_CODES.has(error.code)) return true;
  return PERMANENT_OUTBOX_CODES.has(errorCode(error));
}

function isAmbiguousError(error: unknown): boolean {
  const status = errorStatus(error);
  if (status !== undefined) return status >= 500 || status === 408 || status === 504;
  if (!error || typeof error !== "object") return false;
  const record = error as { name?: unknown; code?: unknown; message?: unknown };
  const name = String(record.name ?? "");
  const code = String(record.code ?? "");
  const message = String(record.message ?? "");
  return (
    /AbortError|TimeoutError|FetchError|NetworkError/i.test(name) ||
    /ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|UND_ERR|ABORT_ERR/i.test(code) ||
    /timeout|timed out|network|socket|connection reset|fetch failed/i.test(message)
  );
}

async function loadOutboxRow(driver: StoreDriver, id: string): Promise<OutboxEntry> {
  const rows = await driver.query(
    `SELECT * FROM vertical_accounting_outbox WHERE id = ${placeholderFor(driver, 1)}`,
    [id],
  );
  if (!rows[0]) throw new AccountingError("E_NOT_FOUND", `outbox entry "${id}" not found`);
  return mapOutboxRow(rows[0]);
}

export async function processOutboxEntry(
  driver: StoreDriver,
  entry: OutboxEntry,
  adapter: OutboxAdapter,
  options: {
    readonly workerId: string;
    readonly now?: Date | (() => Date);
    readonly maxAttempts?: number;
    readonly baseBackoffMs?: number;
  },
): Promise<OutboxEntry> {
  if (!entry || typeof entry !== "object" || !entry.id) argsError("outbox entry is required");
  const workerId = String(options.workerId ?? "").trim();
  if (!workerId) argsError("workerId is required");
  const nowDate = resolveNow(options.now);
  const nowIso = nowDate.toISOString();
  const maxAttempts = Math.max(1, Math.trunc(options.maxAttempts ?? 5));
  const baseBackoffMs = Math.max(0, Math.trunc(options.baseBackoffMs ?? 1000));
  const p = (index: number) => placeholderFor(driver, index);
  const attemptNumber = entry.attempts + 1;
  const assertLeaseUpdate = (result: { readonly affectedRows: number }, operation: string): void => {
    if (result.affectedRows !== 1) {
      throw new AccountingError(
        "E_CONFLICT",
        `outbox lease lost before ${operation}`,
        { entryId: entry.id, workerId },
      );
    }
  };
  const beginResult = await driver.execute(
    `UPDATE vertical_accounting_outbox SET attempts = attempts + 1, updated_at = ${p(1)} WHERE id = ${p(2)} AND status = 'sending' AND lease_owner = ${p(3)}`,
    [nowIso, entry.id, workerId] as never[],
  );
  assertLeaseUpdate(beginResult, "attempt start");

  const markPosted = async (remoteTxId: string, attempts = attemptNumber): Promise<OutboxEntry> => {
    const result = await driver.execute(
      `UPDATE vertical_accounting_outbox SET status = 'posted', remote_tx_id = ${p(1)}, posted_at = ${p(2)}, attempts = ${p(3)}, lease_owner = NULL, lease_expires_at = NULL, last_error_code = NULL, last_error_message = NULL, updated_at = ${p(4)} WHERE id = ${p(5)} AND status = 'sending' AND lease_owner = ${p(6)}`,
      [remoteTxId, nowIso, attempts, nowIso, entry.id, workerId] as never[],
    );
    assertLeaseUpdate(result, "mark posted");
    return loadOutboxRow(driver, entry.id);
  };
  const markDeadLetter = async (code: string, message: string, attempts = attemptNumber): Promise<OutboxEntry> => {
    const result = await driver.execute(
      `UPDATE vertical_accounting_outbox SET status = 'dead_letter', attempts = ${p(1)}, lease_owner = NULL, lease_expires_at = NULL, last_error_code = ${p(2)}, last_error_message = ${p(3)}, updated_at = ${p(4)} WHERE id = ${p(5)} AND status = 'sending' AND lease_owner = ${p(6)}`,
      [attempts, code, message.slice(0, 1000), nowIso, entry.id, workerId] as never[],
    );
    assertLeaseUpdate(result, "mark dead_letter");
    return loadOutboxRow(driver, entry.id);
  };
  const markRetry = async (error: unknown, attempts = attemptNumber): Promise<OutboxEntry> => {
    const code = errorCode(error);
    const message = error instanceof Error ? error.message : String(error);
    if (attempts >= maxAttempts) return markDeadLetter(code, message, attempts);
    const delay = baseBackoffMs * 2 ** Math.max(0, attempts - 1);
    const nextAttempt = new Date(nowDate.getTime() + delay).toISOString();
    const result = await driver.execute(
      `UPDATE vertical_accounting_outbox SET status = 'failed', attempts = ${p(1)}, next_attempt_at = ${p(2)}, lease_owner = NULL, lease_expires_at = NULL, last_error_code = ${p(3)}, last_error_message = ${p(4)}, updated_at = ${p(5)} WHERE id = ${p(6)} AND status = 'sending' AND lease_owner = ${p(7)}`,
      [attempts, nextAttempt, code, message.slice(0, 1000), nowIso, entry.id, workerId] as never[],
    );
    assertLeaseUpdate(result, "mark retry");
    return loadOutboxRow(driver, entry.id);
  };

  const probeRemote = async (): Promise<{ readonly found: boolean; readonly result?: OutboxEntry }> => {
    let remote: Record<string, unknown> | null;
    try {
      remote = await adapter.getJournalByIdempotencyKey({
        companyId: entry.companyId,
        bookId: entry.bookId,
        idempotencyKey: entry.idempotencyKey,
      });
    } catch (error) {
      if (isPermanentError(error)) {
        return {
          found: true,
          result: await markDeadLetter(errorCode(error), error instanceof Error ? error.message : String(error), attemptNumber),
        };
      }
      return { found: true, result: await markRetry(error, attemptNumber) };
    }
    if (!remote) return { found: false };
    const remoteHash = typeof remote.payloadSha256 === "string" ? remote.payloadSha256 : "";
    if (remoteHash !== entry.payloadSha256) {
      return {
        found: true,
        result: await markDeadLetter(
          "E_CONFLICT",
          "remote journal exists with a mismatched payloadSha256",
          attemptNumber,
        ),
      };
    }
    const remoteTxId =
      typeof remote.transactionId === "string"
        ? remote.transactionId
        : typeof remote.remoteTxId === "string"
          ? remote.remoteTxId
          : typeof remote.id === "string"
            ? remote.id
            : "";
    if (!remoteTxId) {
      return {
        found: true,
        result: await markDeadLetter("E_OUTBOX_DEAD_LETTER", "remote journal receipt is missing transactionId", attemptNumber),
      };
    }
    return { found: true, result: await markPosted(remoteTxId, attemptNumber) };
  };

  if (entry.attempts > 0) {
    const probed = await probeRemote();
    if (probed.found) return probed.result!;
  }

  const postInput = {
    ...entry.payload,
    companyId: entry.companyId,
    bookId: entry.bookId,
    verticalId: entry.verticalId,
    sourceEventId: entry.sourceEventId,
    idempotencyKey: entry.idempotencyKey,
  };
  try {
    const receipt = await adapter.postJournal(postInput);
    const remoteTxId =
      typeof receipt.transactionId === "string"
        ? receipt.transactionId
        : typeof receipt.remoteTxId === "string"
          ? receipt.remoteTxId
          : typeof receipt.id === "string"
            ? receipt.id
            : "";
    if (!remoteTxId) {
      return markRetry(new Error("remote POST response missing transactionId"));
    }
    const receiptHash = typeof receipt.payloadSha256 === "string" ? receipt.payloadSha256 : entry.payloadSha256;
    if (receiptHash !== entry.payloadSha256) {
      return markDeadLetter("E_CONFLICT", "remote POST receipt payloadSha256 mismatch");
    }
    return markPosted(remoteTxId);
  } catch (error) {
    if (isPermanentError(error)) {
      return markDeadLetter(errorCode(error), error instanceof Error ? error.message : String(error));
    }
    if (isAmbiguousError(error) || errorStatus(error) === undefined) {
      const probed = await probeRemote();
      if (probed.found) return probed.result!;
    }
    return markRetry(error);
  }
}

export async function replayDeadLetterEntry(
  ctx: ExecutionContext,
  input: { readonly entryId: string; readonly mfaVerified: boolean },
): Promise<OutboxEntry> {
  assertTransactionScoped(ctx.tx);
  if (!ctx.actorId || typeof ctx.actorId !== "string" || ctx.actorId.trim() === "" || input.mfaVerified !== true) {
    throw new AccountingError("E_MFA_REQUIRED", "dead-letter replay requires an authenticated actor and MFA verification");
  }
  const p = (index: number) => placeholderFor(ctx.tx as never, index);
  const rows = await ctx.tx.query(
    `SELECT * FROM vertical_accounting_outbox WHERE id = ${p(1)} AND company_id = ${p(2)} LIMIT 1`,
    [input.entryId, ctx.companyId] as never[],
  );
  const row = rows[0];
  if (!row) throw new AccountingError("E_NOT_FOUND", `outbox entry "${input.entryId}" not found`);
  if (String(row.status) !== "dead_letter") {
    throw new AccountingError("E_CONFLICT", `outbox entry "${input.entryId}" is not dead_letter`);
  }
  const nowIso = new Date(ctx.now).toISOString();
  await ctx.tx.execute(
    `UPDATE vertical_accounting_outbox SET status = 'pending', attempts = 0, next_attempt_at = ${p(1)}, lease_owner = NULL, lease_expires_at = NULL, last_error_code = NULL, last_error_message = NULL, updated_at = ${p(2)} WHERE id = ${p(3)} AND company_id = ${p(4)} AND status = 'dead_letter'`,
    [nowIso, nowIso, input.entryId, ctx.companyId] as never[],
  );
  await appendAuditEventInTransaction(ctx.tx, {
    companyId: String(row.company_id),
    actorUserId: ctx.actorId,
    actorRole: "service_principal_replay",
    eventType: "outbox.dead_letter_replayed",
    objType: "vertical_accounting_outbox",
    objId: input.entryId,
    summary: {
      entryId: input.entryId,
      companyId: String(row.company_id),
      bookId: String(row.book_id),
      verticalId: String(row.vertical_id),
      sourceEventId: String(row.source_event_id),
      idempotencyKey: String(row.idempotency_key),
      mfaVerified: true,
    },
    occurredAt: nowIso,
  });
  return loadOutboxRowAfterTx(ctx.tx as unknown as StoreExecutor, input.entryId);
}

async function loadOutboxRowAfterTx(executor: StoreExecutor, id: string): Promise<OutboxEntry> {
  const rows = await executor.query(
    `SELECT * FROM vertical_accounting_outbox WHERE id = ${placeholderFor(executor as never, 1)}`,
    [id],
  );
  if (!rows[0]) throw new AccountingError("E_NOT_FOUND", `outbox entry "${id}" not found`);
  return mapOutboxRow(rows[0]);
}

export async function prunePostedOutbox(
  driver: StoreDriver,
  options: { readonly olderThanIso: string; readonly companyId?: string },
): Promise<number> {
  const older = Date.parse(options.olderThanIso);
  if (!options.olderThanIso || !Number.isFinite(older)) argsError("olderThanIso must be a valid timestamp");
  const p = (index: number) => placeholderFor(driver, index);
  const params: string[] = ["posted", options.olderThanIso];
  let sql = `DELETE FROM vertical_accounting_outbox WHERE status = ${p(1)} AND posted_at IS NOT NULL AND posted_at < ${p(2)}`;
  if (options.companyId) {
    params.push(options.companyId);
    sql += ` AND company_id = ${p(3)}`;
  }
  const result = await driver.execute(sql, params as never[]);
  return result.affectedRows;
}

export class HttpAccountingAdapter implements OutboxAdapter {
  private readonly baseUrl: string;
  private readonly serviceToken: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: {
    readonly baseUrl: string;
    readonly serviceToken: string;
    readonly timeoutMs?: number;
    readonly fetch?: typeof fetch;
  }) {
    this.baseUrl = String(options.baseUrl ?? "").replace(/\/+$/, "");
    this.serviceToken = String(options.serviceToken ?? "");
    if (!this.baseUrl) argsError("baseUrl is required for HttpAccountingAdapter");
    if (!this.serviceToken) argsError("serviceToken is required for HttpAccountingAdapter");
    this.timeoutMs = Math.max(1, Math.trunc(options.timeoutMs ?? 10_000));
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.fetchImpl(`${this.baseUrl}${path}`, {
        ...init,
        signal: controller.signal,
        headers: {
          accept: "application/json",
          authorization: `Bearer ${this.serviceToken}`,
          ...(init.headers ?? {}),
        },
      });
    } catch (error) {
      const aborted = error && typeof error === "object" && (error as { name?: string }).name === "AbortError";
      if (aborted) {
        throw new OutboxHttpError("outbox HTTP request timed out", undefined, "E_TIMEOUT");
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private async parseResponse(response: Response): Promise<Record<string, unknown>> {
    let body: Record<string, unknown> = {};
    try {
      body = (await response.json()) as Record<string, unknown>;
    } catch {
      body = {};
    }
    if (!response.ok || body.ok === false) {
      const code = typeof body.code === "string" ? body.code : `HTTP_${response.status}`;
      const message = typeof body.error === "string" ? body.error : `service journal request failed (${response.status})`;
      throw new OutboxHttpError(message, response.status, code);
    }
    if (body.data && typeof body.data === "object" && !Array.isArray(body.data)) {
      return body.data as Record<string, unknown>;
    }
    return body;
  }

  async postJournal(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const response = await this.request("/api/v1/service-journals", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    });
    return this.parseResponse(response);
  }

  async getJournalByIdempotencyKey(input: {
    readonly companyId: string;
    readonly bookId: string;
    readonly idempotencyKey: string;
  }): Promise<Record<string, unknown> | null> {
    const query = new URLSearchParams();
    if (input.bookId) query.set("bookId", input.bookId);
    const suffix = query.toString() ? `?${query.toString()}` : "";
    const response = await this.request(
      `/api/v1/service-journals/${encodeURIComponent(input.idempotencyKey)}${suffix}`,
      { method: "GET" },
    );
    if (response.status === 404) return null;
    return this.parseResponse(response);
  }
}

export interface VerticalSourceEvent {
  readonly sourceEventId: string;
  readonly idempotencyKey: string;
  readonly payloadSha256: string;
  readonly verticalId?: string;
}

export interface WormReceiptInput {
  readonly sourceEventId?: string;
  readonly idempotencyKey?: string;
  readonly wormEntryHash?: string | null;
  readonly entryHash?: string | null;
}

export interface ControlAccountExpectation {
  readonly accountCode: string;
  readonly expected: unknown;
}

export interface ReconcileControlAccountVariance {
  readonly accountCode: string;
  readonly expected: { readonly num: string; readonly denom: string };
  readonly actual: { readonly num: string; readonly denom: string };
  readonly variance: { readonly num: string; readonly denom: string };
}

export interface ReconcileHashMismatch {
  readonly source: "outbox" | "posting" | "worm";
  readonly sourceEventId: string;
  readonly field: string;
  readonly expected: string | null;
  readonly actual: string | null;
}

export interface ReconcileResult {
  readonly ok: boolean;
  readonly missingInOutbox: readonly string[];
  readonly missingInGl: readonly string[];
  readonly missingInWorm: readonly string[];
  readonly hashMismatches: readonly ReconcileHashMismatch[];
  readonly deadLetterCount: number;
  readonly controlAccountVariances: readonly ReconcileControlAccountVariance[];
}

function normalizeControlExpectations(input: {
  readonly controlAccounts?: readonly ControlAccountExpectation[] | Readonly<Record<string, unknown>>;
  readonly controlAccountExpectations?: readonly ControlAccountExpectation[];
  readonly expectedControlAccounts?: readonly ControlAccountExpectation[] | Readonly<Record<string, unknown>>;
}): ControlAccountExpectation[] {
  const source = input.controlAccountExpectations ?? input.controlAccounts ?? input.expectedControlAccounts;
  if (!source) return [];
  if (Array.isArray(source)) {
    return source.map((entry) => ({
      accountCode: String(entry.accountCode ?? ""),
      expected: entry.expected,
    }));
  }
  return Object.entries(source as Record<string, unknown>).map(([accountCode, expected]) => ({
    accountCode,
    expected,
  }));
}

function parseExpectedRational(value: unknown, label: string): RationalAmount {
  try {
    return normalizeRational(parseRational(value, label));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new AccountingError("E_CLI_ARGS", message.replace(/^E_(?:CLI_ARGS|NUMERIC_OVERFLOW):\s*/, ""));
  }
}

export async function reconcileVerticalAccounting(input: {
  readonly driver: StoreDriver;
  readonly companyId: string;
  readonly bookId: string;
  readonly verticalId?: string;
  readonly sourceEvents: readonly VerticalSourceEvent[];
  readonly wormReceipts?: readonly WormReceiptInput[];
  readonly controlAccounts?: readonly ControlAccountExpectation[] | Readonly<Record<string, unknown>>;
  readonly controlAccountExpectations?: readonly ControlAccountExpectation[];
  readonly expectedControlAccounts?: readonly ControlAccountExpectation[] | Readonly<Record<string, unknown>>;
  readonly store?: { trialBalanceReport(options: Record<string, unknown>): Promise<{ accounts: readonly { code: string | null; value: RationalAmount }[] }> };
}): Promise<ReconcileResult> {
  const { driver, companyId, bookId } = input;
  if (!companyId || !bookId) argsError("companyId and bookId are required");
  const p = (index: number) => placeholderFor(driver, index);
  const outboxParams: string[] = [companyId, bookId];
  let outboxSql = `SELECT * FROM vertical_accounting_outbox WHERE company_id = ${p(1)} AND book_id = ${p(2)}`;
  if (input.verticalId) {
    outboxParams.push(input.verticalId);
    outboxSql += ` AND vertical_id = ${p(3)}`;
  }
  const outboxRows = await driver.query(outboxSql, outboxParams as never[]);
  const postingParams: string[] = [companyId, bookId];
  let postingSql = `SELECT p.*, t.status AS tx_status FROM service_journal_postings p LEFT JOIN transactions t ON t.id = p.transaction_id WHERE p.company_id = ${p(1)} AND p.book_id = ${p(2)}`;
  if (input.verticalId) {
    postingParams.push(input.verticalId);
    postingSql += ` AND p.vertical_id = ${p(3)}`;
  }
  const postingRows = await driver.query(postingSql, postingParams as never[]);

  const outboxBySource = new Map<string, Record<string, unknown>>();
  const deadLetterIds = new Set<string>();
  for (const row of outboxRows) {
    const id = String(row.source_event_id);
    outboxBySource.set(id, row);
    if (String(row.status) === "dead_letter") deadLetterIds.add(String(row.id));
  }
  const postingsBySource = new Map<string, Record<string, unknown>>();
  for (const row of postingRows) postingsBySource.set(String(row.source_event_id), row);

  const missingInOutbox: string[] = [];
  const missingInGl: string[] = [];
  const missingInWorm: string[] = [];
  const hashMismatches: ReconcileHashMismatch[] = [];
  const seenEvents = new Set<string>();
  const receiptsBySource = new Map<string, WormReceiptInput>();
  const receiptsByKey = new Map<string, WormReceiptInput>();
  for (const receipt of input.wormReceipts ?? []) {
    if (receipt.sourceEventId) receiptsBySource.set(receipt.sourceEventId, receipt);
    if (receipt.idempotencyKey) receiptsByKey.set(receipt.idempotencyKey, receipt);
  }
  for (const event of input.sourceEvents) {
    const id = String(event.sourceEventId);
    if (!id || seenEvents.has(id)) continue;
    seenEvents.add(id);
    const outbox = outboxBySource.get(id);
    const posting = postingsBySource.get(id);
    if (!outbox) missingInOutbox.push(id);
    else {
      if (String(outbox.payload_sha256) !== event.payloadSha256) {
        hashMismatches.push({
          source: "outbox",
          sourceEventId: id,
          field: "payloadSha256",
          expected: event.payloadSha256,
          actual: String(outbox.payload_sha256),
        });
      }
      if (String(outbox.idempotency_key) !== event.idempotencyKey) {
        hashMismatches.push({
          source: "outbox",
          sourceEventId: id,
          field: "idempotencyKey",
          expected: event.idempotencyKey,
          actual: String(outbox.idempotency_key),
        });
      }
    }
    if (!posting || String(posting.tx_status ?? "") !== "posted") {
      missingInGl.push(id);
    } else {
      if (String(posting.payload_sha256) !== event.payloadSha256) {
        hashMismatches.push({
          source: "posting",
          sourceEventId: id,
          field: "payloadSha256",
          expected: event.payloadSha256,
          actual: String(posting.payload_sha256),
        });
      }
      if (String(posting.idempotency_key) !== event.idempotencyKey) {
        hashMismatches.push({
          source: "posting",
          sourceEventId: id,
          field: "idempotencyKey",
          expected: event.idempotencyKey,
          actual: String(posting.idempotency_key),
        });
      }
    }
    if (input.wormReceipts !== undefined) {
      const receipt = receiptsBySource.get(id) ?? receiptsByKey.get(event.idempotencyKey);
      const receiptHash = receipt ? receipt.wormEntryHash ?? receipt.entryHash ?? null : null;
      const expectedHash = posting && posting.worm_entry_hash != null ? String(posting.worm_entry_hash) : null;
      if (!posting || !expectedHash || !receipt || !receiptHash) {
        missingInWorm.push(id);
      } else if (receiptHash !== expectedHash || (posting && posting.worm_entry_hash == null)) {
        if (receiptHash !== expectedHash) {
          hashMismatches.push({
            source: "worm",
            sourceEventId: id,
            field: "wormEntryHash",
            expected: expectedHash,
            actual: receiptHash,
          });
        } else {
          missingInWorm.push(id);
        }
      }
    }
  }

  const controlExpectations = normalizeControlExpectations(input);
  const controlAccountVariances: ReconcileControlAccountVariance[] = [];
  if (controlExpectations.length > 0) {
    const store = input.store ?? createAccountingStore(driver);
    const report = await store.trialBalanceReport({
      companyId,
      bookId,
      statuses: ["posted"],
      includeZero: true,
    });
    const actualByCode = new Map<string, RationalAmount>();
    for (const account of report.accounts) {
      if (account.code) actualByCode.set(String(account.code), normalizeRational(account.value));
    }
    for (const expectation of controlExpectations) {
      if (!expectation.accountCode) argsError("controlAccount accountCode is required");
      const expected = parseExpectedRational(expectation.expected, `controlAccounts.${expectation.accountCode}`);
      const actual = actualByCode.get(expectation.accountCode) ?? normalizeRational({ num: 0n, denom: 1n });
      if (expected.num !== actual.num || expected.denom !== actual.denom) {
        const variance = subRational(actual, expected);
        controlAccountVariances.push({
          accountCode: expectation.accountCode,
          expected: { num: expected.num.toString(), denom: expected.denom.toString() },
          actual: { num: actual.num.toString(), denom: actual.denom.toString() },
          variance: { num: variance.num.toString(), denom: variance.denom.toString() },
        });
      }
    }
  }
  missingInOutbox.sort();
  missingInGl.sort();
  missingInWorm.sort();
  hashMismatches.sort((left, right) =>
    `${left.sourceEventId}:${left.source}:${left.field}`.localeCompare(`${right.sourceEventId}:${right.source}:${right.field}`),
  );
  controlAccountVariances.sort((left, right) => left.accountCode.localeCompare(right.accountCode));
  const ok =
    missingInOutbox.length === 0 &&
    missingInGl.length === 0 &&
    missingInWorm.length === 0 &&
    hashMismatches.length === 0 &&
    deadLetterIds.size === 0 &&
    controlAccountVariances.length === 0;
  return {
    ok,
    missingInOutbox,
    missingInGl,
    missingInWorm,
    hashMismatches,
    deadLetterCount: deadLetterIds.size,
    controlAccountVariances,
  };
}
