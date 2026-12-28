// SPDX-License-Identifier: MIT
// Shared Mode A / Mode B canonical service journal posting engine. Enforces
// F4 dual uniqueness, exact rational canonical hashing, core balance and open
// period checks, audit trail and strict transactional WORM append rollback.

import {
  canonicalServiceJournalPayload,
  computeServiceJournalPayloadSha256,
  type CanonicalServiceJournalPayload,
} from "@shing.wong/sure-accounting-model/plugin";
import type { StoreExecutor, StoreTransaction } from "@shing.wong/sure-store";
import type { ExecutionContext } from "./tx-context.js";
import { assertTransactionScoped } from "./tx-context.js";
import type { AccountingStore } from "./store.js";
import { AccountingError } from "./errors.js";
import { placeholderFor } from "./driver.js";
import { newId, readBool } from "./schema.js";
import { appendAuditEventInTransaction } from "./audit-chain.js";

export interface NormalizedServiceJournalRequest {
  readonly idempotencyKey: string;
  readonly canonical: CanonicalServiceJournalPayload;
  readonly payloadSha256: string;
}

export interface ServiceJournalReceipt {
  readonly transactionId: string;
  readonly status: "posted";
  readonly companyId: string;
  readonly bookId: string;
  readonly verticalId: string;
  readonly sourceEventId: string;
  readonly idempotencyKey: string;
  readonly payloadSha256: string;
  readonly wormEntryHash: string | null;
  readonly replayed: boolean;
}

export interface ServiceJournalStoredReceipt extends ServiceJournalReceipt {
  readonly createdAt: string;
  readonly servicePrincipalId: string | null;
}

export interface ServiceWormAppendInfo {
  readonly tx: StoreTransaction;
  readonly companyId: string;
  readonly bookId: string;
  readonly verticalId: string;
  readonly sourceEventId: string;
  readonly idempotencyKey: string;
  readonly payloadSha256: string;
  readonly transactionId: string;
  readonly postingId: string;
  readonly servicePrincipalId: string | null;
  readonly occurredAt: string;
}

export interface ServiceJournalPostOptions {
  readonly store: AccountingStore;
  readonly servicePrincipalId?: string | null;
  readonly expectedVerticalId?: string;
  readonly expectedCompanyId?: string;
  readonly expectedBookId?: string;
  readonly wormSchema?: boolean;
  readonly wormAppendHook?: (info: ServiceWormAppendInfo) => Promise<unknown> | unknown;
  readonly actorRole?: string | null;
  readonly actorRoles?: readonly string[] | null;
  readonly now?: Date;
}

function wrapCanonicalError(error: unknown): never {
  if (error instanceof AccountingError) throw error;
  const message = error instanceof Error ? error.message : String(error);
  if (message.startsWith("E_NUMERIC_OVERFLOW")) {
    throw new AccountingError("E_NUMERIC_OVERFLOW", message.replace(/^E_NUMERIC_OVERFLOW:\s*/, ""));
  }
  throw new AccountingError("E_CLI_ARGS", message.replace(/^E_CLI_ARGS:\s*/, ""));
}

function normalizeIdempotencyKey(value: unknown): string {
  if (typeof value !== "string") {
    throw new AccountingError("E_CLI_ARGS", "idempotencyKey is required");
  }
  const key = value.trim();
  if (key.length === 0 || key.length > 200) {
    throw new AccountingError("E_CLI_ARGS", "idempotencyKey must be 1..200 characters");
  }
  if (/[\u0000-\u001f\u007f]/.test(key)) {
    throw new AccountingError("E_CLI_ARGS", "idempotencyKey contains control characters");
  }
  return key;
}

function mergeScopedField(
  inputValue: unknown,
  fallback: string | undefined,
  label: string,
  mismatchCode: "E_CLI_ARGS" | "E_AUTH_DENIED" = "E_AUTH_DENIED",
): string {
  if (inputValue === undefined || inputValue === null || inputValue === "") {
    if (!fallback) throw new AccountingError("E_CLI_ARGS", `${label} is required`);
    return fallback;
  }
  const value = typeof inputValue === "string" ? inputValue.trim() : String(inputValue);
  if (!value) throw new AccountingError("E_CLI_ARGS", `${label} is required`);
  if (fallback && value !== fallback) {
    throw new AccountingError(mismatchCode, `${label} does not match the execution scope`);
  }
  return value;
}

