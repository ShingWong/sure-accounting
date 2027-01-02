// SPDX-License-Identifier: MIT
// Extended business subledgers (AR/AP invoicing, payment application and
// batches, bank statement import/matching/reconciliation, FX rates and
// revaluation, budgets/dimensions and scheduled journals). Every query is
// tenant/book scoped, all money uses exact rational BigInt arithmetic, and
// immutable legal documents emit Tier 2 WORM events inside the same DB
// transaction. Exported only at the lazy ./subledgers subpath; never imported
// by the default Core GL entrypoint.

import { createHash } from "node:crypto";
import type { StoreDriver, StoreExecutor, StoreTransaction, StoreValue } from "@shing.wong/sure-store";
import {
  addRational,
  compareRational,
  divRational,
  mulRational,
  normalizeRational,
  subRational,
  type RationalAmount,
} from "@shing.wong/sure-accounting-model";
import { AccountingError } from "./errors.js";
import { placeholderFor } from "./driver.js";
import {
  assertIdempotencyPayloadConsistency,
  assertTransactionScoped,
  fingerprintIdempotencyPayload,
  type ExecutionContext,
} from "./tx-context.js";
import { boolParam, newId, readBool } from "./schema.js";
import type { AccountingStore, TransactionRecord } from "./store.js";
import {
  isValidIsoDate,
  parseBankStatement,
  parseExactDecimal,
  type BankStatementFormat,
  type ParsedBankStatement,
} from "./bank-import.js";

export type { BankStatementFormat, ParsedBankStatement } from "./bank-import.js";
export { parseBankStatement } from "./bank-import.js";

type Executor = StoreExecutor | StoreDriver;
type RationalInput =
  | string
  | number
  | bigint
  | { num: bigint | number | string; denom: bigint | number | string }
  | { valueNum: bigint | number | string; valueDenom: bigint | number | string };

interface SubledgerScope {
  companyId?: string;
  bookId: string;
}

interface ReportScope extends SubledgerScope {
  companyId: string;
}

export function encodeListCursor(offset: number): string {
  return Buffer.from(`o:${Math.max(0, Math.trunc(offset))}`, "utf8").toString("base64url");
}

export function decodeListCursor(cursor: string | undefined): number {
  if (cursor === undefined || cursor === "") return 0;
  try {
    const decoded = Buffer.from(cursor, "base64url").toString("utf8");
    const match = /^o:(\d+)$/.exec(decoded);
    if (!match) throw new Error("bad cursor");
    const offset = Number(match[1]);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 10_000_000) throw new Error("bad cursor");
    return offset;
  } catch {
    throw new AccountingError("E_CLI_ARGS", "invalid list cursor");
  }
}

function listLimit(value: number | undefined, fallback = 100, max = 1000): number {
  const limit = value ?? fallback;
  if (!Number.isInteger(limit) || limit < 1 || limit > max) {
    throw new AccountingError("E_CLI_ARGS", `limit must be an integer between 1 and ${max}`);
  }
  return limit;
}

function escapeLikeText(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function safeNormalize(value: RationalAmount, label: string): RationalAmount {
  try {
    return normalizeRational(value);
  } catch (error) {
    throw new AccountingError("E_NUMERIC_OVERFLOW", `${label}: ${errorMessage(error)}`);
  }
}

function rationalAdd(a: RationalAmount, b: RationalAmount, label = "rational add"): RationalAmount {
  try {
    return addRational(a, b);
  } catch (error) {
    throw new AccountingError("E_NUMERIC_OVERFLOW", `${label}: ${errorMessage(error)}`);
  }
}

function rationalSub(a: RationalAmount, b: RationalAmount, label = "rational sub"): RationalAmount {
  try {
    return subRational(a, b);
  } catch (error) {
    throw new AccountingError("E_NUMERIC_OVERFLOW", `${label}: ${errorMessage(error)}`);
  }
}

function rationalMul(a: RationalAmount, b: RationalAmount, label = "rational mul"): RationalAmount {
  try {
    return mulRational(a, b);
  } catch (error) {
    throw new AccountingError("E_NUMERIC_OVERFLOW", `${label}: ${errorMessage(error)}`);
  }
}

function rationalDiv(a: RationalAmount, b: RationalAmount, label = "rational div"): RationalAmount {
  try {
    return divRational(a, b);
  } catch (error) {
    throw new AccountingError("E_NUMERIC_OVERFLOW", `${label}: ${errorMessage(error)}`);
  }
}

function rationalZero(): RationalAmount {
  return { num: 0n, denom: 1n };
}

function rationalOne(): RationalAmount {
  return { num: 1n, denom: 1n };
}

function negate(value: RationalAmount): RationalAmount {
  return { num: -value.num, denom: value.denom };
}

export function wireRational(value: RationalAmount): { num: string; denom: string } {
  const normalized = safeNormalize(value, "rational");
  return { num: normalized.num.toString(), denom: normalized.denom.toString() };
}

function parseBigIntPart(raw: unknown, label: string): bigint {
  if (typeof raw === "bigint") return raw;
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw)) {
      throw new AccountingError("E_CLI_ARGS", `${label} must be an exact safe integer`);
    }
    return BigInt(raw);
  }
  if (typeof raw === "string") {
    const text = raw.trim();
    if (text.length === 0 || !/^[+-]?\d+$/.test(text)) {
      throw new AccountingError("E_CLI_ARGS", `${label} must be an exact integer string (not empty or hex)`);
    }
    return BigInt(text);
  }
  throw new AccountingError("E_CLI_ARGS", `${label} must be an exact integer`);
}

export function parseRationalInput(value: unknown, label: string): RationalAmount {
  try {
    if (typeof value === "bigint") return normalizeRational({ num: value, denom: 1n });
    if (typeof value === "number") {
      if (!Number.isSafeInteger(value)) {
        throw new AccountingError("E_CLI_ARGS", `${label} must be an exact integer, decimal string or rational`);
      }
      return normalizeRational({ num: BigInt(value), denom: 1n });
    }
    if (typeof value === "string") {
      const text = value.trim();
      if (text.length === 0 || text.length > 80) {
        throw new AccountingError("E_CLI_ARGS", `${label} is missing or too long`);
      }
      const slash = /^([+-]?\d+)\/([+-]?\d+)$/.exec(text);
      if (slash) {
        const denom = BigInt(slash[2]!);
        if (denom === 0n) throw new AccountingError("E_CLI_ARGS", `${label} denominator must be non-zero`);
        return normalizeRational({ num: BigInt(slash[1]!), denom });
      }
      if (/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(text)) {
        return parseExactDecimal(text.replace(/^\+/, ""), label);
      }
      throw new AccountingError("E_CLI_ARGS", `${label} must be a decimal or exact rational string`);
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      if ("num" in record && "denom" in record) {
        const num = parseBigIntPart(record.num, `${label}.num`);
        const denom = parseBigIntPart(record.denom, `${label}.denom`);
        if (denom === 0n) throw new AccountingError("E_CLI_ARGS", `${label} denominator must be non-zero`);
        return normalizeRational({ num, denom });
      }
      if ("valueNum" in record && "valueDenom" in record) {
        const num = parseBigIntPart(record.valueNum, `${label}.valueNum`);
        const denom = parseBigIntPart(record.valueDenom, `${label}.valueDenom`);
        if (denom === 0n) throw new AccountingError("E_CLI_ARGS", `${label} denominator must be non-zero`);
        return normalizeRational({ num, denom });
      }
    }
  } catch (error) {
    if (error instanceof AccountingError) throw error;
    throw new AccountingError("E_NUMERIC_OVERFLOW", `${label}: ${errorMessage(error)}`);
  }
  throw new AccountingError("E_CLI_ARGS", `${label} must be an exact number, decimal string or rational`);
}

function rawBigInt(value: unknown, label: string): bigint {
  try {
    if (typeof value === "bigint") return value;
    if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
    if (typeof value === "string" && /^-?\d+$/.test(value.trim())) return BigInt(value.trim());
  } catch (error) {
    throw new AccountingError("E_NUMERIC_OVERFLOW", `${label}: ${errorMessage(error)}`);
  }
  throw new AccountingError("E_NUMERIC_OVERFLOW", `${label} is not an exact integer`);
}

function rowRational(num: unknown, denom: unknown, label = "rational"): RationalAmount {
  return safeNormalize({ num: rawBigInt(num, `${label}.num`), denom: rawBigInt(denom, `${label}.denom`) }, label);
}

function optionalText(value: unknown, label: string, max = 500): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new AccountingError("E_CLI_ARGS", `${label} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > max) throw new AccountingError("E_CLI_ARGS", `${label} exceeds ${max} characters`);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(trimmed)) {
    throw new AccountingError("E_CLI_ARGS", `${label} contains control characters`);
  }
  return trimmed;
}

function requiredText(value: unknown, label: string, max = 200): string {
  const text = optionalText(value, label, max);
  if (!text) throw new AccountingError("E_CLI_ARGS", `${label} is required`);
  return text;
}

function assertIsoDate(value: string, label: string): string {
  if (!isValidIsoDate(value)) {
    throw new AccountingError("E_CLI_ARGS", `${label} must be a real Gregorian date in YYYY-MM-DD form`);
  }
  return value;
}

function dateOnly(value: string | undefined, label: string, fallback: () => string): string {
  const result = value ?? fallback();
  return assertIsoDate(result, label);
}

function daysBetween(from: string, to: string): number {
  const start = Date.parse(`${from}T00:00:00.000Z`);
  const end = Date.parse(`${to}T00:00:00.000Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    throw new AccountingError("E_CLI_ARGS", "invalid date range");
  }
  return Math.round((end - start) / 86_400_000);
}

function coerceValue(executor: Executor, value: unknown): StoreValue {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return boolParam(executor as never, value);
  if (typeof value === "bigint" || typeof value === "number" || typeof value === "string") return value;
  if (Buffer.isBuffer(value)) return value as unknown as StoreValue;
  return JSON.stringify(value);
}

function ph(executor: Executor, index: number): string {
  return placeholderFor(executor as never, index);
}

function quoteId(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

async function insertRow(
  executor: Executor,
  table: string,
  row: Record<string, unknown>,
): Promise<void> {
  const columns = Object.keys(row);
  const values = columns.map((column) => coerceValue(executor, row[column]));
  const marks = columns.map((_, index) => ph(executor, index + 1)).join(", ");
  await executor.execute(
    `INSERT INTO ${quoteId(table)} (${columns.map(quoteId).join(", ")}) VALUES (${marks})`,
    values as never[],
  );
}

async function updateRowById(
  executor: Executor,
  table: string,
  id: string,
  updates: Record<string, unknown>,
  scope: { companyId?: string; expectedVersion?: number } = {},
): Promise<void> {
  const columns = Object.keys(updates);
  const values: StoreValue[] = columns.map((column) => coerceValue(executor, updates[column]));
  const marks = columns.map((column, index) => `${quoteId(column)} = ${ph(executor, index + 1)}`).join(", ");
  let sql = `UPDATE ${quoteId(table)} SET ${marks}, ${quoteId("version")} = ${quoteId("version")} + 1 WHERE ${quoteId("id")} = ${ph(executor, values.length + 1)}`;
  values.push(id);
  if (scope.companyId !== undefined) {
    sql += ` AND ${quoteId("company_id")} = ${ph(executor, values.length + 1)}`;
    values.push(scope.companyId);
  }
  if (scope.expectedVersion !== undefined) {
    sql += ` AND ${quoteId("version")} = ${ph(executor, values.length + 1)}`;
    values.push(scope.expectedVersion);
  }
  const result = await executor.execute(sql, values as never[]);
  if (result.affectedRows === 0) {
    if (scope.expectedVersion !== undefined) {
      throw new AccountingError("E_CONFLICT", `${table} version mismatch or record changed concurrently`);
    }
  }
}

async function tableExists(executor: Executor, table: string): Promise<boolean> {
  try {
    await executor.query(`SELECT 1 AS ok FROM ${quoteId(table)} LIMIT 0`);
    return true;
  } catch {
    return false;
  }
}

async function tableExistsInTransaction(executor: StoreTransaction, table: string): Promise<boolean> {
  const p = (index: number) => ph(executor, index);
  if (executor.engineName === "postgres") {
    const rows = await executor.query(
      `SELECT 1 AS present FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = ${p(1)} LIMIT 1`,
      [table] as never[],
    );
    return rows.length > 0;
  }
  const rows = await executor.query(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${p(1)} LIMIT 1`,
    [table] as never[],
  );
  return rows.length > 0;
}

async function requireSubledgerSchema(driver: Executor, extra: string[] = []): Promise<void> {
  const required = ["customers", "vendors", "invoices", "invoice_entries", "invoice_payments", ...extra];
  for (const table of required) {
    if (!(await tableExists(driver, table))) {
      throw new AccountingError(
        "E_CLI_ARGS",
        `subledgers schema module is not installed (missing table "${table}"); run db migrate --modules subledgers`,
      );
    }
  }
}

function appendWormEventSafe(
  store: AccountingStore,
  executor: Executor,
  input: {
    companyId: string;
    bookId: string;
    eventType: string;
    objId: string;
    payload: unknown;
    actor?: string | null;
    actorRole?: string | null;
    occurredAt?: string;
  },
  wormSchema?: boolean,
): Promise<{ id: string; seqNo: number; entryHash: string; strict: boolean } | null> {
  if (wormSchema === false) return Promise.resolve(null);
  return store.appendWormEventInTransaction(executor, {
    companyId: input.companyId,
    bookId: input.bookId,
    eventType: input.eventType,
    objId: input.objId,
    payload: input.payload,
    provenance: {
      actor: input.actor ?? null,
      actorRole: input.actorRole ?? null,
    },
    ...(input.occurredAt ? { occurredAt: input.occurredAt } : {}),
  });
}

async function flushIfStrict(store: AccountingStore, strict: boolean, companyId: string, bookId: string): Promise<void> {
  if (strict) await store.flushStrictWorm(companyId, bookId);
}

async function assertBookScope(driver: Executor, scope: ReportScope): Promise<{ id: string; companyId: string; name: string }> {
  const rows = await driver.query(
    `SELECT id, company_id, name FROM books WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)}`,
    [scope.bookId, scope.companyId],
  );
  if (!rows[0]) {
    throw new AccountingError("E_COMPANY_NOT_FOUND", `book "${scope.bookId}" does not exist in company "${scope.companyId}"`);
  }
  return { id: String(rows[0].id), companyId: String(rows[0].company_id), name: String(rows[0].name) };
}

function scopeOf(input: { companyId?: string; bookId: string }): ReportScope {
  return { companyId: input.companyId ?? "default", bookId: input.bookId };
}

// ------------------------------------------------------------------ contacts
export interface ContactInput {
  id?: string;
  companyId?: string;
  bookId: string;
  name: string;
  email?: string | null;
  phone?: string | null;
  address?: string | null;
  billingAddress?: string | null;
  currencyId?: string | null;
  termsDays?: number;
  taxId?: string | null;
  is1099?: boolean;
  defaultExpenseAccountId?: string | null;
}

interface ContactRecord {
  id: string;
  companyId: string;
  bookId: string;
  name: string;
  email: string | null;
  phone: string | null;
  address: string | null;
  billingAddress: string | null;
  currencyId: string | null;
  termsDays: number;
  taxId: string | null;
  is1099: boolean;
  defaultExpenseAccountId: string | null;
  status: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

function mapContact(row: Record<string, unknown>, kind: "customer" | "vendor"): ContactRecord {
  return {
    id: String(row.id),
    companyId: String(row.company_id),
    bookId: String(row.book_id),
    name: String(row.name),
    email: row.email == null ? null : String(row.email),
    phone: row.phone == null ? null : String(row.phone),
    address: row.address == null ? null : String(row.address),
    billingAddress: row.billing_address == null ? null : String(row.billing_address),
    currencyId: row.currency_id == null ? null : String(row.currency_id),
    termsDays: Number(row.terms_days ?? 30),
    taxId: row.tax_id == null ? null : String(row.tax_id),
    is1099: kind === "vendor" ? readBool(row.is_1099) : false,
    defaultExpenseAccountId: row.default_expense_account_id == null ? null : String(row.default_expense_account_id),
    status: String(row.status ?? "active"),
    version: Number(row.version ?? 1),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

async function createContact(
  driver: StoreDriver,
  store: AccountingStore,
  kind: "customer" | "vendor",
  input: ContactInput,
): Promise<ContactRecord> {
  const scope = scopeOf(input);
  await requireSubledgerSchema(driver);
  await assertBookScope(driver, scope);
  const now = new Date().toISOString();
  const id = input.id ?? newId();
  const termsDays = input.termsDays ?? 30;
  if (!Number.isInteger(termsDays) || termsDays < 0 || termsDays > 3650) {
    throw new AccountingError("E_CLI_ARGS", "termsDays must be an integer between 0 and 3650");
  }
  let resolvedCurrencyId: string | null = input.currencyId ?? null;
  if (input.currencyId) {
    const commodity = await driver.query(
      `SELECT id FROM commodities WHERE company_id = ${ph(driver, 1)} AND (id = ${ph(driver, 2)} OR (namespace = ${ph(driver, 3)} AND upper(mnemonic) = upper(${ph(driver, 4)}))) LIMIT 1`,
      [scope.companyId, input.currencyId, "CURRENCY", input.currencyId],
    );
    if (!commodity[0]) throw new AccountingError("E_CLI_ARGS", `currency "${input.currencyId}" does not exist in company`);
    resolvedCurrencyId = String(commodity[0].id);
  }
  if (kind === "vendor" && input.defaultExpenseAccountId) {
    const account = await driver.query(
      `SELECT id FROM accounts WHERE id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND company_id = ${ph(driver, 3)}`,
      [input.defaultExpenseAccountId, scope.bookId, scope.companyId],
    );
    if (!account[0]) throw new AccountingError("E_CLI_ARGS", "defaultExpenseAccountId does not exist in the active book");
  }
  const table = kind === "customer" ? "customers" : "vendors";
  const baseRow: Record<string, unknown> = {
    id,
    company_id: scope.companyId,
    book_id: scope.bookId,
    name: requiredText(input.name, "name", 200),
    email: optionalText(input.email, "email", 254),
    phone: optionalText(input.phone, "phone", 64),
  };
  if (kind === "customer") {
    Object.assign(baseRow, {
      billing_address: optionalText(input.billingAddress ?? input.address, "billingAddress", 1000),
      currency_id: resolvedCurrencyId,
      terms_days: termsDays,
      tax_id: optionalText(input.taxId, "taxId", 64),
      status: "active",
      version: 1,
      created_at: now,
      updated_at: now,
    });
  } else {
    Object.assign(baseRow, {
      address: optionalText(input.address, "address", 1000),
      currency_id: resolvedCurrencyId,
      terms_days: termsDays,
      is_1099: Boolean(input.is1099),
      tax_id: optionalText(input.taxId, "taxId", 64),
      default_expense_account_id: input.defaultExpenseAccountId ?? null,
      status: "active",
      version: 1,
      created_at: now,
      updated_at: now,
    });
  }
  await insertRow(driver, table, baseRow);
  const rows = await driver.query(
    `SELECT * FROM ${quoteId(table)} WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)}`,
    [id, scope.companyId],
  );
  const result = mapContact(rows[0]!, kind);
  void store;
  return result;
}

export async function createCustomer(driver: StoreDriver, store: AccountingStore, input: ContactInput): Promise<ContactRecord> {
  return createContact(driver, store, "customer", input);
}
export async function createVendor(driver: StoreDriver, store: AccountingStore, input: ContactInput): Promise<ContactRecord> {
  return createContact(driver, store, "vendor", input);
}

export async function listCustomers(
  driver: StoreDriver,
  input: { companyId?: string; bookId: string; includeArchived?: boolean; status?: string; q?: string; limit?: number; cursor?: string },
): Promise<ContactRecord[]> {
  await requireSubledgerSchema(driver);
  const scope = scopeOf(input);
  const params: StoreValue[] = [scope.companyId, scope.bookId];
  let sql = `SELECT * FROM customers WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)}`;
  if (input.status) {
    params.push(input.status);
    sql += ` AND status = ${ph(driver, params.length)}`;
  } else if (!input.includeArchived) {
    params.push("active");
    sql += ` AND status = ${ph(driver, params.length)}`;
  }
  if (input.q && input.q.trim() !== "") {
    params.push(`%${escapeLikeText(input.q.trim().slice(0, 200).toLowerCase())}%`);
    sql += ` AND lower(name || ' ' || COALESCE(email, '')) LIKE ${ph(driver, params.length)} ESCAPE '\\'`;
  }
  const limit = listLimit(input.limit);
  const offset = decodeListCursor(input.cursor);
  params.push(limit);
  const limMark = ph(driver, params.length);
  params.push(offset);
  sql += ` ORDER BY name, id LIMIT ${limMark} OFFSET ${ph(driver, params.length)}`;
  const rows = await driver.query(sql, params as never[]);
  return rows.map((row) => mapContact(row, "customer"));
}

export async function listVendors(
  driver: StoreDriver,
  input: { companyId?: string; bookId: string; includeArchived?: boolean; only1099?: boolean; status?: string; q?: string; limit?: number; cursor?: string },
): Promise<ContactRecord[]> {
  await requireSubledgerSchema(driver);
  const scope = scopeOf(input);
  const params: StoreValue[] = [scope.companyId, scope.bookId];
  let sql = `SELECT * FROM vendors WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)}`;
  if (input.status) {
    params.push(input.status);
    sql += ` AND status = ${ph(driver, params.length)}`;
  } else if (!input.includeArchived) {
    params.push("active");
    sql += ` AND status = ${ph(driver, params.length)}`;
  }
  if (input.only1099) {
    params.push(boolParam(driver, true));
    sql += ` AND is_1099 = ${ph(driver, params.length)}`;
  }
  if (input.q && input.q.trim() !== "") {
    params.push(`%${escapeLikeText(input.q.trim().slice(0, 200).toLowerCase())}%`);
    sql += ` AND lower(name || ' ' || COALESCE(email, '')) LIKE ${ph(driver, params.length)} ESCAPE '\\'`;
  }
  const limit = listLimit(input.limit);
  const offset = decodeListCursor(input.cursor);
  params.push(limit);
  const limMark = ph(driver, params.length);
  params.push(offset);
  sql += ` ORDER BY name, id LIMIT ${limMark} OFFSET ${ph(driver, params.length)}`;
  const rows = await driver.query(sql, params as never[]);
  return rows.map((row) => mapContact(row, "vendor"));
}

export async function getCustomer(driver: Executor, input: { companyId?: string; bookId: string; id: string }): Promise<ContactRecord> {
  await requireSubledgerSchema(driver);
  const scope = scopeOf(input);
  const rows = await driver.query(
    `SELECT * FROM customers WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} AND book_id = ${ph(driver, 3)}`,
    [input.id, scope.companyId, scope.bookId],
  );
  if (!rows[0]) throw new AccountingError("E_SUBLEDGER_NOT_FOUND", `customer "${input.id}" not found`);
  return mapContact(rows[0], "customer");
}

export async function getVendor(driver: Executor, input: { companyId?: string; bookId: string; id: string }): Promise<ContactRecord> {
  await requireSubledgerSchema(driver);
  const scope = scopeOf(input);
  const rows = await driver.query(
    `SELECT * FROM vendors WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} AND book_id = ${ph(driver, 3)}`,
    [input.id, scope.companyId, scope.bookId],
  );
  if (!rows[0]) throw new AccountingError("E_SUBLEDGER_NOT_FOUND", `vendor "${input.id}" not found`);
  return mapContact(rows[0], "vendor");
}

export async function archiveContact(
  driver: StoreDriver,
  store: AccountingStore,
  kind: "customer" | "vendor",
  input: { companyId?: string; bookId: string; id: string; expectedVersion?: number },
): Promise<ContactRecord> {
  const scope = scopeOf(input);
  const table = kind === "customer" ? "customers" : "vendors";
  const record = kind === "customer" ? await getCustomer(driver, { ...scope, id: input.id }) : await getVendor(driver, { ...scope, id: input.id });
  const hasWorm = await store.hasWormSchema();
  let strict = false;
  await driver.withTransaction(async (tx) => {
    const result = await tx.execute(
      `UPDATE ${quoteId(table)} SET status = ${ph(tx, 1)}, updated_at = ${ph(tx, 2)}, version = version + 1 WHERE id = ${ph(tx, 3)} AND company_id = ${ph(tx, 4)} AND book_id = ${ph(tx, 5)}${input.expectedVersion !== undefined ? ` AND version = ${ph(tx, 6)}` : ""}`,
      (input.expectedVersion !== undefined
        ? ["archived", new Date().toISOString(), input.id, scope.companyId, scope.bookId, input.expectedVersion]
        : ["archived", new Date().toISOString(), input.id, scope.companyId, scope.bookId]) as never[],
    );
    if (result.affectedRows === 0) throw new AccountingError("E_CONFLICT", `${kind} version mismatch or not found`);
    const ev = await appendWormEventSafe(store, tx, {
      companyId: scope.companyId,
      bookId: scope.bookId,
      eventType: `subledger.${kind}.archived`,
      objId: record.id,
      payload: { id: record.id, kind, status: "archived" },
      actor: null,
    }, hasWorm);
    if (ev?.strict) strict = true;
  });
  await flushIfStrict(store, strict, scope.companyId, scope.bookId);
  return kind === "customer" ? getCustomer(driver, { ...scope, id: input.id }) : getVendor(driver, { ...scope, id: input.id });
}

export interface ContactUpdateInput {
  companyId?: string;
  bookId: string;
  id: string;
  name?: string;
  email?: string | null;
  phone?: string | null;
  address?: string | null;
  billingAddress?: string | null;
  currencyId?: string | null;
  termsDays?: number;
  taxId?: string | null;
  is1099?: boolean;
  defaultExpenseAccountId?: string | null;
  expectedVersion?: number;
  actor?: string | null;
}

export async function updateContact(
  driver: StoreDriver,
  store: AccountingStore,
  kind: "customer" | "vendor",
  input: ContactUpdateInput,
): Promise<ContactRecord> {
  const scope = scopeOf(input);
  const table = kind === "customer" ? "customers" : "vendors";
  const record = kind === "customer"
    ? await getCustomer(driver, { ...scope, id: input.id })
    : await getVendor(driver, { ...scope, id: input.id });
  if (record.status === "archived") {
    throw new AccountingError("E_SUBLEDGER_IMMUTABLE", `${kind} "${input.id}" is archived and cannot be edited`);
  }
  if (input.expectedVersion !== undefined && input.expectedVersion !== record.version) {
    throw new AccountingError("E_CONFLICT", `${kind} version mismatch; re-fetch and retry`, {
      expectedVersion: input.expectedVersion,
      currentVersion: record.version,
    });
  }
  if (input.termsDays !== undefined) {
    if (!Number.isInteger(input.termsDays) || input.termsDays < 0 || input.termsDays > 3650) {
      throw new AccountingError("E_CLI_ARGS", "termsDays must be an integer between 0 and 3650");
    }
  }
  let resolvedCurrencyId: string | null | undefined = input.currencyId;
  if (input.currencyId) {
    const commodity = await driver.query(
      `SELECT id FROM commodities WHERE company_id = ${ph(driver, 1)} AND (id = ${ph(driver, 2)} OR (namespace = ${ph(driver, 3)} AND upper(mnemonic) = upper(${ph(driver, 4)}))) LIMIT 1`,
      [scope.companyId, input.currencyId, "CURRENCY", input.currencyId],
    );
    if (!commodity[0]) throw new AccountingError("E_CLI_ARGS", `currency "${input.currencyId}" does not exist in company`);
    resolvedCurrencyId = String(commodity[0].id);
  }
  if (kind === "vendor" && input.defaultExpenseAccountId) {
    const account = await driver.query(
      `SELECT id FROM accounts WHERE id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND company_id = ${ph(driver, 3)}`,
      [input.defaultExpenseAccountId, scope.bookId, scope.companyId],
    );
    if (!account[0]) throw new AccountingError("E_CLI_ARGS", "defaultExpenseAccountId does not exist in the active book");
  }
  const assignments: string[] = [];
  const values: StoreValue[] = [];
  const add = (column: string, value: unknown): void => {
    values.push(value as StoreValue);
    assignments.push(`${quoteId(column)} = ${ph(driver, values.length)}`);
  };
  if (input.name !== undefined) add("name", requiredText(input.name, "name", 200));
  if (input.email !== undefined) add("email", optionalText(input.email, "email", 254));
  if (input.phone !== undefined) add("phone", optionalText(input.phone, "phone", 64));
  if (kind === "customer") {
    if (input.billingAddress !== undefined) add("billing_address", optionalText(input.billingAddress, "billingAddress", 1000));
    else if (input.address !== undefined) add("billing_address", optionalText(input.address, "address", 1000));
  } else {
    if (input.address !== undefined) add("address", optionalText(input.address, "address", 1000));
  }
  if (input.currencyId !== undefined) add("currency_id", resolvedCurrencyId ?? null);
  if (input.termsDays !== undefined) add("terms_days", input.termsDays);
  if (input.taxId !== undefined) add("tax_id", optionalText(input.taxId, "taxId", 64));
  if (kind === "vendor") {
    if (input.is1099 !== undefined) add("is_1099", boolParam(driver, Boolean(input.is1099)));
    if (input.defaultExpenseAccountId !== undefined) add("default_expense_account_id", input.defaultExpenseAccountId ?? null);
  }
  const now = new Date().toISOString();
  add("updated_at", now);
  values.push(input.id);
  const idMark = ph(driver, values.length);
  values.push(scope.companyId);
  const companyMark = ph(driver, values.length);
  values.push(scope.bookId);
  const bookMark = ph(driver, values.length);
  values.push(record.version);
  const versionMark = ph(driver, values.length);
  const hasWorm = await store.hasWormSchema();
  let strict = false;
  await driver.withTransaction(async (tx) => {
    const result = await tx.execute(
      `UPDATE ${quoteId(table)} SET ${assignments.join(", ")}, version = version + 1 WHERE id = ${idMark} AND company_id = ${companyMark} AND book_id = ${bookMark} AND version = ${versionMark}`,
      values as never[],
    );
    if (result.affectedRows === 0) throw new AccountingError("E_CONFLICT", `${kind} changed concurrently; re-fetch and retry`);
    const ev = await appendWormEventSafe(store, tx, {
      companyId: scope.companyId,
      bookId: scope.bookId,
      eventType: `subledger.${kind}.updated`,
      objId: record.id,
      payload: { id: record.id, kind, updatedBy: input.actor ?? null },
      actor: input.actor ?? null,
      occurredAt: now,
    }, hasWorm);
    if (ev?.strict) strict = true;
  });
  await flushIfStrict(store, strict, scope.companyId, scope.bookId);
  return kind === "customer" ? getCustomer(driver, { ...scope, id: input.id }) : getVendor(driver, { ...scope, id: input.id });
}

// ------------------------------------------------------------- dimensions/jobs
export interface DimensionRecord {
  id: string;
  companyId: string;
  bookId: string;
  code: string;
  name: string;
  status?: string;
  archived?: boolean;
  parentId?: string | null;
  version: number;
}

export async function createCostCenter(
  driver: StoreDriver,
  input: { id?: string; companyId?: string; bookId: string; code: string; name: string; parentId?: string | null },
): Promise<DimensionRecord> {
  const scope = scopeOf(input);
  await assertBookScope(driver, scope);
  const id = input.id ?? newId();
  const now = new Date().toISOString();
  if (input.parentId) {
    const parent = await driver.query(
      `SELECT id FROM cost_centers WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} AND book_id = ${ph(driver, 3)}`,
      [input.parentId, scope.companyId, scope.bookId],
    );
    if (!parent[0]) throw new AccountingError("E_CLI_ARGS", "parent cost center not found in active book");
  }
  await insertRow(driver, "cost_centers", {
    id,
    company_id: scope.companyId,
    book_id: scope.bookId,
    code: requiredText(input.code, "code", 64),
    name: requiredText(input.name, "name", 200),
    parent_id: input.parentId ?? null,
    archived: false,
    version: 1,
    created_at: now,
    updated_at: now,
  });
  return { id, companyId: scope.companyId, bookId: scope.bookId, code: input.code, name: input.name, parentId: input.parentId ?? null, archived: false, version: 1 };
}

export async function listCostCenters(driver: StoreDriver, input: { companyId?: string; bookId: string; includeArchived?: boolean }): Promise<DimensionRecord[]> {
  const scope = scopeOf(input);
  const rows = await driver.query(
    `SELECT * FROM cost_centers WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)}${input.includeArchived ? "" : ` AND archived = ${ph(driver, 3)}`} ORDER BY code`,
    input.includeArchived ? [scope.companyId, scope.bookId] : [scope.companyId, scope.bookId, boolParam(driver, false)],
  );
  return rows.map((row) => ({
    id: String(row.id),
    companyId: String(row.company_id),
    bookId: String(row.book_id),
    code: String(row.code),
    name: String(row.name),
    parentId: row.parent_id == null ? null : String(row.parent_id),
    archived: readBool(row.archived),
    version: Number(row.version ?? 1),
  }));
}

export async function createJobInTransaction(
  tx: StoreTransaction,
  input: { id?: string; companyId?: string; bookId: string; code: string; name: string; customerId?: string | null },
): Promise<DimensionRecord> {
  assertTransactionScoped(tx);
  const scope = scopeOf(input);
  await assertBookScope(tx, scope);
  if (input.customerId) {
    await getCustomer(tx, { ...scope, id: input.customerId });
  }
  const id = input.id ?? newId();
  const now = new Date().toISOString();
  await insertRow(tx, "jobs", {
    id,
    company_id: scope.companyId,
    book_id: scope.bookId,
    code: requiredText(input.code, "code", 64),
    name: requiredText(input.name, "name", 200),
    customer_id: input.customerId ?? null,
    status: "active",
    version: 1,
    created_at: now,
    updated_at: now,
  });
  return { id, companyId: scope.companyId, bookId: scope.bookId, code: input.code, name: input.name, status: "active", version: 1 };
}

export async function createJob(
  driver: StoreDriver,
  input: { id?: string; companyId?: string; bookId: string; code: string; name: string; customerId?: string | null },
): Promise<DimensionRecord> {
  return driver.withTransaction((tx) => createJobInTransaction(tx, input));
}

export async function listJobs(driver: StoreDriver, input: { companyId?: string; bookId: string }): Promise<DimensionRecord[]> {
  const scope = scopeOf(input);
  const rows = await driver.query(
    `SELECT * FROM jobs WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} ORDER BY code`,
    [scope.companyId, scope.bookId],
  );
  return rows.map((row) => ({
    id: String(row.id),
    companyId: String(row.company_id),
    bookId: String(row.book_id),
    code: String(row.code),
    name: String(row.name),
    status: String(row.status),
    version: Number(row.version ?? 1),
  }));
}

export async function tagTransactionDimension(
  driver: StoreDriver,
  store: AccountingStore,
  input: { companyId?: string; bookId: string; txId: string; costCenterId?: string | null; jobId?: string | null },
): Promise<{ txId: string; costCenterId: string | null; jobId: string | null }> {
  const scope = scopeOf(input);
  await assertBookScope(driver, scope);
  const tx = await store.getTransaction(input.txId, { companyId: scope.companyId, bookId: scope.bookId });
  if (!tx) throw new AccountingError("E_TX_NOT_FOUND", `transaction "${input.txId}" not found in active book`);
  if (input.costCenterId) {
    const rows = await driver.query(
      `SELECT id FROM cost_centers WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} AND book_id = ${ph(driver, 3)}`,
      [input.costCenterId, scope.companyId, scope.bookId],
    );
    if (!rows[0]) throw new AccountingError("E_SUBLEDGER_NOT_FOUND", `cost center "${input.costCenterId}" not found`);
  }
  if (input.jobId) {
    const rows = await driver.query(
      `SELECT id FROM jobs WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} AND book_id = ${ph(driver, 3)}`,
      [input.jobId, scope.companyId, scope.bookId],
    );
    if (!rows[0]) throw new AccountingError("E_SUBLEDGER_NOT_FOUND", `job "${input.jobId}" not found`);
  }
  const now = new Date().toISOString();
  await driver.withTransaction(async (tx) => {
    for (const [slotKey, guid] of [
      ["dim.cost_center", input.costCenterId ?? null],
      ["dim.job", input.jobId ?? null],
    ] as const) {
      const existing = await tx.query(
        `SELECT id FROM metadata_slots WHERE obj_type = ${ph(tx, 1)} AND obj_id = ${ph(tx, 2)} AND company_id = ${ph(tx, 3)} AND (slot_key = ${ph(tx, 4)} OR slot_key LIKE ${ph(tx, 5)})`,
        ["transaction", input.txId, scope.companyId, slotKey, `${slotKey}:%`],
      );
      for (const row of existing) {
        await tx.execute(
          `DELETE FROM metadata_slots WHERE id = ${ph(tx, 1)} AND company_id = ${ph(tx, 2)}`,
          [String(row.id), scope.companyId],
        );
      }
      if (guid !== null) {
        await insertRow(tx, "metadata_slots", {
          id: newId(),
          company_id: scope.companyId,
          obj_type: "transaction",
          obj_id: input.txId,
          slot_key: slotKey,
          slot_type: "guid",
          int_val: null,
          num_val: null,
          denom_val: null,
          string_val: guid,
          json_val: null,
          guid_val: guid,
        });
      }
    }
    void now;
  });
  return { txId: input.txId, costCenterId: input.costCenterId ?? null, jobId: input.jobId ?? null };
}

// ------------------------------------------------------------------ invoices
export type InvoiceDocType = "invoice" | "credit_note" | "bill" | "bill_credit";

export interface InvoiceLineInput {
  description?: string;
  accountId: string;
  quantity?: RationalInput;
  unitPrice?: RationalInput;
  amount?: RationalInput;
  taxCode?: string | null;
  taxAmount?: RationalInput;
  costCenterId?: string | null;
  jobId?: string | null;
}

export interface CreateInvoiceInput {
  id?: string;
  companyId?: string;
  bookId: string;
  docType: InvoiceDocType;
  number: string;
  contactId: string;
  issueDate: string;
  dueDate?: string;
  currencyId: string;
  memo?: string | null;
  lines: readonly InvoiceLineInput[];
  createdBy?: string | null;
  idempotencyKey?: string | null;
}

export interface InvoiceEntryRecord {
  id: string;
  lineNo: number;
  description: string;
  accountId: string;
  quantity: RationalAmount;
  unitPrice: RationalAmount;
  amount: RationalAmount;
  taxCode: string | null;
  taxAmount: RationalAmount;
  costCenterId: string | null;
  jobId: string | null;
}

export interface InvoiceRecord {
  id: string;
  companyId: string;
  bookId: string;
  docType: InvoiceDocType;
  number: string;
  contactType: "customer" | "vendor";
  contactId: string;
  issueDate: string;
  dueDate: string;
  currencyId: string;
  memo: string | null;
  subtotal: RationalAmount;
  tax: RationalAmount;
  total: RationalAmount;
  status: string;
  glTxId: string | null;
  createdBy: string | null;
  lastEditedBy: string | null;
  approvedBy: string | null;
  postedBy: string | null;
  postedAt: string | null;
  idempotencyKey: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  entries: InvoiceEntryRecord[];
}

const DOC_TYPES: readonly InvoiceDocType[] = ["invoice", "credit_note", "bill", "bill_credit"];
const CONTACT_TYPE_FOR: Record<InvoiceDocType, "customer" | "vendor"> = {
  invoice: "customer",
  credit_note: "customer",
  bill: "vendor",
  bill_credit: "vendor",
};

function mapInvoiceEntry(row: Record<string, unknown>): InvoiceEntryRecord {
  return {
    id: String(row.id),
    lineNo: Number(row.line_no),
    description: String(row.description),
    accountId: String(row.account_id),
    quantity: rowRational(row.quantity_num, row.quantity_denom, "quantity"),
    unitPrice: rowRational(row.unit_price_num, row.unit_price_denom, "unitPrice"),
    amount: rowRational(row.amount_num, row.amount_denom, "amount"),
    taxCode: row.tax_code == null ? null : String(row.tax_code),
    taxAmount: rowRational(row.tax_amount_num, row.tax_amount_denom, "taxAmount"),
    costCenterId: row.cost_center_id == null ? null : String(row.cost_center_id),
    jobId: row.job_id == null ? null : String(row.job_id),
  };
}

function mapInvoice(row: Record<string, unknown>, entries: readonly InvoiceEntryRecord[]): InvoiceRecord {
  return {
    id: String(row.id),
    companyId: String(row.company_id),
    bookId: String(row.book_id),
    docType: String(row.doc_type) as InvoiceDocType,
    number: String(row.number),
    contactType: String(row.contact_type) as "customer" | "vendor",
    contactId: String(row.contact_id),
    issueDate: String(row.issue_date),
    dueDate: String(row.due_date),
    currencyId: String(row.currency_id),
    memo: row.memo == null ? null : String(row.memo),
    subtotal: rowRational(row.subtotal_num, row.subtotal_denom, "subtotal"),
    tax: rowRational(row.tax_num, row.tax_denom, "tax"),
    total: rowRational(row.total_num, row.total_denom, "total"),
    status: String(row.status),
    glTxId: row.gl_tx_id == null ? null : String(row.gl_tx_id),
    createdBy: row.created_by == null ? null : String(row.created_by),
    lastEditedBy: row.last_edited_by == null ? null : String(row.last_edited_by),
    approvedBy: row.approved_by == null ? null : String(row.approved_by),
    postedBy: row.posted_by == null ? null : String(row.posted_by),
    postedAt: row.posted_at == null ? null : String(row.posted_at),
    idempotencyKey: row.idempotency_key == null ? null : String(row.idempotency_key),
    version: Number(row.version ?? 1),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    entries: [...entries],
  };
}

function assertInvoiceStatusForMutation(invoice: InvoiceRecord, allowed: string[]): void {
  if (!allowed.includes(invoice.status)) {
    if (["posted", "paid", "voided"].includes(invoice.status)) {
      throw new AccountingError(
        "E_SUBLEDGER_IMMUTABLE",
        `${invoice.docType} "${invoice.number}" is ${invoice.status} and immutable`,
        { invoiceId: invoice.id, status: invoice.status },
      );
    }
    throw new AccountingError(
      "E_CLI_ARGS",
      `${invoice.docType} "${invoice.number}" is ${invoice.status}; expected ${allowed.join(" or ")}`,
      { invoiceId: invoice.id, status: invoice.status },
    );
  }
}

interface PreparedInvoiceLine {
  description: string;
  accountId: string;
  quantity: RationalAmount;
  unitPrice: RationalAmount;
  amount: RationalAmount;
  taxCode: string | null;
  taxAmount: RationalAmount;
  costCenterId: string | null;
  jobId: string | null;
}

async function prepareInvoiceLines(
  driver: Executor,
  scope: ReportScope,
  currencyId: string,
  lines: readonly InvoiceLineInput[],
): Promise<{ prepared: PreparedInvoiceLine[]; subtotal: RationalAmount; tax: RationalAmount; total: RationalAmount }> {
  if (!Array.isArray(lines) || lines.length === 0) {
    throw new AccountingError("E_CLI_ARGS", "invoice requires at least one line");
  }
  if (lines.length > 256) throw new AccountingError("E_CLI_ARGS", "invoice exceeds 256 lines");
  const prepared: PreparedInvoiceLine[] = [];
  let subtotal = rationalZero();
  let tax = rationalZero();
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const accountId = requiredText(line.accountId, `lines[${index}].accountId`, 64);
    const accountRows = await driver.query(
      `SELECT id, archived, placeholder, commodity_id, account_type FROM accounts WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} AND book_id = ${ph(driver, 3)}`,
      [accountId, scope.companyId, scope.bookId],
    );
    if (!accountRows[0]) throw new AccountingError("E_ACCOUNT_NOT_FOUND", `line account "${accountId}" not found`);
    if (readBool(accountRows[0].archived)) {
      throw new AccountingError("E_ACCOUNT_ARCHIVED", `line account "${accountId}" is archived`);
    }
    if (readBool(accountRows[0].placeholder)) {
      throw new AccountingError("E_PLACEHOLDER_ACCOUNT", `line account "${accountId}" is a placeholder account`);
    }
    if (String(accountRows[0].account_type) === "ROOT") {
      throw new AccountingError("E_CLI_ARGS", `line account "${accountId}" cannot be the root account`);
    }
    if (String(accountRows[0].commodity_id) !== currencyId) {
      throw new AccountingError("E_CLI_ARGS", `line account "${accountId}" must use the document currency`);
    }
    let quantity = line.quantity !== undefined ? parseRationalInput(line.quantity, `lines[${index}].quantity`) : rationalOne();
    let unitPrice = line.unitPrice !== undefined ? parseRationalInput(line.unitPrice, `lines[${index}].unitPrice`) : rationalOne();
    let amount: RationalAmount;
    if (line.amount !== undefined) {
      amount = parseRationalInput(line.amount, `lines[${index}].amount`);
      if (line.quantity !== undefined && line.unitPrice !== undefined) {
        const product = rationalMul(quantity, unitPrice, `lines[${index}].amount`);
        if (compareRational(product, amount) !== 0) {
          throw new AccountingError(
            "E_CLI_ARGS",
            `lines[${index}].amount must equal quantity * unitPrice`,
            { quantity: wireRational(quantity), unitPrice: wireRational(unitPrice), amount: wireRational(amount) },
          );
        }
      } else if (line.quantity === undefined && line.unitPrice === undefined) {
        unitPrice = amount;
      } else if (line.unitPrice === undefined && quantity.num !== 0n) {
        unitPrice = rationalDiv(amount, quantity, `lines[${index}].unitPrice`);
      } else if (line.quantity === undefined && unitPrice.num !== 0n) {
        quantity = rationalDiv(amount, unitPrice, `lines[${index}].quantity`);
      }
    } else {
      amount = rationalMul(quantity, unitPrice, `lines[${index}].amount`);
    }
    if (amount.num <= 0n) throw new AccountingError("E_CLI_ARGS", `lines[${index}].amount must be positive`);
    if (quantity.num <= 0n) throw new AccountingError("E_CLI_ARGS", `lines[${index}].quantity must be positive`);
    const taxAmount = line.taxAmount !== undefined ? parseRationalInput(line.taxAmount, `lines[${index}].taxAmount`) : rationalZero();
    if (taxAmount.num < 0n) throw new AccountingError("E_CLI_ARGS", `lines[${index}].taxAmount must not be negative`);
    if (line.costCenterId) {
      const cc = await driver.query(
        `SELECT id FROM cost_centers WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} AND book_id = ${ph(driver, 3)}`,
        [line.costCenterId, scope.companyId, scope.bookId],
      );
      if (!cc[0]) throw new AccountingError("E_SUBLEDGER_NOT_FOUND", `cost center "${line.costCenterId}" not found`);
    }
    if (line.jobId) {
      const job = await driver.query(
        `SELECT id FROM jobs WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} AND book_id = ${ph(driver, 3)}`,
        [line.jobId, scope.companyId, scope.bookId],
      );
      if (!job[0]) throw new AccountingError("E_SUBLEDGER_NOT_FOUND", `job "${line.jobId}" not found`);
    }
    subtotal = rationalAdd(subtotal, amount, "invoice subtotal");
    tax = rationalAdd(tax, taxAmount, "invoice tax");
    prepared.push({
      description: requiredText(line.description ?? `Line ${index + 1}`, `lines[${index}].description`, 500),
      accountId,
      quantity,
      unitPrice,
      amount,
      taxCode: optionalText(line.taxCode, `lines[${index}].taxCode`, 64),
      taxAmount,
      costCenterId: line.costCenterId ?? null,
      jobId: line.jobId ?? null,
    });
  }
  return { prepared, subtotal, tax, total: rationalAdd(subtotal, tax, "invoice total") };
}

export interface CreateInvoiceTransactionOptions {
  readonly wormSchema?: boolean;
  readonly now?: Date;
}

export interface CreateInvoiceTransactionResult {
  readonly invoice: InvoiceRecord;
  readonly replayed: boolean;
  readonly strict: boolean;
}

interface InvoiceFinancialPayload {
  docType: InvoiceDocType;
  number: string;
  contactId: string;
  issueDate: string;
  dueDate: string;
  currencyId: string;
  memo: string | null;
  lines: Array<{
    description: string;
    accountId: string;
    quantity: RationalAmount;
    unitPrice: RationalAmount;
    amount: RationalAmount;
    taxCode: string | null;
    taxAmount: RationalAmount;
    costCenterId: string | null;
    jobId: string | null;
  }>;
}

function normalizeInvoicePayload(payload: InvoiceFinancialPayload): Record<string, unknown> {
  return {
    docType: payload.docType,
    number: payload.number,
    contactId: payload.contactId,
    issueDate: payload.issueDate,
    dueDate: payload.dueDate,
    currencyId: payload.currencyId,
    memo: payload.memo,
    lines: payload.lines.map((line) => ({
      description: line.description,
      accountId: line.accountId,
      quantity: wireRational(line.quantity),
      unitPrice: wireRational(line.unitPrice),
      amount: wireRational(line.amount),
      taxCode: line.taxCode,
      taxAmount: wireRational(line.taxAmount),
      costCenterId: line.costCenterId,
      jobId: line.jobId,
    })),
  };
}

/**
 * Core invoice-creation path. Must run inside a caller-owned transaction via
 * the transaction-bound handle so invoice rows, entries and WORM events commit
 * or roll back atomically with surrounding financial mutations.
 */
export async function createInvoiceInTransaction(
  tx: StoreTransaction,
  store: AccountingStore,
  input: CreateInvoiceInput,
  options: CreateInvoiceTransactionOptions = {},
): Promise<CreateInvoiceTransactionResult> {
  assertTransactionScoped(tx);
  const scope = scopeOf(input);
  await requireSubledgerSchema(tx);
  await assertBookScope(tx, scope);
  const docType = input.docType;
  if (!DOC_TYPES.includes(docType)) {
    throw new AccountingError("E_CLI_ARGS", `docType must be one of ${DOC_TYPES.join(", ")}`);
  }
  const number = requiredText(input.number, "number", 120);
  const issueDate = assertIsoDate(input.issueDate, "issueDate");
  const dueDate = input.dueDate ? assertIsoDate(input.dueDate, "dueDate") : issueDate;
  if (dueDate < issueDate) throw new AccountingError("E_CLI_ARGS", "dueDate must not precede issueDate");
  if (!Array.isArray(input.lines) || input.lines.length === 0) {
    throw new AccountingError("E_CLI_ARGS", "invoice requires at least one line");
  }
  if (input.lines.length > 256) throw new AccountingError("E_CLI_ARGS", "invoice exceeds 256 lines");
  if (!input.currencyId) throw new AccountingError("E_CLI_ARGS", "currencyId is required");
  const memo = optionalText(input.memo, "memo", 2000);
  const idempotencyKey = optionalText(input.idempotencyKey, "idempotencyKey", 200);
  const createdBy = optionalText(input.createdBy, "createdBy", 128);
  const currencyRows = await tx.query(
    `SELECT id FROM commodities WHERE company_id = ${ph(tx, 1)} AND (id = ${ph(tx, 2)} OR (namespace = ${ph(tx, 3)} AND upper(mnemonic) = upper(${ph(tx, 4)}))) LIMIT 1`,
    [scope.companyId, input.currencyId, "CURRENCY", input.currencyId],
  );
  if (!currencyRows[0]) throw new AccountingError("E_CLI_ARGS", `currency "${input.currencyId}" does not exist in company`);
  const resolvedCurrencyId = String(currencyRows[0].id);
  const contactType = CONTACT_TYPE_FOR[docType];
  if (contactType === "customer") {
    await getCustomer(tx, { ...scope, id: input.contactId });
  } else {
    await getVendor(tx, { ...scope, id: input.contactId });
  }
  const { prepared, subtotal, tax, total } = await prepareInvoiceLines(tx, scope, resolvedCurrencyId, input.lines);
  // Resolve existing idempotency key replay before inserting.
  if (idempotencyKey) {
    const existing = await tx.query(
      `SELECT * FROM invoices WHERE book_id = ${ph(tx, 1)} AND idempotency_key = ${ph(tx, 2)}`,
      [scope.bookId, idempotencyKey],
    );
    if (existing[0]) {
      const invoice = await getInvoiceWith(tx, scope, String(existing[0].id));
      assertIdempotencyPayloadConsistency(
        idempotencyKey,
        normalizeInvoicePayload({
          docType: invoice.docType,
          number: invoice.number,
          contactId: invoice.contactId,
          issueDate: invoice.issueDate,
          dueDate: invoice.dueDate,
          currencyId: invoice.currencyId,
          memo: invoice.memo,
          lines: invoice.entries.map((entry) => ({
            description: entry.description,
            accountId: entry.accountId,
            quantity: entry.quantity,
            unitPrice: entry.unitPrice,
            amount: entry.amount,
            taxCode: entry.taxCode,
            taxAmount: entry.taxAmount,
            costCenterId: entry.costCenterId,
            jobId: entry.jobId,
          })),
        }),
        normalizeInvoicePayload({
          docType,
          number,
          contactId: input.contactId,
          issueDate,
          dueDate,
          currencyId: resolvedCurrencyId,
          memo,
          lines: prepared,
        }),
      );
      return { invoice, replayed: true, strict: false };
    }
  }
  const duplicate = await tx.query(
    `SELECT id FROM invoices WHERE book_id = ${ph(tx, 1)} AND doc_type = ${ph(tx, 2)} AND number = ${ph(tx, 3)}`,
    [scope.bookId, docType, number],
  );
  if (duplicate[0]) {
    throw new AccountingError("E_CONFLICT", `${docType} number "${number}" already exists in the active book`);
  }
  const id = input.id ?? newId();
  const now = (options.now ?? new Date()).toISOString();
  const hasWorm = options.wormSchema === true;
  let strict = false;
  try {
    await insertRow(tx, "invoices", {
      id,
      company_id: scope.companyId,
      book_id: scope.bookId,
      doc_type: docType,
      number,
      contact_type: contactType,
      contact_id: input.contactId,
      issue_date: issueDate,
      due_date: dueDate,
      currency_id: resolvedCurrencyId,
      memo,
      subtotal_num: subtotal.num,
      subtotal_denom: subtotal.denom,
      tax_num: tax.num,
      tax_denom: tax.denom,
      total_num: total.num,
      total_denom: total.denom,
      status: "draft",
      gl_tx_id: null,
      created_by: createdBy,
      approved_by: null,
      posted_by: null,
      posted_at: null,
      idempotency_key: idempotencyKey,
      version: 1,
      created_at: now,
      updated_at: now,
    });
    for (let index = 0; index < prepared.length; index += 1) {
      const line = prepared[index]!;
      await insertRow(tx, "invoice_entries", {
        id: newId(),
        company_id: scope.companyId,
        invoice_id: id,
        line_no: index,
        description: line.description,
        account_id: line.accountId,
        quantity_num: line.quantity.num,
        quantity_denom: line.quantity.denom,
        unit_price_num: line.unitPrice.num,
        unit_price_denom: line.unitPrice.denom,
        amount_num: line.amount.num,
        amount_denom: line.amount.denom,
        tax_code: line.taxCode,
        tax_amount_num: line.taxAmount.num,
        tax_amount_denom: line.taxAmount.denom,
        cost_center_id: line.costCenterId,
        job_id: line.jobId,
      });
    }
    const event = await appendWormEventSafe(store, tx, {
      companyId: scope.companyId,
      bookId: scope.bookId,
      eventType: "subledger.invoice.created",
      objId: id,
      payload: {
        documentType: docType,
        documentId: id,
        number,
        contactType,
        contactId: input.contactId,
        currencyId: resolvedCurrencyId,
        issueDate,
        dueDate,
        subtotal: wireRational(subtotal),
        tax: wireRational(tax),
        total: wireRational(total),
        lines: prepared.length,
      },
      actor: createdBy,
      occurredAt: now,
    }, hasWorm);
    if (event?.strict) strict = true;
  } catch (error) {
    if (error instanceof AccountingError) throw error;
    if (/unique constraint|duplicate key|UNIQUE constraint/i.test(errorMessage(error))) {
      throw new AccountingError("E_CONFLICT", `${docType} number "${number}" or idempotency key already exists`);
    }
    throw error;
  }
  return { invoice: await getInvoiceWith(tx, scope, id), replayed: false, strict };
}

export async function createInvoice(
  driver: StoreDriver,
  store: AccountingStore,
  input: CreateInvoiceInput,
): Promise<{ invoice: InvoiceRecord; replayed: boolean }> {
  const hasWorm = await store.hasWormSchema();
  const outcome = await driver.withTransaction((tx) =>
    createInvoiceInTransaction(tx, store, input, { wormSchema: hasWorm }),
  );
  const scope = scopeOf(input);
  if (outcome.strict) await flushIfStrict(store, true, scope.companyId, scope.bookId);
  return {
    invoice: await getInvoice(driver, { ...scope, id: outcome.invoice.id }),
    replayed: outcome.replayed,
  };
}

export interface UpdateInvoiceInput {
  companyId?: string;
  bookId: string;
  id: string;
  expectedVersion?: number;
  number?: string;
  contactId?: string;
  issueDate?: string;
  dueDate?: string;
  currencyId?: string;
  memo?: string | null;
  lines?: readonly InvoiceLineInput[];
  actor?: string | null;
}

export async function updateInvoice(
  driver: StoreDriver,
  store: AccountingStore,
  input: UpdateInvoiceInput,
): Promise<InvoiceRecord> {
  const scope = scopeOf(input);
  await requireSubledgerSchema(driver);
  await assertBookScope(driver, scope);
  const invoice = await getInvoiceWith(driver, scope, input.id);
  assertInvoiceStatusForMutation(invoice, ["draft"]);
  if (input.expectedVersion !== undefined && input.expectedVersion !== invoice.version) {
    throw new AccountingError("E_CONFLICT", "invoice version mismatch; re-fetch and retry", {
      expectedVersion: input.expectedVersion,
      currentVersion: invoice.version,
    });
  }
  const number = input.number !== undefined ? requiredText(input.number, "number", 120) : invoice.number;
  const issueDate = input.issueDate !== undefined ? assertIsoDate(input.issueDate, "issueDate") : invoice.issueDate;
  const dueDate = input.dueDate !== undefined ? assertIsoDate(input.dueDate, "dueDate") : invoice.dueDate;
  if (dueDate < issueDate) throw new AccountingError("E_CLI_ARGS", "dueDate must not precede issueDate");
  const contactId = input.contactId !== undefined ? requiredText(input.contactId, "contactId", 64) : invoice.contactId;
  if (invoice.contactType === "customer") await getCustomer(driver, { ...scope, id: contactId });
  else await getVendor(driver, { ...scope, id: contactId });
  let resolvedCurrencyId = invoice.currencyId;
  if (input.currencyId !== undefined) {
    if (!input.currencyId) throw new AccountingError("E_CLI_ARGS", "currencyId is required");
    const currencyRows = await driver.query(
      `SELECT id FROM commodities WHERE company_id = ${ph(driver, 1)} AND (id = ${ph(driver, 2)} OR (namespace = ${ph(driver, 3)} AND upper(mnemonic) = upper(${ph(driver, 4)}))) LIMIT 1`,
      [scope.companyId, input.currencyId, "CURRENCY", input.currencyId],
    );
    if (!currencyRows[0]) throw new AccountingError("E_CLI_ARGS", `currency "${input.currencyId}" does not exist in company`);
    resolvedCurrencyId = String(currencyRows[0].id);
  }
  const duplicate = await driver.query(
    `SELECT id FROM invoices WHERE book_id = ${ph(driver, 1)} AND doc_type = ${ph(driver, 2)} AND number = ${ph(driver, 3)} AND id <> ${ph(driver, 4)}`,
    [scope.bookId, invoice.docType, number, invoice.id],
  );
  if (duplicate[0]) {
    throw new AccountingError("E_CONFLICT", `${invoice.docType} number "${number}" already exists in the active book`);
  }
  let prepared: PreparedInvoiceLine[];
  let subtotal: RationalAmount;
  let tax: RationalAmount;
  let total: RationalAmount;
  if (input.lines !== undefined) {
    ({ prepared, subtotal, tax, total } = await prepareInvoiceLines(driver, scope, resolvedCurrencyId, input.lines));
  } else {
    prepared = invoice.entries.map((entry) => ({
      description: entry.description,
      accountId: entry.accountId,
      quantity: entry.quantity,
      unitPrice: entry.unitPrice,
      amount: entry.amount,
      taxCode: entry.taxCode,
      taxAmount: entry.taxAmount,
      costCenterId: entry.costCenterId,
      jobId: entry.jobId,
    }));
    if (input.currencyId !== undefined) {
      const accounts = await driver.query(
        `SELECT id, commodity_id, archived, placeholder FROM accounts WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)}`,
        [scope.companyId, scope.bookId],
      );
      const byId = new Map(accounts.map((row) => [String(row.id), row]));
      for (const line of prepared) {
        const row = byId.get(line.accountId);
        if (!row) throw new AccountingError("E_ACCOUNT_NOT_FOUND", `line account "${line.accountId}" not found`);
        if (String(row.commodity_id) !== resolvedCurrencyId) {
          throw new AccountingError("E_CLI_ARGS", `line account "${line.accountId}" must use the document currency`);
        }
      }
    }
    subtotal = invoice.subtotal;
    tax = invoice.tax;
    total = invoice.total;
  }
  const memo = input.memo !== undefined ? optionalText(input.memo, "memo", 2000) : invoice.memo;
  const lastEditedBy = input.actor !== undefined ? input.actor : invoice.lastEditedBy;
  const now = new Date().toISOString();
  const hasWorm = await store.hasWormSchema();
  let strict = false;
  try {
    await driver.withTransaction(async (tx) => {
      const result = await tx.execute(
        `UPDATE invoices SET number = ${ph(tx, 1)}, contact_id = ${ph(tx, 2)}, issue_date = ${ph(tx, 3)}, due_date = ${ph(tx, 4)}, currency_id = ${ph(tx, 5)}, memo = ${ph(tx, 6)}, subtotal_num = ${ph(tx, 7)}, subtotal_denom = ${ph(tx, 8)}, tax_num = ${ph(tx, 9)}, tax_denom = ${ph(tx, 10)}, total_num = ${ph(tx, 11)}, total_denom = ${ph(tx, 12)}, last_edited_by = ${ph(tx, 13)}, updated_at = ${ph(tx, 14)}, version = version + 1 WHERE id = ${ph(tx, 15)} AND company_id = ${ph(tx, 16)} AND book_id = ${ph(tx, 17)} AND status = 'draft' AND version = ${ph(tx, 18)}`,
        [
          number,
          contactId,
          issueDate,
          dueDate,
          resolvedCurrencyId,
          memo,
          subtotal.num,
          subtotal.denom,
          tax.num,
          tax.denom,
          total.num,
          total.denom,
          lastEditedBy,
          now,
          invoice.id,
          scope.companyId,
          scope.bookId,
          input.expectedVersion ?? invoice.version,
        ] as never[],
      );
      if (result.affectedRows === 0) {
        throw new AccountingError("E_CONFLICT", "invoice changed concurrently or is no longer a draft");
      }
      if (input.lines !== undefined) {
        await tx.execute(
          `DELETE FROM invoice_entries WHERE invoice_id = ${ph(tx, 1)} AND company_id = ${ph(tx, 2)}`,
          [invoice.id, scope.companyId],
        );
        for (let index = 0; index < prepared.length; index += 1) {
          const line = prepared[index]!;
          await insertRow(tx, "invoice_entries", {
            id: newId(),
            company_id: scope.companyId,
            invoice_id: invoice.id,
            line_no: index,
            description: line.description,
            account_id: line.accountId,
            quantity_num: line.quantity.num,
            quantity_denom: line.quantity.denom,
            unit_price_num: line.unitPrice.num,
            unit_price_denom: line.unitPrice.denom,
            amount_num: line.amount.num,
            amount_denom: line.amount.denom,
            tax_code: line.taxCode,
            tax_amount_num: line.taxAmount.num,
            tax_amount_denom: line.taxAmount.denom,
            cost_center_id: line.costCenterId,
            job_id: line.jobId,
          });
        }
      }
      const ev = await appendWormEventSafe(store, tx, {
        companyId: scope.companyId,
        bookId: scope.bookId,
        eventType: "subledger.invoice.updated",
        objId: invoice.id,
        payload: {
          documentType: invoice.docType,
          documentId: invoice.id,
          number,
          contactType: invoice.contactType,
          contactId,
          currencyId: resolvedCurrencyId,
          issueDate,
          dueDate,
          subtotal: wireRational(subtotal),
          tax: wireRational(tax),
          total: wireRational(total),
          lines: prepared.length,
        },
        actor: input.actor ?? null,
        occurredAt: now,
      }, hasWorm);
      if (ev?.strict) strict = true;
    });
  } catch (error) {
    if (error instanceof AccountingError) throw error;
    if (/unique constraint|duplicate key|UNIQUE constraint/i.test(errorMessage(error))) {
      throw new AccountingError("E_CONFLICT", `${invoice.docType} number "${number}" already exists in the active book`);
    }
    throw error;
  }
  await flushIfStrict(store, strict, scope.companyId, scope.bookId);
  return getInvoice(driver, { ...scope, id: invoice.id });
}

async function getInvoiceWith(
  executor: Executor,
  scope: ReportScope,
  id: string,
): Promise<InvoiceRecord> {
  const rows = await executor.query(
    `SELECT * FROM invoices WHERE id = ${ph(executor, 1)} AND company_id = ${ph(executor, 2)} AND book_id = ${ph(executor, 3)}`,
    [id, scope.companyId, scope.bookId],
  );
  if (!rows[0]) throw new AccountingError("E_SUBLEDGER_NOT_FOUND", `invoice "${id}" not found`);
  const entries = await executor.query(
    `SELECT * FROM invoice_entries WHERE invoice_id = ${ph(executor, 1)} AND company_id = ${ph(executor, 2)} ORDER BY line_no, id`,
    [id, scope.companyId],
  );
  return mapInvoice(rows[0], entries.map(mapInvoiceEntry));
}

export async function getInvoice(
  driver: StoreDriver,
  input: { companyId?: string; bookId: string; id: string },
): Promise<InvoiceRecord> {
  await requireSubledgerSchema(driver);
  const scope = scopeOf(input);
  return getInvoiceWith(driver, scope, input.id);
}

export async function listInvoices(
  driver: StoreDriver,
  input: {
    companyId?: string;
    bookId: string;
    docType?: InvoiceDocType;
    status?: string;
    contactId?: string;
    fromDate?: string;
    toDate?: string;
    currencyId?: string;
    q?: string;
    limit?: number;
    cursor?: string;
  },
): Promise<InvoiceRecord[]> {
  await requireSubledgerSchema(driver);
  const scope = scopeOf(input);
  const params: StoreValue[] = [scope.companyId, scope.bookId];
  let sql = `SELECT * FROM invoices WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)}`;
  if (input.docType) {
    params.push(input.docType);
    sql += ` AND doc_type = ${ph(driver, params.length)}`;
  }
  if (input.status) {
    params.push(input.status);
    sql += ` AND status = ${ph(driver, params.length)}`;
  }
  if (input.contactId) {
    params.push(input.contactId);
    sql += ` AND contact_id = ${ph(driver, params.length)}`;
  }
  if (input.fromDate) {
    params.push(assertIsoDate(input.fromDate, "fromDate"));
    sql += ` AND issue_date >= ${ph(driver, params.length)}`;
  }
  if (input.toDate) {
    params.push(assertIsoDate(input.toDate, "toDate"));
    sql += ` AND issue_date <= ${ph(driver, params.length)}`;
  }
  if (input.currencyId) {
    params.push(input.currencyId);
    sql += ` AND currency_id = ${ph(driver, params.length)}`;
  }
  if (input.q && input.q.trim() !== "") {
    params.push(`%${escapeLikeText(input.q.trim().slice(0, 200).toLowerCase())}%`);
    sql += ` AND lower(number || ' ' || COALESCE(memo, '')) LIKE ${ph(driver, params.length)} ESCAPE '\\'`;
  }
  sql += " ORDER BY issue_date, number, id";
  const limit = input.limit ?? 500;
  if (!Number.isInteger(limit) || limit < 1 || limit > 5000) throw new AccountingError("E_CLI_ARGS", "limit must be 1..5000");
  const offset = decodeListCursor(input.cursor);
  params.push(limit);
  sql += ` LIMIT ${ph(driver, params.length)}`;
  params.push(offset);
  sql += ` OFFSET ${ph(driver, params.length)}`;
  const rows = await driver.query(sql, params as never[]);
  const result: InvoiceRecord[] = [];
  for (const row of rows) {
    const entries = await driver.query(
      `SELECT * FROM invoice_entries WHERE invoice_id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} ORDER BY line_no, id`,
      [String(row.id), scope.companyId],
    );
    result.push(mapInvoice(row, entries.map(mapInvoiceEntry)));
  }
  return result;
}

export async function listPayments(
  driver: StoreDriver,
  input: {
    companyId?: string;
    bookId?: string;
    invoiceId?: string;
    fromDate?: string;
    toDate?: string;
    batchId?: string;
    q?: string;
    limit?: number;
    cursor?: string;
  },
): Promise<InvoicePaymentRecord[]> {
  await requireSubledgerSchema(driver, ["invoice_payments"]);
  const companyId = input.companyId ?? "default";
  const params: StoreValue[] = [companyId];
  let sql = `SELECT * FROM invoice_payments WHERE company_id = ${ph(driver, 1)}`;
  if (input.bookId) {
    params.push(input.bookId);
    sql += ` AND book_id = ${ph(driver, params.length)}`;
  }
  if (input.invoiceId) {
    params.push(input.invoiceId);
    sql += ` AND invoice_id = ${ph(driver, params.length)}`;
  }
  if (input.batchId) {
    params.push(input.batchId);
    sql += ` AND batch_id = ${ph(driver, params.length)}`;
  }
  if (input.fromDate) {
    params.push(assertIsoDate(input.fromDate, "fromDate"));
    sql += ` AND payment_date >= ${ph(driver, params.length)}`;
  }
  if (input.toDate) {
    params.push(assertIsoDate(input.toDate, "toDate"));
    sql += ` AND payment_date <= ${ph(driver, params.length)}`;
  }
  if (input.q && input.q.trim() !== "") {
    params.push(`%${escapeLikeText(input.q.trim().slice(0, 200).toLowerCase())}%`);
    sql += ` AND lower(COALESCE(reference, '') || ' ' || COALESCE(method, '')) LIKE ${ph(driver, params.length)} ESCAPE '\\'`;
  }
  const limit = listLimit(input.limit);
  const offset = decodeListCursor(input.cursor);
  params.push(limit);
  const lim = ph(driver, params.length);
  params.push(offset);
  sql += ` ORDER BY payment_date DESC, created_at DESC, id DESC LIMIT ${lim} OFFSET ${ph(driver, params.length)}`;
  const rows = await driver.query(sql, params as never[]);
  return rows.map(mapPayment);
}

export async function listPaymentBatches(
  driver: StoreDriver,
  input: {
    companyId?: string;
    bookId: string;
    status?: string;
    fromDate?: string;
    toDate?: string;
    q?: string;
    limit?: number;
    cursor?: string;
  },
): Promise<PaymentBatchRecord[]> {
  await requireSubledgerSchema(driver, ["payment_batches"]);
  const scope = scopeOf(input);
  const params: StoreValue[] = [scope.companyId, scope.bookId];
  let sql = `SELECT * FROM payment_batches WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)}`;
  if (input.status) {
    params.push(input.status);
    sql += ` AND status = ${ph(driver, params.length)}`;
  }
  if (input.fromDate) {
    params.push(assertIsoDate(input.fromDate, "fromDate"));
    sql += ` AND batch_date >= ${ph(driver, params.length)}`;
  }
  if (input.toDate) {
    params.push(assertIsoDate(input.toDate, "toDate"));
    sql += ` AND batch_date <= ${ph(driver, params.length)}`;
  }
  if (input.q && input.q.trim() !== "") {
    params.push(`%${escapeLikeText(input.q.trim().slice(0, 200).toLowerCase())}%`);
    sql += ` AND lower(COALESCE(memo, '')) LIKE ${ph(driver, params.length)} ESCAPE '\\'`;
  }
  const limit = listLimit(input.limit);
  const offset = decodeListCursor(input.cursor);
  params.push(limit);
  const lim = ph(driver, params.length);
  params.push(offset);
  sql += ` ORDER BY batch_date DESC, created_at DESC, id DESC LIMIT ${lim} OFFSET ${ph(driver, params.length)}`;
  const rows = await driver.query(sql, params as never[]);
  const result: PaymentBatchRecord[] = [];
  for (const row of rows) {
    const payments = await driver.query(
      `SELECT * FROM invoice_payments WHERE batch_id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} AND book_id = ${ph(driver, 3)} ORDER BY created_at, id`,
      [String(row.id), scope.companyId, scope.bookId],
    );
    result.push(mapBatch(row, payments.map(mapPayment), null));
  }
  const invoiceIds = new Set<string>();
  for (const batch of result) {
    const firstInvoiceId = batch.payments[0]?.invoiceId;
    if (firstInvoiceId) invoiceIds.add(String(firstInvoiceId));
  }
  if (invoiceIds.size > 0) {
    const ids = [...invoiceIds];
    const marks = ids.map((_, index) => ph(driver, index + 3)).join(", ");
    const invoiceRows = await driver.query(
      `SELECT id, currency_id FROM invoices WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND id IN (${marks})`,
      [scope.companyId, scope.bookId, ...ids],
    );
    const currencyByInvoice = new Map(
      invoiceRows.map((row) => [String(row.id), row.currency_id == null ? null : String(row.currency_id)]),
    );
    for (const batch of result) {
      const firstInvoiceId = batch.payments[0]?.invoiceId;
      batch.currencyId = firstInvoiceId ? currencyByInvoice.get(String(firstInvoiceId)) ?? null : null;
    }
  }
  return result;
}

export async function approveInvoice(
  driver: StoreDriver,
  store: AccountingStore,
  input: { companyId?: string; bookId: string; id: string; approvedBy: string; expectedVersion?: number },
): Promise<InvoiceRecord> {
  const scope = scopeOf(input);
  const approvedBy = requiredText(input.approvedBy, "approvedBy", 128);
  const invoice = await getInvoice(driver, { ...scope, id: input.id });
  assertInvoiceStatusForMutation(invoice, ["draft", "pending_approval"]);
  if (
    (invoice.createdBy && invoice.createdBy === approvedBy) ||
    (invoice.lastEditedBy && invoice.lastEditedBy === approvedBy)
  ) {
    throw new AccountingError(
      "E_AUTH_DENIED",
      "separation of duties: creator or last editor cannot approve the same invoice/bill",
    );
  }
  const now = new Date().toISOString();
  const hasWorm = await store.hasWormSchema();
  let strict = false;
  await driver.withTransaction(async (tx) => {
    const result = await tx.execute(
      `UPDATE invoices SET status = ${ph(tx, 1)}, approved_by = ${ph(tx, 2)}, updated_at = ${ph(tx, 3)}, version = version + 1 WHERE id = ${ph(tx, 4)} AND company_id = ${ph(tx, 5)} AND book_id = ${ph(tx, 6)} AND status IN ('draft', 'pending_approval') AND version = ${ph(tx, 7)}`,
      ["approved", approvedBy, now, invoice.id, scope.companyId, scope.bookId, input.expectedVersion ?? invoice.version],
    );
    if (result.affectedRows === 0) {
      // Query through tx (never the outer driver) to avoid a permanent
      // serialized-queue deadlock on SQLite/Turso.
      const current = await getInvoiceWith(tx, scope, invoice.id);
      assertInvoiceStatusForMutation(current, ["draft", "pending_approval"]);
      throw new AccountingError("E_CONFLICT", "invoice changed concurrently; re-fetch and retry");
    }
    const ev = await appendWormEventSafe(store, tx, {
      companyId: scope.companyId,
      bookId: scope.bookId,
      eventType: "subledger.invoice.approved",
      objId: invoice.id,
      payload: {
        documentType: invoice.docType,
        documentId: invoice.id,
        number: invoice.number,
        approvedBy,
        total: wireRational(invoice.total),
      },
      actor: approvedBy,
      occurredAt: now,
    }, hasWorm);
    if (ev?.strict) strict = true;
  });
  await flushIfStrict(store, strict, scope.companyId, scope.bookId);
  return getInvoice(driver, { ...scope, id: invoice.id });
}

async function resolveBookAccount(
  executor: Executor,
  scope: ReportScope,
  predicate: (row: Record<string, unknown>) => boolean,
  description: string,
): Promise<Record<string, unknown>> {
  const rows = await executor.query(
    `SELECT * FROM accounts WHERE company_id = ${ph(executor, 1)} AND book_id = ${ph(executor, 2)} AND archived = ${ph(executor, 3)} ORDER BY COALESCE(code, ''), name, id`,
    [scope.companyId, scope.bookId, boolParam(executor as never, false)],
  );
  const found = rows.find((row) => predicate(row));
  if (!found) throw new AccountingError("E_CLI_ARGS", `no ${description} account found in the active book`);
  return found;
}

async function resolveControlAccount(
  executor: Executor,
  scope: ReportScope,
  docType: InvoiceDocType,
  currencyId?: string,
): Promise<Record<string, unknown>> {
  const ar = docType === "invoice" || docType === "credit_note";
  const type = ar ? "RECEIVABLE" : "PAYABLE";
  const params: StoreValue[] = [
    scope.companyId,
    scope.bookId,
    boolParam(executor as never, false),
    type,
    boolParam(executor as never, false),
  ];
  let sql = `SELECT * FROM accounts WHERE company_id = ${ph(executor, 1)} AND book_id = ${ph(executor, 2)} AND archived = ${ph(executor, 3)} AND account_type = ${ph(executor, 4)} AND placeholder = ${ph(executor, 5)}`;
  if (currencyId) {
    params.push(currencyId);
    sql += ` AND commodity_id = ${ph(executor, params.length)}`;
  }
  sql += " ORDER BY COALESCE(code, ''), name, id";
  const rows = await executor.query(sql, params as never[]);
  if (rows[0]) return rows[0];
  return resolveBookAccount(
    executor,
    scope,
    (row) =>
      !readBool(row.placeholder) &&
      (currencyId === undefined || String(row.commodity_id) === currencyId) &&
      (String(row.account_type) === type ||
        ((/accounts?\s+(receivable|payable)/i.test(String(row.name)) &&
          (ar ? /receivable|\brecv\b/i.test(String(row.name)) : /payable/i.test(String(row.name)))) ||
          (ar ? /^a\/?r$|recv|receivable/i : /^a\/?p$|payable/i).test(String(row.code ?? "")))),
    ar ? "accounts receivable" : "accounts payable",
  );
}

async function resolveTaxAccount(executor: Executor, scope: ReportScope): Promise<Record<string, unknown>> {
  return resolveBookAccount(
    executor,
    scope,
    (row) =>
      !readBool(row.placeholder) &&
      (/tax/i.test(String(row.name)) ||
        ["2200", "2100", "2310", "2510"].includes(String(row.code ?? "")) ||
        /tax/i.test(String(row.description ?? ""))),
    "tax liability/receivable",
  );
}

async function resolveBankAccount(
  executor: Executor,
  store: AccountingStore,
  scope: ReportScope,
  currencyId: string,
  requestedId?: string,
): Promise<Record<string, unknown>> {
  if (requestedId) {
    const rows = await executor.query(
      `SELECT * FROM accounts WHERE id = ${ph(executor, 1)} AND company_id = ${ph(executor, 2)} AND book_id = ${ph(executor, 3)} AND archived = ${ph(executor, 4)} AND placeholder = ${ph(executor, 5)}`,
      [requestedId, scope.companyId, scope.bookId, boolParam(executor as never, false), boolParam(executor as never, false)],
    );
    if (!rows[0]) throw new AccountingError("E_ACCOUNT_NOT_FOUND", `bank account "${requestedId}" not found`);
    return rows[0];
  }
  const rows = await executor.query(
    `SELECT * FROM accounts WHERE company_id = ${ph(executor, 1)} AND book_id = ${ph(executor, 2)} AND archived = ${ph(executor, 3)} AND placeholder = ${ph(executor, 4)} ORDER BY CASE WHEN commodity_id = ${ph(executor, 5)} THEN 0 ELSE 1 END, COALESCE(code, ''), name`,
    [scope.companyId, scope.bookId, boolParam(executor as never, false), boolParam(executor as never, false), currencyId],
  );
  const found = rows.find((row) => ["BANK", "CASH"].includes(String(row.account_type)) && String(row.commodity_id) === currencyId);
  if (found) return found;
  const anyBank = rows.find((row) => ["BANK", "CASH"].includes(String(row.account_type)));
  if (anyBank) return anyBank;
  void store;
  throw new AccountingError("E_CLI_ARGS", "no BANK or CASH account found in the active book");
}

function splitFor(accountId: string, amount: RationalAmount, memo: string | null): {
  accountId: string;
  valueNum: bigint;
  valueDenom: bigint;
  quantityNum: bigint;
  quantityDenom: bigint;
  memo: string | null;
  action: string | null;
} {
  return {
    accountId,
    valueNum: amount.num,
    valueDenom: amount.denom,
    quantityNum: amount.num,
    quantityDenom: amount.denom,
    memo,
    action: null,
  };
}

function splitZeroQuantity(accountId: string, amount: RationalAmount, memo: string | null): ReturnType<typeof splitFor> {
  return { ...splitFor(accountId, amount, memo), quantityNum: 0n, quantityDenom: 1n };
}

function splitQuantityOffset(accountId: string, quantityNum: bigint, quantityDenom: bigint, memo: string | null): ReturnType<typeof splitFor> {
  return { ...splitFor(accountId, rationalZero(), memo), quantityNum, quantityDenom };
}

export async function postInvoice(
  driver: StoreDriver,
  store: AccountingStore,
  input: {
    companyId?: string;
    bookId: string;
    id: string;
    postedBy?: string | null;
    actorRoles?: readonly string[];
    actorRole?: string | null;
    arAccountId?: string;
    apAccountId?: string;
    taxAccountId?: string;
  },
): Promise<{ invoice: InvoiceRecord; transaction: TransactionRecord | null; replayed: boolean }> {
  const scope = scopeOf(input);
  await requireSubledgerSchema(driver);
  await assertBookScope(driver, scope);
  const invoice = await getInvoiceWith(driver, scope, input.id);
  if (invoice.status === "posted" || invoice.status === "paid") {
    if (!invoice.glTxId) throw new AccountingError("E_SUBLEDGER_IMMUTABLE", "posted invoice is missing its GL transaction link");
    return {
      invoice,
      transaction: await store.getTransaction(invoice.glTxId, { companyId: scope.companyId, bookId: scope.bookId }),
      replayed: true,
    };
  }
  if (invoice.status === "voided") {
    throw new AccountingError("E_SUBLEDGER_IMMUTABLE", `${invoice.docType} "${invoice.number}" is voided and immutable`);
  }
  if (invoice.status !== "approved") {
    throw new AccountingError("E_CLI_ARGS", `${invoice.docType} "${invoice.number}" must be approved before posting (current: ${invoice.status})`);
  }
  const postedBy = requiredText(input.postedBy ?? invoice.approvedBy ?? invoice.createdBy, "postedBy", 128);
  if (
    (invoice.createdBy && postedBy === invoice.createdBy) ||
    (invoice.lastEditedBy && postedBy === invoice.lastEditedBy)
  ) {
    throw new AccountingError(
      "E_AUTH_DENIED",
      "separation of duties: creator or last editor cannot post the same invoice/bill",
    );
  }
  if (input.actorRoles && input.actorRoles.length > 0 && !input.actorRoles.some((role) => ["controller", "company_owner", "system_admin"].includes(role))) {
    throw new AccountingError("E_AUTH_DENIED", "posting an invoice/bill requires controller, company_owner or system_admin role");
  }
  const isAr = invoice.docType === "invoice" || invoice.docType === "credit_note";
  const lineDebit = invoice.docType === "credit_note" || invoice.docType === "bill";
  const controlDebit = invoice.docType === "invoice" || invoice.docType === "bill_credit";
  const controlAccount = await resolveControlAccount(driver, scope, invoice.docType, invoice.currencyId);
  const controlId = isAr ? input.arAccountId ?? String(controlAccount.id) : input.apAccountId ?? String(controlAccount.id);
  if (isAr && input.arAccountId) {
    const rows = await driver.query(
      `SELECT id FROM accounts WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} AND book_id = ${ph(driver, 3)}`,
      [controlId, scope.companyId, scope.bookId],
    );
    if (!rows[0]) throw new AccountingError("E_ACCOUNT_NOT_FOUND", `AR control account "${controlId}" not found`);
  } else if (!isAr && input.apAccountId) {
    const rows = await driver.query(
      `SELECT id FROM accounts WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} AND book_id = ${ph(driver, 3)}`,
      [controlId, scope.companyId, scope.bookId],
    );
    if (!rows[0]) throw new AccountingError("E_ACCOUNT_NOT_FOUND", `AP control account "${controlId}" not found`);
  }
  let taxAccountId = input.taxAccountId ?? null;
  if (invoice.tax.num !== 0n && !taxAccountId) {
    taxAccountId = String((await resolveTaxAccount(driver, scope)).id);
  }
  const splits: ReturnType<typeof splitFor>[] = [];
  for (const line of invoice.entries) {
    const signed = lineDebit ? line.amount : negate(line.amount);
    splits.push(splitFor(line.accountId, signed, line.description));
    if (line.taxAmount.num !== 0n) {
      if (!taxAccountId) taxAccountId = String((await resolveTaxAccount(driver, scope)).id);
      const taxSigned = lineDebit ? line.taxAmount : negate(line.taxAmount);
      splits.push(splitFor(taxAccountId, taxSigned, `${invoice.number} tax`));
    }
  }
  if (invoice.tax.num !== 0n && invoice.entries.every((line) => line.taxAmount.num === 0n)) {
    if (!taxAccountId) taxAccountId = String((await resolveTaxAccount(driver, scope)).id);
    splits.push(splitFor(taxAccountId, lineDebit ? invoice.tax : negate(invoice.tax), `${invoice.number} tax`));
  }
  splits.push(
    splitFor(controlId, controlDebit ? invoice.total : negate(invoice.total), `${invoice.number} ${isAr ? "AR" : "AP"} control`),
  );
  // Remove zero lines defensively.
  const nonZero = splits.filter((split) => split.valueNum !== 0n);
  if (nonZero.length < 2) throw new AccountingError("E_UNBALANCED_TX", "invoice posting requires at least two non-zero splits");
  const description = `${invoice.docType} ${invoice.number}${invoice.memo ? ` — ${invoice.memo}` : ""}`;
  const txId = newId();
  const hasWorm = await store.hasWormSchema();
  let strict = false;
  let transaction: TransactionRecord | null = null;
  try {
    await driver.withTransaction(async (tx) => {
      const current = await getInvoiceWith(tx, scope, invoice.id);
      if (current.status === "voided") {
        throw new AccountingError("E_SUBLEDGER_IMMUTABLE", `${invoice.docType} "${invoice.number}" is voided and immutable`);
      }
      if (current.status !== "approved" || current.version !== invoice.version) {
        throw new AccountingError("E_CONFLICT", "invoice changed concurrently while posting; re-fetch and retry");
      }
      const now = new Date().toISOString();
      const updated = await tx.execute(
        `UPDATE invoices SET status = ${ph(tx, 1)}, gl_tx_id = ${ph(tx, 2)}, posted_by = ${ph(tx, 3)}, posted_at = ${ph(tx, 4)}, updated_at = ${ph(tx, 5)}, version = version + 1 WHERE id = ${ph(tx, 6)} AND company_id = ${ph(tx, 7)} AND book_id = ${ph(tx, 8)} AND status = ${ph(tx, 9)} AND version = ${ph(tx, 10)}`,
        ["posted", txId, postedBy, now, now, invoice.id, scope.companyId, scope.bookId, "approved", invoice.version],
      );
      if (updated.affectedRows === 0) {
        throw new AccountingError("E_CONFLICT", "invoice changed concurrently while posting");
      }
      const created = await store.createTransactionInTransaction(
        tx,
        {
          id: txId,
          companyId: scope.companyId,
          bookId: scope.bookId,
          currencyId: invoice.currencyId,
          postDate: invoice.issueDate,
          description,
          num: invoice.number,
          status: "posted",
          idempotencyKey: `invoice:${invoice.id}:post`,
          createdBy: invoice.createdBy,
          approvedBy: invoice.approvedBy,
          postedBy,
          ...(input.actorRole ? { actorRole: input.actorRole } : {}),
          ...(input.actorRoles ? { actorRoles: input.actorRoles } : {}),
          splits: nonZero,
        },
        { wormSchema: hasWorm },
      );
      transaction = created;
      // Propagate invoice-line dimensions onto the posted GL transaction so
      // budget-vs-actual and dimensional reports can attribute the journal.
      const costCenters = new Set(
        invoice.entries.map((entry) => entry.costCenterId).filter((value): value is string => Boolean(value)),
      );
      const jobs = new Set(
        invoice.entries.map((entry) => entry.jobId).filter((value): value is string => Boolean(value)),
      );
      for (const [slotKey, values] of [
        ["dim.cost_center", costCenters],
        ["dim.job", jobs],
      ] as const) {
        let index = 0;
        for (const value of values) {
          const key = index === 0 ? slotKey : `${slotKey}:${index + 1}`;
          await insertRow(tx, "metadata_slots", {
            id: newId(),
            company_id: scope.companyId,
            obj_type: "transaction",
            obj_id: created.id,
            slot_key: key,
            slot_type: "guid",
            int_val: null,
            num_val: null,
            denom_val: null,
            string_val: value,
            json_val: null,
            guid_val: value,
          });
          index += 1;
        }
      }
      const ev = await appendWormEventSafe(store, tx, {
        companyId: scope.companyId,
        bookId: scope.bookId,
        eventType: "subledger.invoice.posted",
        objId: invoice.id,
        payload: {
          documentType: invoice.docType,
          documentId: invoice.id,
          number: invoice.number,
          contactType: invoice.contactType,
          contactId: invoice.contactId,
          currencyId: invoice.currencyId,
          issueDate: invoice.issueDate,
          dueDate: invoice.dueDate,
          total: wireRational(invoice.total),
          tax: wireRational(invoice.tax),
          glTxId: created.id,
          postedBy,
        },
        actor: postedBy,
        occurredAt: now,
      }, hasWorm);
      if (ev?.strict || created.status === "posting_pending_worm") strict = true;
    });
  } catch (error) {
    if (/unique constraint|duplicate key|UNIQUE constraint/i.test(errorMessage(error))) {
      throw new AccountingError("E_CONFLICT", "invoice posting conflict or duplicate GL link");
    }
    throw error;
  }
  if (strict) await store.flushStrictWorm(scope.companyId, scope.bookId);
  let finalTransaction = transaction!;
  if (finalTransaction.status === "posting_pending_worm") {
    finalTransaction = (await store.getTransaction(finalTransaction.id, { companyId: scope.companyId, bookId: scope.bookId })) ?? finalTransaction;
  }
  return { invoice: await getInvoiceWith(driver, scope, invoice.id), transaction: finalTransaction, replayed: false };
}

export async function voidInvoice(
  driver: StoreDriver,
  store: AccountingStore,
  input: { companyId?: string; bookId: string; id: string; actor?: string | null; expectedVersion?: number },
): Promise<InvoiceRecord> {
  const scope = scopeOf(input);
  const invoice = await getInvoice(driver, { ...scope, id: input.id });
  assertInvoiceStatusForMutation(invoice, ["draft", "pending_approval", "approved"]);
  const now = new Date().toISOString();
  const hasWorm = await store.hasWormSchema();
  let strict = false;
  await driver.withTransaction(async (tx) => {
    const result = await tx.execute(
      `UPDATE invoices SET status = ${ph(tx, 1)}, updated_at = ${ph(tx, 2)}, version = version + 1 WHERE id = ${ph(tx, 3)} AND company_id = ${ph(tx, 4)} AND book_id = ${ph(tx, 5)} AND status IN ('draft', 'pending_approval', 'approved') AND version = ${ph(tx, 6)}`,
      ["voided", now, invoice.id, scope.companyId, scope.bookId, input.expectedVersion ?? invoice.version],
    );
    if (result.affectedRows === 0) throw new AccountingError("E_CONFLICT", "invoice changed concurrently or is no longer voidable");
    const ev = await appendWormEventSafe(store, tx, {
      companyId: scope.companyId,
      bookId: scope.bookId,
      eventType: "subledger.invoice.voided",
      objId: invoice.id,
      payload: { documentType: invoice.docType, documentId: invoice.id, number: invoice.number, voidedBy: input.actor ?? null },
      actor: input.actor ?? null,
      occurredAt: now,
    }, hasWorm);
    if (ev?.strict) strict = true;
  });
  await flushIfStrict(store, strict, scope.companyId, scope.bookId);
  return getInvoice(driver, { ...scope, id: invoice.id });
}

async function sumPaymentsWith(
  executor: Executor,
  invoiceId: string,
  companyId: string,
  options: { asOf?: string; bookId?: string; includeUnposted?: boolean } = {},
): Promise<RationalAmount> {
  const params: StoreValue[] = [invoiceId, companyId];
  let sql: string;
  if (options.includeUnposted) {
    sql = `SELECT p.amount_num, p.amount_denom, p.payment_date FROM invoice_payments p
      LEFT JOIN transactions t ON t.id = p.gl_tx_id AND t.company_id = p.company_id AND t.book_id = p.book_id
      WHERE p.invoice_id = ${ph(executor, 1)} AND p.company_id = ${ph(executor, 2)}`;
  } else {
    sql = `SELECT p.amount_num, p.amount_denom, p.payment_date FROM invoice_payments p
      JOIN transactions t ON t.id = p.gl_tx_id AND t.company_id = p.company_id AND t.book_id = p.book_id
      WHERE p.invoice_id = ${ph(executor, 1)} AND p.company_id = ${ph(executor, 2)}`;
  }
  if (options.bookId) {
    params.push(options.bookId);
    sql += ` AND p.book_id = ${ph(executor, params.length)}`;
  }
  if (options.includeUnposted) {
    sql += " AND (p.gl_tx_id IS NULL OR t.status = 'posted')";
  } else {
    sql += " AND t.status = 'posted'";
  }
  if (options.asOf) {
    params.push(options.asOf);
    sql += ` AND p.payment_date <= ${ph(executor, params.length)}`;
  }
  const rows = await executor.query(sql, params as never[]);
  let total = rationalZero();
  for (const row of rows) {
    total = rationalAdd(total, rowRational(row.amount_num, row.amount_denom, "payment amount"), "payments total");
  }
  return total;
}

async function sumPayments(
  driver: StoreDriver,
  invoiceId: string,
  companyId: string,
  asOf?: string,
  bookId?: string,
): Promise<RationalAmount> {
  return sumPaymentsWith(driver, invoiceId, companyId, {
    ...(asOf ? { asOf } : {}),
    ...(bookId ? { bookId } : {}),
  });
}

export interface InvoicePaymentRecord {
  id: string;
  companyId: string;
  bookId: string;
  invoiceId: string;
  paymentDate: string;
  amount: RationalAmount;
  method: string | null;
  reference: string | null;
  batchId: string | null;
  glTxId: string | null;
  idempotencyKey: string | null;
  createdBy: string | null;
  createdAt: string;
}

function mapPayment(row: Record<string, unknown>): InvoicePaymentRecord {
  return {
    id: String(row.id),
    companyId: String(row.company_id),
    bookId: String(row.book_id),
    invoiceId: String(row.invoice_id),
    paymentDate: String(row.payment_date),
    amount: rowRational(row.amount_num, row.amount_denom, "payment amount"),
    method: row.method == null ? null : String(row.method),
    reference: row.reference == null ? null : String(row.reference),
    batchId: row.batch_id == null ? null : String(row.batch_id),
    glTxId: row.gl_tx_id == null ? null : String(row.gl_tx_id),
    idempotencyKey: row.idempotency_key == null ? null : String(row.idempotency_key),
    createdBy: row.created_by == null ? null : String(row.created_by),
    createdAt: String(row.created_at),
  };
}

export async function getInvoicePayment(
  driver: StoreDriver,
  input: { companyId?: string; id: string },
): Promise<InvoicePaymentRecord> {
  const companyId = input.companyId ?? "default";
  const rows = await driver.query(
    `SELECT * FROM invoice_payments WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)}`,
    [input.id, companyId],
  );
  if (!rows[0]) throw new AccountingError("E_SUBLEDGER_NOT_FOUND", `payment "${input.id}" not found`);
  return mapPayment(rows[0]);
}

export async function applyPayment(
  driver: StoreDriver,
  store: AccountingStore,
  input: {
    id?: string;
    companyId?: string;
    bookId: string;
    invoiceId: string;
    paymentDate: string;
    amount?: RationalInput;
    method?: string | null;
    reference?: string | null;
    bankAccountId?: string;
    idempotencyKey?: string | null;
    createdBy?: string | null;
    postedBy?: string | null;
    actorRoles?: readonly string[];
    actorRole?: string | null;
  },
): Promise<{ payment: InvoicePaymentRecord; invoice: InvoiceRecord; transaction: TransactionRecord | null; replayed: boolean }> {
  const scope = scopeOf(input);
  await requireSubledgerSchema(driver);
  await assertBookScope(driver, scope);
  const idempotencyKey = optionalText(input.idempotencyKey, "idempotencyKey", 200);
  if (idempotencyKey) {
    const existing = await driver.query(
      `SELECT * FROM invoice_payments WHERE book_id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} AND idempotency_key = ${ph(driver, 3)}`,
      [scope.bookId, scope.companyId, idempotencyKey],
    );
    if (existing[0]) {
      const payment = mapPayment(existing[0]);
      if (payment.invoiceId !== input.invoiceId) {
        throw new AccountingError("E_CONFLICT", "payment idempotency key was reused for a different invoice/bill");
      }
      const invoice = await getInvoice(driver, { ...scope, id: payment.invoiceId });
      return {
        payment,
        invoice,
        transaction: payment.glTxId ? await store.getTransaction(payment.glTxId, { companyId: scope.companyId, bookId: scope.bookId }) : null,
        replayed: true,
      };
    }
  }
  const paymentDate = assertIsoDate(input.paymentDate, "paymentDate");
  const paymentId = input.id ?? newId();
  const txKey = `invoice-payment:${paymentId}:post`;
  const parsedAmount = input.amount !== undefined ? parseRationalInput(input.amount, "amount") : null;
  const hasWorm = await store.hasWormSchema();
  let strict = false;
  let transactionRef: TransactionRecord | null = null;
  try {
    await driver.withTransaction(async (tx) => {
      const invoice = await getInvoiceWith(tx, scope, input.invoiceId);
      if (invoice.docType === "credit_note" || invoice.docType === "bill_credit") {
        throw new AccountingError("E_CLI_ARGS", "credit notes/bill credits cannot receive payment applications");
      }
      if (invoice.status === "voided") throw new AccountingError("E_SUBLEDGER_IMMUTABLE", "voided invoice/bill cannot receive payment");
      if (invoice.status !== "posted" && invoice.status !== "paid") {
        throw new AccountingError("E_CLI_ARGS", `${invoice.docType} "${invoice.number}" must be posted before payment application`);
      }
      // Optimistic row lock: every payment application advances the invoice
      // version inside the same transaction that posts GL + inserts payment.
      const lock = await tx.execute(
        `UPDATE invoices SET updated_at = ${ph(tx, 1)}, version = version + 1 WHERE id = ${ph(tx, 2)} AND company_id = ${ph(tx, 3)} AND book_id = ${ph(tx, 4)} AND status IN ('posted', 'paid') AND version = ${ph(tx, 5)}`,
        [new Date().toISOString(), invoice.id, scope.companyId, scope.bookId, invoice.version],
      );
      if (lock.affectedRows === 0) {
        throw new AccountingError("E_CONFLICT", "invoice/bill changed concurrently while applying payment");
      }
      const paidSoFar = await sumPaymentsWith(tx, invoice.id, scope.companyId, {
        bookId: scope.bookId,
        includeUnposted: true,
      });
      const outstanding = rationalSub(invoice.total, paidSoFar, "outstanding amount");
      if (outstanding.num <= 0n) throw new AccountingError("E_CLI_ARGS", `${invoice.docType} "${invoice.number}" is already paid in full`);
      const amount = parsedAmount ?? outstanding;
      if (amount.num <= 0n) throw new AccountingError("E_CLI_ARGS", "payment amount must be positive");
      if (compareRational(amount, outstanding) > 0) {
        throw new AccountingError("E_CLI_ARGS", "payment amount exceeds the outstanding balance", {
          outstanding: wireRational(outstanding),
        });
      }
      const isAr = invoice.docType === "invoice";
      const controlAccount = await resolveControlAccount(tx, scope, invoice.docType, invoice.currencyId);
      const bankAccount = await resolveBankAccount(tx, store, scope, invoice.currencyId, input.bankAccountId);
      const bankId = String(bankAccount.id);
      if (String(bankAccount.commodity_id) !== invoice.currencyId) {
        throw new AccountingError(
          "E_CLI_ARGS",
          "bank account currency must match the invoice/bill currency for direct payment application",
          { bankAccountId: bankId, expectedCurrencyId: invoice.currencyId },
        );
      }
      const postedBy = optionalText(input.postedBy ?? input.createdBy, "postedBy", 128) ?? "payment-runner";
      const splits = isAr
        ? [
            splitFor(bankId, amount, `${invoice.number} receipt ${paymentDate}`),
            splitFor(String(controlAccount.id), negate(amount), `${invoice.number} AR settlement`),
          ]
        : [
            splitFor(String(controlAccount.id), amount, `${invoice.number} AP settlement`),
            splitFor(bankId, negate(amount), `${invoice.number} payment ${paymentDate}`),
          ];
      const transaction = await store.createTransactionInTransaction(
        tx,
        {
          companyId: scope.companyId,
          bookId: scope.bookId,
          currencyId: invoice.currencyId,
          postDate: paymentDate,
          description: `Payment ${invoice.number}${input.reference ? ` — ${input.reference}` : ""}`,
          num: optionalText(input.reference, "reference", 120),
          status: "posted",
          idempotencyKey: txKey,
          createdBy: input.createdBy ?? postedBy,
          approvedBy: invoice.approvedBy,
          postedBy,
          ...(input.actorRole ? { actorRole: input.actorRole } : {}),
          ...(input.actorRoles ? { actorRoles: input.actorRoles } : {}),
          splits,
        },
        { wormSchema: hasWorm },
      );
      transactionRef = transaction;
      const now = new Date().toISOString();
      const newPaid = rationalAdd(paidSoFar, amount, "payment total");
      const fullyPaid = compareRational(newPaid, invoice.total) === 0;
      await insertRow(tx, "invoice_payments", {
        id: paymentId,
        company_id: scope.companyId,
        book_id: scope.bookId,
        invoice_id: invoice.id,
        payment_date: paymentDate,
        amount_num: amount.num,
        amount_denom: amount.denom,
        method: optionalText(input.method, "method", 80),
        reference: optionalText(input.reference, "reference", 200),
        batch_id: null,
        gl_tx_id: transaction.id,
        idempotency_key: idempotencyKey,
        created_by: optionalText(input.createdBy, "createdBy", 128),
        created_at: now,
      });
      if (fullyPaid) {
        const statusUpdate = await tx.execute(
          `UPDATE invoices SET status = ${ph(tx, 1)}, updated_at = ${ph(tx, 2)} WHERE id = ${ph(tx, 3)} AND company_id = ${ph(tx, 4)} AND book_id = ${ph(tx, 5)} AND status = ${ph(tx, 6)}`,
          ["paid", now, invoice.id, scope.companyId, scope.bookId, "posted"],
        );
        if (statusUpdate.affectedRows === 0) throw new AccountingError("E_CONFLICT", "invoice status changed concurrently while applying payment");
      }
      const ev = await appendWormEventSafe(store, tx, {
        companyId: scope.companyId,
        bookId: scope.bookId,
        eventType: "subledger.payment.applied",
        objId: paymentId,
        payload: {
          paymentId,
          invoiceId: invoice.id,
          docType: invoice.docType,
          invoiceNumber: invoice.number,
          paymentDate,
          amount: wireRational(amount),
          glTxId: transaction.id,
          fullyPaid,
        },
        actor: input.createdBy ?? null,
        occurredAt: now,
      }, hasWorm);
      if (ev?.strict || transaction.status === "posting_pending_worm") strict = true;
    });
  } catch (error) {
    if (/unique constraint|duplicate key|UNIQUE constraint/i.test(errorMessage(error))) {
      throw new AccountingError("E_CONFLICT", "payment idempotency key or id already exists");
    }
    throw error;
  }
  if (strict) await store.flushStrictWorm(scope.companyId, scope.bookId);
  let transaction = transactionRef!;
  if (transaction.status === "posting_pending_worm") {
    transaction = (await store.getTransaction(transaction.id, { companyId: scope.companyId, bookId: scope.bookId })) ?? transaction;
  }
  return {
    payment: await getInvoicePayment(driver, { companyId: scope.companyId, id: paymentId }),
    invoice: await getInvoice(driver, { ...scope, id: input.invoiceId }),
    transaction,
    replayed: false,
  };
}

// ------------------------------------------------ generic payment capability
export interface PaymentAllocationRecord {
  id: string;
  companyId: string;
  bookId: string;
  allocationGroupId: string;
  allocationSeq: number;
  kind: "invoice_payment" | "unapplied_credit" | "direct_sale" | "reversal";
  invoiceId: string | null;
  invoicePaymentId: string | null;
  hostInvoicePaymentId: string | null;
  reversalOfAllocationId: string | null;
  amount: RationalAmount;
  currencyId: string | null;
  paymentDate: string;
  externalRef: string | null;
  idempotencyKey: string | null;
  actorId: string | null;
  glTxId: string | null;
  createdAt: string;
}

function mapPaymentAllocation(row: Record<string, unknown>): PaymentAllocationRecord {
  return {
    id: String(row.id),
    companyId: String(row.company_id),
    bookId: String(row.book_id),
    allocationGroupId: String(row.allocation_group_id),
    allocationSeq: Number(row.allocation_seq ?? 0),
    kind: String(row.allocation_kind) as PaymentAllocationRecord["kind"],
    invoiceId: row.invoice_id == null ? null : String(row.invoice_id),
    invoicePaymentId: row.invoice_payment_id == null ? null : String(row.invoice_payment_id),
    hostInvoicePaymentId: row.invoice_payment_id == null ? null : String(row.invoice_payment_id),
    reversalOfAllocationId: row.reversal_of_allocation_id == null ? null : String(row.reversal_of_allocation_id),
    amount: rowRational(row.amount_num, row.amount_denom, "allocation amount"),
    currencyId: row.currency_id == null ? null : String(row.currency_id),
    paymentDate: String(row.payment_date),
    externalRef: row.external_ref == null ? null : String(row.external_ref),
    idempotencyKey: row.idempotency_key == null ? null : String(row.idempotency_key),
    actorId: row.actor_id == null ? null : String(row.actor_id),
    glTxId: row.gl_tx_id == null ? null : String(row.gl_tx_id),
    createdAt: String(row.created_at),
  };
}

function portalScopeFor(ctx: ExecutionContext): { portalOnly: boolean; hostCustomerId: string | null } {
  const raw = ctx as ExecutionContext & { portalOnly?: boolean; hostCustomerId?: string | null };
  const portalOnly = raw.portalOnly === true;
  const hostCustomerId = raw.hostCustomerId == null || String(raw.hostCustomerId).trim() === ""
    ? null
    : String(raw.hostCustomerId).trim();
  if (portalOnly && !hostCustomerId) {
    throw new AccountingError("E_AUTH_DENIED", "portal customer scope is required");
  }
  return { portalOnly, hostCustomerId };
}

function assertPortalCustomer(
  ctx: ExecutionContext,
  requestedCustomerId: string | null | undefined,
): void {
  const { portalOnly, hostCustomerId } = portalScopeFor(ctx);
  if (!portalOnly) return;
  if (!requestedCustomerId || String(requestedCustomerId) !== hostCustomerId) {
    throw new AccountingError("E_AUTH_DENIED", "cross-customer portal access denied");
  }
}

async function resolveCreditLiabilityAccount(
  executor: Executor,
  scope: ReportScope,
  currencyId: string,
): Promise<Record<string, unknown>> {
  return resolveBookAccount(
    executor,
    scope,
    (row) =>
      !readBool(row.placeholder) &&
      String(row.commodity_id) === currencyId &&
      ["LIABILITY", "CREDIT", "PAYABLE"].includes(String(row.account_type)) &&
      /(unapplied|customer credit|credit liability|refund|deposit)/i.test(`${String(row.name)} ${String(row.description ?? "")}`),
    "customer credit liability",
  );
}

async function resolveDirectSaleAccount(
  executor: Executor,
  scope: ReportScope,
  currencyId: string,
): Promise<Record<string, unknown>> {
  return resolveBookAccount(
    executor,
    scope,
    (row) =>
      !readBool(row.placeholder) &&
      String(row.commodity_id) === currencyId &&
      ["INCOME", "REVENUE"].includes(String(row.account_type)),
    "direct-sale income",
  );
}

async function resolvePaymentCurrency(
  executor: Executor,
  scope: ReportScope,
  requested: string | null | undefined,
): Promise<string> {
  if (requested) {
    const rows = await executor.query(
      `SELECT id FROM commodities WHERE company_id = ${ph(executor, 1)} AND (id = ${ph(executor, 2)} OR upper(mnemonic) = upper(${ph(executor, 3)})) LIMIT 1`,
      [scope.companyId, requested, requested],
    );
    if (!rows[0]) throw new AccountingError("E_CLI_ARGS", `currency "${requested}" does not exist in the company`);
    return String(rows[0].id);
  }
  const rows = await executor.query(
    `SELECT id FROM commodities WHERE company_id = ${ph(executor, 1)} AND mnemonic = ${ph(executor, 2)} LIMIT 1`,
    [scope.companyId, "USD"],
  );
  if (rows[0]) return String(rows[0].id);
  const any = await executor.query(
    `SELECT id FROM commodities WHERE company_id = ${ph(executor, 1)} ORDER BY id LIMIT 1`,
    [scope.companyId],
  );
  if (!any[0]) throw new AccountingError("E_CLI_ARGS", "no currency commodity exists in the company");
  return String(any[0].id);
}

function parseOptionalRational(value: unknown, label: string): RationalAmount | null {
  if (value === undefined || value === null) return null;
  return parseRationalInput(value, label);
}

async function loadInvoiceOpenBalanceInTransaction(
  tx: StoreTransaction,
  scope: ReportScope,
  invoiceId: string,
): Promise<{ invoice: InvoiceRecord; paid: RationalAmount; open: RationalAmount }> {
  const invoice = await getInvoiceWith(tx, scope, invoiceId);
  if (invoice.docType !== "invoice") {
    throw new AccountingError("E_CLI_ARGS", "only AR invoices can receive payment allocations");
  }
  if (invoice.status !== "posted" && invoice.status !== "paid") {
    throw new AccountingError("E_CLI_ARGS", `invoice "${invoice.number}" must be posted before payment allocation`);
  }
  const paid = await sumPaymentsWith(tx, invoice.id, scope.companyId, {
    bookId: scope.bookId,
    includeUnposted: true,
  });
  const open = rationalSub(invoice.total, paid, "invoice open balance");
  return { invoice, paid, open: open.num > 0n ? open : rationalZero() };
}

async function insertPaymentAllocationRow(
  tx: StoreTransaction,
  scope: ReportScope,
  row: {
    id: string;
    groupId: string;
    seq: number;
    kind: PaymentAllocationRecord["kind"];
    invoiceId: string | null;
    invoicePaymentId: string | null;
    reversalOfAllocationId: string | null;
    amount: RationalAmount;
    currencyId: string;
    paymentDate: string;
    externalRef: string | null;
    idempotencyKey: string | null;
    requestHash: string | null;
    actorId: string | null;
    glTxId: string | null;
    createdAt: string;
  },
): Promise<void> {
  await insertRow(tx, "payment_allocations", {
    id: row.id,
    company_id: scope.companyId,
    book_id: scope.bookId,
    allocation_group_id: row.groupId,
    allocation_seq: row.seq,
    allocation_kind: row.kind,
    invoice_id: row.invoiceId,
    invoice_payment_id: row.invoicePaymentId,
    reversal_of_allocation_id: row.reversalOfAllocationId,
    amount_num: row.amount.num,
    amount_denom: row.amount.denom,
    currency_id: row.currencyId,
    payment_date: row.paymentDate,
    external_ref: row.externalRef,
    idempotency_key: row.idempotencyKey,
    request_hash: row.requestHash,
    actor_id: row.actorId,
    gl_tx_id: row.glTxId,
    created_at: row.createdAt,
  });
}

async function updateInvoicePaidStatusInTransaction(
  tx: StoreTransaction,
  scope: ReportScope,
  invoice: InvoiceRecord,
  now: string,
): Promise<void> {
  const paid = await sumPaymentsWith(tx, invoice.id, scope.companyId, {
    bookId: scope.bookId,
    includeUnposted: true,
  });
  const open = rationalSub(invoice.total, paid, "invoice paid status");
  if (open.num <= 0n && invoice.status === "posted") {
    await tx.execute(
      `UPDATE invoices SET status = ${ph(tx, 1)}, updated_at = ${ph(tx, 2)} WHERE id = ${ph(tx, 3)} AND company_id = ${ph(tx, 4)} AND book_id = ${ph(tx, 5)} AND status = ${ph(tx, 6)}`,
      ["paid", now, invoice.id, scope.companyId, scope.bookId, "posted"],
    );
  } else if (open.num > 0n && invoice.status === "paid") {
    await tx.execute(
      `UPDATE invoices SET status = ${ph(tx, 1)}, updated_at = ${ph(tx, 2)} WHERE id = ${ph(tx, 3)} AND company_id = ${ph(tx, 4)} AND book_id = ${ph(tx, 5)} AND status = ${ph(tx, 6)}`,
      ["posted", now, invoice.id, scope.companyId, scope.bookId, "paid"],
    );
  }
}

export async function allocatePaymentInTransaction(
  tx: StoreTransaction,
  store: AccountingStore,
  ctx: ExecutionContext,
  rawInput: Record<string, any>,
): Promise<{
  allocationGroupId: string;
  allocationBatchId: string;
  allocationIds: string[];
  createdAllocationIds: string[];
  allocations: PaymentAllocationRecord[];
  invoiceAllocations: Array<{
    invoiceId: string;
    allocationId: string;
    invoicePaymentId: string;
    hostInvoicePaymentId: string;
    amount: RationalAmount;
    appliedAmount: RationalAmount;
    openBalance: RationalAmount;
    remainingBalance: RationalAmount;
    invoiceVersion: number;
    invoiceStatus: string;
    status: string;
  }>;
  totalAppliedToInvoices: { num: string; denom: string };
  invoiceBalances: Record<string, RationalAmount>;
  updatedInvoiceBalances: Array<{ invoiceId: string; openBalance: RationalAmount; amountPaid: RationalAmount; status: string }>;
  totalAmount: RationalAmount;
  unappliedCreditAmount: RationalAmount;
  directSaleAmount: RationalAmount;
  glTransactionId: string | null;
  replayed: boolean;
}> {
  assertTransactionScoped(tx);
  const scope: ReportScope = { companyId: ctx.companyId, bookId: ctx.bookId };
  await requireSubledgerSchema(tx, ["payment_allocations"]);
  const { portalOnly, hostCustomerId } = portalScopeFor(ctx);
  const requestedModeRaw = rawInput.allocationMode ?? rawInput.mode;
  const requestedMode = requestedModeRaw === undefined ? null : String(requestedModeRaw);
  const explicitItemsRaw =
    rawInput.targets ?? rawInput.invoices ?? rawInput.invoiceAllocations ?? rawInput.allocations ?? rawInput.items ?? null;
  const hasExplicit = Array.isArray(explicitItemsRaw);
  const rawMode = requestedMode ?? (hasExplicit ? "invoice_basket" : rawInput.directSale !== undefined || rawInput.directSaleAmount !== undefined ? "direct_sale" : "customer_balance");
  const mode = rawMode === "explicit_invoices" ? "invoice_basket" : rawMode;
  if (!["single_invoice", "invoice_basket", "customer_balance", "direct_sale"].includes(mode)) {
    throw new AccountingError("E_CLI_ARGS", `unsupported allocation mode "${String(rawMode)}"`);
  }
  if (mode === "single_invoice" && (!hasExplicit || (explicitItemsRaw as unknown[]).length !== 1)) {
    throw new AccountingError("E_CLI_ARGS", "single_invoice allocation requires exactly one target invoice");
  }
  if (mode === "invoice_basket" && (!hasExplicit || (explicitItemsRaw as unknown[]).length < 1)) {
    throw new AccountingError("E_CLI_ARGS", "invoice_basket allocation requires at least one target invoice");
  }
  const rawOverpaymentPolicy = rawInput.overpaymentPolicy === undefined ? "reject" : String(rawInput.overpaymentPolicy);
  if (!["reject", "unapplied_credit", "credit_liability"].includes(rawOverpaymentPolicy)) {
    throw new AccountingError("E_CLI_ARGS", "overpaymentPolicy must be reject, unapplied_credit or credit_liability");
  }
  const overpaymentPolicy = rawOverpaymentPolicy === "reject" ? "reject" : "credit_liability";
  const paymentDate = assertIsoDate(
    rawInput.paymentDate ?? ctx.now.toISOString().slice(0, 10),
    "paymentDate",
  );
  const externalRef = optionalText(rawInput.externalRef ?? rawInput.externalReference, "externalRef", 200);
  const idempotencyKey = optionalText(rawInput.idempotencyKey ?? ctx.idempotencyKey, "idempotencyKey", 200);
  const actorId = optionalText(rawInput.actorId ?? ctx.actorId, "actorId", 128);
  const requestHash = idempotencyKey
    ? fingerprintIdempotencyPayload({
        mode,
        explicitItemsRaw,
        customerId: rawInput.customerId ?? null,
        amount: rawInput.amount ?? rawInput.totalAmount ?? null,
        directSaleAmount: rawInput.directSaleAmount ?? null,
        overpaymentPolicy,
        paymentDate,
        externalRef,
        actorId,
      })
    : null;

  const loadAllocationRows = async (): Promise<PaymentAllocationRecord[]> => {
    if (!idempotencyKey) return [];
    const rows = await tx.query(
      `SELECT * FROM payment_allocations WHERE company_id = ${ph(tx, 1)} AND book_id = ${ph(tx, 2)} AND idempotency_key = ${ph(tx, 3)} ORDER BY allocation_seq, id`,
      [scope.companyId, scope.bookId, idempotencyKey],
    );
    return rows.map(mapPaymentAllocation);
  };
  const replayExisting = async (rows: PaymentAllocationRecord[], replayed = true) => {
    if (rows.length === 0) return null;
    const storedHash = (await tx.query(
      `SELECT request_hash FROM payment_allocations WHERE id = ${ph(tx, 1)} AND company_id = ${ph(tx, 2)}`,
      [rows[0]!.id, scope.companyId],
    ))[0]?.request_hash;
    if (
      idempotencyKey &&
      storedHash !== null &&
      storedHash !== undefined &&
      requestHash &&
      String(storedHash) !== requestHash
    ) {
      throw new AccountingError("E_CONFLICT", "idempotency key was reused with a different allocation payload");
    }
    const invoiceIds = [...new Set(rows.map((row) => row.invoiceId).filter((value): value is string => Boolean(value)))];
    const invoiceAllocations: Array<{
      invoiceId: string;
      allocationId: string;
      invoicePaymentId: string;
      hostInvoicePaymentId: string;
      amount: RationalAmount;
      appliedAmount: RationalAmount;
      openBalance: RationalAmount;
      remainingBalance: RationalAmount;
      invoiceVersion: number;
      invoiceStatus: string;
      status: string;
    }> = [];
    const invoiceBalances: Record<string, RationalAmount> = {};
    const updatedInvoiceBalances: Array<{ invoiceId: string; openBalance: RationalAmount; amountPaid: RationalAmount; status: string }> = [];
    for (const invoiceId of invoiceIds) {
      const current = await loadInvoiceOpenBalanceInTransaction(tx, scope, invoiceId);
      const matching = rows.filter((row) => row.invoiceId === invoiceId && row.kind === "invoice_payment");
      for (const allocation of matching) {
        invoiceAllocations.push({
          invoiceId,
          allocationId: allocation.id,
          invoicePaymentId: allocation.invoicePaymentId ?? "",
          hostInvoicePaymentId: allocation.invoicePaymentId ?? "",
          amount: allocation.amount,
          appliedAmount: allocation.amount,
          openBalance: current.open,
          remainingBalance: current.open,
          invoiceVersion: current.invoice.version,
          invoiceStatus: current.invoice.status,
          status: current.invoice.status,
        });
      }
      invoiceBalances[invoiceId] = current.open;
      updatedInvoiceBalances.push({
        invoiceId,
        openBalance: current.open,
        amountPaid: current.paid,
        status: current.invoice.status,
      });
    }
    const sumKind = (kind: PaymentAllocationRecord["kind"]) =>
      rows.filter((row) => row.kind === kind).reduce((acc, row) => rationalAdd(acc, row.amount, "allocation total"), rationalZero());
    const totalAmount = rows
      .filter((row) => row.kind !== "reversal")
      .reduce((acc, row) => rationalAdd(acc, row.amount, "allocation total"), rationalZero());
    const replayInvoiceTotal = rows
      .filter((row) => row.kind === "invoice_payment")
      .reduce((acc, row) => rationalAdd(acc, row.amount, "invoice applied total"), rationalZero());
    return {
      allocationGroupId: rows[0]!.allocationGroupId,
      allocationBatchId: rows[0]!.allocationGroupId,
      allocationIds: rows.map((row) => row.id),
      createdAllocationIds: rows.map((row) => row.id),
      allocations: rows,
      invoiceAllocations,
      invoiceBalances,
      updatedInvoiceBalances,
      totalAppliedToInvoices: wireRational(replayInvoiceTotal),
      totalAmount,
      unappliedCreditAmount: sumKind("unapplied_credit"),
      directSaleAmount: sumKind("direct_sale"),
      glTransactionId: rows.find((row) => row.glTxId)?.glTxId ?? null,
      replayed,
    };
  };

  const existingRows = await loadAllocationRows();
  if (existingRows.length > 0) {
    return (await replayExisting(existingRows))!;
  }

  const totalInput = rawInput.amount ?? rawInput.totalAmount;
  let totalAmount = parseOptionalRational(totalInput, "amount");
  if (mode === "direct_sale") {
    const directRaw = rawInput.directSaleAmount ?? (rawInput.directSale && rawInput.directSale.amount) ?? totalInput;
    const direct = parseOptionalRational(directRaw, "directSaleAmount");
    if (!direct || direct.num <= 0n) throw new AccountingError("E_CLI_ARGS", "directSaleAmount must be positive");
    if (totalAmount && compareRational(totalAmount, direct) !== 0) {
      throw new AccountingError("E_CLI_ARGS", "direct_sale amount must equal directSaleAmount");
    }
    totalAmount = direct;
  }
  if (mode === "customer_balance" && !totalAmount) {
    throw new AccountingError("E_CLI_ARGS", "amount is required for customer_balance allocation");
  }
  if (totalAmount && totalAmount.num <= 0n) throw new AccountingError("E_CLI_ARGS", "allocation amount must be positive");

  const planned: Array<{
    kind: "invoice_payment" | "unapplied_credit" | "direct_sale";
    invoice: InvoiceRecord | null;
    invoiceId: string | null;
    amount: RationalAmount;
    expectedVersion?: number;
    requestedAmount?: RationalAmount;
  }> = [];
  const requestedCurrency = optionalText(rawInput.currencyId ?? rawInput.currencyCode, "currencyId", 64);
  let currencyId: string | null = requestedCurrency ? await resolvePaymentCurrency(tx, scope, requestedCurrency) : null;
  const now = ctx.now.toISOString();

  const allocateInvoice = async (
    invoiceId: string,
    requested: RationalAmount,
    expectedVersion?: number,
  ): Promise<{ invoice: InvoiceRecord; paid: RationalAmount; open: RationalAmount }> => {
    const loaded = await loadInvoiceOpenBalanceInTransaction(tx, scope, invoiceId);
    const { invoice } = loaded;
    assertPortalCustomer(ctx, invoice.contactId);
    const effectiveCurrency = currencyId ?? invoice.currencyId;
    if (effectiveCurrency !== invoice.currencyId) {
      throw new AccountingError("E_CLI_ARGS", "payment allocation currency must match invoice currency");
    }
    currencyId = invoice.currencyId;
    if (expectedVersion !== undefined && invoice.version !== expectedVersion) {
      throw new AccountingError("E_CONFLICT", "invoice version mismatch; re-fetch and retry", {
        invoiceId,
        expectedVersion,
        currentVersion: invoice.version,
      });
    }
    const lock = await tx.execute(
      `UPDATE invoices SET updated_at = ${ph(tx, 1)}, version = version + 1 WHERE id = ${ph(tx, 2)} AND company_id = ${ph(tx, 3)} AND book_id = ${ph(tx, 4)} AND status IN ('posted', 'paid') AND version = ${ph(tx, 5)}`,
      [now, invoice.id, scope.companyId, scope.bookId, invoice.version],
    );
    if (lock.affectedRows === 0) {
      throw new AccountingError("E_CONFLICT", "invoice changed concurrently while allocating payment");
    }
    return loaded;
  };

  if (mode === "invoice_basket" || mode === "single_invoice") {
    const items = Array.isArray(explicitItemsRaw) ? explicitItemsRaw : [];
    if (items.length === 0) throw new AccountingError("E_CLI_ARGS", "invoice allocation requires at least one invoice item");
    if (mode === "single_invoice" && items.length !== 1) throw new AccountingError("E_CLI_ARGS", "single_invoice allocation requires exactly one target invoice");
    if (items.length > 500) throw new AccountingError("E_CLI_ARGS", "invoice allocation exceeds 500 items");
    const seen = new Set<string>();
    let requestedTotal = rationalZero();
    const preparedItems: Array<{ invoiceId: string; requested: RationalAmount; expectedVersion?: number }> = [];
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      if (!item || typeof item !== "object") throw new AccountingError("E_CLI_ARGS", `invoices[${index}] must be an object`);
      const invoiceId = requiredText(item.invoiceId ?? item.invoice_id ?? item.id, `invoices[${index}].invoiceId`, 128);
      if (seen.has(invoiceId)) throw new AccountingError("E_CLI_ARGS", `duplicate invoice "${invoiceId}" in allocation`);
      seen.add(invoiceId);
      const rawAmount = item.amount ?? (items.length === 1 ? totalAmount : undefined);
      const requested = parseOptionalRational(rawAmount, `invoices[${index}].amount`);
      if (!requested || requested.num <= 0n) throw new AccountingError("E_CLI_ARGS", `invoices[${index}].amount must be positive`);
      requestedTotal = rationalAdd(requestedTotal, requested, "requested allocation total");
      const expectedVersion = item.expectedVersion ?? item.expected_version;
      preparedItems.push({
        invoiceId,
        requested,
        ...(expectedVersion !== undefined ? { expectedVersion: Number(expectedVersion) } : {}),
      });
    }
    if (!totalAmount) totalAmount = requestedTotal;
    if (totalAmount.num <= 0n) throw new AccountingError("E_CLI_ARGS", "allocation amount must be positive");
    if (compareRational(totalAmount, requestedTotal) < 0) {
      throw new AccountingError("E_CLI_ARGS", "total amount is less than the sum of explicit invoice allocations");
    }
    let remaining = requestedTotal;
    for (const item of preparedItems) {
      const loaded = await allocateInvoice(item.invoiceId, item.requested, item.expectedVersion);
      let applied = item.requested;
      if (compareRational(applied, loaded.open) > 0) {
        if (overpaymentPolicy === "reject") {
          throw new AccountingError("E_INVOICE_OVERPAID", "payment allocation exceeds invoice open balance", {
            invoiceId: item.invoiceId,
            requested: wireRational(item.requested),
            openBalance: wireRational(loaded.open),
          });
        }
        applied = loaded.open;
      }
      if (applied.num > 0n) planned.push({ kind: "invoice_payment", invoice: loaded.invoice, invoiceId: loaded.invoice.id, amount: applied, requestedAmount: item.requested });
      remaining = rationalSub(remaining, applied, "remaining explicit allocation");
      // Any explicit amount above open balance becomes unapplied credit below.
      const excess = rationalSub(item.requested, applied, "explicit overpayment");
      if (excess.num > 0n) {
        planned.push({ kind: "unapplied_credit", invoice: null, invoiceId: null, amount: excess });
      }
    }
    const plannedTotal = planned.reduce((acc, entry) => rationalAdd(acc, entry.amount, "planned total"), rationalZero());
    const extra = rationalSub(totalAmount!, plannedTotal, "unapplied allocation");
    if (extra.num > 0n) planned.push({ kind: "unapplied_credit", invoice: null, invoiceId: null, amount: extra });
    void remaining;
  } else if (mode === "customer_balance") {
    const customerId = requiredText(rawInput.customerId ?? hostCustomerId, "customerId", 128);
    assertPortalCustomer(ctx, customerId);
    const invoiceRows = await tx.query(
      `SELECT i.* FROM invoices i
       WHERE i.company_id = ${ph(tx, 1)} AND i.book_id = ${ph(tx, 2)}
         AND i.contact_type = ${ph(tx, 3)} AND i.contact_id = ${ph(tx, 4)}
         AND i.doc_type = ${ph(tx, 5)} AND i.status IN ('posted', 'paid')
       ORDER BY i.due_date, i.issue_date, i.id`,
      [scope.companyId, scope.bookId, "customer", customerId, "invoice"],
    );
    let remaining = totalAmount!;
    for (const row of invoiceRows) {
      if (remaining.num <= 0n) break;
      const invoiceId = String(row.id);
      const pre = await loadInvoiceOpenBalanceInTransaction(tx, scope, invoiceId);
      if (pre.open.num <= 0n) continue;
      const loaded = await allocateInvoice(invoiceId, remaining);
      const applied = compareRational(remaining, loaded.open) <= 0 ? remaining : loaded.open;
      if (applied.num > 0n) {
        planned.push({ kind: "invoice_payment", invoice: loaded.invoice, invoiceId, amount: applied });
      }
      remaining = rationalSub(remaining, applied, "customer balance remaining");
    }
    if (remaining.num > 0n) {
      if (overpaymentPolicy === "reject") {
        throw new AccountingError("E_INVOICE_OVERPAID", "payment allocation exceeds customer open invoice balance", {
          customerId,
          unapplied: wireRational(remaining),
        });
      }
      planned.push({ kind: "unapplied_credit", invoice: null, invoiceId: null, amount: remaining });
    }
  } else {
    const directSaleAmount = totalAmount!;
    const directSaleMeta = rawInput.directSale;
    if (directSaleMeta !== undefined && (directSaleMeta === null || typeof directSaleMeta !== "object" || Array.isArray(directSaleMeta))) {
      throw new AccountingError("E_CLI_ARGS", "directSale metadata must be an object");
    }
    const directCustomerId = (directSaleMeta as Record<string, unknown> | undefined)?.customerId ?? rawInput.customerId;
    if (portalOnly) assertPortalCustomer(ctx, directCustomerId == null ? hostCustomerId : String(directCustomerId));
    planned.push({ kind: "direct_sale", invoice: null, invoiceId: null, amount: directSaleAmount });
  }

  const resolvedTotalAmount = totalAmount!;
  if (portalOnly && !hostCustomerId) throw new AccountingError("E_AUTH_DENIED", "portal customer scope is required");
  const invoicePlanned = planned.filter((entry) => entry.kind === "invoice_payment");
  if (invoicePlanned.length > 0) {
    const firstInvoice = invoicePlanned[0]!.invoice!;
    currencyId = firstInvoice.currencyId;
    for (const entry of invoicePlanned) {
      if (entry.invoice!.currencyId !== currencyId) {
        throw new AccountingError("E_CLI_ARGS", "payment allocation cannot mix invoice currencies");
      }
    }
  }
  currencyId = await resolvePaymentCurrency(tx, scope, currencyId);
  const unappliedTotal = planned
    .filter((entry) => entry.kind === "unapplied_credit")
    .reduce((acc, entry) => rationalAdd(acc, entry.amount, "unapplied credit total"), rationalZero());
  const directTotal = planned
    .filter((entry) => entry.kind === "direct_sale")
    .reduce((acc, entry) => rationalAdd(acc, entry.amount, "direct sale total"), rationalZero());
  const invoiceTotal = planned
    .filter((entry) => entry.kind === "invoice_payment")
    .reduce((acc, entry) => rationalAdd(acc, entry.amount, "invoice allocation total"), rationalZero());
  const invariantTotal = rationalAdd(rationalAdd(invoiceTotal, unappliedTotal, "allocation invariant"), directTotal, "allocation invariant");
  if (compareRational(invariantTotal, resolvedTotalAmount) !== 0) {
    throw new AccountingError("E_CLI_ARGS", "allocation invariant failed: invoice + unapplied + direct sale must equal total amount");
  }

  let glTransactionId: string | null = null;
  const anyGlAmount = planned.some((entry) => entry.amount.num > 0n);
  if (anyGlAmount) {
    const splits: Array<ReturnType<typeof splitFor>> = [
      splitFor(String((await resolveBankAccount(tx, store, scope, currencyId, rawInput.bankAccountId)).id), resolvedTotalAmount, `Payment allocation ${idempotencyKey ?? ""}`.trim()),
    ];
    if (invoiceTotal.num > 0n) {
      const ar = await resolveControlAccount(tx, scope, "invoice", currencyId);
      splits.push(splitFor(String(ar.id), negate(invoiceTotal), "AR payment allocation"));
    }
    if (unappliedTotal.num > 0n) {
      const creditAccount = rawInput.creditLiabilityAccountId
        ? { id: String(rawInput.creditLiabilityAccountId) }
        : await resolveCreditLiabilityAccount(tx, scope, currencyId);
      splits.push(splitFor(String(creditAccount.id), negate(unappliedTotal), "Unapplied customer credit"));
    }
    if (directTotal.num > 0n) {
      const saleAccount = rawInput.directSaleAccountId ?? rawInput.revenueAccountId
        ? { id: String(rawInput.directSaleAccountId ?? rawInput.revenueAccountId) }
        : await resolveDirectSaleAccount(tx, scope, currencyId);
      splits.push(splitFor(String(saleAccount.id), negate(directTotal), "Direct sale revenue"));
    }
    const nonZero = splits.filter((split) => split.valueNum !== 0n);
    if (nonZero.length < 2) throw new AccountingError("E_UNBALANCED_TX", "payment allocation requires at least two non-zero splits");
    const hasWorm = await tableExistsInTransaction(tx, "worm_archives");
    const transaction = await store.createTransactionInTransaction(
      tx,
      {
        companyId: scope.companyId,
        bookId: scope.bookId,
        currencyId,
        postDate: paymentDate,
        description: `Payment allocation${externalRef ? ` ${externalRef}` : ""}`,
        num: externalRef,
        status: "posted",
        ...(idempotencyKey ? { idempotencyKey: `payment-allocation:${idempotencyKey}:gl`.slice(0, 200) } : {}),
        createdBy: actorId,
        postedBy: actorId ?? "payment-allocation",
        splits: nonZero,
      },
      { wormSchema: hasWorm },
    );
    glTransactionId = transaction.id;
  }

  const groupId = newId();
  const allocations: PaymentAllocationRecord[] = [];
  const invoiceAllocations: Array<{
    invoiceId: string;
    allocationId: string;
    invoicePaymentId: string;
    hostInvoicePaymentId: string;
    amount: RationalAmount;
    appliedAmount: RationalAmount;
    openBalance: RationalAmount;
    remainingBalance: RationalAmount;
    invoiceVersion: number;
    invoiceStatus: string;
    status: string;
  }> = [];
  const invoiceBalances: Record<string, RationalAmount> = {};
  const updatedInvoiceBalances: Array<{ invoiceId: string; openBalance: RationalAmount; amountPaid: RationalAmount; status: string }> = [];
  let seq = 0;
  for (const entry of planned) {
    if (entry.amount.num <= 0n) continue;
    let invoicePaymentId: string | null = null;
    if (entry.kind === "invoice_payment" && entry.invoice) {
      invoicePaymentId = newId();
      await insertRow(tx, "invoice_payments", {
        id: invoicePaymentId,
        company_id: scope.companyId,
        book_id: scope.bookId,
        invoice_id: entry.invoice.id,
        payment_date: paymentDate,
        amount_num: entry.amount.num,
        amount_denom: entry.amount.denom,
        method: optionalText(rawInput.method, "method", 80) ?? "allocation",
        reference: externalRef,
        batch_id: null,
        gl_tx_id: glTransactionId,
        idempotency_key: idempotencyKey ? `alloc:${idempotencyKey}:${seq}`.slice(0, 200) : null,
        created_by: actorId,
        created_at: now,
      });
    }
    const allocationId = newId();
    await insertPaymentAllocationRow(tx, scope, {
      id: allocationId,
      groupId,
      seq,
      kind: entry.kind,
      invoiceId: entry.invoiceId,
      invoicePaymentId,
      reversalOfAllocationId: null,
      amount: entry.amount,
      currencyId,
      paymentDate,
      externalRef,
      idempotencyKey,
      requestHash,
      actorId,
      glTxId: glTransactionId,
      createdAt: now,
    });
    const insertedRows = await tx.query(
      `SELECT * FROM payment_allocations WHERE id = ${ph(tx, 1)} AND company_id = ${ph(tx, 2)}`,
      [allocationId, scope.companyId],
    );
    allocations.push(mapPaymentAllocation(insertedRows[0]!));
    if (entry.kind === "invoice_payment" && entry.invoice) {
      await updateInvoicePaidStatusInTransaction(tx, scope, entry.invoice, now);
      const post = await loadInvoiceOpenBalanceInTransaction(tx, scope, entry.invoice.id);
      invoiceBalances[entry.invoice.id] = post.open;
      invoiceAllocations.push({
        invoiceId: entry.invoice.id,
        allocationId,
        invoicePaymentId: invoicePaymentId!,
        hostInvoicePaymentId: invoicePaymentId!,
        amount: entry.amount,
        appliedAmount: entry.amount,
        openBalance: post.open,
        remainingBalance: post.open,
        invoiceVersion: post.invoice.version,
        invoiceStatus: post.invoice.status,
        status: post.invoice.status,
      });
      const existingUpdatedIndex = updatedInvoiceBalances.findIndex((item) => item.invoiceId === entry.invoice!.id);
      const updatedItem = {
        invoiceId: entry.invoice.id,
        openBalance: post.open,
        amountPaid: post.paid,
        status: post.invoice.status,
      };
      if (existingUpdatedIndex >= 0) updatedInvoiceBalances[existingUpdatedIndex] = updatedItem;
      else updatedInvoiceBalances.push(updatedItem);
    }
    seq += 1;
  }
  const hasWorm = await tableExistsInTransaction(tx, "worm_archives");
  await appendWormEventSafe(
    store,
    tx,
    {
      companyId: scope.companyId,
      bookId: scope.bookId,
      eventType: "subledger.payment.allocated",
      objId: allocations[0]?.id ?? groupId,
      payload: {
        allocationGroupId: groupId,
        idempotencyKey,
        externalRef,
        totalAmount: wireRational(resolvedTotalAmount),
        unappliedCreditAmount: wireRational(unappliedTotal),
        directSaleAmount: wireRational(directTotal),
        invoiceAllocations: invoiceAllocations.map((item) => ({ invoiceId: item.invoiceId, allocationId: item.allocationId, amount: wireRational(item.amount) })),
        actorId,
      },
      actor: actorId,
      occurredAt: now,
    },
    hasWorm,
  );
  return {
    allocationGroupId: groupId,
    allocationBatchId: groupId,
    allocationIds: allocations.map((row) => row.id),
    createdAllocationIds: allocations.map((row) => row.id),
    allocations,
    invoiceAllocations,
    invoiceBalances,
    updatedInvoiceBalances,
    totalAppliedToInvoices: wireRational(invoiceTotal),
    totalAmount: resolvedTotalAmount,
    unappliedCreditAmount: unappliedTotal,
    directSaleAmount: directTotal,
    glTransactionId,
    replayed: false,
  };
}

export async function reversePaymentAllocationInTransaction(
  tx: StoreTransaction,
  store: AccountingStore,
  ctx: ExecutionContext,
  rawInput: Record<string, any>,
): Promise<{
  allocationId: string;
  reversalAllocationId: string;
  reversalPaymentId: string | null;
  originalPaymentId: string | null;
  invoiceId: string | null;
  reversedAmount: RationalAmount;
  restoredBalance: RationalAmount | null;
  invoiceVersion: number | null;
  invoiceStatus: string | null;
  reversal: PaymentAllocationRecord;
  restoredInvoiceBalance: RationalAmount | null;
  glTransactionId: string | null;
  replayed: boolean;
}> {
  assertTransactionScoped(tx);
  const scope: ReportScope = { companyId: ctx.companyId, bookId: ctx.bookId };
  await requireSubledgerSchema(tx, ["payment_allocations"]);
  const allocationId = optionalText(rawInput.allocationId ?? rawInput.id, "allocationId", 128);
  const hostInvoicePaymentId = optionalText(rawInput.hostInvoicePaymentId ?? rawInput.invoicePaymentId, "hostInvoicePaymentId", 128);
  if (!allocationId && !hostInvoicePaymentId) {
    throw new AccountingError("E_CLI_ARGS", "allocationId or hostInvoicePaymentId is required");
  }
  const idempotencyKey = optionalText(rawInput.idempotencyKey ?? ctx.idempotencyKey, "idempotencyKey", 200);
  const actorId = optionalText(rawInput.actorId ?? ctx.actorId, "actorId", 128);
  const reason = optionalText(rawInput.reason, "reason", 500);
  const nowDate = ctx.now;
  const now = nowDate.toISOString();
  const paymentDate = assertIsoDate(rawInput.paymentDate ?? rawInput.reversalDate ?? now.slice(0, 10), "paymentDate");
  const rows = allocationId
    ? await tx.query(
        `SELECT * FROM payment_allocations WHERE id = ${ph(tx, 1)} AND company_id = ${ph(tx, 2)} AND book_id = ${ph(tx, 3)}`,
        [allocationId, scope.companyId, scope.bookId],
      )
    : await tx.query(
        `SELECT * FROM payment_allocations WHERE invoice_payment_id = ${ph(tx, 1)} AND company_id = ${ph(tx, 2)} AND book_id = ${ph(tx, 3)} AND allocation_kind = ${ph(tx, 4)} ORDER BY created_at, id LIMIT 1`,
        [hostInvoicePaymentId, scope.companyId, scope.bookId, "invoice_payment"],
      );
  const lookupLabel = allocationId ?? hostInvoicePaymentId;
  if (!rows[0]) throw new AccountingError("E_SUBLEDGER_NOT_FOUND", `payment allocation "${lookupLabel}" not found`);
  const original = mapPaymentAllocation(rows[0]);
  if (original.kind === "reversal") throw new AccountingError("E_CLI_ARGS", "cannot reverse a reversal allocation");
  if (idempotencyKey) {
    const existingReversalRows = await tx.query(
      `SELECT * FROM payment_allocations WHERE company_id = ${ph(tx, 1)} AND book_id = ${ph(tx, 2)} AND idempotency_key = ${ph(tx, 3)} ORDER BY allocation_seq, id`,
      [scope.companyId, scope.bookId, idempotencyKey],
    );
    const existingReversal = existingReversalRows.map(mapPaymentAllocation).find((row) => row.kind === "reversal");
    if (existingReversal) {
      if (existingReversal.reversalOfAllocationId !== original.id) {
        throw new AccountingError("E_CONFLICT", "idempotency key was reused for a different allocation reversal");
      }
      const replayRestored = original.invoiceId
        ? await loadInvoiceOpenBalanceInTransaction(tx, scope, original.invoiceId)
        : null;
      return {
        allocationId: original.id,
        reversalAllocationId: existingReversal.id,
        reversalPaymentId: existingReversal.invoicePaymentId,
        originalPaymentId: original.invoicePaymentId,
        invoiceId: original.invoiceId,
        reversedAmount: original.amount,
        restoredBalance: replayRestored?.open ?? null,
        invoiceVersion: replayRestored?.invoice.version ?? null,
        invoiceStatus: replayRestored?.invoice.status ?? null,
        reversal: existingReversal,
        restoredInvoiceBalance: replayRestored?.open ?? null,
        glTransactionId: existingReversal.glTxId,
        replayed: true,
      };
    }
  }
  const prior = await tx.query(
    `SELECT * FROM payment_allocations WHERE company_id = ${ph(tx, 1)} AND reversal_of_allocation_id = ${ph(tx, 2)} LIMIT 1`,
    [scope.companyId, original.id],
  );
  if (prior[0]) throw new AccountingError("E_CONFLICT", "payment allocation has already been reversed");
  if (original.invoiceId) {
    const invoice = await getInvoiceWith(tx, scope, original.invoiceId);
    assertPortalCustomer(ctx, invoice.contactId);
  }
  const currencyId = original.currencyId ?? (original.invoiceId ? (await getInvoiceWith(tx, scope, original.invoiceId)).currencyId : await resolvePaymentCurrency(tx, scope, null));
  const bank = await resolveBankAccount(tx, store, scope, currencyId, rawInput.bankAccountId);
  const splits: Array<ReturnType<typeof splitFor>> = [splitFor(String(bank.id), negate(original.amount), "Payment allocation reversal")];
  if (original.kind === "invoice_payment") {
    const ar = await resolveControlAccount(tx, scope, "invoice", currencyId);
    splits.push(splitFor(String(ar.id), original.amount, "AR allocation reversal"));
  } else if (original.kind === "unapplied_credit") {
    const credit = await resolveCreditLiabilityAccount(tx, scope, currencyId);
    splits.push(splitFor(String(credit.id), original.amount, "Unapplied credit reversal"));
  } else {
    const sale = await resolveDirectSaleAccount(tx, scope, currencyId);
    splits.push(splitFor(String(sale.id), original.amount, "Direct sale reversal"));
  }
  const hasWorm = await tableExistsInTransaction(tx, "worm_archives");
  const glTransaction = await store.createTransactionInTransaction(
    tx,
    {
      companyId: scope.companyId,
      bookId: scope.bookId,
      currencyId,
      postDate: paymentDate,
      description: `Reversal of payment allocation ${original.id}`,
      status: "posted",
      ...(idempotencyKey ? { idempotencyKey: `payment-allocation-reversal:${idempotencyKey}:gl`.slice(0, 200) } : {}),
      createdBy: actorId,
      postedBy: actorId ?? "payment-allocation",
      splits,
    },
    { wormSchema: hasWorm },
  );
  let invoicePaymentId: string | null = null;
  if (original.kind === "invoice_payment" && original.invoiceId) {
    invoicePaymentId = newId();
    await insertRow(tx, "invoice_payments", {
      id: invoicePaymentId,
      company_id: scope.companyId,
      book_id: scope.bookId,
      invoice_id: original.invoiceId,
      payment_date: paymentDate,
      amount_num: -original.amount.num,
      amount_denom: original.amount.denom,
      method: original.invoicePaymentId ? "reversal" : null,
      reference: `reversal:${original.id}`,
      batch_id: null,
      gl_tx_id: glTransaction.id,
      idempotency_key: idempotencyKey ? `rev:${idempotencyKey}`.slice(0, 200) : null,
      created_by: actorId,
      created_at: now,
    });
  }
  const reversalId = newId();
  await insertPaymentAllocationRow(tx, scope, {
    id: reversalId,
    groupId: newId(),
    seq: 0,
    kind: "reversal",
    invoiceId: original.invoiceId,
    invoicePaymentId,
    reversalOfAllocationId: original.id,
    amount: original.amount,
    currencyId,
    paymentDate,
    externalRef: original.externalRef,
    idempotencyKey,
    requestHash: null,
    actorId,
    glTxId: glTransaction.id,
    createdAt: now,
  });
  let restoredBalance: RationalAmount | null = null;
  let restoredInvoice: InvoiceRecord | null = null;
  if (original.invoiceId) {
    const invoice = await getInvoiceWith(tx, scope, original.invoiceId);
    await updateInvoicePaidStatusInTransaction(tx, scope, invoice, now);
    const restored = await loadInvoiceOpenBalanceInTransaction(tx, scope, original.invoiceId);
    restoredBalance = restored.open;
    restoredInvoice = restored.invoice;
  }
  const reversalRow = await tx.query(
    `SELECT * FROM payment_allocations WHERE id = ${ph(tx, 1)} AND company_id = ${ph(tx, 2)}`,
    [reversalId, scope.companyId],
  );
  const reversal = mapPaymentAllocation(reversalRow[0]!);
  await appendWormEventSafe(
    store,
    tx,
    {
      companyId: scope.companyId,
      bookId: scope.bookId,
      eventType: "subledger.payment.allocation_reversed",
      objId: reversal.id,
      payload: { allocationId: original.id, reversalAllocationId: reversal.id, amount: wireRational(original.amount), actorId, reason },
      actor: actorId,
      occurredAt: now,
    },
    hasWorm,
  );
  return {
    allocationId: original.id,
    reversalAllocationId: reversal.id,
    reversalPaymentId: reversal.invoicePaymentId,
    originalPaymentId: original.invoicePaymentId,
    invoiceId: original.invoiceId,
    reversedAmount: original.amount,
    restoredBalance,
    invoiceVersion: restoredInvoice?.version ?? null,
    invoiceStatus: restoredInvoice?.status ?? null,
    reversal,
    restoredInvoiceBalance: restoredBalance,
    glTransactionId: glTransaction.id,
    replayed: false,
  };
}

async function postInvoiceInTransaction(
  tx: StoreTransaction,
  store: AccountingStore,
  scope: ReportScope,
  invoice: InvoiceRecord,
  approvedBy: string,
  postedBy: string,
  now: string,
): Promise<InvoiceRecord> {
  if (invoice.status !== "approved") {
    const approved = await tx.execute(
      `UPDATE invoices SET status = ${ph(tx, 1)}, approved_by = ${ph(tx, 2)}, updated_at = ${ph(tx, 3)}, version = version + 1 WHERE id = ${ph(tx, 4)} AND company_id = ${ph(tx, 5)} AND book_id = ${ph(tx, 6)} AND status IN ('draft', 'pending_approval') AND version = ${ph(tx, 7)}`,
      ["approved", approvedBy, now, invoice.id, scope.companyId, scope.bookId, invoice.version],
    );
    if (approved.affectedRows === 0) throw new AccountingError("E_CONFLICT", `${invoice.docType} changed concurrently while approving`);
  }
  const current = await getInvoiceWith(tx, scope, invoice.id);
  const lineDebit = current.docType === "credit_note" || current.docType === "bill";
  const controlDebit = current.docType === "invoice" || current.docType === "bill_credit";
  const control = await resolveControlAccount(tx, scope, current.docType, current.currencyId);
  const splits: Array<ReturnType<typeof splitFor>> = [];
  let taxAccountId: string | null = null;
  for (const line of current.entries) {
    splits.push(splitFor(line.accountId, lineDebit ? line.amount : negate(line.amount), line.description));
    if (line.taxAmount.num !== 0n) {
      if (!taxAccountId) taxAccountId = String((await resolveTaxAccount(tx, scope)).id);
      splits.push(splitFor(taxAccountId, lineDebit ? line.taxAmount : negate(line.taxAmount), `${current.number} tax`));
    }
  }
  if (current.tax.num !== 0n && current.entries.every((line) => line.taxAmount.num === 0n)) {
    if (!taxAccountId) taxAccountId = String((await resolveTaxAccount(tx, scope)).id);
    splits.push(splitFor(taxAccountId, lineDebit ? current.tax : negate(current.tax), `${current.number} tax`));
  }
  splits.push(splitFor(String(control.id), controlDebit ? current.total : negate(current.total), `${current.number} ${current.docType === "invoice" || current.docType === "credit_note" ? "AR" : "AP"} control`));
  const nonZero = splits.filter((split) => split.valueNum !== 0n);
  if (nonZero.length < 2) throw new AccountingError("E_UNBALANCED_TX", `${current.docType} posting requires at least two non-zero splits`);
  const txId = newId();
  const hasWorm = await tableExistsInTransaction(tx, "worm_archives");
  const created = await store.createTransactionInTransaction(
    tx,
    {
      id: txId,
      companyId: scope.companyId,
      bookId: scope.bookId,
      currencyId: current.currencyId,
      postDate: current.issueDate,
      description: `${current.docType} ${current.number}`,
      num: current.number,
      status: "posted",
      idempotencyKey: `invoice:${current.id}:post`,
      createdBy: current.createdBy,
      approvedBy,
      postedBy,
      splits: nonZero,
    },
    { wormSchema: hasWorm },
  );
  const updated = await tx.execute(
    `UPDATE invoices SET status = ${ph(tx, 1)}, gl_tx_id = ${ph(tx, 2)}, posted_by = ${ph(tx, 3)}, posted_at = ${ph(tx, 4)}, updated_at = ${ph(tx, 5)}, version = version + 1 WHERE id = ${ph(tx, 6)} AND company_id = ${ph(tx, 7)} AND book_id = ${ph(tx, 8)} AND status = ${ph(tx, 9)} AND version = ${ph(tx, 10)}`,
    ["posted", created.id, postedBy, now, now, current.id, scope.companyId, scope.bookId, "approved", current.version],
  );
  if (updated.affectedRows === 0) throw new AccountingError("E_CONFLICT", "credit note changed concurrently while posting");
  await appendWormEventSafe(
    store,
    tx,
    {
      companyId: scope.companyId,
      bookId: scope.bookId,
      eventType: "subledger.invoice.posted",
      objId: current.id,
      payload: {
        documentType: current.docType,
        documentId: current.id,
        number: current.number,
        contactType: current.contactType,
        contactId: current.contactId,
        currencyId: current.currencyId,
        issueDate: current.issueDate,
        dueDate: current.dueDate,
        total: wireRational(current.total),
        tax: wireRational(current.tax),
        glTxId: created.id,
        postedBy,
      },
      actor: postedBy,
      occurredAt: now,
    },
    hasWorm,
  );
  return getInvoiceWith(tx, scope, current.id);
}

export async function createCreditNoteInTransactionCapability(
  tx: StoreTransaction,
  store: AccountingStore,
  ctx: ExecutionContext,
  rawInput: Record<string, any>,
): Promise<{
  creditNote: InvoiceRecord;
  invoice: InvoiceRecord;
  creditNoteId: string;
  number: string;
  status: string;
  glTxId: string | null;
  principalAmount: RationalAmount;
  taxAmount: RationalAmount;
  tipAdjustmentAmount: RationalAmount;
  total: RationalAmount;
  replayed: boolean;
}> {
  assertTransactionScoped(tx);
  const scope: ReportScope = { companyId: ctx.companyId, bookId: ctx.bookId };
  await requireSubledgerSchema(tx);
  const originalInvoiceId = optionalText(rawInput.invoiceId ?? rawInput.originalInvoiceId, "invoiceId", 128);
  let original: InvoiceRecord | null = null;
  if (originalInvoiceId) {
    original = await getInvoiceWith(tx, scope, originalInvoiceId);
    if (original.docType !== "invoice") throw new AccountingError("E_CLI_ARGS", "credit note invoiceId must reference an AR invoice");
    assertPortalCustomer(ctx, original.contactId);
  }
  const customerId = optionalText(rawInput.customerId ?? rawInput.contactId ?? original?.contactId, "customerId", 128);
  if (!customerId) throw new AccountingError("E_CLI_ARGS", "credit note requires customerId or invoiceId");
  assertPortalCustomer(ctx, customerId);
  if (original && original.contactId !== customerId) {
    throw new AccountingError("E_CLI_ARGS", "credit note customer does not match original invoice customer");
  }
  const principal = parseRationalInput(rawInput.principalAmount ?? rawInput.amount, "principalAmount");
  if (principal.num < 0n) throw new AccountingError("E_CLI_ARGS", "principalAmount must not be negative");
  const tax = rawInput.taxAmount === undefined ? rationalZero() : parseRationalInput(rawInput.taxAmount, "taxAmount");
  if (tax.num < 0n) throw new AccountingError("E_CLI_ARGS", "taxAmount must not be negative");
  const tip = rawInput.tipAdjustmentAmount === undefined ? rationalZero() : parseRationalInput(rawInput.tipAdjustmentAmount, "tipAdjustmentAmount");
  if (tip.num < 0n) throw new AccountingError("E_CLI_ARGS", "tipAdjustmentAmount must not be negative");
  const total = rationalAdd(rationalAdd(principal, tax, "credit note total"), tip, "credit note total");
  if (total.num <= 0n) throw new AccountingError("E_CLI_ARGS", "credit note total must be positive");
  let remainingCreditable: RationalAmount | null = null;
  if (original) {
    const marker = `Credit note for invoice ${original.id}`;
    const priorRows = await tx.query(
      `SELECT total_num, total_denom FROM invoices WHERE company_id = ${ph(tx, 1)} AND book_id = ${ph(tx, 2)} AND doc_type = ${ph(tx, 3)} AND contact_id = ${ph(tx, 4)} AND status IN ('posted', 'paid') AND memo LIKE ${ph(tx, 5)}`,
      [scope.companyId, scope.bookId, "credit_note", customerId, `${marker}%`],
    );
    let credited = rationalZero();
    for (const row of priorRows) {
      credited = rationalAdd(credited, rowRational(row.total_num, row.total_denom, "credited total"), "prior credits");
    }
    remainingCreditable = rationalSub(original.total, credited, "remaining creditable");
    if (compareRational(total, remainingCreditable) > 0) {
      throw new AccountingError("E_CLI_ARGS", "credit note exceeds remaining creditable amount", {
        total: wireRational(total),
        remainingCreditable: wireRational(remainingCreditable),
      });
    }
  }
  const currencyId = optionalText(rawInput.currencyId, "currencyId", 64) ?? original?.currencyId ?? await resolvePaymentCurrency(tx, scope, null);
  if (original && currencyId !== original.currencyId) throw new AccountingError("E_CLI_ARGS", "credit note currency must match original invoice");
  const issueDate = assertIsoDate(rawInput.issueDate ?? ctx.now.toISOString().slice(0, 10), "issueDate");
  const dueDate = rawInput.dueDate ? assertIsoDate(rawInput.dueDate, "dueDate") : issueDate;
  const accountId = optionalText(rawInput.principalAccountId ?? rawInput.revenueAccountId ?? rawInput.accountId, "principalAccountId", 128);
  const principalAccount = accountId ?? String((await resolveDirectSaleAccount(tx, scope, currencyId)).id);
  const tipAccountId = optionalText(rawInput.tipAccountId, "tipAccountId", 128) ?? principalAccount;
  const number = requiredText(rawInput.number ?? `CN-${newId().slice(0, 8)}`, "number", 120);
  const marker = original ? `Credit note for invoice ${original.id}` : null;
  const reason = optionalText(rawInput.reason, "reason", 500);
  const userMemo = optionalText(rawInput.memo, "memo", 1500) ?? reason;
  const memo = marker ? (userMemo ? `${marker} — ${userMemo}` : marker) : userMemo;
  const principalLineLabel = optionalText(rawInput.description, "description", 500) ?? reason ?? "Credit adjustment";
  const lines: InvoiceLineInput[] = [
    {
      description: principalLineLabel,
      accountId: principalAccount,
      quantity: "1",
      unitPrice: principal,
      ...(tax.num > 0n ? { taxAmount: tax } : {}),
    },
  ];
  if (tip.num > 0n) {
    lines.push({ description: "Tip adjustment", accountId: tipAccountId, quantity: "1", unitPrice: tip });
  }
  const actorId = optionalText(rawInput.actorId ?? ctx.actorId, "actorId", 128);
  const hasWorm = await tableExistsInTransaction(tx, "worm_archives");
  const created = await createInvoiceInTransaction(
    tx,
    store,
    {
      companyId: scope.companyId,
      bookId: scope.bookId,
      docType: "credit_note",
      number,
      contactId: customerId,
      issueDate,
      dueDate,
      currencyId,
      memo,
      lines,
      createdBy: actorId ?? "credit-note-requester",
      idempotencyKey: optionalText(rawInput.idempotencyKey ?? ctx.idempotencyKey, "idempotencyKey", 200),
    },
    { wormSchema: hasWorm, now: ctx.now },
  );
  let creditNote = created.invoice;
  const shouldPost = rawInput.post !== false && rawInput.draft !== true;
  if (shouldPost && creditNote.status !== "posted" && creditNote.status !== "paid") {
    const createdBy = creditNote.createdBy ?? actorId ?? "credit-note-requester";
    const approvedBy = optionalText(rawInput.approvedBy, "approvedBy", 128) ?? (createdBy === "credit-note-requester" ? "credit-note-approver" : `${createdBy}-approver`);
    const postedBy = optionalText(rawInput.postedBy, "postedBy", 128) ?? (approvedBy === "credit-note-poster" ? "credit-note-poster-2" : "credit-note-poster");
    if (approvedBy === createdBy || postedBy === createdBy) {
      throw new AccountingError("E_AUTH_DENIED", "separation of duties: credit note creator cannot approve or post the same credit note");
    }
    creditNote = await postInvoiceInTransaction(tx, store, scope, creditNote, approvedBy, postedBy, ctx.now.toISOString());
  }
  return {
    creditNote,
    invoice: creditNote,
    creditNoteId: creditNote.id,
    number: creditNote.number,
    status: creditNote.status,
    glTxId: creditNote.glTxId,
    principalAmount: principal,
    taxAmount: tax,
    tipAdjustmentAmount: tip,
    total,
    replayed: created.replayed,
  };
}

export async function createRecoveryInvoiceInTransaction(
  tx: StoreTransaction,
  store: AccountingStore,
  ctx: ExecutionContext,
  rawInput: Record<string, any>,
): Promise<{
  invoiceId: string;
  number: string;
  status: string;
  total: RationalAmount;
  glTxId: string | null;
  replayed: boolean;
}> {
  assertTransactionScoped(tx);
  const scope: ReportScope = { companyId: ctx.companyId, bookId: ctx.bookId };
  await requireSubledgerSchema(tx);
  const customerId = requiredText(rawInput.customerId, "customerId", 128);
  const issueDate = assertIsoDate(rawInput.issueDate, "issueDate");
  const dueDate = assertIsoDate(rawInput.dueDate, "dueDate");
  if (dueDate < issueDate) throw new AccountingError("E_CLI_ARGS", "dueDate must not precede issueDate");
  const amount = parseRationalInput(rawInput.amount, "amount");
  if (amount.num <= 0n) throw new AccountingError("E_CLI_ARGS", "amount must be positive");
  const description = requiredText(rawInput.description, "description", 500);
  const accountId = requiredText(rawInput.revenueOrRecoveryAccountId, "revenueOrRecoveryAccountId", 128);
  const reference = optionalText(rawInput.reference, "reference", 200);
  const idempotencyKey = requiredText(rawInput.idempotencyKey, "idempotencyKey", 200);
  const actorId = optionalText(rawInput.actorId ?? ctx.actorId, "actorId", 128) ?? "recovery-invoice-requester";
  const currencyId = await resolvePaymentCurrency(
    tx,
    scope,
    optionalText(rawInput.currencyId ?? rawInput.currencyCode, "currencyId", 64),
  );
  const payloadForHash = {
    docType: "invoice",
    contactId: customerId,
    issueDate,
    dueDate,
    currencyId,
    amount: wireRational(amount),
    description,
    accountId,
    reference,
  };
  const existingRows = await tx.query(
    `SELECT * FROM invoices WHERE book_id = ${ph(tx, 1)} AND idempotency_key = ${ph(tx, 2)} AND company_id = ${ph(tx, 3)} LIMIT 1`,
    [scope.bookId, idempotencyKey, scope.companyId],
  );
  if (existingRows[0]) {
    const existing = await getInvoiceWith(tx, scope, String(existingRows[0].id));
    const existingPayload = {
      docType: existing.docType,
      contactId: existing.contactId,
      issueDate: existing.issueDate,
      dueDate: existing.dueDate,
      currencyId: existing.currencyId,
      amount: wireRational(existing.total),
      description: existing.entries[0]?.description ?? "",
      accountId: existing.entries[0]?.accountId ?? "",
      reference: existing.memo?.startsWith("Recovery invoice reference: ")
        ? existing.memo.slice("Recovery invoice reference: ".length)
        : null,
    };
    assertIdempotencyPayloadConsistency(idempotencyKey, existingPayload, payloadForHash);
    return {
      invoiceId: existing.id,
      number: existing.number,
      status: existing.status,
      total: existing.total,
      glTxId: existing.glTxId,
      replayed: true,
    };
  }
  const number = requiredText(rawInput.number ?? `REC-${newId().slice(0, 8)}`, "number", 120);
  const memo = reference ? `Recovery invoice reference: ${reference}` : "Recovery invoice";
  const hasWorm = await tableExistsInTransaction(tx, "worm_archives");
  const created = await createInvoiceInTransaction(
    tx,
    store,
    {
      companyId: scope.companyId,
      bookId: scope.bookId,
      docType: "invoice",
      number,
      contactId: customerId,
      issueDate,
      dueDate,
      currencyId,
      memo,
      lines: [
        {
          description,
          accountId,
          quantity: "1",
          unitPrice: amount,
        },
      ],
      createdBy: actorId,
      idempotencyKey,
    },
    { wormSchema: hasWorm, now: ctx.now },
  );
  let invoice = created.invoice;
  const shouldPost = rawInput.post !== false && rawInput.draft !== true;
  if (shouldPost && invoice.status !== "posted" && invoice.status !== "paid") {
    const approvedBy = optionalText(rawInput.approvedBy, "approvedBy", 128) ?? `${actorId}-approver`;
    const postedBy = optionalText(rawInput.postedBy, "postedBy", 128) ?? "recovery-invoice-poster";
    if (approvedBy === actorId || postedBy === actorId) {
      throw new AccountingError("E_AUTH_DENIED", "separation of duties: recovery invoice creator cannot approve or post the same invoice");
    }
    invoice = await postInvoiceInTransaction(tx, store, scope, invoice, approvedBy, postedBy, ctx.now.toISOString());
  }
  return {
    invoiceId: invoice.id,
    number: invoice.number,
    status: invoice.status,
    total: invoice.total,
    glTxId: invoice.glTxId,
    replayed: created.replayed,
  };
}

export async function getCustomerOpenBalanceInTransaction(
  tx: StoreTransaction,
  ctx: ExecutionContext,
  input: { customerId?: string },
): Promise<{
  customerId: string;
  openBalance: RationalAmount;
  openBalanceWire: { num: string; denom: string };
  invoiceCount: number;
  openInvoiceCount: number;
}> {
  assertTransactionScoped(tx);
  const scope: ReportScope = { companyId: ctx.companyId, bookId: ctx.bookId };
  await requireSubledgerSchema(tx);
  const customerId = requiredText(input.customerId ?? (ctx as ExecutionContext & { hostCustomerId?: string }).hostCustomerId, "customerId", 128);
  assertPortalCustomer(ctx, customerId);
  const invoiceRows = await tx.query(
    `SELECT i.* FROM invoices i WHERE i.company_id = ${ph(tx, 1)} AND i.book_id = ${ph(tx, 2)} AND i.contact_type = ${ph(tx, 3)} AND i.contact_id = ${ph(tx, 4)} AND i.doc_type = ${ph(tx, 5)} AND i.status IN ('posted', 'paid') ORDER BY i.due_date, i.issue_date, i.id`,
    [scope.companyId, scope.bookId, "customer", customerId, "invoice"],
  );
  let openTotal = rationalZero();
  let invoiceCount = 0;
  for (const row of invoiceRows) {
    const invoiceId = String(row.id);
    const current = await loadInvoiceOpenBalanceInTransaction(tx, scope, invoiceId);
    if (current.open.num > 0n) {
      openTotal = rationalAdd(openTotal, current.open, "customer open balance");
      invoiceCount += 1;
    }
  }
  return {
    customerId,
    openBalance: openTotal,
    openBalanceWire: wireRational(openTotal),
    invoiceCount,
    openInvoiceCount: invoiceCount,
  };
}

export async function listOpenInvoicesForCustomerInTransaction(
  tx: StoreTransaction,
  ctx: ExecutionContext,
  input: { customerId?: string },
): Promise<Array<{
  id: string;
  invoiceId: string;
  number: string;
  customerId: string;
  issueDate: string;
  dueDate: string;
  currencyId: string;
  total: RationalAmount;
  paid: RationalAmount;
  openBalance: RationalAmount;
  outstanding: RationalAmount;
  version: number;
}>> {
  assertTransactionScoped(tx);
  const scope: ReportScope = { companyId: ctx.companyId, bookId: ctx.bookId };
  await requireSubledgerSchema(tx);
  const customerId = requiredText(input.customerId ?? (ctx as ExecutionContext & { hostCustomerId?: string }).hostCustomerId, "customerId", 128);
  assertPortalCustomer(ctx, customerId);
  const invoiceRows = await tx.query(
    `SELECT i.* FROM invoices i WHERE i.company_id = ${ph(tx, 1)} AND i.book_id = ${ph(tx, 2)} AND i.contact_type = ${ph(tx, 3)} AND i.contact_id = ${ph(tx, 4)} AND i.doc_type = ${ph(tx, 5)} AND i.status IN ('posted', 'paid') ORDER BY i.due_date, i.issue_date, i.id`,
    [scope.companyId, scope.bookId, "customer", customerId, "invoice"],
  );
  const result: Array<{
    id: string;
    invoiceId: string;
    number: string;
    customerId: string;
    issueDate: string;
    dueDate: string;
    currencyId: string;
    total: RationalAmount;
    paid: RationalAmount;
    openBalance: RationalAmount;
    outstanding: RationalAmount;
    version: number;
    status: string;
  }> = [];
  for (const row of invoiceRows) {
    const invoiceId = String(row.id);
    const current = await loadInvoiceOpenBalanceInTransaction(tx, scope, invoiceId);
    if (current.open.num <= 0n) continue;
    result.push({
      id: current.invoice.id,
      invoiceId: current.invoice.id,
      number: current.invoice.number,
      customerId: current.invoice.contactId,
      issueDate: current.invoice.issueDate,
      dueDate: current.invoice.dueDate,
      currencyId: current.invoice.currencyId,
      total: current.invoice.total,
      paid: current.paid,
      openBalance: current.open,
      outstanding: current.open,
      version: current.invoice.version,
      status: current.invoice.status,
    });
  }
  return result;
}

// ----------------------------------------------------- generic bank capability
export async function listUnmatchedBankLinesInTransaction(
  tx: StoreTransaction,
  ctx: ExecutionContext,
  input: Record<string, any> = {},
): Promise<Array<BankStatementLineRecord & { bankLineId: string; bookId: string; accountId: string; statementVersion: number; currencyId: string | null }>> {
  assertTransactionScoped(tx);
  const scope: ReportScope = { companyId: ctx.companyId, bookId: ctx.bookId };
  await requireBankSchema(tx as never);
  const params: StoreValue[] = [scope.companyId, scope.companyId, scope.bookId, "unmatched"];
  let sql = `SELECT l.*, s.book_id, s.account_id, s.version AS statement_version
    FROM bank_statement_lines l JOIN bank_statements s ON s.id = l.statement_id
    WHERE l.company_id = ${ph(tx, 1)} AND s.company_id = ${ph(tx, 2)} AND s.book_id = ${ph(tx, 3)} AND l.reconcile_state = ${ph(tx, 4)}`;
  const bankAccountId = input.bankAccountId ?? input.accountId;
  if (bankAccountId) {
    params.push(String(bankAccountId));
    sql += ` AND s.account_id = ${ph(tx, params.length)}`;
  }
  if (input.fromDate) {
    params.push(assertIsoDate(String(input.fromDate), "fromDate"));
    sql += ` AND l.post_date >= ${ph(tx, params.length)}`;
  }
  if (input.toDate) {
    params.push(assertIsoDate(String(input.toDate), "toDate"));
    sql += ` AND l.post_date <= ${ph(tx, params.length)}`;
  }
  const min = input.amountMin !== undefined ? parseRationalInput(input.amountMin, "amountMin") : null;
  const max = input.amountMax !== undefined ? parseRationalInput(input.amountMax, "amountMax") : null;
  const limit = input.limit === undefined ? 100 : Number(input.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new AccountingError("E_CLI_ARGS", "limit must be between 1 and 1000");
  sql += ` ORDER BY l.post_date, l.line_no, l.id`;
  const rows = await tx.query(sql, params as never[]);
  const result: Array<BankStatementLineRecord & { bankLineId: string; bookId: string; accountId: string; statementVersion: number; currencyId: string | null }> = [];
  for (const row of rows as Array<Record<string, unknown>>) {
    const amount = rowRational(row.amount_num, row.amount_denom, "line amount");
    if (min && compareRational(amount, min) < 0) continue;
    if (max && compareRational(amount, max) > 0) continue;
    const mapped = mapBankLine(row);
    result.push({
      ...mapped,
      bankLineId: mapped.id,
      bookId: String(row.book_id),
      accountId: String(row.account_id),
      statementVersion: Number(row.statement_version ?? 1),
      currencyId: null,
    });
    if (result.length >= limit) break;
  }
  return result;
}

export async function getBankLineInTransaction(
  tx: StoreTransaction,
  ctx: ExecutionContext,
  input: { bankLineId?: string; lineId?: string },
): Promise<BankStatementLineRecord & { bookId: string; accountId: string; statementStatus: string; statementVersion: number }> {
  assertTransactionScoped(tx);
  const scope: ReportScope = { companyId: ctx.companyId, bookId: ctx.bookId };
  await requireBankSchema(tx as never);
  const bankLineId = requiredText(input.bankLineId ?? input.lineId, "bankLineId", 128);
  const rows = await tx.query(
    `SELECT l.*, s.book_id, s.account_id, s.status AS statement_status, s.version AS statement_version
     FROM bank_statement_lines l JOIN bank_statements s ON s.id = l.statement_id
     WHERE l.id = ${ph(tx, 1)} AND l.company_id = ${ph(tx, 2)} AND s.company_id = ${ph(tx, 3)} AND s.book_id = ${ph(tx, 4)}`,
    [bankLineId, scope.companyId, scope.companyId, scope.bookId],
  );
  if (!rows[0]) throw new AccountingError("E_SUBLEDGER_NOT_FOUND", `bank statement line "${bankLineId}" not found`);
  const row = rows[0] as Record<string, unknown>;
  return {
    ...mapBankLine(row),
    bookId: String(row.book_id),
    accountId: String(row.account_id),
    statementStatus: String(row.statement_status),
    statementVersion: Number(row.statement_version ?? 1),
  };
}

export async function matchBankLineToJournalInTransaction(
  tx: StoreTransaction,
  store: AccountingStore,
  ctx: ExecutionContext,
  input: Record<string, any>,
): Promise<{
  line: BankStatementLineRecord;
  matchedTxId: string;
  matchedSplitId: string;
  variance: { readonly amount: RationalAmount; readonly amountWire: { num: string; denom: string }; readonly reason: string } | null;
  statementVersion: number;
  auditRecorded: boolean;
}> {
  assertTransactionScoped(tx);
  const scope: ReportScope = { companyId: ctx.companyId, bookId: ctx.bookId };
  await requireBankSchema(tx as never);
  const bankLineId = requiredText(input.bankLineId ?? input.lineId, "bankLineId", 128);
  const journalTxId = requiredText(input.journalTxId ?? input.txId ?? input.transactionId, "journalTxId", 128);
  const lineRows = await tx.query(
    `SELECT l.*, s.book_id, s.account_id, s.status AS statement_status, s.version AS statement_version
     FROM bank_statement_lines l JOIN bank_statements s ON s.id = l.statement_id
     WHERE l.id = ${ph(tx, 1)} AND l.company_id = ${ph(tx, 2)} AND s.company_id = ${ph(tx, 3)} AND s.book_id = ${ph(tx, 4)}`,
    [bankLineId, scope.companyId, scope.companyId, scope.bookId],
  );
  if (!lineRows[0]) throw new AccountingError("E_SUBLEDGER_NOT_FOUND", `bank statement line "${bankLineId}" not found`);
  const lineRow = lineRows[0] as Record<string, unknown>;
  if (String(lineRow.statement_status) === "locked" || String(lineRow.statement_status) === "reconciled") {
    throw new AccountingError("E_SUBLEDGER_IMMUTABLE", "bank statement is locked or reconciled");
  }
  if (String(lineRow.reconcile_state) !== "unmatched") {
    throw new AccountingError("E_CONFLICT", "bank statement line is already matched or excluded");
  }
  const statementVersion = Number(lineRow.statement_version ?? 1);
  const expectedVersion = input.expectedVersion === undefined ? null : Number(input.expectedVersion);
  if (expectedVersion !== null && (!Number.isInteger(expectedVersion) || expectedVersion !== statementVersion)) {
    throw new AccountingError("E_CONFLICT", "bank statement version mismatch; re-fetch and retry", {
      expectedVersion,
      currentVersion: statementVersion,
    });
  }
  const txRows = await tx.query(
    `SELECT * FROM transactions WHERE id = ${ph(tx, 1)} AND company_id = ${ph(tx, 2)} AND book_id = ${ph(tx, 3)}`,
    [journalTxId, scope.companyId, scope.bookId],
  );
  if (!txRows[0]) throw new AccountingError("E_TX_NOT_FOUND", `transaction "${journalTxId}" not found`);
  if (String(txRows[0].status) !== "posted") throw new AccountingError("E_CLI_ARGS", "only posted transactions can be matched to bank lines");
  const splitRows = await tx.query(
    `SELECT * FROM splits WHERE tx_id = ${ph(tx, 1)} AND company_id = ${ph(tx, 2)} AND account_id = ${ph(tx, 3)} ORDER BY id`,
    [journalTxId, scope.companyId, String(lineRow.account_id)],
  );
  const lineAmount = rowRational(lineRow.amount_num, lineRow.amount_denom, "line amount");
  const splitId = input.splitId ? String(input.splitId) : null;
  const candidates = splitRows.filter((row) => !splitId || String(row.id) === splitId);
  if (candidates.length === 0) throw new AccountingError("E_CLI_ARGS", "transaction has no split on the statement bank account");
  if (!splitId && candidates.length > 1) {
    throw new AccountingError("E_CLI_ARGS", "multiple splits on statement account; explicit splitId is required");
  }
  const chosen = candidates[0]!;
  const splitValue = rowRational(chosen.value_num, chosen.value_denom, "split value");
  const difference = rationalSub(lineAmount, splitValue, "matching variance");
  let variance: { amount: RationalAmount; amountWire: { num: string; denom: string }; reason: string } | null = null;
  if (difference.num !== 0n) {
    if (input.allowVariance !== true) {
      throw new AccountingError("E_RECONCILIATION_MISMATCH", "bank line amount does not match split amount", {
        lineAmount: wireRational(lineAmount),
        splitAmount: wireRational(splitValue),
        variance: wireRational(difference),
      });
    }
    const reason = optionalText(input.varianceReason, "varianceReason", 300);
    if (!reason) {
      throw new AccountingError("E_CLI_ARGS", "varianceReason is required when allowVariance is true");
    }
    variance = {
      amount: difference,
      amountWire: wireRational(difference),
      reason,
    };
  }
  const chosenId = String(chosen.id);
  if (chosen.reconcile_state !== "n") {
    throw new AccountingError("E_CONFLICT", "bank split is already reconciled or matched");
  }
  const used = await tx.query(
    `SELECT id FROM bank_statement_lines WHERE matched_split_id = ${ph(tx, 1)} AND company_id = ${ph(tx, 2)} LIMIT 1`,
    [chosenId, scope.companyId],
  );
  if (used[0]) throw new AccountingError("E_CONFLICT", "bank split is already matched to another statement line");
  const splitUpdate = await tx.execute(
    `UPDATE splits SET reconcile_state = ${ph(tx, 1)}, reconcile_date = ${ph(tx, 2)} WHERE id = ${ph(tx, 3)} AND company_id = ${ph(tx, 4)} AND reconcile_state = ${ph(tx, 5)}`,
    ["y", String(lineRow.post_date), chosenId, scope.companyId, "n"],
  );
  if (splitUpdate.affectedRows === 0) throw new AccountingError("E_CONFLICT", "bank split was already reconciled or matched");
  const lineUpdate = await tx.execute(
    `UPDATE bank_statement_lines SET reconcile_state = ${ph(tx, 1)}, matched_tx_id = ${ph(tx, 2)}, matched_split_id = ${ph(tx, 3)} WHERE id = ${ph(tx, 4)} AND company_id = ${ph(tx, 5)} AND reconcile_state = ${ph(tx, 6)}`,
    ["matched", journalTxId, chosenId, bankLineId, scope.companyId, "unmatched"],
  );
  if (lineUpdate.affectedRows === 0) throw new AccountingError("E_CONFLICT", "bank statement line was already matched or excluded");
  const actorId = optionalText(input.actorId ?? ctx.actorId, "actorId", 128);
  let auditRecorded = false;
  if (await tableExistsInTransaction(tx, "audit_events")) {
    try {
      const { appendAuditEventInTransaction } = await import("./audit-chain.js");
      await appendAuditEventInTransaction(tx, {
        companyId: scope.companyId,
        actorUserId: actorId,
        actorRole: "vertical_port",
        eventType: "subledger.bank_line.matched",
        objType: "bank_statement_line",
        objId: bankLineId,
        summary: {
          lineId: bankLineId,
          matchedTxId: journalTxId,
          matchedSplitId: chosenId,
          amount: wireRational(lineAmount),
          variance: variance ? variance.amountWire : null,
          varianceReason: variance?.reason ?? null,
        },
        occurredAt: ctx.now.toISOString(),
      });
      auditRecorded = true;
    } catch {
      auditRecorded = false;
    }
  }
  const updated = await tx.query(`SELECT * FROM bank_statement_lines WHERE id = ${ph(tx, 1)} AND company_id = ${ph(tx, 2)}`, [bankLineId, scope.companyId]);
  return {
    line: mapBankLine(updated[0]!),
    matchedTxId: journalTxId,
    matchedSplitId: chosenId,
    variance,
    statementVersion,
    auditRecorded,
  };
}

// ------------------------------------------------------------- payment batches
export interface PaymentBatchRecord {
  id: string;
  companyId: string;
  bookId: string;
  batchDate: string;
  status: string;
  currencyId: string | null;
  total: RationalAmount;
  glTxId: string | null;
  approvedBy: string | null;
  createdBy: string | null;
  memo: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  payments: InvoicePaymentRecord[];
}

function mapBatch(
  row: Record<string, unknown>,
  payments: InvoicePaymentRecord[],
  currencyId: string | null,
): PaymentBatchRecord {
  return {
    id: String(row.id),
    companyId: String(row.company_id),
    bookId: String(row.book_id),
    batchDate: String(row.batch_date),
    status: String(row.status),
    currencyId,
    total: rowRational(row.total_num, row.total_denom, "batch total"),
    glTxId: row.gl_tx_id == null ? null : String(row.gl_tx_id),
    approvedBy: row.approved_by == null ? null : String(row.approved_by),
    createdBy: row.created_by == null ? null : String(row.created_by),
    memo: row.memo == null ? null : String(row.memo),
    version: Number(row.version ?? 1),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    payments,
  };
}

async function loadBatchWith(executor: Executor, scope: ReportScope, id: string): Promise<PaymentBatchRecord> {
  const rows = await executor.query(
    `SELECT * FROM payment_batches WHERE id = ${ph(executor, 1)} AND company_id = ${ph(executor, 2)} AND book_id = ${ph(executor, 3)}`,
    [id, scope.companyId, scope.bookId],
  );
  if (!rows[0]) throw new AccountingError("E_SUBLEDGER_NOT_FOUND", `payment batch "${id}" not found`);
  const payments = await executor.query(
    `SELECT * FROM invoice_payments WHERE batch_id = ${ph(executor, 1)} AND company_id = ${ph(executor, 2)} AND book_id = ${ph(executor, 3)} ORDER BY created_at, id`,
    [id, scope.companyId, scope.bookId],
  );
  const mappedPayments = payments.map(mapPayment);
  let currencyId: string | null = null;
  const firstInvoiceId = mappedPayments[0]?.invoiceId;
  if (firstInvoiceId) {
    const invoiceRows = await executor.query(
      `SELECT currency_id FROM invoices WHERE id = ${ph(executor, 1)} AND company_id = ${ph(executor, 2)} AND book_id = ${ph(executor, 3)} LIMIT 1`,
      [firstInvoiceId, scope.companyId, scope.bookId],
    );
    if (invoiceRows[0]?.currency_id != null) currencyId = String(invoiceRows[0].currency_id);
  }
  return mapBatch(rows[0], mappedPayments, currencyId);
}

async function loadBatch(driver: StoreDriver, scope: ReportScope, id: string): Promise<PaymentBatchRecord> {
  return loadBatchWith(driver, scope, id);
}

export async function getPaymentBatch(
  driver: StoreDriver,
  input: { companyId?: string; bookId: string; id: string },
): Promise<PaymentBatchRecord> {
  const scope = scopeOf(input);
  await requireSubledgerSchema(driver, ["payment_batches"]);
  await assertBookScope(driver, scope);
  return loadBatch(driver, scope, input.id);
}

export async function createPaymentBatch(
  driver: StoreDriver,
  store: AccountingStore,
  input: {
    id?: string;
    companyId?: string;
    bookId: string;
    batchDate: string;
    items: ReadonlyArray<{ invoiceId: string; amount?: RationalInput }>;
    createdBy?: string | null;
    memo?: string | null;
  },
): Promise<PaymentBatchRecord> {
  const scope = scopeOf(input);
  await requireSubledgerSchema(driver, ["payment_batches"]);
  await assertBookScope(driver, scope);
  if (!Array.isArray(input.items) || input.items.length === 0) {
    throw new AccountingError("E_CLI_ARGS", "payment batch requires at least one item");
  }
  if (input.items.length > 200) throw new AccountingError("E_CLI_ARGS", "payment batch exceeds 200 items");
  const batchDate = assertIsoDate(input.batchDate, "batchDate");
  const batchId = input.id ?? newId();
  const now = new Date().toISOString();
  const hasWorm = await store.hasWormSchema();
  let strict = false;
  try {
    await driver.withTransaction(async (tx) => {
      let total = rationalZero();
      let currencyId: string | null = null;
      let flow: "AR" | "AP" | null = null;
      const seenInvoices = new Set<string>();
      const prepared: Array<{ invoice: InvoiceRecord; amount: RationalAmount; paymentId: string }> = [];
      for (let index = 0; index < input.items.length; index += 1) {
        const item = input.items[index]!;
        const invoiceId = requiredText(item.invoiceId, `items[${index}].invoiceId`, 64);
        if (seenInvoices.has(invoiceId)) {
          throw new AccountingError("E_CLI_ARGS", `items[${index}] duplicates invoice/bill "${invoiceId}" in the same payment batch`);
        }
        seenInvoices.add(invoiceId);
        const invoice = await getInvoiceWith(tx, scope, invoiceId);
        if (invoice.docType === "credit_note" || invoice.docType === "bill_credit") {
          throw new AccountingError("E_CLI_ARGS", "credit notes/bill credits cannot be batched for payment");
        }
        if (invoice.status !== "posted" && invoice.status !== "paid") {
          throw new AccountingError("E_CLI_ARGS", `invoice/bill "${invoice.number}" must be posted before batching`);
        }
        const docFlow: "AR" | "AP" = invoice.docType === "invoice" ? "AR" : "AP";
        if (flow === null) flow = docFlow;
        else if (flow !== docFlow) {
          throw new AccountingError("E_CLI_ARGS", "payment batch cannot mix AR invoices and AP bills");
        }
        if (currencyId === null) currencyId = invoice.currencyId;
        else if (currencyId !== invoice.currencyId) {
          throw new AccountingError("E_CLI_ARGS", "payment batch items must share one currency");
        }
        const lock = await tx.execute(
          `UPDATE invoices SET updated_at = ${ph(tx, 1)}, version = version + 1 WHERE id = ${ph(tx, 2)} AND company_id = ${ph(tx, 3)} AND book_id = ${ph(tx, 4)} AND status IN ('posted', 'paid') AND version = ${ph(tx, 5)}`,
          [now, invoice.id, scope.companyId, scope.bookId, invoice.version],
        );
        if (lock.affectedRows === 0) {
          throw new AccountingError("E_CONFLICT", `invoice/bill "${invoice.number}" changed concurrently while batching`);
        }
        const paidRow = await sumPaymentsWith(tx, invoice.id, scope.companyId, {
          bookId: scope.bookId,
          includeUnposted: true,
        });
        const outstanding = rationalSub(invoice.total, paidRow, "outstanding");
        const amount = item.amount !== undefined ? parseRationalInput(item.amount, `items[${index}].amount`) : outstanding;
        if (amount.num <= 0n || compareRational(amount, outstanding) > 0) {
          throw new AccountingError("E_CLI_ARGS", `items[${index}].amount must be positive and no more than outstanding`);
        }
        total = rationalAdd(total, amount, "batch total");
        prepared.push({ invoice, amount, paymentId: newId() });
      }
      await insertRow(tx, "payment_batches", {
        id: batchId,
        company_id: scope.companyId,
        book_id: scope.bookId,
        batch_date: batchDate,
        status: "draft",
        total_num: total.num,
        total_denom: total.denom,
        gl_tx_id: null,
        approved_by: null,
        created_by: optionalText(input.createdBy, "createdBy", 128),
        memo: optionalText(input.memo, "memo", 2000),
        version: 1,
        created_at: now,
        updated_at: now,
      });
      for (const item of prepared) {
        await insertRow(tx, "invoice_payments", {
          id: item.paymentId,
          company_id: scope.companyId,
          book_id: scope.bookId,
          invoice_id: item.invoice.id,
          payment_date: batchDate,
          amount_num: item.amount.num,
          amount_denom: item.amount.denom,
          method: "batch",
          reference: null,
          batch_id: batchId,
          gl_tx_id: null,
          idempotency_key: null,
          created_by: optionalText(input.createdBy, "createdBy", 128),
          created_at: now,
        });
      }
      const ev = await appendWormEventSafe(store, tx, {
        companyId: scope.companyId,
        bookId: scope.bookId,
        eventType: "subledger.payment_batch.created",
        objId: batchId,
        payload: { batchId, batchDate, total: wireRational(total), items: prepared.length },
        actor: input.createdBy ?? null,
        occurredAt: now,
      }, hasWorm);
      if (ev?.strict) strict = true;
    });
  } catch (error) {
    if (/unique constraint|duplicate key|UNIQUE constraint/i.test(errorMessage(error))) {
      throw new AccountingError("E_CONFLICT", "payment batch already exists or duplicate item");
    }
    throw error;
  }
  await flushIfStrict(store, strict, scope.companyId, scope.bookId);
  return loadBatch(driver, scope, batchId);
}

export async function approvePaymentBatch(
  driver: StoreDriver,
  store: AccountingStore,
  input: { companyId?: string; bookId: string; id: string; approvedBy: string; expectedVersion?: number },
): Promise<PaymentBatchRecord> {
  const scope = scopeOf(input);
  const approvedBy = requiredText(input.approvedBy, "approvedBy", 128);
  const batch = await loadBatch(driver, scope, input.id);
  if (batch.status !== "draft") throw new AccountingError("E_CLI_ARGS", `payment batch is ${batch.status}; expected draft`);
  if (batch.createdBy && batch.createdBy === approvedBy) {
    throw new AccountingError("E_AUTH_DENIED", "separation of duties: batch creator cannot approve the same batch");
  }
  const now = new Date().toISOString();
  const hasWorm = await store.hasWormSchema();
  let strict = false;
  await driver.withTransaction(async (tx) => {
    const result = await tx.execute(
      `UPDATE payment_batches SET status = ${ph(tx, 1)}, approved_by = ${ph(tx, 2)}, updated_at = ${ph(tx, 3)}, version = version + 1 WHERE id = ${ph(tx, 4)} AND company_id = ${ph(tx, 5)} AND book_id = ${ph(tx, 6)} AND status = ${ph(tx, 7)} AND version = ${ph(tx, 8)}`,
      ["approved", approvedBy, now, batch.id, scope.companyId, scope.bookId, "draft", input.expectedVersion ?? batch.version],
    );
    if (result.affectedRows === 0) throw new AccountingError("E_CONFLICT", "payment batch changed concurrently");
    const ev = await appendWormEventSafe(store, tx, {
      companyId: scope.companyId,
      bookId: scope.bookId,
      eventType: "subledger.payment_batch.approved",
      objId: batch.id,
      payload: { batchId: batch.id, approvedBy, total: wireRational(batch.total) },
      actor: approvedBy,
      occurredAt: now,
    }, hasWorm);
    if (ev?.strict) strict = true;
  });
  await flushIfStrict(store, strict, scope.companyId, scope.bookId);
  return loadBatch(driver, scope, batch.id);
}

export async function postPaymentBatch(
  driver: StoreDriver,
  store: AccountingStore,
  input: {
    companyId?: string;
    bookId: string;
    id: string;
    postedBy?: string | null;
    bankAccountId?: string;
    actorRoles?: readonly string[];
    actorRole?: string | null;
  },
): Promise<{ batch: PaymentBatchRecord; transaction: TransactionRecord | null; replayed: boolean }> {
  const scope = scopeOf(input);
  await requireSubledgerSchema(driver, ["payment_batches"]);
  await assertBookScope(driver, scope);
  const preBatch = await loadBatch(driver, scope, input.id);
  if (preBatch.status === "posted") {
    return {
      batch: preBatch,
      transaction: preBatch.glTxId ? await store.getTransaction(preBatch.glTxId, { companyId: scope.companyId, bookId: scope.bookId }) : null,
      replayed: true,
    };
  }
  if (preBatch.status === "voided") throw new AccountingError("E_SUBLEDGER_IMMUTABLE", "voided payment batch is immutable");
  if (preBatch.status !== "approved") throw new AccountingError("E_CLI_ARGS", `payment batch is ${preBatch.status}; approve before posting`);
  if (preBatch.payments.length === 0) throw new AccountingError("E_CLI_ARGS", "payment batch has no items");
  if (input.actorRoles && input.actorRoles.length > 0 && !input.actorRoles.some((role) => ["controller", "company_owner", "system_admin"].includes(role))) {
    throw new AccountingError("E_AUTH_DENIED", "posting a payment batch requires controller, company_owner or system_admin role");
  }
  const postedBy = optionalText(input.postedBy ?? preBatch.approvedBy ?? preBatch.createdBy, "postedBy", 128) ?? "payment-batch-runner";
  if (preBatch.createdBy && preBatch.createdBy === postedBy) {
    throw new AccountingError("E_AUTH_DENIED", "separation of duties: batch creator cannot post the same payment batch");
  }
  const txId = newId();
  const hasWorm = await store.hasWormSchema();
  let strict = false;
  let transactionRef: TransactionRecord | null = null;
  try {
    await driver.withTransaction(async (tx) => {
      const batch = await loadBatchWith(tx, scope, input.id);
      if (batch.status !== "approved") {
        throw new AccountingError("E_CONFLICT", "payment batch changed concurrently or is no longer postable");
      }
      if (batch.payments.length === 0) throw new AccountingError("E_CLI_ARGS", "payment batch has no items");
      if (batch.createdBy && batch.createdBy === postedBy) {
        throw new AccountingError("E_AUTH_DENIED", "separation of duties: batch creator cannot post the same payment batch");
      }
      const seenInvoiceIds = new Set<string>();
      const invoices: InvoiceRecord[] = [];
      const invoiceStatusUpdates: Array<{ invoice: InvoiceRecord; fullyPaid: boolean }> = [];
      let currencyId: string | null = null;
      let flow: "AR" | "AP" | null = null;
      const now = new Date().toISOString();
      for (const payment of batch.payments) {
        if (seenInvoiceIds.has(payment.invoiceId)) {
          throw new AccountingError("E_CLI_ARGS", `payment batch contains duplicate invoice/bill "${payment.invoiceId}"`);
        }
        seenInvoiceIds.add(payment.invoiceId);
        const invoice = await getInvoiceWith(tx, scope, payment.invoiceId);
        if (invoice.docType === "credit_note" || invoice.docType === "bill_credit") {
          throw new AccountingError("E_CLI_ARGS", "credit notes/bill credits cannot be paid in a batch");
        }
        if (invoice.status !== "posted" && invoice.status !== "paid") {
          throw new AccountingError("E_CLI_ARGS", `invoice/bill "${invoice.number}" must be posted before batch posting`);
        }
        const docFlow: "AR" | "AP" = invoice.docType === "invoice" ? "AR" : "AP";
        if (flow === null) flow = docFlow;
        else if (flow !== docFlow) throw new AccountingError("E_CLI_ARGS", "payment batch cannot mix AR invoices and AP bills");
        if (currencyId === null) currencyId = invoice.currencyId;
        else if (currencyId !== invoice.currencyId) throw new AccountingError("E_CLI_ARGS", "payment batch payments must share one currency");
        const lock = await tx.execute(
          `UPDATE invoices SET updated_at = ${ph(tx, 1)}, version = version + 1 WHERE id = ${ph(tx, 2)} AND company_id = ${ph(tx, 3)} AND book_id = ${ph(tx, 4)} AND status IN ('posted', 'paid') AND version = ${ph(tx, 5)}`,
          [now, invoice.id, scope.companyId, scope.bookId, invoice.version],
        );
        if (lock.affectedRows === 0) throw new AccountingError("E_CONFLICT", "invoice/bill changed concurrently while posting batch");
        const paid = await sumPaymentsWith(tx, invoice.id, scope.companyId, {
          bookId: scope.bookId,
          includeUnposted: false,
        });
        const outstanding = rationalSub(invoice.total, paid, "outstanding");
        if (outstanding.num <= 0n || compareRational(payment.amount, outstanding) > 0) {
          throw new AccountingError("E_CLI_ARGS", "payment batch amount exceeds the outstanding invoice/bill balance", {
            invoiceId: invoice.id,
            outstanding: wireRational(outstanding),
          });
        }
        invoices.push(invoice);
        invoiceStatusUpdates.push({
          invoice,
          fullyPaid: compareRational(rationalAdd(paid, payment.amount, "batch paid"), invoice.total) === 0,
        });
      }
      if (!currencyId) throw new AccountingError("E_CLI_ARGS", "payment batch has no valid currency");
      const bankAccount = await resolveBankAccount(tx, store, scope, currencyId, input.bankAccountId);
      if (String(bankAccount.commodity_id) !== currencyId) {
        throw new AccountingError("E_CLI_ARGS", "bank account currency must match the payment batch currency");
      }
      // Rebuild aggregates with the resolved bank account (all batch payments
      // settle through the same bank control split).
      const finalAggregates = new Map<string, RationalAmount>();
      const addFinal = (accountId: string, amount: RationalAmount): void => {
        const current = finalAggregates.get(accountId) ?? rationalZero();
        finalAggregates.set(accountId, rationalAdd(current, amount, "batch split"));
      };
      for (const payment of batch.payments) {
        const invoice = invoices.find((item) => item.id === payment.invoiceId)!;
        const control = await resolveControlAccount(tx, scope, invoice.docType, invoice.currencyId);
        if (invoice.docType === "invoice") {
          addFinal(String(control.id), negate(payment.amount));
          addFinal(String(bankAccount.id), payment.amount);
        } else {
          addFinal(String(control.id), payment.amount);
          addFinal(String(bankAccount.id), negate(payment.amount));
        }
      }
      const splits = [...finalAggregates.entries()]
        .filter(([, amount]) => amount.num !== 0n)
        .map(([accountId, amount]) => splitFor(accountId, amount, `Payment batch ${batch.id}`));
      if (splits.length < 2) throw new AccountingError("E_UNBALANCED_TX", "payment batch nets to no splits");
      const updated = await tx.execute(
        `UPDATE payment_batches SET status = ${ph(tx, 1)}, gl_tx_id = ${ph(tx, 2)}, updated_at = ${ph(tx, 3)}, version = version + 1 WHERE id = ${ph(tx, 4)} AND company_id = ${ph(tx, 5)} AND book_id = ${ph(tx, 6)} AND status = ${ph(tx, 7)} AND version = ${ph(tx, 8)}`,
        ["posted", txId, now, batch.id, scope.companyId, scope.bookId, "approved", batch.version],
      );
      if (updated.affectedRows === 0) {
        throw new AccountingError("E_CONFLICT", "payment batch changed concurrently while posting");
      }
      const transaction = await store.createTransactionInTransaction(
        tx,
        {
          id: txId,
          companyId: scope.companyId,
          bookId: scope.bookId,
          currencyId,
          postDate: batch.batchDate,
          description: `Payment batch ${batch.id.slice(0, 8)}${batch.memo ? ` — ${batch.memo}` : ""}`,
          num: `BATCH-${batch.batchDate}`,
          status: "posted",
          idempotencyKey: `payment-batch:${batch.id}:post`,
          createdBy: batch.createdBy,
          approvedBy: batch.approvedBy,
          postedBy,
          ...(input.actorRole ? { actorRole: input.actorRole } : {}),
          ...(input.actorRoles ? { actorRoles: input.actorRoles } : {}),
          splits,
        },
        { wormSchema: hasWorm },
      );
      transactionRef = transaction;
      const payUpdate = await tx.execute(
        `UPDATE invoice_payments SET gl_tx_id = ${ph(tx, 1)} WHERE batch_id = ${ph(tx, 2)} AND company_id = ${ph(tx, 3)} AND book_id = ${ph(tx, 4)}`,
        [transaction.id, batch.id, scope.companyId, scope.bookId],
      );
      if (payUpdate.affectedRows === 0) throw new AccountingError("E_CONFLICT", "payment batch has no payments to post");
      for (const item of invoiceStatusUpdates) {
        if (item.fullyPaid) {
          const upd = await tx.execute(
            `UPDATE invoices SET status = ${ph(tx, 1)}, updated_at = ${ph(tx, 2)} WHERE id = ${ph(tx, 3)} AND company_id = ${ph(tx, 4)} AND book_id = ${ph(tx, 5)} AND status = ${ph(tx, 6)}`,
            ["paid", now, item.invoice.id, scope.companyId, scope.bookId, "posted"],
          );
          if (upd.affectedRows === 0) throw new AccountingError("E_CONFLICT", "invoice status changed concurrently while posting batch");
        }
      }
      const ev = await appendWormEventSafe(store, tx, {
        companyId: scope.companyId,
        bookId: scope.bookId,
        eventType: "subledger.payment_batch.posted",
        objId: batch.id,
        payload: {
          batchId: batch.id,
          batchDate: batch.batchDate,
          total: wireRational(batch.total),
          glTxId: transaction.id,
          items: batch.payments.length,
          invoices: [...new Set(invoices.map((item) => item.id))],
        },
        actor: postedBy,
        occurredAt: now,
      }, hasWorm);
      if (ev?.strict || transaction.status === "posting_pending_worm") strict = true;
    });
  } catch (error) {
    if (/unique constraint|duplicate key|UNIQUE constraint/i.test(errorMessage(error))) {
      throw new AccountingError("E_CONFLICT", "payment batch posting conflict or duplicate GL link");
    }
    throw error;
  }
  if (strict) await store.flushStrictWorm(scope.companyId, scope.bookId);
  let transaction = transactionRef!;
  if (transaction.status === "posting_pending_worm") {
    transaction = (await store.getTransaction(transaction.id, { companyId: scope.companyId, bookId: scope.bookId })) ?? transaction;
  }
  return { batch: await loadBatch(driver, scope, preBatch.id), transaction, replayed: false };
}

// --------------------------------------------------------------- aging + tax
export interface AgingRow {
  invoiceId: string;
  docType: string;
  number: string;
  contactId: string;
  contactName: string;
  issueDate: string;
  dueDate: string;
  currencyId: string;
  currencyMnemonic: string | null;
  total: RationalAmount;
  paid: RationalAmount;
  outstanding: RationalAmount;
  ageDays: number;
  bucket: "current" | "1_30" | "31_60" | "61_90" | "90_plus";
}

export interface AgingReport {
  reportType: "ar-aging" | "ap-aging";
  asOf: string;
  currencyId: string | null;
  currencyMnemonic: string | null;
  rows: AgingRow[];
  totals: {
    current: RationalAmount;
    days1to30: RationalAmount;
    days31to60: RationalAmount;
    days61to90: RationalAmount;
    days90plus: RationalAmount;
    outstanding: RationalAmount;
  } | null;
}

function bucketFor(ageDays: number): AgingRow["bucket"] {
  if (ageDays <= 0) return "current";
  if (ageDays <= 30) return "1_30";
  if (ageDays <= 60) return "31_60";
  if (ageDays <= 90) return "61_90";
  return "90_plus";
}

export async function invoiceAgingReport(
  driver: StoreDriver,
  input: { companyId?: string; bookId: string; asOf?: string; docType?: "invoice" | "bill"; currency?: string },
): Promise<AgingReport> {
  const scope = scopeOf(input);
  await requireSubledgerSchema(driver);
  await assertBookScope(driver, scope);
  const asOf = dateOnly(input.asOf, "asOf", () => new Date().toISOString().slice(0, 10));
  const docType = input.docType ?? "invoice";
  if (docType !== "invoice" && docType !== "bill") throw new AccountingError("E_CLI_ARGS", "aging docType must be invoice or bill");
  const docTypes = docType === "invoice" ? ["invoice", "credit_note"] : ["bill", "bill_credit"];
  const currencies = await driver.query(
    `SELECT id, mnemonic FROM commodities WHERE company_id = ${ph(driver, 1)}`,
    [scope.companyId],
  );
  const currencyMap = new Map(currencies.map((row) => [String(row.id), String(row.mnemonic)]));
  let filterCurrencyId: string | null = null;
  if (input.currency) {
    const match = currencies.find((row) => String(row.mnemonic).toUpperCase() === input.currency!.toUpperCase());
    if (!match) throw new AccountingError("E_CLI_ARGS", `currency "${input.currency}" not found`);
    filterCurrencyId = String(match.id);
  }
  const invoiceRows = await driver.query(
    `SELECT i.* FROM invoices i JOIN transactions t ON t.id = i.gl_tx_id
     WHERE i.company_id = ${ph(driver, 1)} AND i.book_id = ${ph(driver, 2)} AND i.doc_type IN (${ph(driver, 3)}, ${ph(driver, 4)}) AND i.status IN ('posted', 'paid') AND i.issue_date <= ${ph(driver, 5)}
       AND t.company_id = ${ph(driver, 6)} AND t.book_id = ${ph(driver, 7)} AND t.status = ${ph(driver, 8)}
     ORDER BY i.due_date, i.number, i.id`,
    [scope.companyId, scope.bookId, docTypes[0]!, docTypes[1]!, asOf, scope.companyId, scope.bookId, "posted"],
  );
  const filtered = filterCurrencyId ? invoiceRows.filter((row) => String(row.currency_id) === filterCurrencyId) : invoiceRows;
  const currencyIds = new Set(filtered.map((row) => String(row.currency_id)));
  if (!filterCurrencyId && currencyIds.size > 1) {
    throw new AccountingError("E_CLI_ARGS", "aging report mixes multiple currencies; pass currency to aggregate explicitly", {
      currencies: [...currencyIds].sort(),
    });
  }
  const rows: AgingRow[] = [];
  let current = rationalZero();
  let days1to30 = rationalZero();
  let days31to60 = rationalZero();
  let days61to90 = rationalZero();
  let days90plus = rationalZero();
  let totalOutstanding = rationalZero();
  for (const row of filtered) {
    const invoiceId = String(row.id);
    const rowDocType = String(row.doc_type);
    const isCredit = rowDocType === "credit_note" || rowDocType === "bill_credit";
    const total = rowRational(row.total_num, row.total_denom, "invoice total");
    const paid = await sumPayments(driver, invoiceId, scope.companyId, asOf, scope.bookId);
    const open = rationalSub(total, paid, "outstanding");
    const outstanding = isCredit ? negate(open) : open;
    if (outstanding.num === 0n) continue;
    const dueDate = String(row.due_date);
    const ageDays = Math.max(0, daysBetween(dueDate, asOf));
    const bucket = bucketFor(ageDays);
    const contactType = String(row.contact_type);
    const table = contactType === "customer" ? "customers" : "vendors";
    const contactRows = await driver.query(
      `SELECT name FROM ${quoteId(table)} WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} AND book_id = ${ph(driver, 3)}`,
      [String(row.contact_id), scope.companyId, scope.bookId],
    );
    rows.push({
      invoiceId,
      docType: rowDocType,
      number: String(row.number),
      contactId: String(row.contact_id),
      contactName: String(contactRows[0]?.name ?? ""),
      issueDate: String(row.issue_date),
      dueDate,
      currencyId: String(row.currency_id),
      currencyMnemonic: currencyMap.get(String(row.currency_id)) ?? null,
      total,
      paid,
      outstanding,
      ageDays,
      bucket,
    });
    totalOutstanding = rationalAdd(totalOutstanding, outstanding, "aging total");
    if (bucket === "current") current = rationalAdd(current, outstanding, "aging current");
    else if (bucket === "1_30") days1to30 = rationalAdd(days1to30, outstanding, "aging 1-30");
    else if (bucket === "31_60") days31to60 = rationalAdd(days31to60, outstanding, "aging 31-60");
    else if (bucket === "61_90") days61to90 = rationalAdd(days61to90, outstanding, "aging 61-90");
    else days90plus = rationalAdd(days90plus, outstanding, "aging 90+");
  }
  const onlyCurrencyId = filterCurrencyId ?? (currencyIds.size === 1 ? [...currencyIds][0]! : null);
  return {
    reportType: docType === "invoice" ? "ar-aging" : "ap-aging",
    asOf,
    currencyId: onlyCurrencyId,
    currencyMnemonic: onlyCurrencyId ? currencyMap.get(onlyCurrencyId) ?? null : null,
    rows,
    totals: {
      current,
      days1to30,
      days31to60,
      days61to90,
      days90plus,
      outstanding: totalOutstanding,
    },
  };
}

export interface VendorTaxSummaryRow {
  vendorId: string;
  name: string;
  taxIdLast4: string | null;
  billCount: number;
  paymentCount: number;
  totalBilled: RationalAmount;
  totalPaid: RationalAmount;
}

export async function vendorTaxSummary(
  driver: StoreDriver,
  input: { companyId?: string; bookId: string; year: number; currency?: string },
): Promise<{ year: number; startDate: string; endDate: string; currencyId: string | null; currencyMnemonic: string | null; rows: VendorTaxSummaryRow[]; totalPaid: RationalAmount; totalBilled: RationalAmount }> {
  const scope = scopeOf(input);
  await requireSubledgerSchema(driver);
  await assertBookScope(driver, scope);
  if (!Number.isInteger(input.year) || input.year < 1900 || input.year > 9999) {
    throw new AccountingError("E_CLI_ARGS", "year must be an integer between 1900 and 9999");
  }
  const startDate = `${String(input.year).padStart(4, "0")}-01-01`;
  const endDate = `${String(input.year).padStart(4, "0")}-12-31`;
  const vendorRows = await driver.query(
    `SELECT * FROM vendors WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND is_1099 = ${ph(driver, 3)} ORDER BY name`,
    [scope.companyId, scope.bookId, boolParam(driver, true)],
  );
  const currencies = await driver.query(`SELECT id, mnemonic FROM commodities WHERE company_id = ${ph(driver, 1)}`, [scope.companyId]);
  const currencyMap = new Map(currencies.map((row) => [String(row.id), String(row.mnemonic)]));
  let filterCurrencyId: string | null = null;
  if (input.currency) {
    const match = currencies.find((row) => String(row.mnemonic).toUpperCase() === input.currency!.toUpperCase());
    if (!match) throw new AccountingError("E_CLI_ARGS", `currency "${input.currency}" not found`);
    filterCurrencyId = String(match.id);
  }
  const billRows = await driver.query(
    `SELECT i.* FROM invoices i JOIN transactions t ON t.id = i.gl_tx_id
     JOIN vendors v ON v.id = i.contact_id
     WHERE i.company_id = ${ph(driver, 1)} AND i.book_id = ${ph(driver, 2)} AND i.doc_type IN ('bill', 'bill_credit')
       AND i.status IN ('posted', 'paid') AND i.issue_date >= ${ph(driver, 3)} AND i.issue_date <= ${ph(driver, 4)}
       AND t.company_id = ${ph(driver, 5)} AND t.book_id = ${ph(driver, 6)} AND t.status = ${ph(driver, 7)}
       AND v.company_id = ${ph(driver, 8)} AND v.book_id = ${ph(driver, 9)} AND v.is_1099 = ${ph(driver, 10)}`,
    [scope.companyId, scope.bookId, startDate, endDate, scope.companyId, scope.bookId, "posted", scope.companyId, scope.bookId, boolParam(driver, true)],
  );
  const paymentRows = await driver.query(
    `SELECT p.amount_num, p.amount_denom, p.payment_date, i.contact_id, i.currency_id
     FROM invoice_payments p
     JOIN invoices i ON i.id = p.invoice_id
     JOIN transactions t ON t.id = p.gl_tx_id
     JOIN vendors v ON v.id = i.contact_id
     WHERE p.company_id = ${ph(driver, 1)} AND p.book_id = ${ph(driver, 2)}
       AND i.company_id = ${ph(driver, 3)} AND i.book_id = ${ph(driver, 4)}
       AND t.company_id = ${ph(driver, 5)} AND t.book_id = ${ph(driver, 6)} AND t.status = ${ph(driver, 7)}
       AND v.company_id = ${ph(driver, 8)} AND v.book_id = ${ph(driver, 9)} AND v.is_1099 = ${ph(driver, 10)}
       AND i.doc_type = 'bill'
       AND p.payment_date >= ${ph(driver, 11)} AND p.payment_date <= ${ph(driver, 12)}
       AND p.gl_tx_id IS NOT NULL`,
    [
      scope.companyId, scope.bookId,
      scope.companyId, scope.bookId,
      scope.companyId, scope.bookId, "posted",
      scope.companyId, scope.bookId, boolParam(driver, true),
      startDate, endDate,
    ],
  );
  const scopedBills = filterCurrencyId ? billRows.filter((row) => String(row.currency_id) === filterCurrencyId) : billRows;
  const scopedPayments = filterCurrencyId ? paymentRows.filter((row) => String(row.currency_id) === filterCurrencyId) : paymentRows;
  const currencyIds = new Set<string>();
  for (const row of scopedBills) currencyIds.add(String(row.currency_id));
  for (const row of scopedPayments) currencyIds.add(String(row.currency_id));
  if (!filterCurrencyId && currencyIds.size > 1) {
    throw new AccountingError("E_CLI_ARGS", "vendor tax summary mixes multiple currencies; pass currency explicitly");
  }
  const rows: VendorTaxSummaryRow[] = [];
  let totalPaid = rationalZero();
  let totalBilled = rationalZero();
  for (const vendor of vendorRows) {
    const vendorId = String(vendor.id);
    const vendorBills = scopedBills.filter((row) => String(row.contact_id) === vendorId);
    const vendorPayments = scopedPayments.filter((row) => String(row.contact_id) === vendorId);
    if (vendorBills.length === 0 && vendorPayments.length === 0) continue;
    let billed = rationalZero();
    let paid = rationalZero();
    for (const bill of vendorBills) {
      const total = rowRational(bill.total_num, bill.total_denom, "bill total");
      const signed = String(bill.doc_type) === "bill_credit" ? negate(total) : total;
      billed = rationalAdd(billed, signed, "vendor billed");
    }
    for (const payment of vendorPayments) {
      paid = rationalAdd(paid, rowRational(payment.amount_num, payment.amount_denom, "payment amount"), "vendor paid");
    }
    const taxId = vendor.tax_id == null ? null : String(vendor.tax_id);
    rows.push({
      vendorId,
      name: String(vendor.name),
      taxIdLast4: taxId ? taxId.slice(-4) : null,
      billCount: vendorBills.length,
      paymentCount: vendorPayments.length,
      totalBilled: billed,
      totalPaid: paid,
    });
    totalPaid = rationalAdd(totalPaid, paid, "tax total paid");
    totalBilled = rationalAdd(totalBilled, billed, "tax total billed");
  }
  const onlyCurrencyId = filterCurrencyId ?? (currencyIds.size === 1 ? [...currencyIds][0]! : null);
  return {
    year: input.year,
    startDate,
    endDate,
    currencyId: onlyCurrencyId,
    currencyMnemonic: onlyCurrencyId ? currencyMap.get(onlyCurrencyId) ?? null : null,
    rows,
    totalPaid,
    totalBilled,
  };
}

// --------------------------------------------------------------- bank import
export interface BankStatementLineRecord {
  id: string;
  statementId: string;
  lineNo: number;
  postDate: string;
  description: string | null;
  reference: string | null;
  fitid: string | null;
  amount: RationalAmount;
  reconcileState: string;
  matchedTxId: string | null;
  matchedSplitId: string | null;
  ruleId: string | null;
  memo: string | null;
}

export interface BankStatementRecord {
  id: string;
  companyId: string;
  bookId: string;
  accountId: string;
  sourceFormat: BankStatementFormat;
  filename: string;
  sha256: string;
  statementStart: string | null;
  statementEnd: string | null;
  beginningBalance: RationalAmount;
  endingBalance: RationalAmount;
  importedAt: string;
  importedBy: string | null;
  status: string;
  version: number;
  lines: BankStatementLineRecord[];
}

function mapBankLine(row: Record<string, unknown>): BankStatementLineRecord {
  return {
    id: String(row.id),
    statementId: String(row.statement_id),
    lineNo: Number(row.line_no),
    postDate: String(row.post_date),
    description: row.description == null ? null : String(row.description),
    reference: row.reference == null ? null : String(row.reference),
    fitid: row.fitid == null ? null : String(row.fitid),
    amount: rowRational(row.amount_num, row.amount_denom, "line amount"),
    reconcileState: String(row.reconcile_state),
    matchedTxId: row.matched_tx_id == null ? null : String(row.matched_tx_id),
    matchedSplitId: row.matched_split_id == null ? null : String(row.matched_split_id),
    ruleId: row.rule_id == null ? null : String(row.rule_id),
    memo: row.memo == null ? null : String(row.memo),
  };
}

function mapBankStatement(row: Record<string, unknown>, lines: BankStatementLineRecord[]): BankStatementRecord {
  return {
    id: String(row.id),
    companyId: String(row.company_id),
    bookId: String(row.book_id),
    accountId: String(row.account_id),
    sourceFormat: String(row.source_format) as BankStatementFormat,
    filename: String(row.filename),
    sha256: String(row.sha256),
    statementStart: row.statement_start == null ? null : String(row.statement_start),
    statementEnd: row.statement_end == null ? null : String(row.statement_end),
    beginningBalance: rowRational(row.beginning_balance_num, row.beginning_balance_denom, "beginning balance"),
    endingBalance: rowRational(row.ending_balance_num, row.ending_balance_denom, "ending balance"),
    importedAt: String(row.imported_at),
    importedBy: row.imported_by == null ? null : String(row.imported_by),
    status: String(row.status),
    version: Number(row.version ?? 1),
    lines,
  };
}

async function requireBankSchema(driver: StoreDriver): Promise<void> {
  await requireSubledgerSchema(driver, ["bank_statements", "bank_statement_lines", "reconciliation_sessions", "bank_rules"]);
}

export async function importBankStatement(
  driver: StoreDriver,
  store: AccountingStore,
  input: {
    id?: string;
    companyId?: string;
    bookId: string;
    accountId: string;
    filename: string;
    format?: BankStatementFormat;
    content: string | Uint8Array;
    importedBy?: string | null;
  },
): Promise<{ statement: BankStatementRecord; parsed: ParsedBankStatement }> {
  const scope = scopeOf(input);
  await requireBankSchema(driver);
  await assertBookScope(driver, scope);
  const accountRows = await driver.query(
    `SELECT id, commodity_id FROM accounts WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} AND book_id = ${ph(driver, 3)} AND archived = ${ph(driver, 4)}`,
    [input.accountId, scope.companyId, scope.bookId, boolParam(driver, false)],
  );
  if (!accountRows[0]) throw new AccountingError("E_ACCOUNT_NOT_FOUND", `bank account "${input.accountId}" not found`);
  const filename = requiredText(input.filename, "filename", 200).replace(/[\\/]/g, "_");
  let format = input.format;
  if (!format) {
    const lower = filename.toLowerCase();
    if (lower.endsWith(".qfx")) format = "qfx";
    else if (lower.endsWith(".qbo")) format = "qbo";
    else if (lower.endsWith(".ofx")) format = "ofx";
    else if (lower.endsWith(".qif")) format = "qif";
    else if (lower.endsWith(".csv")) format = "csv";
    else if (lower.endsWith(".sta") || lower.endsWith(".mt940")) format = "mt940";
    else throw new AccountingError("E_CLI_ARGS", "bank statement format is required when the filename extension is unknown");
  }
  const bytes = typeof input.content === "string" ? Buffer.from(input.content, "utf8") : Buffer.from(input.content);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const parsed = parseBankStatement(format, bytes);
  const duplicate = await driver.query(
    `SELECT id FROM bank_statements WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND account_id = ${ph(driver, 3)} AND sha256 = ${ph(driver, 4)}`,
    [scope.companyId, scope.bookId, input.accountId, sha256],
  );
  if (duplicate[0]) throw new AccountingError("E_CONFLICT", "this bank statement file was already imported for the account");
  const fitids = parsed.lines.map((line) => line.fitid).filter((value): value is string => Boolean(value));
  if (fitids.length > 0) {
    for (const fitid of fitids) {
      const existingLine = await driver.query(
        `SELECT l.id FROM bank_statement_lines l JOIN bank_statements s ON s.id = l.statement_id
         WHERE l.company_id = ${ph(driver, 1)} AND s.company_id = ${ph(driver, 2)} AND s.book_id = ${ph(driver, 3)} AND s.account_id = ${ph(driver, 4)} AND l.fitid = ${ph(driver, 5)} LIMIT 1`,
        [scope.companyId, scope.companyId, scope.bookId, input.accountId, fitid],
      );
      if (existingLine[0]) {
        throw new AccountingError("E_CONFLICT", `bank statement FITID "${fitid}" was already imported for the account`);
      }
    }
  }
  const id = input.id ?? newId();
  const now = new Date().toISOString();
  const lineSum = parsed.lines.reduce((total, line) => rationalAdd(total, line.amount, "statement sum"), rationalZero());
  const beginning = parsed.beginningBalance ?? rationalZero();
  const ending =
    parsed.endingBalance ??
    (parsed.beginningBalance ? rationalAdd(beginning, lineSum, "statement ending") : lineSum);
  const hasWorm = await store.hasWormSchema();
  let strict = false;
  try {
    await driver.withTransaction(async (tx) => {
      await insertRow(tx, "bank_statements", {
        id,
        company_id: scope.companyId,
        book_id: scope.bookId,
        account_id: input.accountId,
        source_format: parsed.format === "qbo" ? "ofx" : parsed.format,
        filename,
        sha256,
        statement_start: parsed.statementStart,
        statement_end: parsed.statementEnd,
        beginning_balance_num: beginning.num,
        beginning_balance_denom: beginning.denom,
        ending_balance_num: ending.num,
        ending_balance_denom: ending.denom,
        imported_at: now,
        imported_by: optionalText(input.importedBy, "importedBy", 128),
        status: "imported",
        version: 1,
      });
      for (let index = 0; index < parsed.lines.length; index += 1) {
        const line = parsed.lines[index]!;
        await insertRow(tx, "bank_statement_lines", {
          id: newId(),
          company_id: scope.companyId,
          statement_id: id,
          line_no: index,
          post_date: line.date,
          description: line.description,
          reference: line.reference,
          fitid: line.fitid,
          amount_num: line.amount.num,
          amount_denom: line.amount.denom,
          reconcile_state: "unmatched",
          matched_tx_id: null,
          matched_split_id: null,
          rule_id: null,
          memo: null,
        });
      }
      const ev = await appendWormEventSafe(store, tx, {
        companyId: scope.companyId,
        bookId: scope.bookId,
        eventType: "subledger.bank_statement.imported",
        objId: id,
        payload: {
          statementId: id,
          accountId: input.accountId,
          format: parsed.format,
          filename,
          sha256,
          lineCount: parsed.lines.length,
          beginningBalance: wireRational(beginning),
          endingBalance: wireRational(ending),
          importedBy: input.importedBy ?? null,
        },
        actor: input.importedBy ?? null,
        occurredAt: now,
      }, hasWorm);
      if (ev?.strict) strict = true;
    });
  } catch (error) {
    if (/unique constraint|duplicate key|UNIQUE constraint/i.test(errorMessage(error))) {
      throw new AccountingError("E_CONFLICT", "duplicate bank statement line FITID or statement file");
    }
    throw error;
  }
  await flushIfStrict(store, strict, scope.companyId, scope.bookId);
  return { statement: await getBankStatement(driver, { ...scope, id }), parsed };
}

export async function getBankStatement(
  driver: StoreDriver,
  input: { companyId?: string; bookId?: string; id: string },
): Promise<BankStatementRecord> {
  await requireBankSchema(driver);
  const companyId = input.companyId ?? "default";
  const params: StoreValue[] = [input.id, companyId];
  let sql = `SELECT * FROM bank_statements WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)}`;
  if (input.bookId) {
    params.push(input.bookId);
    sql += ` AND book_id = ${ph(driver, params.length)}`;
  }
  const rows = await driver.query(sql, params as never[]);
  if (!rows[0]) throw new AccountingError("E_SUBLEDGER_NOT_FOUND", `bank statement "${input.id}" not found`);
  const lines = await driver.query(
    `SELECT * FROM bank_statement_lines WHERE statement_id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} ORDER BY line_no`,
    [input.id, companyId],
  );
  return mapBankStatement(rows[0], lines.map(mapBankLine));
}

export async function listBankStatements(
  driver: StoreDriver,
  input: {
    companyId?: string;
    bookId: string;
    accountId?: string;
    status?: string;
    fromDate?: string;
    toDate?: string;
    q?: string;
    limit?: number;
    cursor?: string;
  },
): Promise<BankStatementRecord[]> {
  await requireBankSchema(driver);
  const scope = scopeOf(input);
  const params: StoreValue[] = [scope.companyId, scope.bookId];
  let sql = `SELECT id FROM bank_statements WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)}`;
  if (input.accountId) {
    params.push(input.accountId);
    sql += ` AND account_id = ${ph(driver, params.length)}`;
  }
  if (input.status) {
    params.push(input.status);
    sql += ` AND status = ${ph(driver, params.length)}`;
  }
  if (input.fromDate) {
    params.push(assertIsoDate(input.fromDate, "fromDate"));
    sql += ` AND COALESCE(statement_end, substr(imported_at, 1, 10)) >= ${ph(driver, params.length)}`;
  }
  if (input.toDate) {
    params.push(assertIsoDate(input.toDate, "toDate"));
    sql += ` AND COALESCE(statement_start, substr(imported_at, 1, 10)) <= ${ph(driver, params.length)}`;
  }
  if (input.q && input.q.trim() !== "") {
    params.push(`%${escapeLikeText(input.q.trim().slice(0, 200).toLowerCase())}%`);
    sql += ` AND lower(filename) LIKE ${ph(driver, params.length)} ESCAPE '\\'`;
  }
  const limit = listLimit(input.limit);
  const offset = decodeListCursor(input.cursor);
  params.push(limit);
  const lim = ph(driver, params.length);
  params.push(offset);
  sql += ` ORDER BY imported_at, id LIMIT ${lim} OFFSET ${ph(driver, params.length)}`;
  const rows = await driver.query(sql, params as never[]);
  const result: BankStatementRecord[] = [];
  for (const row of rows) {
    result.push(await getBankStatement(driver, { companyId: scope.companyId, bookId: scope.bookId, id: String(row.id) }));
  }
  return result;
}

export async function createBankRule(
  driver: StoreDriver,
  input: {
    id?: string;
    companyId?: string;
    bookId: string;
    name: string;
    pattern: string;
    matchField?: "description" | "memo" | "reference" | "fitid";
    accountId?: string | null;
    memo?: string | null;
    priority?: number;
  },
): Promise<Record<string, unknown>> {
  const scope = scopeOf(input);
  await requireBankSchema(driver);
  await assertBookScope(driver, scope);
  const matchField = input.matchField ?? "description";
  if (!["description", "memo", "reference", "fitid"].includes(matchField)) {
    throw new AccountingError("E_CLI_ARGS", "matchField must be description, memo, reference or fitid");
  }
  if (input.accountId) {
    const rows = await driver.query(
      `SELECT id FROM accounts WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} AND book_id = ${ph(driver, 3)}`,
      [input.accountId, scope.companyId, scope.bookId],
    );
    if (!rows[0]) throw new AccountingError("E_ACCOUNT_NOT_FOUND", `rule account "${input.accountId}" not found`);
  }
  const id = input.id ?? newId();
  const priority = input.priority ?? 100;
  if (!Number.isInteger(priority) || priority < 0 || priority > 10000) {
    throw new AccountingError("E_CLI_ARGS", "priority must be an integer between 0 and 10000");
  }
  const now = new Date().toISOString();
  await insertRow(driver, "bank_rules", {
    id,
    company_id: scope.companyId,
    book_id: scope.bookId,
    name: requiredText(input.name, "name", 120),
    pattern: requiredText(input.pattern, "pattern", 200),
    match_field: matchField,
    account_id: input.accountId ?? null,
    memo: optionalText(input.memo, "memo", 500),
    priority,
    active: true,
    version: 1,
    created_at: now,
    updated_at: now,
  });
  return {
    id,
    companyId: scope.companyId,
    bookId: scope.bookId,
    name: input.name,
    pattern: input.pattern,
    matchField,
    accountId: input.accountId ?? null,
    priority,
    active: true,
  };
}

export async function listBankRules(driver: StoreDriver, input: { companyId?: string; bookId: string }): Promise<Array<Record<string, unknown>>> {
  const scope = scopeOf(input);
  await requireBankSchema(driver);
  const rows = await driver.query(
    `SELECT * FROM bank_rules WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} ORDER BY priority, name, id`,
    [scope.companyId, scope.bookId],
  );
  return rows.map((row) => ({
    id: String(row.id),
    name: String(row.name),
    pattern: String(row.pattern),
    matchField: String(row.match_field),
    accountId: row.account_id == null ? null : String(row.account_id),
    memo: row.memo == null ? null : String(row.memo),
    priority: Number(row.priority),
    active: readBool(row.active),
  }));
}

export async function matchBankStatement(
  driver: StoreDriver,
  store: AccountingStore,
  input: { companyId?: string; bookId: string; statementId: string; actor?: string | null },
): Promise<{ statement: BankStatementRecord; matched: number; remaining: number }> {
  const scope = scopeOf(input);
  await requireBankSchema(driver);
  const statement = await getBankStatement(driver, { ...scope, id: input.statementId });
  if (statement.status === "locked" || statement.status === "reconciled") {
    throw new AccountingError("E_SUBLEDGER_IMMUTABLE", "bank statement is locked or reconciled");
  }
  const rules = await driver.query(
    `SELECT * FROM bank_rules WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND active = ${ph(driver, 3)} ORDER BY priority, id`,
    [scope.companyId, scope.bookId, boolParam(driver, true)],
  );
  const now = new Date().toISOString();
  const hasWorm = await store.hasWormSchema();
  let matchedCount = 0;
  let strict = false;
  for (const line of statement.lines) {
    if (line.reconcileState !== "unmatched") continue;
    const haystack = [line.description ?? "", line.memo ?? "", line.reference ?? "", line.fitid ?? ""];
    let chosenRule: Record<string, unknown> | null = null;
    for (const rule of rules) {
      const field = String(rule.match_field);
      const source =
        field === "description"
          ? line.description ?? ""
          : field === "memo"
            ? line.memo ?? ""
            : field === "reference"
              ? line.reference ?? ""
              : line.fitid ?? "";
      const pattern = String(rule.pattern).toLowerCase();
      if (pattern.length > 0 && source.toLowerCase().includes(pattern)) {
        chosenRule = rule;
        break;
      }
    }
    // Candidate ledger splits: posted tx splits on the BANK account with the
    // exact signed statement amount in a +/- 7 day window.
    const candidateRows = await driver.query(
      `SELECT s.id AS split_id, s.tx_id, t.post_date, t.description, s.value_num, s.value_denom
       FROM splits s JOIN transactions t ON t.id = s.tx_id
       WHERE t.company_id = ${ph(driver, 1)} AND t.book_id = ${ph(driver, 2)} AND t.status = ${ph(driver, 3)}
         AND s.account_id = ${ph(driver, 4)} AND s.reconcile_state = ${ph(driver, 5)}
         AND t.post_date >= ${ph(driver, 6)} AND t.post_date <= ${ph(driver, 7)}`,
      [
        scope.companyId,
        scope.bookId,
        "posted",
        statement.accountId,
        "n",
        shiftDate(line.postDate, -7),
        shiftDate(line.postDate, 7),
      ],
    );
    const candidates = candidateRows.filter((row) =>
      compareRational(
        { num: rawBigInt(row.value_num, "split value"), denom: rawBigInt(row.value_denom, "split denom") },
        line.amount,
      ) === 0,
    );
    // Prefer candidates not already matched by any other bank line.
    let candidate: Record<string, unknown> | null = null;
    for (const row of candidates) {
      const used = await driver.query(
        `SELECT id FROM bank_statement_lines WHERE matched_split_id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} LIMIT 1`,
        [String(row.split_id), scope.companyId],
      );
      if (!used[0]) {
        candidate = row;
        break;
      }
    }
    if (!chosenRule && !candidate) continue;
    await driver.withTransaction(async (tx) => {
      const update: Record<string, unknown> = {
        rule_id: chosenRule ? String(chosenRule.id) : null,
        memo: chosenRule?.memo == null ? line.memo : String(chosenRule.memo),
      };
      if (candidate) {
        update.reconcile_state = "matched";
        update.matched_tx_id = String(candidate.tx_id);
        update.matched_split_id = String(candidate.split_id);
        const splitUpdate = await tx.execute(
          `UPDATE splits SET reconcile_state = ${ph(tx, 1)}, reconcile_date = ${ph(tx, 2)} WHERE id = ${ph(tx, 3)} AND company_id = ${ph(tx, 4)} AND reconcile_state = ${ph(tx, 5)}`,
          ["y", line.postDate, String(candidate.split_id), scope.companyId, "n"],
        );
        if (splitUpdate.affectedRows === 0) {
          throw new AccountingError("E_CONFLICT", "bank split was already matched or reconciled concurrently");
        }
        matchedCount += 1;
      }
      const columns = Object.keys(update);
      const marks = columns.map((column, index) => `${quoteId(column)} = ${ph(tx, index + 1)}`).join(", ");
      const values = columns.map((column) => coerceValue(tx, update[column]));
      values.push(line.id);
      values.push(scope.companyId);
      values.push("unmatched");
      const n = columns.length;
      const lineUpdate = await tx.execute(
        `UPDATE bank_statement_lines SET ${marks} WHERE id = ${ph(tx, n + 1)} AND company_id = ${ph(tx, n + 2)} AND reconcile_state = ${ph(tx, n + 3)}`,
        values as never[],
      );
      if (lineUpdate.affectedRows === 0) {
        throw new AccountingError("E_CONFLICT", "bank statement line was matched concurrently");
      }
      const ev = await appendWormEventSafe(store, tx, {
        companyId: scope.companyId,
        bookId: scope.bookId,
        eventType: "subledger.bank_line.matched",
        objId: line.id,
        payload: {
          statementId: statement.id,
          lineId: line.id,
          ruleId: chosenRule ? String(chosenRule.id) : null,
          matchedTxId: candidate ? String(candidate.tx_id) : null,
          matchedSplitId: candidate ? String(candidate.split_id) : null,
          amount: wireRational(line.amount),
          matchedAt: now,
        },
        actor: input.actor ?? null,
      }, hasWorm);
      if (ev?.strict) strict = true;
    });
    void haystack;
  }
  await flushIfStrict(store, strict, scope.companyId, scope.bookId);
  const updated = await getBankStatement(driver, { ...scope, id: statement.id });
  const remaining = updated.lines.filter((line) => line.reconcileState === "unmatched").length;
  return { statement: updated, matched: matchedCount, remaining };
}

function shiftDate(date: string, days: number): string {
  const value = new Date(`${assertIsoDate(date, "date")}T00:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

export async function reconcileBankLine(
  driver: StoreDriver,
  store: AccountingStore,
  input: { companyId?: string; bookId: string; lineId: string; txId: string; splitId?: string; actor?: string | null },
): Promise<BankStatementLineRecord> {
  const scope = scopeOf(input);
  await requireBankSchema(driver);
  const lineRows = await driver.query(
    `SELECT l.*, s.account_id, s.book_id, s.status AS statement_status FROM bank_statement_lines l JOIN bank_statements s ON s.id = l.statement_id WHERE l.id = ${ph(driver, 1)} AND l.company_id = ${ph(driver, 2)} AND s.book_id = ${ph(driver, 3)}`,
    [input.lineId, scope.companyId, scope.bookId],
  );
  if (!lineRows[0]) throw new AccountingError("E_SUBLEDGER_NOT_FOUND", `bank statement line "${input.lineId}" not found`);
  const lineRow = lineRows[0];
  if (String(lineRow.statement_status) === "locked" || String(lineRow.statement_status) === "reconciled") {
    throw new AccountingError("E_SUBLEDGER_IMMUTABLE", "bank statement is locked or reconciled");
  }
  if (String(lineRow.reconcile_state) !== "unmatched") {
    throw new AccountingError("E_CONFLICT", "bank statement line is already matched or excluded");
  }
  const tx = await store.getTransaction(input.txId, { companyId: scope.companyId, bookId: scope.bookId });
  if (!tx) throw new AccountingError("E_TX_NOT_FOUND", `transaction "${input.txId}" not found`);
  if (tx.status !== "posted") throw new AccountingError("E_CLI_ARGS", "only posted transactions can be reconciled");
  const candidates = tx.splits.filter(
    (split) => split.accountId === String(lineRow.account_id) && (input.splitId ? split.id === input.splitId : true),
  );
  if (candidates.length === 0) throw new AccountingError("E_CLI_ARGS", "transaction has no split on the statement bank account");
  const lineAmount = rowRational(lineRow.amount_num, lineRow.amount_denom, "line amount");
  const split = candidates.find((item) => compareRational({ num: item.valueNum, denom: item.valueDenom }, lineAmount) === 0);
  if (!split) throw new AccountingError("E_RECONCILIATION_MISMATCH", "split amount does not equal the bank statement line amount");
  if (split.reconcileState !== "n") {
    throw new AccountingError("E_CONFLICT", "bank split is already reconciled or matched");
  }
  const now = new Date().toISOString();
  const hasWorm = await store.hasWormSchema();
  let strict = false;
  try {
    await driver.withTransaction(async (txExec) => {
      const splitUpdate = await txExec.execute(
        `UPDATE splits SET reconcile_state = ${ph(txExec, 1)}, reconcile_date = ${ph(txExec, 2)} WHERE id = ${ph(txExec, 3)} AND company_id = ${ph(txExec, 4)} AND reconcile_state = ${ph(txExec, 5)}`,
        ["y", String(lineRow.post_date ?? now.slice(0, 10)), split.id, scope.companyId, "n"],
      );
      if (splitUpdate.affectedRows === 0) throw new AccountingError("E_CONFLICT", "bank split was already reconciled or matched");
      const lineUpdate = await txExec.execute(
        `UPDATE bank_statement_lines SET reconcile_state = ${ph(txExec, 1)}, matched_tx_id = ${ph(txExec, 2)}, matched_split_id = ${ph(txExec, 3)} WHERE id = ${ph(txExec, 4)} AND company_id = ${ph(txExec, 5)} AND reconcile_state = ${ph(txExec, 6)}`,
        ["matched", tx.id, split.id, input.lineId, scope.companyId, "unmatched"],
      );
      if (lineUpdate.affectedRows === 0) throw new AccountingError("E_CONFLICT", "bank statement line was already matched or excluded");
      const ev = await appendWormEventSafe(store, txExec, {
        companyId: scope.companyId,
        bookId: scope.bookId,
        eventType: "subledger.bank_line.matched",
        objId: input.lineId,
        payload: { lineId: input.lineId, matchedTxId: tx.id, matchedSplitId: split.id, amount: wireRational(lineAmount) },
        actor: input.actor ?? null,
        occurredAt: now,
      }, hasWorm);
      if (ev?.strict) strict = true;
    });
  } catch (error) {
    if (/unique constraint|duplicate key|UNIQUE constraint/i.test(errorMessage(error))) {
      throw new AccountingError("E_CONFLICT", "bank statement line or split is already matched");
    }
    throw error;
  }
  await flushIfStrict(store, strict, scope.companyId, scope.bookId);
  const rows = await driver.query(
    `SELECT * FROM bank_statement_lines WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)}`,
    [input.lineId, scope.companyId],
  );
  return mapBankLine(rows[0]!);
}

export async function startReconciliationSession(
  driver: StoreDriver,
  store: AccountingStore,
  input: { id?: string; companyId?: string; bookId: string; accountId: string; statementId?: string | null; startedBy?: string | null },
): Promise<Record<string, unknown>> {
  const scope = scopeOf(input);
  await requireBankSchema(driver);
  await assertBookScope(driver, scope);
  const accountRows = await driver.query(
    `SELECT id FROM accounts WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} AND book_id = ${ph(driver, 3)}`,
    [input.accountId, scope.companyId, scope.bookId],
  );
  if (!accountRows[0]) throw new AccountingError("E_ACCOUNT_NOT_FOUND", `account "${input.accountId}" not found`);
  if (input.statementId) {
    const statement = await getBankStatement(driver, { ...scope, id: input.statementId });
    if (statement.accountId !== input.accountId) throw new AccountingError("E_CLI_ARGS", "statement does not belong to the reconciliation account");
    if (statement.status === "locked" || statement.status === "reconciled") {
      throw new AccountingError("E_SUBLEDGER_IMMUTABLE", "bank statement is locked or reconciled");
    }
  }
  const existing = await driver.query(
    `SELECT id FROM reconciliation_sessions WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND account_id = ${ph(driver, 3)} AND status IN ('open', 'locked')`,
    [scope.companyId, scope.bookId, input.accountId],
  );
  if (existing[0]) {
    throw new AccountingError("E_LOCK_HELD", "an active reconciliation session already exists for this account", {
      sessionId: String(existing[0].id),
    });
  }
  const id = input.id ?? newId();
  const now = new Date().toISOString();
  const hasWorm = await store.hasWormSchema();
  let strict = false;
  try {
    await driver.withTransaction(async (tx) => {
      await insertRow(tx, "reconciliation_sessions", {
        id,
        company_id: scope.companyId,
        book_id: scope.bookId,
        account_id: input.accountId,
        statement_id: input.statementId ?? null,
        status: "open",
        started_by: optionalText(input.startedBy, "startedBy", 128),
        started_at: now,
        closed_by: null,
        closed_at: null,
        difference_num: 0,
        difference_denom: 1,
        version: 1,
      });
      const ev = await appendWormEventSafe(store, tx, {
        companyId: scope.companyId,
        bookId: scope.bookId,
        eventType: "subledger.reconciliation.started",
        objId: id,
        payload: { sessionId: id, accountId: input.accountId, statementId: input.statementId ?? null },
        actor: input.startedBy ?? null,
        occurredAt: now,
      }, hasWorm);
      if (ev?.strict) strict = true;
    });
  } catch (error) {
    if (/unique constraint|duplicate key|UNIQUE constraint/i.test(errorMessage(error))) {
      throw new AccountingError("E_LOCK_HELD", "an active reconciliation session already exists for this account");
    }
    throw error;
  }
  await flushIfStrict(store, strict, scope.companyId, scope.bookId);
  return getReconciliationSession(driver, { ...scope, id });
}

export async function getReconciliationSession(
  driver: StoreDriver,
  input: { companyId?: string; bookId?: string; id: string },
): Promise<Record<string, unknown>> {
  const companyId = input.companyId ?? "default";
  const rows = await driver.query(
    `SELECT * FROM reconciliation_sessions WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)}${input.bookId ? ` AND book_id = ${ph(driver, 3)}` : ""}`,
    input.bookId ? [input.id, companyId, input.bookId] : [input.id, companyId],
  );
  if (!rows[0]) throw new AccountingError("E_SUBLEDGER_NOT_FOUND", `reconciliation session "${input.id}" not found`);
  const row = rows[0];
  return {
    id: String(row.id),
    companyId: String(row.company_id),
    bookId: String(row.book_id),
    accountId: String(row.account_id),
    statementId: row.statement_id == null ? null : String(row.statement_id),
    status: String(row.status),
    startedBy: row.started_by == null ? null : String(row.started_by),
    startedAt: String(row.started_at),
    closedBy: row.closed_by == null ? null : String(row.closed_by),
    closedAt: row.closed_at == null ? null : String(row.closed_at),
    difference: wireRational(rowRational(row.difference_num, row.difference_denom, "difference")),
    version: Number(row.version ?? 1),
  };
}

export async function listReconciliationSessions(
  driver: StoreDriver,
  input: { companyId?: string; bookId: string },
): Promise<Array<Record<string, unknown>>> {
  const scope = scopeOf(input);
  await requireBankSchema(driver);
  const rows = await driver.query(
    `SELECT * FROM reconciliation_sessions WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} ORDER BY started_at DESC, id DESC`,
    [scope.companyId, scope.bookId],
  );
  return rows.map((row) => ({
    id: String(row.id),
    companyId: String(row.company_id),
    bookId: String(row.book_id),
    accountId: String(row.account_id),
    statementId: row.statement_id == null ? null : String(row.statement_id),
    status: String(row.status),
    startedBy: row.started_by == null ? null : String(row.started_by),
    startedAt: String(row.started_at),
    closedBy: row.closed_by == null ? null : String(row.closed_by),
    closedAt: row.closed_at == null ? null : String(row.closed_at),
    difference: wireRational(rowRational(row.difference_num, row.difference_denom, "difference")),
    version: Number(row.version ?? 1),
  }));
}

export async function completeReconciliationSession(
  driver: StoreDriver,
  store: AccountingStore,
  input: { companyId?: string; bookId: string; sessionId: string; closedBy: string },
): Promise<Record<string, unknown>> {
  const scope = scopeOf(input);
  await requireBankSchema(driver);
  const session = await getReconciliationSession(driver, { ...scope, id: input.sessionId });
  if (session.status !== "open") throw new AccountingError("E_CLI_ARGS", `reconciliation session is ${String(session.status)}; expected open`);
  const closedBy = requiredText(input.closedBy, "closedBy", 128);
  const accountId = String(session.accountId);
  const statementId = session.statementId == null ? null : String(session.statementId);
  let statementEnding = rationalZero();
  let statementEnd: string | null = null;
  let unmatchedCount = 0;
  if (statementId) {
    const statement = await getBankStatement(driver, { ...scope, id: statementId });
    statementEnding = statement.endingBalance;
    statementEnd = statement.statementEnd;
    unmatchedCount = statement.lines.filter((line) => line.reconcileState === "unmatched").length;
  }
  // Compute reconciled ledger balance strictly from cleared splits up to the
  // statement end (zero-sum of reconciled splits only).
  const params: StoreValue[] = [scope.companyId, scope.bookId, "posted", accountId, "y"];
  let splitSql = `SELECT s.value_num, s.value_denom FROM splits s JOIN transactions t ON t.id = s.tx_id
     WHERE t.company_id = ${ph(driver, 1)} AND t.book_id = ${ph(driver, 2)} AND t.status = ${ph(driver, 3)}
       AND s.account_id = ${ph(driver, 4)} AND s.reconcile_state = ${ph(driver, 5)}`;
  if (statementEnd) {
    params.push(statementEnd);
    splitSql += ` AND t.post_date <= ${ph(driver, params.length)}`;
  }
  const splitRows = await driver.query(splitSql, params as never[]);
  let ledgerBalance = rationalZero();
  for (const row of splitRows) {
    ledgerBalance = rationalAdd(ledgerBalance, rowRational(row.value_num, row.value_denom, "ledger split"), "ledger balance");
  }
  if (!statementId) statementEnding = ledgerBalance;
  const difference = rationalSub(ledgerBalance, statementEnding, "reconciliation difference");
  // Validate BEFORE any state mutation or immutable WORM completion record.
  if (difference.num !== 0n || (statementId !== null && unmatchedCount > 0)) {
    throw new AccountingError("E_RECONCILIATION_MISMATCH", "reconciliation cannot close: differences or unmatched lines remain", {
      difference: wireRational(difference),
      unmatched: unmatchedCount,
      sessionId: String(session.id),
    });
  }
  const now = new Date().toISOString();
  const hasWorm = await store.hasWormSchema();
  let strict = false;
  await driver.withTransaction(async (tx) => {
    const updated = await tx.execute(
      `UPDATE reconciliation_sessions SET status = ${ph(tx, 1)}, closed_by = ${ph(tx, 2)}, closed_at = ${ph(tx, 3)}, difference_num = ${ph(tx, 4)}, difference_denom = ${ph(tx, 5)}, version = version + 1 WHERE id = ${ph(tx, 6)} AND company_id = ${ph(tx, 7)} AND book_id = ${ph(tx, 8)} AND status = ${ph(tx, 9)}`,
      ["completed", closedBy, now, difference.num, difference.denom, String(session.id), scope.companyId, scope.bookId, "open"],
    );
    if (updated.affectedRows === 0) throw new AccountingError("E_CONFLICT", "reconciliation session changed concurrently");
    if (statementId) {
      const stUpdate = await tx.execute(
        `UPDATE bank_statements SET status = ${ph(tx, 1)}, version = version + 1 WHERE id = ${ph(tx, 2)} AND company_id = ${ph(tx, 3)} AND book_id = ${ph(tx, 4)}`,
        ["reconciled", statementId, scope.companyId, scope.bookId],
      );
      if (stUpdate.affectedRows === 0) throw new AccountingError("E_CONFLICT", "bank statement disappeared during completion");
    }
    const ev = await appendWormEventSafe(store, tx, {
      companyId: scope.companyId,
      bookId: scope.bookId,
      eventType: "subledger.reconciliation.completed",
      objId: String(session.id),
      payload: {
        sessionId: String(session.id),
        accountId,
        statementId,
        ledgerBalance: wireRational(ledgerBalance),
        statementEnding: wireRational(statementEnding),
        difference: wireRational(difference),
        unmatchedCount,
        closedBy,
      },
      actor: closedBy,
      occurredAt: now,
    }, hasWorm);
    if (ev?.strict) strict = true;
  });
  await flushIfStrict(store, strict, scope.companyId, scope.bookId);
  return getReconciliationSession(driver, { ...scope, id: String(session.id) });
}

// ------------------------------------------------------------------ FX/prices
async function requirePricesTable(driver: StoreDriver): Promise<void> {
  if (!(await tableExists(driver, "prices"))) {
    throw new AccountingError(
      "E_CLI_ARGS",
      "FX rates require the advanced-gl schema module (prices table); run db migrate --modules advanced-gl",
    );
  }
}

export async function setFxRate(
  driver: StoreDriver,
  input: { companyId?: string; fromCurrency: string; toCurrency: string; rate: RationalInput; date?: string; source?: string | null },
): Promise<Record<string, unknown>> {
  const companyId = input.companyId ?? "default";
  await requirePricesTable(driver);
  const fromMnemonic = requiredText(input.fromCurrency, "fromCurrency", 12).toUpperCase();
  const toMnemonic = requiredText(input.toCurrency, "toCurrency", 12).toUpperCase();
  if (fromMnemonic === toMnemonic) throw new AccountingError("E_CLI_ARGS", "from and to currencies must differ");
  const date = dateOnly(input.date, "date", () => new Date().toISOString().slice(0, 10));
  const rate = parseRationalInput(input.rate, "rate");
  if (rate.num <= 0n) throw new AccountingError("E_CLI_ARGS", "exchange rate must be positive");
  const fromRows = await driver.query(
    `SELECT id, mnemonic FROM commodities WHERE company_id = ${ph(driver, 1)} AND namespace = ${ph(driver, 2)} AND mnemonic = ${ph(driver, 3)} LIMIT 1`,
    [companyId, "CURRENCY", fromMnemonic],
  );
  if (!fromRows[0]) throw new AccountingError("E_CLI_ARGS", `currency "${fromMnemonic}" does not exist in company`);
  const toRows = await driver.query(
    `SELECT id, mnemonic FROM commodities WHERE company_id = ${ph(driver, 1)} AND namespace = ${ph(driver, 2)} AND mnemonic = ${ph(driver, 3)} LIMIT 1`,
    [companyId, "CURRENCY", toMnemonic],
  );
  if (!toRows[0]) throw new AccountingError("E_CLI_ARGS", `currency "${toMnemonic}" does not exist in company`);
  const existing = await driver.query(
    `SELECT id FROM prices WHERE company_id = ${ph(driver, 1)} AND commodity_id = ${ph(driver, 2)} AND currency_id = ${ph(driver, 3)} AND price_date = ${ph(driver, 4)} AND type = ${ph(driver, 5)}`,
    [companyId, String(fromRows[0].id), String(toRows[0].id), date, "last"],
  );
  const now = new Date().toISOString();
  if (existing[0]) {
    await driver.execute(
      `UPDATE prices SET value_num = ${ph(driver, 1)}, value_denom = ${ph(driver, 2)}, source = ${ph(driver, 3)} WHERE id = ${ph(driver, 4)} AND company_id = ${ph(driver, 5)}`,
      [rate.num, rate.denom, optionalText(input.source, "source", 120) ?? "manual", String(existing[0].id), companyId],
    );
  } else {
    await insertRow(driver, "prices", {
      id: newId(),
      company_id: companyId,
      commodity_id: String(fromRows[0].id),
      currency_id: String(toRows[0].id),
      price_date: date,
      source: optionalText(input.source, "source", 120) ?? "manual",
      type: "last",
      value_num: rate.num,
      value_denom: rate.denom,
      created_at: now,
    });
  }
  return {
    companyId,
    fromCurrency: fromMnemonic,
    toCurrency: toMnemonic,
    fromCommodityId: String(fromRows[0].id),
    toCommodityId: String(toRows[0].id),
    date,
    rate: wireRational(rate),
  };
}

export async function getFxRate(
  driver: StoreDriver,
  input: { companyId?: string; fromCurrency: string; toCurrency: string; date?: string },
): Promise<{ companyId: string; fromCurrency: string; toCurrency: string; date: string; rate: RationalAmount; inverse: boolean }> {
  const companyId = input.companyId ?? "default";
  await requirePricesTable(driver);
  const fromMnemonic = requiredText(input.fromCurrency, "fromCurrency", 12).toUpperCase();
  const toMnemonic = requiredText(input.toCurrency, "toCurrency", 12).toUpperCase();
  const date = dateOnly(input.date, "date", () => new Date().toISOString().slice(0, 10));
  if (fromMnemonic === toMnemonic) {
    return { companyId, fromCurrency: fromMnemonic, toCurrency: toMnemonic, date, rate: rationalOne(), inverse: false };
  }
  const rows = await driver.query(
    `SELECT p.*, a.id AS from_id, b.id AS to_id FROM commodities a, commodities b, prices p
     WHERE a.company_id = ${ph(driver, 1)} AND a.namespace = ${ph(driver, 2)} AND a.mnemonic = ${ph(driver, 3)}
       AND b.company_id = ${ph(driver, 4)} AND b.namespace = ${ph(driver, 5)} AND b.mnemonic = ${ph(driver, 6)}
       AND p.company_id = ${ph(driver, 7)} AND p.price_date <= ${ph(driver, 8)}
       AND ((p.commodity_id = a.id AND p.currency_id = b.id) OR (p.commodity_id = b.id AND p.currency_id = a.id))
     ORDER BY p.price_date DESC, p.created_at DESC LIMIT 1`,
    [companyId, "CURRENCY", fromMnemonic, companyId, "CURRENCY", toMnemonic, companyId, date],
  );
  if (!rows[0]) {
    throw new AccountingError("E_FX_RATE_MISSING", `no exchange rate ${fromMnemonic}/${toMnemonic} on or before ${date}`);
  }
  const row = rows[0];
  const direct = String(row.commodity_id) === String(row.from_id);
  const stored = rowRational(row.value_num, row.value_denom, "fx rate");
  const rate = direct ? stored : rationalDiv(rationalOne(), stored, "inverse fx rate");
  return { companyId, fromCurrency: fromMnemonic, toCurrency: toMnemonic, date, rate, inverse: !direct };
}

async function resolveFxGainLossAccounts(
  executor: Executor,
  store: AccountingStore,
  scope: ReportScope,
  baseCommodityId: string,
  actorRoles?: readonly string[],
): Promise<{ gainId: string; lossId: string }> {
  const rows = await executor.query(
    `SELECT * FROM accounts WHERE company_id = ${ph(executor, 1)} AND book_id = ${ph(executor, 2)} AND archived = ${ph(executor, 3)} AND placeholder = ${ph(executor, 4)} ORDER BY COALESCE(code, ''), id`,
    [scope.companyId, scope.bookId, boolParam(executor as never, false), boolParam(executor as never, false)],
  );
  let gain = rows.find((row) => String(row.code ?? "") === "4900" || (String(row.account_type) === "INCOME" && /fx|foreign exchange|exchange gain/i.test(String(row.name))));
  let loss = rows.find((row) => String(row.code ?? "") === "5900" || (String(row.account_type) === "EXPENSE" && /fx|foreign exchange|exchange loss/i.test(String(row.name))));
  if (!gain || !loss) {
    const canCreate = !actorRoles || actorRoles.length === 0 || actorRoles.some((role) => ["controller", "company_owner", "system_admin"].includes(role));
    if (!canCreate) {
      throw new AccountingError(
        "E_AUTH_DENIED",
        "FX gain/loss accounts must pre-exist or the actor needs account:manage to create 4900/5900",
      );
    }
  }
  if (!gain) {
    gain = await store.createAccount({
      companyId: scope.companyId,
      bookId: scope.bookId,
      code: "4900",
      name: "Foreign Exchange Gain",
      accountType: "INCOME",
      commodityId: baseCommodityId,
      normalBalance: "CREDIT",
    }) as unknown as Record<string, unknown>;
  }
  if (!loss) {
    loss = await store.createAccount({
      companyId: scope.companyId,
      bookId: scope.bookId,
      code: "5900",
      name: "Foreign Exchange Loss",
      accountType: "EXPENSE",
      commodityId: baseCommodityId,
      normalBalance: "DEBIT",
    }) as unknown as Record<string, unknown>;
  }
  return { gainId: String(gain.id), lossId: String(loss.id) };
}

export async function postFxRevaluation(
  driver: StoreDriver,
  store: AccountingStore,
  input: {
    companyId?: string;
    bookId: string;
    asOf?: string;
    baseCurrency?: string;
    createdBy?: string | null;
    actorRoles?: readonly string[];
    actorRole?: string | null;
  },
): Promise<{ asOf: string; baseCurrency: string; entries: Array<Record<string, unknown>>; transactions: Array<{ currency: string; transactionId: string; replayed: boolean }> }> {
  const scope = scopeOf(input);
  await requireSubledgerSchema(driver, ["prices"]);
  await assertBookScope(driver, scope);
  const asOf = dateOnly(input.asOf, "asOf", () => new Date().toISOString().slice(0, 10));
  const baseCurrency = (input.baseCurrency ?? "USD").toUpperCase();
  const commodities = await driver.query(
    `SELECT id, mnemonic, fraction FROM commodities WHERE company_id = ${ph(driver, 1)} AND namespace = ${ph(driver, 2)} ORDER BY mnemonic`,
    [scope.companyId, "CURRENCY"],
  );
  const baseCommodity = commodities.find((row) => String(row.mnemonic).toUpperCase() === baseCurrency);
  if (!baseCommodity) throw new AccountingError("E_CLI_ARGS", `base currency "${baseCurrency}" not found in company`);
  const baseId = String(baseCommodity.id);
  const { gainId, lossId } = await resolveFxGainLossAccounts(driver, store, scope, baseId, input.actorRoles);
  const entries: Array<Record<string, unknown>> = [];
  const transactions: Array<{ currency: string; transactionId: string; replayed: boolean }> = [];
  const hasWorm = await store.hasWormSchema();
  for (const foreign of commodities) {
    const foreignId = String(foreign.id);
    if (foreignId === baseId) continue;
    const foreignMnemonic = String(foreign.mnemonic).toUpperCase();
    const accounts = await driver.query(
      `SELECT * FROM accounts WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND archived = ${ph(driver, 3)} AND placeholder = ${ph(driver, 4)} AND commodity_id = ${ph(driver, 5)} AND account_type IN ('ASSET','BANK','CASH','RECEIVABLE','LIABILITY','PAYABLE','CREDIT') ORDER BY COALESCE(code, ''), id`,
      [scope.companyId, scope.bookId, boolParam(driver, false), boolParam(driver, false), foreignId],
    );
    const rateInfo = await getFxRate(driver, { companyId: scope.companyId, fromCurrency: foreignMnemonic, toCurrency: baseCurrency, date: asOf }).catch((error) => {
      if (error instanceof AccountingError && error.code === "E_FX_RATE_MISSING") return null;
      throw error;
    });
    if (!rateInfo) {
      // No rate feed for this currency: only fail if there is an open balance.
      let anyBalance = false;
      for (const account of accounts) {
        const rows = await driver.query(
          `SELECT s.value_num, s.value_denom FROM splits s JOIN transactions t ON t.id = s.tx_id WHERE t.company_id = ${ph(driver, 1)} AND t.book_id = ${ph(driver, 2)} AND t.status = ${ph(driver, 3)} AND t.currency_id = ${ph(driver, 4)} AND s.account_id = ${ph(driver, 5)} AND t.post_date <= ${ph(driver, 6)}`,
          [scope.companyId, scope.bookId, "posted", foreignId, String(account.id), asOf],
        );
        if (rows.length > 0) {
          let bal = rationalZero();
          for (const row of rows) bal = rationalAdd(bal, rowRational(row.value_num, row.value_denom, "fx balance"));
          if (bal.num !== 0n) anyBalance = true;
        }
      }
      if (anyBalance) {
        throw new AccountingError("E_FX_RATE_MISSING", `no exchange rate ${foreignMnemonic}/${baseCurrency} on or before ${asOf} for open balances`);
      }
      continue;
    }
    // Compute the cumulative FX rate-delta revaluation per account:
    // sum(foreign_split * (asOf_rate - historical_rate)). Principal itself is
    // never booked as unrealized gain/loss.
    const rateByDate = new Map<string, RationalAmount>();
    const rateAtDate = async (date: string): Promise<RationalAmount> => {
      const cached = rateByDate.get(date);
      if (cached) return cached;
      let rate: RationalAmount;
      try {
        rate = (await getFxRate(driver, { companyId: scope.companyId, fromCurrency: foreignMnemonic, toCurrency: baseCurrency, date })).rate;
      } catch (error) {
        if (error instanceof AccountingError && error.code === "E_FX_RATE_MISSING") {
          rate = rateInfo.rate;
        } else {
          throw error;
        }
      }
      rateByDate.set(date, rate);
      return rate;
    };
    const rawByAccount: Array<{ accountId: string; code: string | null; raw: RationalAmount }> = [];
    for (const account of accounts) {
      const rows = await driver.query(
        `SELECT s.value_num, s.value_denom, t.post_date FROM splits s JOIN transactions t ON t.id = s.tx_id
         WHERE t.company_id = ${ph(driver, 1)} AND t.book_id = ${ph(driver, 2)} AND t.status = ${ph(driver, 3)}
           AND t.currency_id = ${ph(driver, 4)} AND s.account_id = ${ph(driver, 5)} AND t.post_date <= ${ph(driver, 6)}
         ORDER BY t.post_date, t.id`,
        [scope.companyId, scope.bookId, "posted", foreignId, String(account.id), asOf],
      );
      if (rows.length === 0) continue;
      let raw = rationalZero();
      for (const row of rows) {
        const splitValue = rowRational(row.value_num, row.value_denom, "fx balance");
        const historicalRate = await rateAtDate(String(row.post_date));
        const rateDelta = rationalSub(rateInfo.rate, historicalRate, "fx rate delta");
        raw = rationalAdd(raw, rationalMul(splitValue, rateDelta, "fx rate delta valuation"), "fx cumulative revaluation");
      }
      rawByAccount.push({ accountId: String(account.id), code: account.code == null ? null : String(account.code), raw });
    }
    if (rawByAccount.length === 0) continue;
    let strict = false;
    let postCurrency = false;
    await driver.withTransaction(async (tx) => {
      const deltas: Array<{ accountId: string; code: string | null; delta: RationalAmount; previous: RationalAmount; current: RationalAmount }> = [];
      for (const item of rawByAccount) {
        const slotKey = `fx.reval.${baseCurrency}.${foreignMnemonic}`;
        const existingSlot = await tx.query(
          `SELECT * FROM metadata_slots WHERE obj_type = ${ph(tx, 1)} AND obj_id = ${ph(tx, 2)} AND slot_key = ${ph(tx, 3)} AND company_id = ${ph(tx, 4)}`,
          ["account", item.accountId, slotKey, scope.companyId],
        );
        const previous = existingSlot[0]
          ? rowRational(existingSlot[0].num_val ?? 0, existingSlot[0].denom_val ?? 1, "prior fx reval")
          : rationalZero();
        const delta = rationalSub(item.raw, previous, "fx reval delta");
        if (delta.num !== 0n) {
          deltas.push({ accountId: item.accountId, code: item.code, delta, previous, current: item.raw });
        }
      }
      if (deltas.length === 0) return;
      const splits: ReturnType<typeof splitFor>[] = [];
      let net = rationalZero();
      for (const item of deltas) {
        splits.push(splitZeroQuantity(item.accountId, item.delta, `FX revaluation ${foreignMnemonic} -> ${baseCurrency} ${asOf}`));
        net = rationalAdd(net, item.delta, "fx reval net");
        entries.push({
          currency: foreignMnemonic,
          accountId: item.accountId,
          code: item.code,
          previous: wireRational(item.previous),
          current: wireRational(item.current),
          delta: wireRational(item.delta),
          rate: wireRational(rateInfo.rate),
        });
      }
      if (net.num !== 0n) {
        const gainLossAccount = net.num > 0n ? gainId : lossId;
        const offsetAmount = negate(net);
        splits.push(splitFor(gainLossAccount, offsetAmount, `Unrealized FX ${net.num > 0n ? "gain" : "loss"} ${foreignMnemonic}/${baseCurrency}`));
        splits.push(
          splitQuantityOffset(
            gainLossAccount,
            -offsetAmount.num,
            offsetAmount.denom,
            `FX revaluation quantity balance ${foreignMnemonic}/${baseCurrency}`,
          ),
        );
      }
      const txId = newId();
      const transaction = await store.createTransactionInTransaction(
        tx,
        {
          id: txId,
          companyId: scope.companyId,
          bookId: scope.bookId,
          currencyId: baseId,
          postDate: asOf,
          description: `FX revaluation ${foreignMnemonic} to ${baseCurrency} as of ${asOf}`,
          num: `FX-${foreignMnemonic}-${asOf}`,
          status: "posted",
          idempotencyKey: `fx-revaluation:${asOf}:${baseCurrency}:${foreignMnemonic}`,
          createdBy: input.createdBy ?? "fx-revaluation",
          approvedBy: input.createdBy ?? "fx-revaluation",
          postedBy: input.createdBy ?? "fx-revaluation",
          ...(input.actorRole ? { actorRole: input.actorRole } : {}),
          ...(input.actorRoles ? { actorRoles: input.actorRoles } : {}),
          splits,
        },
        { wormSchema: hasWorm },
      );
      for (const item of deltas) {
        const slotKey = `fx.reval.${baseCurrency}.${foreignMnemonic}`;
        const existing = await tx.query(
          `SELECT id FROM metadata_slots WHERE obj_type = ${ph(tx, 1)} AND obj_id = ${ph(tx, 2)} AND slot_key = ${ph(tx, 3)} AND company_id = ${ph(tx, 4)}`,
          ["account", item.accountId, slotKey, scope.companyId],
        );
        if (existing[0]) {
          await tx.execute(
            `UPDATE metadata_slots SET slot_type = ${ph(tx, 1)}, num_val = ${ph(tx, 2)}, denom_val = ${ph(tx, 3)} WHERE id = ${ph(tx, 4)} AND company_id = ${ph(tx, 5)}`,
            ["numeric", item.current.num, item.current.denom, String(existing[0].id), scope.companyId],
          );
        } else {
          await insertRow(tx, "metadata_slots", {
            id: newId(),
            company_id: scope.companyId,
            obj_type: "account",
            obj_id: item.accountId,
            slot_key: slotKey,
            slot_type: "numeric",
            int_val: null,
            num_val: item.current.num,
            denom_val: item.current.denom,
            string_val: null,
            json_val: null,
            guid_val: null,
          });
        }
      }
      const ev = await appendWormEventSafe(store, tx, {
        companyId: scope.companyId,
        bookId: scope.bookId,
        eventType: "subledger.fx.revalued",
        objId: transaction.id,
        payload: {
          asOf,
          baseCurrency,
          foreignCurrency: foreignMnemonic,
          rate: wireRational(rateInfo.rate),
          deltas: deltas.map((item) => ({ accountId: item.accountId, delta: wireRational(item.delta) })),
          glTxId: transaction.id,
        },
        actor: input.createdBy ?? null,
        occurredAt: new Date().toISOString(),
      }, hasWorm);
      if (ev?.strict || transaction.status === "posting_pending_worm") strict = true;
      postCurrency = true;
    });
    if (!postCurrency) continue;
    if (strict) await store.flushStrictWorm(scope.companyId, scope.bookId);
    // Locate the transaction just posted (or its replay) for the response.
    const txRows = await driver.query(
      `SELECT id FROM transactions WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND idempotency_key = ${ph(driver, 3)} LIMIT 1`,
      [scope.companyId, scope.bookId, `fx-revaluation:${asOf}:${baseCurrency}:${foreignMnemonic}`],
    );
    if (txRows[0]) {
      transactions.push({ currency: foreignMnemonic, transactionId: String(txRows[0].id), replayed: false });
    }
  }
  return { asOf, baseCurrency, entries, transactions };
}

export async function postRealizedFx(
  driver: StoreDriver,
  store: AccountingStore,
  input: {
    companyId?: string;
    bookId: string;
    invoiceId: string;
    settlementDate?: string;
    settlementRate?: RationalInput;
    issueRate?: RationalInput;
    baseCurrency: string;
    createdBy?: string | null;
    actorRoles?: readonly string[];
    actorRole?: string | null;
  },
): Promise<{ invoiceId: string; baseCurrency: string; gainLoss: RationalAmount; transaction: TransactionRecord; replayed: boolean }> {
  const scope = scopeOf(input);
  await requireSubledgerSchema(driver, ["prices"]);
  await assertBookScope(driver, scope);
  if (input.actorRoles && input.actorRoles.length > 0 && !input.actorRoles.some((role) => ["controller", "company_owner", "system_admin"].includes(role))) {
    throw new AccountingError("E_AUTH_DENIED", "posting realized FX requires controller, company_owner or system_admin role");
  }
  const invoice = await getInvoiceWith(driver, scope, input.invoiceId);
  if (invoice.status !== "posted" && invoice.status !== "paid") {
    throw new AccountingError("E_CLI_ARGS", "realized FX gain/loss requires a posted or paid invoice/bill");
  }
  const settlementDate = dateOnly(input.settlementDate, "settlementDate", () => new Date().toISOString().slice(0, 10));
  const baseCurrency = requiredText(input.baseCurrency, "baseCurrency", 12).toUpperCase();
  const commodities = await driver.query(
    `SELECT id, mnemonic FROM commodities WHERE company_id = ${ph(driver, 1)} AND namespace = ${ph(driver, 2)}`,
    [scope.companyId, "CURRENCY"],
  );
  const invoiceCurrency = commodities.find((row) => String(row.id) === invoice.currencyId);
  if (!invoiceCurrency) throw new AccountingError("E_CLI_ARGS", "invoice currency commodity not found");
  if (String(invoiceCurrency.mnemonic).toUpperCase() === baseCurrency) {
    throw new AccountingError("E_CLI_ARGS", "realized FX gain/loss requires a foreign-currency invoice/bill");
  }
  const baseCommodity = commodities.find((row) => String(row.mnemonic).toUpperCase() === baseCurrency);
  if (!baseCommodity) throw new AccountingError("E_CLI_ARGS", `base currency "${baseCurrency}" not found`);
  const issueRate = input.issueRate !== undefined
    ? parseRationalInput(input.issueRate, "issueRate")
    : (await getFxRate(driver, { companyId: scope.companyId, fromCurrency: String(invoiceCurrency.mnemonic), toCurrency: baseCurrency, date: invoice.issueDate })).rate;
  const settlementRate = input.settlementRate !== undefined
    ? parseRationalInput(input.settlementRate, "settlementRate")
    : (await getFxRate(driver, { companyId: scope.companyId, fromCurrency: String(invoiceCurrency.mnemonic), toCurrency: baseCurrency, date: settlementDate })).rate;
  if (issueRate.num <= 0n || settlementRate.num <= 0n) throw new AccountingError("E_CLI_ARGS", "FX rates must be positive");
  const gainLoss = rationalMul(invoice.total, rationalSub(settlementRate, issueRate, "fx rate diff"), "realized fx gain/loss");
  if (gainLoss.num === 0n) throw new AccountingError("E_CLI_ARGS", "realized FX gain/loss is zero; no entry needed");
  const control = await resolveControlAccount(driver, scope, invoice.docType, invoice.currencyId);
  const { gainId, lossId } = await resolveFxGainLossAccounts(driver, store, scope, String(baseCommodity.id), input.actorRoles);
  // controlDebit mirrors postInvoice: AR invoice and AP bill_credit carry a
  // debit control carrying value; AR credit_note and AP bill carry credit.
  const controlDebit = invoice.docType === "invoice" || invoice.docType === "bill_credit";
  const controlSigned = controlDebit ? gainLoss : negate(gainLoss);
  const offset = negate(controlSigned);
  const offsetAccount = offset.num > 0n ? lossId : gainId;
  const isGain = offsetAccount === gainId;
  const splits: ReturnType<typeof splitFor>[] = [
    splitZeroQuantity(String(control.id), controlSigned, `Realized FX on ${invoice.number}`),
    splitFor(offsetAccount, offset, `Realized FX ${isGain ? "gain" : "loss"} on ${invoice.number}`),
    splitQuantityOffset(offsetAccount, -offset.num, offset.denom, `Realized FX quantity balance on ${invoice.number}`),
  ];
  const txId = newId();
  const hasWorm = await store.hasWormSchema();
  let strict = false;
  let transaction: TransactionRecord | null = null;
  let replayed = false;
  await driver.withTransaction(async (tx) => {
    const existingRows = await tx.query(
      `SELECT id FROM transactions WHERE company_id = ${ph(tx, 1)} AND book_id = ${ph(tx, 2)} AND idempotency_key = ${ph(tx, 3)} LIMIT 1`,
      [scope.companyId, scope.bookId, `fx-realized:${invoice.id}:${settlementDate}`],
    );
    transaction = await store.createTransactionInTransaction(
      tx,
      {
        ...(existingRows[0] ? { id: String(existingRows[0].id) } : { id: txId }),
        companyId: scope.companyId,
        bookId: scope.bookId,
        currencyId: String(baseCommodity.id),
        postDate: settlementDate,
        description: `Realized FX ${isGain ? "gain" : "loss"} on ${invoice.docType} ${invoice.number}`,
        num: `FX-REALIZED-${invoice.number}`,
        status: "posted",
        idempotencyKey: `fx-realized:${invoice.id}:${settlementDate}`,
        createdBy: input.createdBy ?? "fx-realized",
        approvedBy: input.createdBy ?? "fx-realized",
        postedBy: input.createdBy ?? "fx-realized",
        ...(input.actorRole ? { actorRole: input.actorRole } : {}),
        ...(input.actorRoles ? { actorRoles: input.actorRoles } : {}),
        splits,
      },
      { wormSchema: hasWorm },
    );
    if (existingRows[0]) {
      replayed = true;
      return;
    }
    const ev = await appendWormEventSafe(store, tx, {
      companyId: scope.companyId,
      bookId: scope.bookId,
      eventType: "subledger.fx.realized",
      objId: transaction.id,
      payload: {
        invoiceId: invoice.id,
        docType: invoice.docType,
        number: invoice.number,
        baseCurrency,
        issueRate: wireRational(issueRate),
        settlementRate: wireRational(settlementRate),
        gainLoss: wireRational(gainLoss),
        gain: isGain,
        glTxId: transaction.id,
      },
      actor: input.createdBy ?? null,
      occurredAt: new Date().toISOString(),
    }, hasWorm);
    if (ev?.strict || transaction.status === "posting_pending_worm") strict = true;
  });
  if (strict) await store.flushStrictWorm(scope.companyId, scope.bookId);
  let finalTx = transaction!;
  if (finalTx.status === "posting_pending_worm") {
    finalTx = (await store.getTransaction(finalTx.id, { companyId: scope.companyId, bookId: scope.bookId })) ?? finalTx;
  }
  return {
    invoiceId: invoice.id,
    baseCurrency,
    gainLoss,
    transaction: finalTx,
    replayed,
  };
}

export async function fxConsolidationReport(
  driver: StoreDriver,
  input: { companyId?: string; bookId: string; asOf?: string; baseCurrency: string },
): Promise<Record<string, unknown>> {
  const scope = scopeOf(input);
  await requireSubledgerSchema(driver, ["prices"]);
  await assertBookScope(driver, scope);
  const asOf = dateOnly(input.asOf, "asOf", () => new Date().toISOString().slice(0, 10));
  const baseCurrency = requiredText(input.baseCurrency, "baseCurrency", 12).toUpperCase();
  const commodities = await driver.query(
    `SELECT id, mnemonic FROM commodities WHERE company_id = ${ph(driver, 1)} AND namespace = ${ph(driver, 2)}`,
    [scope.companyId, "CURRENCY"],
  );
  const currencyMap = new Map(commodities.map((row) => [String(row.id), String(row.mnemonic).toUpperCase()]));
  const base = commodities.find((row) => String(row.mnemonic).toUpperCase() === baseCurrency);
  if (!base) throw new AccountingError("E_CLI_ARGS", `base currency "${baseCurrency}" not found in company`);
  const rows = await driver.query(
    `SELECT s.account_id, t.currency_id, t.idempotency_key, s.value_num, s.value_denom, a.code, a.name, a.account_type, a.normal_balance
     FROM splits s JOIN transactions t ON t.id = s.tx_id JOIN accounts a ON a.id = s.account_id
     WHERE t.company_id = ${ph(driver, 1)} AND t.book_id = ${ph(driver, 2)} AND t.status = ${ph(driver, 3)} AND t.post_date <= ${ph(driver, 4)}`,
    [scope.companyId, scope.bookId, "posted", asOf],
  );
  const revaluationAdjustments: Array<Record<string, unknown>> = [];
  const byAccount = new Map<string, { accountId: string; code: string | null; name: string; accountType: string; components: Map<string, RationalAmount> }>();
  for (const row of rows) {
    // FX revaluation adjustment journals are reported separately and never
    // added to the principal translation of the foreign account (prevents 2x).
    if (typeof row.idempotency_key === "string" && row.idempotency_key.startsWith("fx-revaluation:")) {
      revaluationAdjustments.push({
        accountId: String(row.account_id),
        currencyId: String(row.currency_id),
        value: wireRational(rowRational(row.value_num, row.value_denom, "fx revaluation adjustment")),
        transactionKey: row.idempotency_key,
      });
      continue;
    }
    const accountId = String(row.account_id);
    const entry = byAccount.get(accountId) ?? {
      accountId,
      code: row.code == null ? null : String(row.code),
      name: String(row.name),
      accountType: String(row.account_type),
      components: new Map<string, RationalAmount>(),
    };
    const currencyId = String(row.currency_id);
    const current = entry.components.get(currencyId) ?? rationalZero();
    entry.components.set(currencyId, rationalAdd(current, rowRational(row.value_num, row.value_denom, "consolidation split"), "consolidation component"));
    byAccount.set(accountId, entry);
  }
  const accountsOut: Array<Record<string, unknown>> = [];
  const rateCache = new Map<string, RationalAmount>();
  for (const entry of byAccount.values()) {
    const components: Array<Record<string, unknown>> = [];
    let translated = rationalZero();
    for (const [currencyId, balance] of entry.components) {
      if (balance.num === 0n) continue;
      const mnemonic = currencyMap.get(currencyId) ?? currencyId;
      let rate: RationalAmount;
      if (currencyId === String(base.id)) {
        rate = rationalOne();
      } else {
        const cached = rateCache.get(mnemonic);
        if (cached) rate = cached;
        else {
          rate = (await getFxRate(driver, { companyId: scope.companyId, fromCurrency: mnemonic, toCurrency: baseCurrency, date: asOf })).rate;
          rateCache.set(mnemonic, rate);
        }
      }
      const translatedComponent = rationalMul(balance, rate, "consolidation translation");
      translated = rationalAdd(translated, translatedComponent, "consolidated balance");
      components.push({
        currencyId,
        currency: mnemonic,
        balance: wireRational(balance),
        rate: wireRational(rate),
        translated: wireRational(translatedComponent),
      });
    }
    if (components.length === 0) continue;
    accountsOut.push({
      accountId: entry.accountId,
      code: entry.code,
      name: entry.name,
      accountType: entry.accountType,
      components,
      translatedBalance: wireRational(translated),
    });
  }
  return {
    companyId: scope.companyId,
    bookId: scope.bookId,
    asOf,
    baseCurrency,
    accounts: accountsOut,
    accountCount: accountsOut.length,
    revaluationAdjustments,
  };
}

// ------------------------------------------------------------------- budgets
export interface BudgetAmountRecord {
  id: string;
  accountId: string;
  currencyId: string | null;
  period: string;
  amount: RationalAmount;
  costCenterId: string | null;
  jobId: string | null;
}

export interface BudgetRecord {
  id: string;
  companyId: string;
  bookId: string;
  name: string;
  fiscalYear: number;
  status: string;
  createdBy: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  amounts: BudgetAmountRecord[];
}

function mapBudgetAmount(row: Record<string, unknown>): BudgetAmountRecord {
  return {
    id: String(row.id),
    accountId: String(row.account_id),
    currencyId: row.currency_id == null ? null : String(row.currency_id),
    period: String(row.period),
    amount: rowRational(row.amount_num, row.amount_denom, "budget amount"),
    costCenterId: row.cost_center_id == null ? null : String(row.cost_center_id),
    jobId: row.job_id == null ? null : String(row.job_id),
  };
}

export async function createBudget(
  driver: StoreDriver,
  input: { id?: string; companyId?: string; bookId: string; name: string; fiscalYear: number; status?: "draft" | "active" | "archived"; createdBy?: string | null },
): Promise<BudgetRecord> {
  const scope = scopeOf(input);
  await requireSubledgerSchema(driver, ["budgets", "budget_amounts"]);
  await assertBookScope(driver, scope);
  if (!Number.isInteger(input.fiscalYear) || input.fiscalYear < 1900 || input.fiscalYear > 9999) {
    throw new AccountingError("E_CLI_ARGS", "fiscalYear must be an integer between 1900 and 9999");
  }
  const status = input.status ?? "active";
  if (!["draft", "active", "archived"].includes(status)) throw new AccountingError("E_CLI_ARGS", "status must be draft, active or archived");
  const id = input.id ?? newId();
  const now = new Date().toISOString();
  try {
    await insertRow(driver, "budgets", {
      id,
      company_id: scope.companyId,
      book_id: scope.bookId,
      name: requiredText(input.name, "name", 200),
      fiscal_year: input.fiscalYear,
      status,
      created_by: optionalText(input.createdBy, "createdBy", 128),
      version: 1,
      created_at: now,
      updated_at: now,
    });
  } catch (error) {
    if (/unique constraint|duplicate key|UNIQUE constraint/i.test(errorMessage(error))) {
      throw new AccountingError("E_CONFLICT", `budget "${input.name}" already exists in the active book`);
    }
    throw error;
  }
  return getBudget(driver, { ...scope, id });
}

export async function getBudget(
  driver: StoreDriver,
  input: { companyId?: string; bookId: string; id: string },
): Promise<BudgetRecord> {
  await requireSubledgerSchema(driver, ["budgets", "budget_amounts"]);
  const scope = scopeOf(input);
  const rows = await driver.query(
    `SELECT * FROM budgets WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} AND book_id = ${ph(driver, 3)}`,
    [input.id, scope.companyId, scope.bookId],
  );
  if (!rows[0]) throw new AccountingError("E_SUBLEDGER_NOT_FOUND", `budget "${input.id}" not found`);
  const amounts = await driver.query(
    `SELECT ba.*, a.commodity_id AS currency_id FROM budget_amounts ba LEFT JOIN accounts a ON a.id = ba.account_id AND a.company_id = ba.company_id WHERE ba.budget_id = ${ph(driver, 1)} AND ba.company_id = ${ph(driver, 2)} ORDER BY ba.period, ba.account_id, ba.id`,
    [input.id, scope.companyId],
  );
  const row = rows[0];
  return {
    id: String(row.id),
    companyId: String(row.company_id),
    bookId: String(row.book_id),
    name: String(row.name),
    fiscalYear: Number(row.fiscal_year),
    status: String(row.status),
    createdBy: row.created_by == null ? null : String(row.created_by),
    version: Number(row.version ?? 1),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    amounts: amounts.map(mapBudgetAmount),
  };
}

export async function listBudgets(driver: StoreDriver, input: { companyId?: string; bookId: string; fiscalYear?: number }): Promise<BudgetRecord[]> {
  await requireSubledgerSchema(driver, ["budgets", "budget_amounts"]);
  const scope = scopeOf(input);
  const params: StoreValue[] = [scope.companyId, scope.bookId];
  let sql = `SELECT id FROM budgets WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)}`;
  if (input.fiscalYear !== undefined) {
    params.push(input.fiscalYear);
    sql += ` AND fiscal_year = ${ph(driver, params.length)}`;
  }
  sql += " ORDER BY fiscal_year DESC, name";
  const rows = await driver.query(sql, params as never[]);
  const result: BudgetRecord[] = [];
  for (const row of rows) result.push(await getBudget(driver, { ...scope, id: String(row.id) }));
  return result;
}

export async function setBudgetAmount(
  driver: StoreDriver,
  input: {
    companyId?: string;
    bookId: string;
    budgetId: string;
    accountId: string;
    period: string;
    amount: RationalInput;
    costCenterId?: string | null;
    jobId?: string | null;
  },
): Promise<BudgetAmountRecord> {
  const scope = scopeOf(input);
  await requireSubledgerSchema(driver, ["budgets", "budget_amounts"]);
  const budget = await getBudget(driver, { ...scope, id: input.budgetId });
  if (budget.status === "archived") throw new AccountingError("E_SUBLEDGER_IMMUTABLE", "archived budget is immutable");
  const accountRows = await driver.query(
    `SELECT id, commodity_id FROM accounts WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} AND book_id = ${ph(driver, 3)}`,
    [input.accountId, scope.companyId, scope.bookId],
  );
  if (!accountRows[0]) throw new AccountingError("E_ACCOUNT_NOT_FOUND", `budget account "${input.accountId}" not found`);
  const period = requiredText(input.period, "period", 16);
  if (!/^\d{4}(?:-(?:0[1-9]|1[0-2]))?$/.test(period)) {
    throw new AccountingError("E_CLI_ARGS", "period must be YYYY or YYYY-MM");
  }
  if (period.slice(0, 4) !== String(budget.fiscalYear).padStart(4, "0")) {
    throw new AccountingError("E_CLI_ARGS", "budget amount period must fall within the budget fiscalYear");
  }
  if (input.costCenterId) {
    const rows = await driver.query(
      `SELECT id FROM cost_centers WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} AND book_id = ${ph(driver, 3)}`,
      [input.costCenterId, scope.companyId, scope.bookId],
    );
    if (!rows[0]) throw new AccountingError("E_SUBLEDGER_NOT_FOUND", `cost center "${input.costCenterId}" not found`);
  }
  if (input.jobId) {
    const rows = await driver.query(
      `SELECT id FROM jobs WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} AND book_id = ${ph(driver, 3)}`,
      [input.jobId, scope.companyId, scope.bookId],
    );
    if (!rows[0]) throw new AccountingError("E_SUBLEDGER_NOT_FOUND", `job "${input.jobId}" not found`);
  }
  const amount = parseRationalInput(input.amount, "amount");
  const id = newId();
  await driver.withTransaction(async (tx) => {
    const deleteParams: string[] = [budget.id, input.accountId, period, scope.companyId];
    let deleteSql = `DELETE FROM budget_amounts WHERE budget_id = ${ph(tx, 1)} AND account_id = ${ph(tx, 2)} AND period = ${ph(tx, 3)} AND company_id = ${ph(tx, 4)}`;
    if (input.costCenterId) {
      deleteParams.push(input.costCenterId);
      deleteSql += ` AND cost_center_id = ${ph(tx, deleteParams.length)}`;
    } else {
      deleteSql += " AND cost_center_id IS NULL";
    }
    if (input.jobId) {
      deleteParams.push(input.jobId);
      deleteSql += ` AND job_id = ${ph(tx, deleteParams.length)}`;
    } else {
      deleteSql += " AND job_id IS NULL";
    }
    await tx.execute(deleteSql, deleteParams as never[]);
    await insertRow(tx, "budget_amounts", {
      id,
      company_id: scope.companyId,
      budget_id: budget.id,
      account_id: input.accountId,
      period,
      amount_num: amount.num,
      amount_denom: amount.denom,
      cost_center_id: input.costCenterId ?? null,
      job_id: input.jobId ?? null,
    });
  });
  return {
    id,
    accountId: input.accountId,
    currencyId: accountRows[0].commodity_id == null ? null : String(accountRows[0].commodity_id),
    period,
    amount,
    costCenterId: input.costCenterId ?? null,
    jobId: input.jobId ?? null,
  };
}

function periodRange(period: string, fiscalStartMonth = 1): { fromDate: string; toDate: string } {
  if (/^\d{4}$/.test(period)) {
    const year = Number(period);
    const startMonth = Number.isInteger(fiscalStartMonth) && fiscalStartMonth >= 1 && fiscalStartMonth <= 12 ? fiscalStartMonth : 1;
    const endZero = startMonth - 1 + 11;
    const endYear = year + Math.floor(endZero / 12);
    const endMonth = (endZero % 12) + 1;
    const lastDay = new Date(Date.UTC(endYear, endMonth, 0)).getUTCDate();
    return {
      fromDate: `${String(year).padStart(4, "0")}-${String(startMonth).padStart(2, "0")}-01`,
      toDate: `${String(endYear).padStart(4, "0")}-${String(endMonth).padStart(2, "0")}-${String(lastDay).padStart(2, "0")}`,
    };
  }
  const year = Number(period.slice(0, 4));
  const month = Number(period.slice(5, 7));
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return { fromDate: `${period}-01`, toDate: `${period}-${String(lastDay).padStart(2, "0")}` };
}

async function loadFiscalYearStartMonth(driver: StoreDriver, companyId: string): Promise<number> {
  try {
    const rows = await driver.query(
      `SELECT fiscal_year_start_month FROM companies WHERE id = ${ph(driver, 1)} LIMIT 1`,
      [companyId],
    );
    const month = Number(rows[0]?.fiscal_year_start_month ?? 1);
    return Number.isInteger(month) && month >= 1 && month <= 12 ? month : 1;
  } catch {
    return 1;
  }
}

export interface BudgetVarianceRow {
  budgetId: string;
  accountId: string;
  code: string | null;
  name: string;
  accountType: string;
  period: string;
  costCenterId: string | null;
  jobId: string | null;
  currencyId: string;
  currencyMnemonic: string | null;
  budget: RationalAmount;
  actual: RationalAmount;
  variance: RationalAmount;
}

async function loadClosingTxIdsForBudget(driver: StoreDriver, scope: ReportScope): Promise<Set<string>> {
  const ids = new Set<string>();
  const params: StoreValue[] = [];
  const marks: string[] = [];
  const add = (value: string): string => {
    params.push(value);
    marks.push(ph(driver, params.length));
    return marks[marks.length - 1]!;
  };
  const clauses: string[] = [];
  if (await tableExists(driver, "accounting_periods")) {
    const c = add(scope.companyId);
    const b = add(scope.bookId);
    clauses.push(`SELECT closing_tx_id AS id FROM accounting_periods WHERE company_id = ${c} AND book_id = ${b} AND closing_tx_id IS NOT NULL`);
  }
  const tc = add(scope.companyId);
  const tb = add(scope.bookId);
  clauses.push(`SELECT id FROM transactions WHERE company_id = ${tc} AND book_id = ${tb} AND idempotency_key LIKE 'year-end-close:%'`);
  const rows = await driver.query(clauses.join(" UNION "), params as never[]);
  for (const row of rows) if (row.id != null) ids.add(String(row.id));
  return ids;
}

export async function budgetVarianceReport(
  driver: StoreDriver,
  input: { companyId?: string; bookId: string; budgetId: string; fromDate?: string; toDate?: string; currency?: string },
): Promise<{ budgetId: string; budgetName: string; fiscalYear: number; rows: BudgetVarianceRow[]; totals: { budget: RationalAmount; actual: RationalAmount; variance: RationalAmount } | null; currencyMnemonic: string | null }> {
  const scope = scopeOf(input);
  await requireSubledgerSchema(driver, ["budgets", "budget_amounts"]);
  const budget = await getBudget(driver, { ...scope, id: input.budgetId });
  const fromDate = input.fromDate ? assertIsoDate(input.fromDate, "fromDate") : null;
  const toDate = input.toDate ? assertIsoDate(input.toDate, "toDate") : null;
  if (fromDate && toDate && fromDate > toDate) throw new AccountingError("E_CLI_ARGS", "fromDate must not be after toDate");
  const closingTxIds = await loadClosingTxIdsForBudget(driver, scope);
  const fiscalStartMonth = await loadFiscalYearStartMonth(driver, scope.companyId);
  const commodities = await driver.query(`SELECT id, mnemonic FROM commodities WHERE company_id = ${ph(driver, 1)}`, [scope.companyId]);
  const currencyMap = new Map(commodities.map((row) => [String(row.id), String(row.mnemonic)]));
  let filterCurrencyId: string | null = null;
  if (input.currency) {
    const match = commodities.find((row) => String(row.mnemonic).toUpperCase() === input.currency!.toUpperCase());
    if (!match) throw new AccountingError("E_CLI_ARGS", `currency "${input.currency}" not found`);
    filterCurrencyId = String(match.id);
  }
  const accountRows = await driver.query(
    `SELECT * FROM accounts WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)}`,
    [scope.companyId, scope.bookId],
  );
  const accountMap = new Map(accountRows.map((row) => [String(row.id), row]));
  const rows: BudgetVarianceRow[] = [];
  const currencyIds = new Set<string>();
  for (const entry of budget.amounts) {
    const account = accountMap.get(entry.accountId);
    if (!account) continue;
    const currencyId = String(account.commodity_id);
    if (filterCurrencyId && currencyId !== filterCurrencyId) continue;
    const periodBounds = periodRange(entry.period, fiscalStartMonth);
    const rangeFrom = fromDate && fromDate > periodBounds.fromDate ? fromDate : periodBounds.fromDate;
    const rangeTo = toDate && toDate < periodBounds.toDate ? toDate : periodBounds.toDate;
    if (rangeFrom > rangeTo) continue;
    currencyIds.add(currencyId);
    const params: StoreValue[] = [];
    const pCompany = ph(driver, params.push(scope.companyId) as number);
    const pBook = ph(driver, params.push(scope.bookId) as number);
    const pStatus = ph(driver, params.push("posted") as number);
    const pSplitCompany = ph(driver, params.push(scope.companyId) as number);
    const pAccount = ph(driver, params.push(entry.accountId) as number);
    const pFrom = ph(driver, params.push(rangeFrom) as number);
    const pTo = ph(driver, params.push(rangeTo) as number);
    const pCurrency = ph(driver, params.push(currencyId) as number);
    let sql = `SELECT s.value_num, s.value_denom, t.id AS tx_id FROM splits s JOIN transactions t ON t.id = s.tx_id
      WHERE t.company_id = ${pCompany} AND t.book_id = ${pBook} AND t.status = ${pStatus}
        AND s.company_id = ${pSplitCompany} AND s.account_id = ${pAccount}
        AND t.post_date >= ${pFrom} AND t.post_date <= ${pTo}
        AND t.currency_id = ${pCurrency}`;
    if (entry.costCenterId) {
      const pMetric = ph(driver, params.push(scope.companyId) as number);
      const cc1 = ph(driver, params.push(entry.costCenterId) as number);
      const cc2 = ph(driver, params.push(entry.costCenterId) as number);
      sql += ` AND EXISTS (SELECT 1 FROM metadata_slots m WHERE m.company_id = ${pMetric} AND m.obj_type = 'transaction' AND m.obj_id = t.id AND (m.slot_key = 'dim.cost_center' OR m.slot_key LIKE 'dim.cost_center:%') AND (m.guid_val = ${cc1} OR m.string_val = ${cc2}))`;
    }
    if (entry.jobId) {
      const pMetric = ph(driver, params.push(scope.companyId) as number);
      const job1 = ph(driver, params.push(entry.jobId) as number);
      const job2 = ph(driver, params.push(entry.jobId) as number);
      sql += ` AND EXISTS (SELECT 1 FROM metadata_slots m WHERE m.company_id = ${pMetric} AND m.obj_type = 'transaction' AND m.obj_id = t.id AND (m.slot_key = 'dim.job' OR m.slot_key LIKE 'dim.job:%') AND (m.guid_val = ${job1} OR m.string_val = ${job2}))`;
    }
    if (closingTxIds.size > 0) {
      const marks = [...closingTxIds].map((id) => ph(driver, params.push(id) as number));
      sql += ` AND t.id NOT IN (${marks.join(", ")})`;
    }
    const splitRows = await driver.query(sql, params as never[]);
    let actual = rationalZero();
    for (const split of splitRows) {
      const value = rowRational(split.value_num, split.value_denom, "budget actual split");
      const signed = String(account.normal_balance) === "CREDIT" ? negate(value) : value;
      actual = rationalAdd(actual, signed, "budget actual");
    }
    const accountType = String(account.account_type);
    const variance = accountType === "INCOME"
      ? rationalSub(actual, entry.amount, "budget variance")
      : rationalSub(entry.amount, actual, "budget variance");
    rows.push({
      budgetId: budget.id,
      accountId: entry.accountId,
      code: account.code == null ? null : String(account.code),
      name: String(account.name),
      accountType,
      period: entry.period,
      costCenterId: entry.costCenterId,
      jobId: entry.jobId,
      currencyId,
      currencyMnemonic: currencyMap.get(currencyId) ?? null,
      budget: entry.amount,
      actual,
      variance,
    });
  }
  if (!filterCurrencyId && currencyIds.size > 1) {
    throw new AccountingError("E_CLI_ARGS", "budget variance mixes multiple currencies; pass currency explicitly");
  }
  let totalBudget = rationalZero();
  let totalActual = rationalZero();
  let totalVariance = rationalZero();
  for (const row of rows) {
    totalBudget = rationalAdd(totalBudget, row.budget, "budget total");
    totalActual = rationalAdd(totalActual, row.actual, "actual total");
    totalVariance = rationalAdd(totalVariance, row.variance, "variance total");
  }
  const onlyCurrencyId = filterCurrencyId ?? (currencyIds.size === 1 ? [...currencyIds][0]! : null);
  return {
    budgetId: budget.id,
    budgetName: budget.name,
    fiscalYear: budget.fiscalYear,
    rows,
    totals: { budget: totalBudget, actual: totalActual, variance: totalVariance },
    currencyMnemonic: onlyCurrencyId ? currencyMap.get(onlyCurrencyId) ?? null : null,
  };
}

// -------------------------------------------------------------- scheduled tx
const FREQUENCIES = ["daily", "weekly", "monthly", "yearly"] as const;
type Frequency = (typeof FREQUENCIES)[number];

function addScheduleDate(date: string, frequency: Frequency, interval: number, dayOfMonth: number | null): string {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  if (frequency === "daily" || frequency === "weekly") {
    const value = new Date(Date.UTC(year, month - 1, day));
    value.setUTCDate(value.getUTCDate() + (frequency === "daily" ? interval : interval * 7));
    return value.toISOString().slice(0, 10);
  }
  const months = frequency === "monthly" ? interval : interval * 12;
  const totalMonths = year * 12 + (month - 1) + months;
  const nextYear = Math.floor(totalMonths / 12);
  const nextMonth = (totalMonths % 12) + 1;
  const desiredDay = dayOfMonth ?? day;
  const maxDay = new Date(Date.UTC(nextYear, nextMonth, 0)).getUTCDate();
  const nextDay = Math.min(desiredDay, maxDay);
  return `${String(nextYear).padStart(4, "0")}-${String(nextMonth).padStart(2, "0")}-${String(nextDay).padStart(2, "0")}`;
}

export interface ScheduledRecord {
  id: string;
  companyId: string;
  bookId: string;
  name: string;
  template: Record<string, unknown>;
  nextDate: string;
  status: string;
  version: number;
  recurrence: {
    id: string;
    frequency: Frequency;
    intervalCount: number;
    dayOfMonth: number | null;
    startDate: string;
    endDate: string | null;
    nextRunDate: string | null;
    version: number;
  };
}

function parseTemplate(raw: unknown): {
  currencyId: string;
  description: string | null;
  num: string | null;
  splits: Array<{ accountId: string; valueNum: bigint; valueDenom: bigint; memo: string | null }>;
} {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new AccountingError("E_CLI_ARGS", "template must be an object");
  const record = raw as Record<string, unknown>;
  const currencyId = requiredText(record.currencyId, "template.currencyId", 64);
  if (!Array.isArray(record.splits) || record.splits.length < 2 || record.splits.length > 256) {
    throw new AccountingError("E_CLI_ARGS", "template.splits must contain 2..256 lines");
  }
  let total = rationalZero();
  const splits = record.splits.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new AccountingError("E_CLI_ARGS", `template.splits[${index}] must be an object`);
    const split = item as Record<string, unknown>;
    const accountId = requiredText(split.accountId, `template.splits[${index}].accountId`, 64);
    const value = parseRationalInput(split.value ?? split.amount ?? { num: split.valueNum, denom: split.valueDenom }, `template.splits[${index}].value`);
    total = rationalAdd(total, value, "scheduled template total");
    return { accountId, valueNum: value.num, valueDenom: value.denom, memo: optionalText(split.memo, `template.splits[${index}].memo`, 500) };
  });
  if (total.num !== 0n) throw new AccountingError("E_UNBALANCED_TX", "scheduled transaction template splits must sum to zero");
  return {
    currencyId,
    description: optionalText(record.description, "template.description", 500),
    num: optionalText(record.num, "template.num", 120),
    splits,
  };
}

export async function createScheduledTransaction(
  driver: StoreDriver,
  store: AccountingStore,
  input: {
    id?: string;
    companyId?: string;
    bookId: string;
    name: string;
    template: Record<string, unknown>;
    frequency: Frequency;
    intervalCount?: number;
    startDate: string;
    endDate?: string | null;
    dayOfMonth?: number | null;
    createdBy?: string | null;
  },
): Promise<ScheduledRecord> {
  const scope = scopeOf(input);
  if (!(await tableExists(driver, "scheduled_transactions")) || !(await tableExists(driver, "recurrences"))) {
    throw new AccountingError("E_CLI_ARGS", "scheduled transactions require the advanced-gl schema module; run db migrate --modules advanced-gl");
  }
  if (!(await tableExists(driver, "scheduled_runs"))) {
    throw new AccountingError("E_CLI_ARGS", "scheduled_runs table is missing; apply the subledgers module too");
  }
  await assertBookScope(driver, scope);
  if (!FREQUENCIES.includes(input.frequency)) throw new AccountingError("E_CLI_ARGS", "frequency must be daily, weekly, monthly or yearly");
  const intervalCount = input.intervalCount ?? 1;
  if (!Number.isInteger(intervalCount) || intervalCount < 1 || intervalCount > 1000) {
    throw new AccountingError("E_CLI_ARGS", "intervalCount must be an integer 1..1000");
  }
  const startDate = assertIsoDate(input.startDate, "startDate");
  const endDate = input.endDate ? assertIsoDate(input.endDate, "endDate") : null;
  if (endDate && endDate < startDate) throw new AccountingError("E_CLI_ARGS", "endDate must not precede startDate");
  const dayOfMonth = input.dayOfMonth ?? null;
  if (dayOfMonth !== null && (!Number.isInteger(dayOfMonth) || dayOfMonth < 1 || dayOfMonth > 31)) {
    throw new AccountingError("E_CLI_ARGS", "dayOfMonth must be 1..31");
  }
  const template = parseTemplate(input.template);
  // Validate currency and accounts exist before storing.
  const currencyRows = await driver.query(
    `SELECT id FROM commodities WHERE company_id = ${ph(driver, 1)} AND (id = ${ph(driver, 2)} OR (namespace = ${ph(driver, 3)} AND upper(mnemonic) = upper(${ph(driver, 4)}))) LIMIT 1`,
    [scope.companyId, template.currencyId, "CURRENCY", template.currencyId],
  );
  if (!currencyRows[0]) throw new AccountingError("E_CLI_ARGS", "scheduled template currencyId not found in company");
  const resolvedCurrencyId = String(currencyRows[0].id);
  const storedTemplate = {
    currencyId: resolvedCurrencyId,
    description: template.description,
    num: template.num,
    splits: template.splits.map((split) => ({
      ...split,
      valueNum: split.valueNum.toString(),
      valueDenom: split.valueDenom.toString(),
    })),
  };
  for (const split of template.splits) {
    const accountRows = await driver.query(
      `SELECT id FROM accounts WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} AND book_id = ${ph(driver, 3)} AND archived = ${ph(driver, 4)}`,
      [split.accountId, scope.companyId, scope.bookId, boolParam(driver, false)],
    );
    if (!accountRows[0]) throw new AccountingError("E_ACCOUNT_NOT_FOUND", `scheduled template account "${split.accountId}" not found or archived`);
  }
  const id = input.id ?? newId();
  const recurrenceId = newId();
  const now = new Date().toISOString();
  await driver.withTransaction(async (tx) => {
    await insertRow(tx, "scheduled_transactions", {
      id,
      company_id: scope.companyId,
      book_id: scope.bookId,
      name: requiredText(input.name, "name", 200),
      template_json: JSON.stringify(storedTemplate),
      next_date: startDate,
      status: "active",
      version: 1,
      created_at: now,
      updated_at: now,
    });
    await insertRow(tx, "recurrences", {
      id: recurrenceId,
      scheduled_tx_id: id,
      frequency: input.frequency,
      interval_count: intervalCount,
      day_of_month: dayOfMonth,
      start_date: startDate,
      end_date: endDate,
      next_run_date: startDate,
      version: 1,
    });
  });
  void store;
  return getScheduledTransaction(driver, { ...scope, id });
}

export async function getScheduledTransaction(
  driver: StoreDriver,
  input: { companyId?: string; bookId: string; id: string },
): Promise<ScheduledRecord> {
  if (!(await tableExists(driver, "scheduled_transactions")) || !(await tableExists(driver, "recurrences"))) {
    throw new AccountingError("E_CLI_ARGS", "scheduled transactions require the advanced-gl schema module; run db migrate --modules advanced-gl");
  }
  const scope = scopeOf(input);
  const rows = await driver.query(
    `SELECT s.*, r.id AS recurrence_id, r.frequency, r.interval_count, r.day_of_month, r.start_date, r.end_date, r.next_run_date, r.version AS recurrence_version
     FROM scheduled_transactions s JOIN recurrences r ON r.scheduled_tx_id = s.id
     WHERE s.id = ${ph(driver, 1)} AND s.company_id = ${ph(driver, 2)} AND s.book_id = ${ph(driver, 3)}`,
    [input.id, scope.companyId, scope.bookId],
  );
  if (!rows[0]) throw new AccountingError("E_SUBLEDGER_NOT_FOUND", `scheduled transaction "${input.id}" not found`);
  const row = rows[0];
  let template: Record<string, unknown> = {};
  try {
    const parsed = typeof row.template_json === "string" ? JSON.parse(row.template_json) : row.template_json;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) template = parsed as Record<string, unknown>;
  } catch {
    template = {};
  }
  return {
    id: String(row.id),
    companyId: String(row.company_id),
    bookId: String(row.book_id),
    name: String(row.name),
    template,
    nextDate: String(row.next_date),
    status: String(row.status),
    version: Number(row.version ?? 1),
    recurrence: {
      id: String(row.recurrence_id),
      frequency: String(row.frequency) as Frequency,
      intervalCount: Number(row.interval_count),
      dayOfMonth: row.day_of_month == null ? null : Number(row.day_of_month),
      startDate: String(row.start_date),
      endDate: row.end_date == null ? null : String(row.end_date),
      nextRunDate: row.next_run_date == null ? null : String(row.next_run_date),
      version: Number(row.recurrence_version ?? 1),
    },
  };
}

export async function listScheduledTransactions(
  driver: StoreDriver,
  input: { companyId?: string; bookId: string; status?: string },
): Promise<ScheduledRecord[]> {
  if (!(await tableExists(driver, "scheduled_transactions")) || !(await tableExists(driver, "recurrences"))) {
    throw new AccountingError("E_CLI_ARGS", "scheduled transactions require the advanced-gl schema module; run db migrate --modules advanced-gl");
  }
  const scope = scopeOf(input);
  const params: StoreValue[] = [scope.companyId, scope.bookId];
  let sql = `SELECT id FROM scheduled_transactions WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)}`;
  if (input.status) {
    params.push(input.status);
    sql += ` AND status = ${ph(driver, params.length)}`;
  }
  sql += " ORDER BY next_date, name, id";
  const rows = await driver.query(sql, params as never[]);
  const result: ScheduledRecord[] = [];
  for (const row of rows) result.push(await getScheduledTransaction(driver, { ...scope, id: String(row.id) }));
  return result;
}

export async function setScheduledStatus(
  driver: StoreDriver,
  input: { companyId?: string; bookId: string; id: string; status: "active" | "paused" },
): Promise<ScheduledRecord> {
  const scope = scopeOf(input);
  await getScheduledTransaction(driver, { ...scope, id: input.id });
  const now = new Date().toISOString();
  await driver.execute(
    `UPDATE scheduled_transactions SET status = ${ph(driver, 1)}, updated_at = ${ph(driver, 2)}, version = version + 1 WHERE id = ${ph(driver, 3)} AND company_id = ${ph(driver, 4)} AND book_id = ${ph(driver, 5)}`,
    [input.status, now, input.id, scope.companyId, scope.bookId],
  );
  return getScheduledTransaction(driver, { ...scope, id: input.id });
}

export async function runScheduledTransactions(
  driver: StoreDriver,
  store: AccountingStore,
  input: {
    companyId?: string;
    bookId: string;
    asOf?: string;
    createdBy?: string | null;
    postedBy?: string | null;
    actorRoles?: readonly string[];
    actorRole?: string | null;
  },
): Promise<{ asOf: string; runs: Array<{ scheduledId: string; runDate: string; txId: string; status: string; replayed: boolean }> }> {
  const scope = scopeOf(input);
  if (!(await tableExists(driver, "scheduled_transactions")) || !(await tableExists(driver, "recurrences")) || !(await tableExists(driver, "scheduled_runs"))) {
    throw new AccountingError("E_CLI_ARGS", "scheduled transactions require advanced-gl + subledgers schema modules");
  }
  await assertBookScope(driver, scope);
  const asOf = dateOnly(input.asOf, "asOf", () => new Date().toISOString().slice(0, 10));
  const schedules = await driver.query(
    `SELECT s.id, s.next_date, s.status, s.version AS schedule_version, r.id AS recurrence_id, r.frequency, r.interval_count, r.day_of_month, r.start_date, r.end_date, r.next_run_date, r.version AS recurrence_version
     FROM scheduled_transactions s JOIN recurrences r ON r.scheduled_tx_id = s.id
     WHERE s.company_id = ${ph(driver, 1)} AND s.book_id = ${ph(driver, 2)} AND s.status = ${ph(driver, 3)} AND r.next_run_date <= ${ph(driver, 4)}
     ORDER BY r.next_run_date, s.id`,
    [scope.companyId, scope.bookId, "active", asOf],
  );
  const runs: Array<{ scheduledId: string; runDate: string; txId: string; status: string; replayed: boolean }> = [];
  const hasWorm = await store.hasWormSchema();
  const MAX_ITERATIONS = 366;
  let iterations = 0;
  outer: for (const schedule of schedules) {
    const scheduledId = String(schedule.id);
    let recurrenceVersion = Number(schedule.recurrence_version ?? 1);
    let scheduleVersion = Number(schedule.schedule_version ?? 1);
    let dueDate = String(schedule.next_run_date ?? schedule.next_date);
    const frequency = String(schedule.frequency) as Frequency;
    const interval = Number(schedule.interval_count ?? 1);
    const dayOfMonth = schedule.day_of_month == null ? null : Number(schedule.day_of_month);
    const endDate = schedule.end_date == null ? null : String(schedule.end_date);
    const recurrenceId = String(schedule.recurrence_id);
    const record = await getScheduledTransaction(driver, { ...scope, id: scheduledId });
    const template = parseTemplate(record.template);
    while (dueDate <= asOf) {
      if (iterations >= MAX_ITERATIONS) break outer;
      iterations += 1;
      if (endDate && dueDate > endDate) {
        const now = new Date().toISOString();
        const ended = await driver.execute(
          `UPDATE scheduled_transactions SET status = ${ph(driver, 1)}, updated_at = ${ph(driver, 2)}, version = version + 1 WHERE id = ${ph(driver, 3)} AND company_id = ${ph(driver, 4)} AND book_id = ${ph(driver, 5)} AND version = ${ph(driver, 6)}`,
          ["ended", now, scheduledId, scope.companyId, scope.bookId, scheduleVersion],
        );
        if (ended.affectedRows > 0) scheduleVersion += 1;
        break;
      }
      const idempotencyKey = `schedule:${scheduledId}:${dueDate}`;
      const txId = newId();
      const nextDate = addScheduleDate(dueDate, frequency, interval, dayOfMonth);
      const nextStatus = endDate && nextDate > endDate ? "ended" : "active";
      let strict = false;
      let advanced = false;
      try {
        await driver.withTransaction(async (tx) => {
          const existingRun = await tx.query(
            `SELECT * FROM scheduled_runs WHERE scheduled_tx_id = ${ph(tx, 1)} AND run_date = ${ph(tx, 2)} AND company_id = ${ph(tx, 3)} AND book_id = ${ph(tx, 4)}`,
            [scheduledId, dueDate, scope.companyId, scope.bookId],
          );
          let transactionTx: TransactionRecord;
          if (existingRun[0]?.tx_id) {
            transactionTx = await store.createTransactionInTransaction(
              tx,
              {
                id: String(existingRun[0].tx_id),
                companyId: scope.companyId,
                bookId: scope.bookId,
                currencyId: template.currencyId,
                postDate: dueDate,
                description: template.description ?? `Scheduled: ${record.name}`,
                num: template.num,
                status: "posted",
                idempotencyKey,
                createdBy: input.createdBy ?? `schedule:${scheduledId}`,
                approvedBy: input.createdBy ?? `schedule:${scheduledId}`,
                postedBy: input.postedBy ?? input.createdBy ?? `schedule:${scheduledId}`,
                ...(input.actorRole ? { actorRole: input.actorRole } : {}),
                ...(input.actorRoles ? { actorRoles: input.actorRoles } : {}),
                splits: template.splits,
              },
              { wormSchema: hasWorm },
            );
          } else {
            transactionTx = await store.createTransactionInTransaction(
              tx,
              {
                id: txId,
                companyId: scope.companyId,
                bookId: scope.bookId,
                currencyId: template.currencyId,
                postDate: dueDate,
                description: template.description ?? `Scheduled: ${record.name}`,
                num: template.num,
                status: "posted",
                idempotencyKey,
                createdBy: input.createdBy ?? `schedule:${scheduledId}`,
                approvedBy: input.createdBy ?? `schedule:${scheduledId}`,
                postedBy: input.postedBy ?? input.createdBy ?? `schedule:${scheduledId}`,
                ...(input.actorRole ? { actorRole: input.actorRole } : {}),
                ...(input.actorRoles ? { actorRoles: input.actorRoles } : {}),
                splits: template.splits,
              },
              { wormSchema: hasWorm },
            );
            await insertRow(tx, "scheduled_runs", {
              id: newId(),
              company_id: scope.companyId,
              book_id: scope.bookId,
              scheduled_tx_id: scheduledId,
              run_date: dueDate,
              tx_id: transactionTx.id,
              status: "posted",
              idempotency_key: idempotencyKey,
              created_at: new Date().toISOString(),
            });
          }
          const recUpdate = await tx.execute(
            `UPDATE recurrences SET next_run_date = ${ph(tx, 1)}, version = version + 1 WHERE id = ${ph(tx, 2)} AND version = ${ph(tx, 3)}`,
            [nextDate, recurrenceId, recurrenceVersion],
          );
          if (recUpdate.affectedRows === 0) throw new AccountingError("E_CONFLICT", "scheduled recurrence changed concurrently");
          const schedUpdate = await tx.execute(
            `UPDATE scheduled_transactions SET next_date = ${ph(tx, 1)}, status = ${ph(tx, 2)}, updated_at = ${ph(tx, 3)}, version = version + 1 WHERE id = ${ph(tx, 4)} AND company_id = ${ph(tx, 5)} AND book_id = ${ph(tx, 6)} AND version = ${ph(tx, 7)}`,
            [nextDate, nextStatus, new Date().toISOString(), scheduledId, scope.companyId, scope.bookId, scheduleVersion],
          );
          if (schedUpdate.affectedRows === 0) throw new AccountingError("E_CONFLICT", "scheduled transaction changed concurrently");
          const ev = await appendWormEventSafe(store, tx, {
            companyId: scope.companyId,
            bookId: scope.bookId,
            eventType: "subledger.schedule.executed",
            objId: scheduledId,
            payload: { scheduledId, runDate: dueDate, txId: transactionTx.id, idempotencyKey },
            occurredAt: new Date().toISOString(),
          }, hasWorm);
          if (ev?.strict || transactionTx.status === "posting_pending_worm") strict = true;
          runs.push({ scheduledId, runDate: dueDate, txId: transactionTx.id, status: "posted", replayed: Boolean(existingRun[0]) });
          advanced = true;
        });
      } catch (error) {
        if (error instanceof AccountingError && error.code === "E_CONFLICT") {
          const current = await driver.query(
            `SELECT r.next_run_date, r.version AS recurrence_version, s.version AS schedule_version FROM recurrences r JOIN scheduled_transactions s ON s.id = r.scheduled_tx_id WHERE r.id = ${ph(driver, 1)} AND s.company_id = ${ph(driver, 2)} AND s.book_id = ${ph(driver, 3)}`,
            [recurrenceId, scope.companyId, scope.bookId],
          );
          if (current[0]) {
            const currentNext = current[0].next_run_date == null ? null : String(current[0].next_run_date);
            if (!currentNext || currentNext > asOf || currentNext === dueDate) {
              break;
            }
            dueDate = currentNext;
            recurrenceVersion = Number(current[0].recurrence_version ?? recurrenceVersion + 1);
            scheduleVersion = Number(current[0].schedule_version ?? scheduleVersion + 1);
            continue;
          }
          break;
        }
        if (/unique constraint|duplicate key|UNIQUE constraint/i.test(errorMessage(error))) {
          // Another concurrent runner inserted the run; skip this occurrence.
          break;
        }
        throw error;
      }
      if (!advanced) break;
      if (strict) await store.flushStrictWorm(scope.companyId, scope.bookId);
      recurrenceVersion += 1;
      scheduleVersion += 1;
      dueDate = nextDate;
      if (nextStatus === "ended") break;
    }
  }
  return { asOf, runs };
}

export async function listScheduledRuns(
  driver: StoreDriver,
  input: { companyId?: string; bookId: string; scheduledId?: string },
): Promise<Array<Record<string, unknown>>> {
  if (!(await tableExists(driver, "scheduled_runs"))) {
    throw new AccountingError("E_CLI_ARGS", "scheduled runs require the subledgers schema module; run db migrate --modules subledgers");
  }
  const scope = scopeOf(input);
  const params: StoreValue[] = [scope.companyId, scope.bookId];
  let sql = `SELECT * FROM scheduled_runs WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)}`;
  if (input.scheduledId) {
    params.push(input.scheduledId);
    sql += ` AND scheduled_tx_id = ${ph(driver, params.length)}`;
  }
  sql += " ORDER BY run_date, created_at";
  const rows = await driver.query(sql, params as never[]);
  return rows.map((row) => ({
    id: String(row.id),
    scheduledTxId: String(row.scheduled_tx_id),
    runDate: String(row.run_date),
    txId: row.tx_id == null ? null : String(row.tx_id),
    status: String(row.status),
    idempotencyKey: String(row.idempotency_key),
    createdAt: String(row.created_at),
  }));
}

// Re-export a few validation helpers for companion modules.
export {
  assertIsoDate,
  optionalText,
  requiredText,
  scopeOf,
  assertBookScope,
  tableExists,
  insertRow,
  coerceValue,
  ph,
  appendWormEventSafe,
  flushIfStrict,
  resolveControlAccount,
  resolveTaxAccount,
  resolveBankAccount,
  sumPayments,
  splitFor,
};