export function normalizeServiceJournalRequest(
  input: Record<string, unknown>,
  options: {
    readonly companyId?: string;
    readonly bookId?: string;
    readonly verticalId?: string;
    readonly requireIdempotencyKey?: boolean;
  } = {},
): NormalizedServiceJournalRequest {
  const idempotencyKey =
    options.requireIdempotencyKey === false && (input.idempotencyKey === undefined || input.idempotencyKey === null)
      ? ""
      : normalizeIdempotencyKey(input.idempotencyKey);
  const companyId = mergeScopedField(input.companyId, options.companyId, "companyId");
  const bookId = mergeScopedField(input.bookId, options.bookId, "bookId");
  const verticalId = mergeScopedField(input.verticalId, options.verticalId, "verticalId");
  let canonical: CanonicalServiceJournalPayload;
  let payloadSha256: string;
  try {
    canonical = canonicalServiceJournalPayload({
      ...input,
      companyId,
      bookId,
      verticalId,
    });
    payloadSha256 = computeServiceJournalPayloadSha256(canonical);
  } catch (error) {
    wrapCanonicalError(error);
  }
  return Object.freeze({ idempotencyKey, canonical, payloadSha256 });
}

function uniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { code?: unknown; errcode?: unknown; message?: unknown };
  if (String(record.code ?? "") === "23505") return true;
  if (Number(record.errcode ?? 0) === 2067) return true;
  return /unique constraint|duplicate key/i.test(String(record.message ?? ""));
}

function postingReceiptFromRow(row: Record<string, unknown>, replayed: boolean): ServiceJournalStoredReceipt {
  return {
    transactionId: String(row.transaction_id),
    status: "posted",
    companyId: String(row.company_id),
    bookId: String(row.book_id),
    verticalId: String(row.vertical_id),
    sourceEventId: String(row.source_event_id),
    idempotencyKey: String(row.idempotency_key),
    payloadSha256: String(row.payload_sha256),
    wormEntryHash: row.worm_entry_hash == null ? null : String(row.worm_entry_hash),
    replayed,
    createdAt: String(row.created_at),
    servicePrincipalId: row.service_principal_id == null ? null : String(row.service_principal_id),
  };
}

function withoutStorageFields(receipt: ServiceJournalStoredReceipt): ServiceJournalReceipt {
  const { createdAt: _createdAt, servicePrincipalId: _servicePrincipalId, ...publicReceipt } = receipt;
  return publicReceipt;
}

async function resolveAccountIdByCode(
  tx: StoreTransaction,
  companyId: string,
  bookId: string,
  accountCode: string,
): Promise<string> {
  const p = (index: number) => placeholderFor(tx as never, index);
  const rows = await tx.query(
    `SELECT id, archived, placeholder FROM accounts WHERE book_id = ${p(1)} AND company_id = ${p(2)} AND code = ${p(3)} LIMIT 1`,
    [bookId, companyId, accountCode],
  );
  const row = rows[0];
  if (!row) {
    throw new AccountingError("E_ACCOUNT_NOT_FOUND", `account "${accountCode}" does not exist in the active book`);
  }
  if (readBool(row.archived)) {
    throw new AccountingError("E_ACCOUNT_ARCHIVED", `account "${accountCode}" is archived and cannot accept splits`);
  }
  if (readBool(row.placeholder)) {
    throw new AccountingError("E_PLACEHOLDER_ACCOUNT", `account "${accountCode}" is a placeholder and cannot accept direct splits`);
  }
  return String(row.id);
}

export async function findServiceJournalByKey(
  executor: StoreExecutor,
  input: { readonly companyId: string; readonly bookId?: string; readonly idempotencyKey: string; readonly verticalIds?: readonly string[] },
): Promise<ServiceJournalStoredReceipt | null> {
  const p = (index: number) => placeholderFor(executor as never, index);
  const clauses = [`company_id = ${p(1)}`, `idempotency_key = ${p(2)}`];
  const params: string[] = [input.companyId, input.idempotencyKey];
  if (input.bookId) {
    params.push(input.bookId);
    clauses.push(`book_id = ${p(params.length)}`);
  }
  if (input.verticalIds) {
    if (input.verticalIds.length === 0) return null;
    const marks = input.verticalIds.map((verticalId) => {
      params.push(verticalId);
      return p(params.length);
    });
    clauses.push(`vertical_id IN (${marks.join(", ")})`);
  }
  const rows = await executor.query(
    `SELECT * FROM service_journal_postings WHERE ${clauses.join(" AND ")} LIMIT 1`,
    params as never[],
  );
  return rows[0] ? postingReceiptFromRow(rows[0], true) : null;
}

export async function postServiceJournalInTransaction(
  ctx: ExecutionContext,
  input: Record<string, unknown>,
  options: ServiceJournalPostOptions,
): Promise<ServiceJournalReceipt> {
  assertTransactionScoped(ctx.tx);
  const request = normalizeServiceJournalRequest(input, {
    companyId: options.expectedCompanyId ?? ctx.companyId,
    bookId: options.expectedBookId ?? ctx.bookId,
    ...(options.expectedVerticalId ? { verticalId: options.expectedVerticalId } : {}),
  });
  const { canonical, idempotencyKey, payloadSha256 } = request;
  const tx = ctx.tx;
  const p = (index: number) => placeholderFor(tx as never, index);
  const timestamp = new Date(options.now ?? ctx.now ?? new Date()).toISOString();
  const servicePrincipalId = options.servicePrincipalId ?? null;
  const actorId = ctx.actorId ?? servicePrincipalId ?? null;

  const bookRows = await tx.query(
    `SELECT id FROM books WHERE id = ${p(1)} AND company_id = ${p(2)}`,
    [canonical.bookId, canonical.companyId],
  );
  if (!bookRows[0]) {
    throw new AccountingError(
      "E_AUTH_DENIED",
      `book "${canonical.bookId}" does not belong to company "${canonical.companyId}"`,
    );
  }

  const byKeyRows = await tx.query(
    `SELECT * FROM service_journal_postings WHERE company_id = ${p(1)} AND book_id = ${p(2)} AND idempotency_key = ${p(3)} LIMIT 1`,
    [canonical.companyId, canonical.bookId, idempotencyKey],
  );
  const bySourceRows = await tx.query(
    `SELECT * FROM service_journal_postings WHERE company_id = ${p(1)} AND book_id = ${p(2)} AND vertical_id = ${p(3)} AND source_event_id = ${p(4)} LIMIT 1`,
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
      return withoutStorageFields(postingReceiptFromRow(byKey, true));
    }
    throw new AccountingError(
      "E_CONFLICT",
      `idempotency key "${idempotencyKey}" was already used with a different payload or source event`,
      { idempotencyKey, verticalId: canonical.verticalId, sourceEventId: canonical.sourceEventId },
    );
  }
  if (bySource) {
    throw new AccountingError(
      "E_CONFLICT",
      `source event "${canonical.sourceEventId}" was already posted under a different idempotency key or payload`,
      {
        verticalId: canonical.verticalId,
        sourceEventId: canonical.sourceEventId,
        idempotencyKey: String(bySource.idempotency_key),
      },
    );
  }

  const currencyRows = await tx.query(
    `SELECT id FROM commodities WHERE company_id = ${p(1)} AND namespace = ${p(2)} AND upper(mnemonic) = ${p(3)} LIMIT 1`,
    [canonical.companyId, "CURRENCY", canonical.currency],
  );
  const currencyId = currencyRows[0]?.id ? String(currencyRows[0].id) : null;
  if (!currencyId) {
    throw new AccountingError("E_CLI_ARGS", `currency "${canonical.currency}" does not exist in company "${canonical.companyId}"`);
  }

  const resolvedAccounts = new Map<string, string>();
  for (const split of canonical.splits) {
    if (!resolvedAccounts.has(split.accountCode)) {
      resolvedAccounts.set(
        split.accountCode,
        await resolveAccountIdByCode(tx, canonical.companyId, canonical.bookId, split.accountCode),
      );
    }
  }
  const glSplits = canonical.splits.map((split, lineOrder) => {
    const num = BigInt(split.num);
    const denom = BigInt(split.denom);
    const signed = split.direction === "credit" ? -num : num;
    return {
      accountId: resolvedAccounts.get(split.accountCode)!,
      valueNum: signed,
      valueDenom: denom,
      quantityNum: signed,
      quantityDenom: denom,
      memo: split.memo === "" ? null : split.memo,
      lineOrder,
    };
  });
  if (glSplits.length < 2) {
    throw new AccountingError("E_UNBALANCED_TX", "transaction requires at least two splits");
  }

  const actorRoles = options.actorRoles && options.actorRoles.length > 0 ? [...options.actorRoles] : ["system_admin"];
  const txRecord = await options.store.createTransactionInTransaction(
    tx,
    {
      companyId: canonical.companyId,
      bookId: canonical.bookId,
      currencyId,
      postDate: canonical.entryDate,
      description: canonical.description === "" ? null : canonical.description,
      status: "posted",
      idempotencyKey,
      createdBy: actorId,
      postedBy: actorId,
      postedAt: timestamp,
      actorRole: options.actorRole ?? actorRoles[0] ?? null,
      actorRoles,
      splits: glSplits,
      now: () => new Date(timestamp),
    },
    { wormSchema: false },
  );

  const metadata: ReadonlyArray<readonly [string, string | null]> = [
    ["vertical_id", canonical.verticalId],
    ["source_event_id", canonical.sourceEventId],
    ["idempotency_key", idempotencyKey],
    ["payload_sha256", payloadSha256],
    ["service_principal_id", servicePrincipalId],
  ];
  for (const [slotKey, slotValue] of metadata) {
    const values = [
      newId(),
      canonical.companyId,
      "transaction",
      txRecord.id,
      slotKey,
      "string",
      null,
      null,
      null,
      slotValue,
      null,
      null,
    ];
    const marks = values.map((_, index) => p(index + 1)).join(", ");
    await tx.execute(
      `INSERT INTO metadata_slots (id, company_id, obj_type, obj_id, slot_key, slot_type, int_val, num_val, denom_val, string_val, json_val, guid_val) VALUES (${marks})`,
      values as never[],
    );
  }

  const postingId = newId();
  let wormEntryHash: string | null = null;
  if (options.wormAppendHook) {
    const appended = await options.wormAppendHook({
      tx,
      companyId: canonical.companyId,
      bookId: canonical.bookId,
      verticalId: canonical.verticalId,
      sourceEventId: canonical.sourceEventId,
      idempotencyKey,
      payloadSha256,
      transactionId: txRecord.id,
      postingId,
      servicePrincipalId,
      occurredAt: timestamp,
    });
    if (typeof appended === "string") wormEntryHash = appended;
    else if (appended && typeof appended === "object") {
      const record = appended as Record<string, unknown>;
      if (typeof record.wormEntryHash === "string") wormEntryHash = record.wormEntryHash;
      else if (typeof record.entryHash === "string") wormEntryHash = record.entryHash;
    }
  }
  if (!options.wormAppendHook && options.wormSchema) {
    const appended = await options.store.appendWormEventInTransaction(tx, {
      companyId: canonical.companyId,
      bookId: canonical.bookId,
      eventType: "service_journal.posted",
      objId: txRecord.id,
      payload: {
        ...canonical,
        transactionId: txRecord.id,
        postingId,
        idempotencyKey,
        payloadSha256,
        servicePrincipalId,
      },
      provenance: {
        verticalId: canonical.verticalId,
        sourceEventId: canonical.sourceEventId,
        servicePrincipalId,
        authMethod: servicePrincipalId ? "service-principal" : "vertical-port",
      },
      occurredAt: timestamp,
    });
    if (appended) wormEntryHash = appended.entryHash;
  }

  try {
    const values = [
      postingId,
      canonical.companyId,
      canonical.bookId,
      canonical.verticalId,
      canonical.sourceEventId,
      idempotencyKey,
      payloadSha256,
      txRecord.id,
      servicePrincipalId,
      wormEntryHash,
      timestamp,
    ];
    const marks = values.map((_, index) => p(index + 1)).join(", ");
    await tx.execute(
      `INSERT INTO service_journal_postings (id, company_id, book_id, vertical_id, source_event_id, idempotency_key, payload_sha256, transaction_id, service_principal_id, worm_entry_hash, created_at) VALUES (${marks})`,
      values as never[],
    );
  } catch (error) {
    if (uniqueViolation(error)) {
      throw new AccountingError(
        "E_CONFLICT",
        "service journal posting violates an idempotency or source-event uniqueness constraint",
        { idempotencyKey, verticalId: canonical.verticalId, sourceEventId: canonical.sourceEventId },
        { cause: error },
      );
    }
    throw error;
  }

  await appendAuditEventInTransaction(tx, {
    companyId: canonical.companyId,
    actorUserId: actorId,
    actorRole: servicePrincipalId ? "service_principal" : "vertical_port",
    eventType: "service_journal.posted",
    objType: "transaction",
    objId: txRecord.id,
    summary: {
      postingId,
      transactionId: txRecord.id,
      verticalId: canonical.verticalId,
      sourceEventId: canonical.sourceEventId,
      idempotencyKey,
      payloadSha256,
      servicePrincipalId,
      wormEntryHash,
    },
    occurredAt: timestamp,
  });

  return {
    transactionId: txRecord.id,
    status: "posted",
    companyId: canonical.companyId,
    bookId: canonical.bookId,
    verticalId: canonical.verticalId,
    sourceEventId: canonical.sourceEventId,
    idempotencyKey,
    payloadSha256,
    wormEntryHash,
    replayed: false,
  };
}
