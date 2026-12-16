// SPDX-License-Identifier: MIT
// Extended business subledgers (AR/AP invoicing, payment application and
// batches, bank statement import/matching/reconciliation, FX rates and
// revaluation, budgets/dimensions and scheduled journals). Every query is
// tenant/book scoped, all money uses exact rational BigInt arithmetic, and
// immutable legal documents emit Tier 2 WORM events inside the same DB
// transaction. Exported only at the lazy ./subledgers subpath; never imported
// by the default Core GL entrypoint.

import { createHash } from "node:crypto";
import type { StoreDriver, StoreExecutor, StoreValue } from "@shing.wong/sure-store";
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
        const numRaw = record.num;
        const denRaw = record.denom;
        if (
          (typeof numRaw === "string" || typeof numRaw === "bigint" || typeof numRaw === "number") &&
          (typeof denRaw === "string" || typeof denRaw === "bigint" || typeof denRaw === "number")
        ) {
          const num = BigInt(numRaw);
          const denom = BigInt(denRaw);
          if (denom === 0n) throw new AccountingError("E_CLI_ARGS", `${label} denominator must be non-zero`);
          return normalizeRational({ num, denom });
        }
      }
      if ("valueNum" in record && "valueDenom" in record) {
        const numRaw = record.valueNum;
        const denRaw = record.valueDenom;
        if (
          (typeof numRaw === "string" || typeof numRaw === "bigint" || typeof numRaw === "number") &&
          (typeof denRaw === "string" || typeof denRaw === "bigint" || typeof denRaw === "number")
        ) {
          const num = BigInt(numRaw);
          const denom = BigInt(denRaw);
          if (denom === 0n) throw new AccountingError("E_CLI_ARGS", `${label} denominator must be non-zero`);
          return normalizeRational({ num, denom });
        }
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

async function requireSubledgerSchema(driver: StoreDriver, extra: string[] = []): Promise<void> {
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
): Promise<{ id: string; seqNo: number; entryHash: string; strict: boolean } | null> {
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

async function assertBookScope(driver: StoreDriver, scope: ReportScope): Promise<{ id: string; companyId: string; name: string }> {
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
  if (input.currencyId) {
    const commodity = await driver.query(
      `SELECT id FROM commodities WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)}`,
      [input.currencyId, scope.companyId],
    );
    if (!commodity[0]) throw new AccountingError("E_CLI_ARGS", `currency "${input.currencyId}" does not exist in company`);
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
      currency_id: input.currencyId ?? null,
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
      currency_id: input.currencyId ?? null,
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
  input: { companyId?: string; bookId: string; includeArchived?: boolean },
): Promise<ContactRecord[]> {
  await requireSubledgerSchema(driver);
  const scope = scopeOf(input);
  const rows = await driver.query(
    `SELECT * FROM customers WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)}${input.includeArchived ? "" : ` AND status = ${ph(driver, 3)}`} ORDER BY name`,
    input.includeArchived ? [scope.companyId, scope.bookId] : [scope.companyId, scope.bookId, "active"],
  );
  return rows.map((row) => mapContact(row, "customer"));
}

export async function listVendors(
  driver: StoreDriver,
  input: { companyId?: string; bookId: string; includeArchived?: boolean; only1099?: boolean },
): Promise<ContactRecord[]> {
  await requireSubledgerSchema(driver);
  const scope = scopeOf(input);
  const params: StoreValue[] = [scope.companyId, scope.bookId];
  let sql = `SELECT * FROM vendors WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)}`;
  if (!input.includeArchived) {
    params.push("active");
    sql += ` AND status = ${ph(driver, params.length)}`;
  }
  if (input.only1099) {
    params.push(boolParam(driver, true));
    sql += ` AND is_1099 = ${ph(driver, params.length)}`;
  }
  sql += " ORDER BY name";
  const rows = await driver.query(sql, params as never[]);
  return rows.map((row) => mapContact(row, "vendor"));
}

export async function getCustomer(driver: StoreDriver, input: { companyId?: string; bookId: string; id: string }): Promise<ContactRecord> {
  await requireSubledgerSchema(driver);
  const scope = scopeOf(input);
  const rows = await driver.query(
    `SELECT * FROM customers WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} AND book_id = ${ph(driver, 3)}`,
    [input.id, scope.companyId, scope.bookId],
  );
  if (!rows[0]) throw new AccountingError("E_SUBLEDGER_NOT_FOUND", `customer "${input.id}" not found`);
  return mapContact(rows[0], "customer");
}

export async function getVendor(driver: StoreDriver, input: { companyId?: string; bookId: string; id: string }): Promise<ContactRecord> {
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
    });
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

export async function createJob(
  driver: StoreDriver,
  input: { id?: string; companyId?: string; bookId: string; code: string; name: string; customerId?: string | null },
): Promise<DimensionRecord> {
  const scope = scopeOf(input);
  await assertBookScope(driver, scope);
  if (input.customerId) {
    await getCustomer(driver, { ...scope, id: input.customerId });
  }
  const id = input.id ?? newId();
  const now = new Date().toISOString();
  await insertRow(driver, "jobs", {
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
        `SELECT id FROM metadata_slots WHERE obj_type = ${ph(tx, 1)} AND obj_id = ${ph(tx, 2)} AND slot_key = ${ph(tx, 3)}`,
        ["transaction", input.txId, slotKey],
      );
      if (guid === null) {
        if (existing[0]) await tx.execute(`DELETE FROM metadata_slots WHERE id = ${ph(tx, 1)}`, [String(existing[0].id)]);
      } else if (existing[0]) {
        await tx.execute(
          `UPDATE metadata_slots SET company_id = ${ph(tx, 1)}, slot_type = ${ph(tx, 2)}, guid_val = ${ph(tx, 3)}, string_val = ${ph(tx, 4)} WHERE id = ${ph(tx, 5)}`,
          [scope.companyId, "guid", guid, guid, String(existing[0].id)],
        );
      } else {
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

export async function createInvoice(
  driver: StoreDriver,
  store: AccountingStore,
  input: CreateInvoiceInput,
): Promise<{ invoice: InvoiceRecord; replayed: boolean }> {
  const scope = scopeOf(input);
  await requireSubledgerSchema(driver);
  await assertBookScope(driver, scope);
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
  if (input.lines.length > 500) throw new AccountingError("E_CLI_ARGS", "invoice exceeds 500 lines");
  if (!input.currencyId) throw new AccountingError("E_CLI_ARGS", "currencyId is required");
  const currencyRows = await driver.query(
    `SELECT id FROM commodities WHERE company_id = ${ph(driver, 1)} AND (id = ${ph(driver, 2)} OR (namespace = ${ph(driver, 3)} AND upper(mnemonic) = upper(${ph(driver, 4)}))) LIMIT 1`,
    [scope.companyId, input.currencyId, "CURRENCY", input.currencyId],
  );
  if (!currencyRows[0]) throw new AccountingError("E_CLI_ARGS", `currency "${input.currencyId}" does not exist in company`);
  const resolvedCurrencyId = String(currencyRows[0].id);
  const contactType = CONTACT_TYPE_FOR[docType];
  if (contactType === "customer") {
    await getCustomer(driver, { ...scope, id: input.contactId });
  } else {
    await getVendor(driver, { ...scope, id: input.contactId });
  }
  // Resolve existing idempotency key replay before inserting.
  if (input.idempotencyKey) {
    const existing = await driver.query(
      `SELECT * FROM invoices WHERE book_id = ${ph(driver, 1)} AND idempotency_key = ${ph(driver, 2)}`,
      [scope.bookId, input.idempotencyKey],
    );
    if (existing[0]) {
      const invoice = await getInvoice(driver, { ...scope, id: String(existing[0].id) });
      if (
        invoice.docType === docType &&
        invoice.number === number &&
        invoice.contactId === input.contactId &&
        invoice.issueDate === issueDate &&
        invoice.currencyId === resolvedCurrencyId
      ) {
        return { invoice, replayed: true };
      }
      throw new AccountingError("E_CONFLICT", `idempotency key "${input.idempotencyKey}" was reused with a different invoice payload`);
    }
  }
  const duplicate = await driver.query(
    `SELECT id FROM invoices WHERE book_id = ${ph(driver, 1)} AND doc_type = ${ph(driver, 2)} AND number = ${ph(driver, 3)}`,
    [scope.bookId, docType, number],
  );
  if (duplicate[0]) {
    throw new AccountingError("E_CONFLICT", `${docType} number "${number}" already exists in the active book`);
  }
  const prepared: Array<{
    description: string;
    accountId: string;
    quantity: RationalAmount;
    unitPrice: RationalAmount;
    amount: RationalAmount;
    taxCode: string | null;
    taxAmount: RationalAmount;
    costCenterId: string | null;
    jobId: string | null;
  }> = [];
  let subtotal = rationalZero();
  let tax = rationalZero();
  for (let index = 0; index < input.lines.length; index += 1) {
    const line = input.lines[index]!;
    const accountId = requiredText(line.accountId, `lines[${index}].accountId`, 64);
    const accountRows = await driver.query(
      `SELECT id FROM accounts WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} AND book_id = ${ph(driver, 3)} AND archived = ${ph(driver, 4)}`,
      [accountId, scope.companyId, scope.bookId, boolParam(driver, false)],
    );
    if (!accountRows[0]) throw new AccountingError("E_ACCOUNT_NOT_FOUND", `line account "${accountId}" not found or archived`);
    let quantity = line.quantity !== undefined ? parseRationalInput(line.quantity, `lines[${index}].quantity`) : rationalOne();
    let unitPrice = line.unitPrice !== undefined ? parseRationalInput(line.unitPrice, `lines[${index}].unitPrice`) : rationalOne();
    let amount: RationalAmount;
    if (line.amount !== undefined) {
      amount = parseRationalInput(line.amount, `lines[${index}].amount`);
      if (line.quantity === undefined && line.unitPrice === undefined) {
        unitPrice = amount;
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
  const total = rationalAdd(subtotal, tax, "invoice total");
  const id = input.id ?? newId();
  const now = new Date().toISOString();
  let strict = false;
  try {
    await driver.withTransaction(async (tx) => {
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
        memo: optionalText(input.memo, "memo", 2000),
        subtotal_num: subtotal.num,
        subtotal_denom: subtotal.denom,
        tax_num: tax.num,
        tax_denom: tax.denom,
        total_num: total.num,
        total_denom: total.denom,
        status: "draft",
        gl_tx_id: null,
        created_by: optionalText(input.createdBy, "createdBy", 128),
        approved_by: null,
        posted_by: null,
        posted_at: null,
        idempotency_key: optionalText(input.idempotencyKey, "idempotencyKey", 200),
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
        actor: input.createdBy ?? null,
        occurredAt: now,
      });
      if (event?.strict) strict = true;
    });
  } catch (error) {
    if (/unique constraint|duplicate key|UNIQUE constraint/i.test(errorMessage(error))) {
      throw new AccountingError("E_CONFLICT", `${docType} number "${number}" or idempotency key already exists`);
    }
    throw error;
  }
  await flushIfStrict(store, strict, scope.companyId, scope.bookId);
  return { invoice: await getInvoice(driver, { ...scope, id }), replayed: false };
}

export async function getInvoice(
  driver: StoreDriver,
  input: { companyId?: string; bookId: string; id: string },
): Promise<InvoiceRecord> {
  await requireSubledgerSchema(driver);
  const scope = scopeOf(input);
  const rows = await driver.query(
    `SELECT * FROM invoices WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} AND book_id = ${ph(driver, 3)}`,
    [input.id, scope.companyId, scope.bookId],
  );
  if (!rows[0]) throw new AccountingError("E_SUBLEDGER_NOT_FOUND", `invoice "${input.id}" not found`);
  const entries = await driver.query(
    `SELECT * FROM invoice_entries WHERE invoice_id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} ORDER BY line_no, id`,
    [input.id, scope.companyId],
  );
  return mapInvoice(rows[0], entries.map(mapInvoiceEntry));
}

export async function listInvoices(
  driver: StoreDriver,
  input: { companyId?: string; bookId: string; docType?: InvoiceDocType; status?: string; contactId?: string; limit?: number },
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
  sql += " ORDER BY issue_date, number, id";
  const limit = input.limit ?? 500;
  if (!Number.isInteger(limit) || limit < 1 || limit > 5000) throw new AccountingError("E_CLI_ARGS", "limit must be 1..5000");
  params.push(limit);
  sql += ` LIMIT ${ph(driver, params.length)}`;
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

export async function approveInvoice(
  driver: StoreDriver,
  store: AccountingStore,
  input: { companyId?: string; bookId: string; id: string; approvedBy: string; expectedVersion?: number },
): Promise<InvoiceRecord> {
  const scope = scopeOf(input);
  const approvedBy = requiredText(input.approvedBy, "approvedBy", 128);
  const invoice = await getInvoice(driver, { ...scope, id: input.id });
  assertInvoiceStatusForMutation(invoice, ["draft", "pending_approval"]);
  if (invoice.createdBy && invoice.createdBy === approvedBy) {
    throw new AccountingError("E_AUTH_DENIED", "separation of duties: creator cannot approve the same invoice/bill");
  }
  const now = new Date().toISOString();
  let strict = false;
  await driver.withTransaction(async (tx) => {
    const result = await tx.execute(
      `UPDATE invoices SET status = ${ph(tx, 1)}, approved_by = ${ph(tx, 2)}, updated_at = ${ph(tx, 3)}, version = version + 1 WHERE id = ${ph(tx, 4)} AND company_id = ${ph(tx, 5)} AND book_id = ${ph(tx, 6)} AND status IN ('draft', 'pending_approval')${input.expectedVersion !== undefined ? ` AND version = ${ph(tx, 7)}` : ""}`,
      (input.expectedVersion !== undefined
        ? ["approved", approvedBy, now, invoice.id, scope.companyId, scope.bookId, input.expectedVersion]
        : ["approved", approvedBy, now, invoice.id, scope.companyId, scope.bookId]) as never[],
    );
    if (result.affectedRows === 0) {
      const current = await getInvoice(driver, { ...scope, id: invoice.id });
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
    });
    if (ev?.strict) strict = true;
  });
  await flushIfStrict(store, strict, scope.companyId, scope.bookId);
  return getInvoice(driver, { ...scope, id: invoice.id });
}

async function resolveBookAccount(
  driver: StoreDriver,
  scope: ReportScope,
  predicate: (row: Record<string, unknown>) => boolean,
  description: string,
): Promise<Record<string, unknown>> {
  const rows = await driver.query(
    `SELECT * FROM accounts WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND archived = ${ph(driver, 3)} ORDER BY COALESCE(code, ''), name, id`,
    [scope.companyId, scope.bookId, boolParam(driver, false)],
  );
  const found = rows.find((row) => predicate(row));
  if (!found) throw new AccountingError("E_CLI_ARGS", `no ${description} account found in the active book`);
  return found;
}

async function resolveControlAccount(driver: StoreDriver, scope: ReportScope, docType: InvoiceDocType): Promise<Record<string, unknown>> {
  const ar = docType === "invoice" || docType === "credit_note";
  const type = ar ? "RECEIVABLE" : "PAYABLE";
  const rows = await driver.query(
    `SELECT * FROM accounts WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND archived = ${ph(driver, 3)} AND account_type = ${ph(driver, 4)} ORDER BY COALESCE(code, ''), name, id`,
    [scope.companyId, scope.bookId, boolParam(driver, false), type],
  );
  if (rows[0]) return rows[0];
  return resolveBookAccount(
    driver,
    scope,
    (row) => /accounts?\s+(receivable|payable)/i.test(String(row.name)) || new RegExp(ar ? "recv|a/?r" : "a/?p|payable", "i").test(String(row.code ?? "")),
    ar ? "accounts receivable" : "accounts payable",
  );
}

async function resolveTaxAccount(driver: StoreDriver, scope: ReportScope): Promise<Record<string, unknown>> {
  return resolveBookAccount(
    driver,
    scope,
    (row) =>
      /tax/i.test(String(row.name)) ||
      ["2200", "2100", "2310", "2510"].includes(String(row.code ?? "")) ||
      /tax/i.test(String(row.description ?? "")),
    "tax liability/receivable",
  );
}

async function resolveBankAccount(
  driver: StoreDriver,
  store: AccountingStore,
  scope: ReportScope,
  currencyId: string,
  requestedId?: string,
): Promise<Record<string, unknown>> {
  if (requestedId) {
    const rows = await driver.query(
      `SELECT * FROM accounts WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} AND book_id = ${ph(driver, 3)} AND archived = ${ph(driver, 4)}`,
      [requestedId, scope.companyId, scope.bookId, boolParam(driver, false)],
    );
    if (!rows[0]) throw new AccountingError("E_ACCOUNT_NOT_FOUND", `bank account "${requestedId}" not found`);
    return rows[0];
  }
  const rows = await driver.query(
    `SELECT * FROM accounts WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND archived = ${ph(driver, 3)} ORDER BY CASE WHEN commodity_id = ${ph(driver, 4)} THEN 0 ELSE 1 END, COALESCE(code, ''), name`,
    [scope.companyId, scope.bookId, boolParam(driver, false), currencyId],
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
  const invoice = await getInvoice(driver, { ...scope, id: input.id });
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
  if (invoice.createdBy && postedBy === invoice.createdBy) {
    throw new AccountingError("E_AUTH_DENIED", "separation of duties: creator cannot post the same invoice/bill");
  }
  if (input.actorRoles && input.actorRoles.length > 0 && !input.actorRoles.some((role) => ["controller", "company_owner", "system_admin"].includes(role))) {
    throw new AccountingError("E_AUTH_DENIED", "posting an invoice/bill requires controller, company_owner or system_admin role");
  }
  const isAr = invoice.docType === "invoice" || invoice.docType === "credit_note";
  const lineDebit = invoice.docType === "credit_note" || invoice.docType === "bill";
  const controlDebit = invoice.docType === "invoice" || invoice.docType === "bill_credit";
  const controlAccount = await resolveControlAccount(driver, scope, invoice.docType);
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
  const transaction = await store.createTransaction({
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
  });
  const now = new Date().toISOString();
  let strict = false;
  await driver.withTransaction(async (tx) => {
    const updated = await tx.execute(
      `UPDATE invoices SET status = ${ph(tx, 1)}, gl_tx_id = ${ph(tx, 2)}, posted_by = ${ph(tx, 3)}, posted_at = ${ph(tx, 4)}, updated_at = ${ph(tx, 5)}, version = version + 1 WHERE id = ${ph(tx, 6)} AND company_id = ${ph(tx, 7)} AND book_id = ${ph(tx, 8)} AND status = ${ph(tx, 9)}`,
      ["posted", transaction.id, postedBy, now, now, invoice.id, scope.companyId, scope.bookId, "approved"],
    );
    if (updated.affectedRows === 0) {
      throw new AccountingError("E_CONFLICT", "invoice changed concurrently while posting");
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
        glTxId: transaction.id,
        postedBy,
      },
      actor: postedBy,
      occurredAt: now,
    });
    if (ev?.strict) strict = true;
  });
  await flushIfStrict(store, strict, scope.companyId, scope.bookId);
  return { invoice: await getInvoice(driver, { ...scope, id: invoice.id }), transaction, replayed: false };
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
  let strict = false;
  await driver.withTransaction(async (tx) => {
    const result = await tx.execute(
      `UPDATE invoices SET status = ${ph(tx, 1)}, updated_at = ${ph(tx, 2)}, version = version + 1 WHERE id = ${ph(tx, 3)} AND company_id = ${ph(tx, 4)} AND book_id = ${ph(tx, 5)} AND status IN ('draft', 'pending_approval', 'approved')${input.expectedVersion !== undefined ? ` AND version = ${ph(tx, 6)}` : ""}`,
      (input.expectedVersion !== undefined
        ? ["voided", now, invoice.id, scope.companyId, scope.bookId, input.expectedVersion]
        : ["voided", now, invoice.id, scope.companyId, scope.bookId]) as never[],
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
    });
    if (ev?.strict) strict = true;
  });
  await flushIfStrict(store, strict, scope.companyId, scope.bookId);
  return getInvoice(driver, { ...scope, id: invoice.id });
}

async function sumPayments(driver: StoreDriver, invoiceId: string, companyId: string, asOf?: string): Promise<RationalAmount> {
  const params: StoreValue[] = [invoiceId, companyId];
  let sql = `SELECT amount_num, amount_denom, payment_date FROM invoice_payments WHERE invoice_id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} AND gl_tx_id IS NOT NULL`;
  if (asOf) {
    params.push(asOf);
    sql += ` AND payment_date <= ${ph(driver, params.length)}`;
  }
  const rows = await driver.query(sql, params as never[]);
  let total = rationalZero();
  for (const row of rows) {
    total = rationalAdd(total, rowRational(row.amount_num, row.amount_denom, "payment amount"), "payments total");
  }
  return total;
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
  const idempotencyKey = optionalText(input.idempotencyKey, "idempotencyKey", 200);
  if (idempotencyKey) {
    const existing = await driver.query(
      `SELECT * FROM invoice_payments WHERE book_id = ${ph(driver, 1)} AND idempotency_key = ${ph(driver, 2)}`,
      [scope.bookId, idempotencyKey],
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
  const invoice = await getInvoice(driver, { ...scope, id: input.invoiceId });
  if (invoice.docType === "credit_note" || invoice.docType === "bill_credit") {
    throw new AccountingError("E_CLI_ARGS", "credit notes/bill credits cannot receive payment applications");
  }
  if (invoice.status === "voided") throw new AccountingError("E_SUBLEDGER_IMMUTABLE", "voided invoice/bill cannot receive payment");
  if (invoice.status !== "posted" && invoice.status !== "paid") {
    throw new AccountingError("E_CLI_ARGS", `${invoice.docType} "${invoice.number}" must be posted before payment application`);
  }
  const paymentDate = assertIsoDate(input.paymentDate, "paymentDate");
  const paidSoFar = await sumPayments(driver, invoice.id, scope.companyId);
  const outstanding = rationalSub(invoice.total, paidSoFar, "outstanding amount");
  if (outstanding.num <= 0n) throw new AccountingError("E_CLI_ARGS", `${invoice.docType} "${invoice.number}" is already paid in full`);
  const amount = input.amount !== undefined ? parseRationalInput(input.amount, "amount") : outstanding;
  if (amount.num <= 0n) throw new AccountingError("E_CLI_ARGS", "payment amount must be positive");
  if (compareRational(amount, outstanding) > 0) {
    throw new AccountingError("E_CLI_ARGS", "payment amount exceeds the outstanding balance", {
      outstanding: wireRational(outstanding),
    });
  }
  const isAr = invoice.docType === "invoice";
  const controlAccount = await resolveControlAccount(driver, scope, invoice.docType);
  const bankAccount = await resolveBankAccount(driver, store, scope, invoice.currencyId, input.bankAccountId);
  const bankId = String(bankAccount.id);
  if (String(bankAccount.commodity_id) !== invoice.currencyId) {
    throw new AccountingError(
      "E_CLI_ARGS",
      "bank account currency must match the invoice/bill currency for direct payment application",
      { bankAccountId: bankId, expectedCurrencyId: invoice.currencyId },
    );
  }
  const paymentId = input.id ?? newId();
  const txKey = `invoice-payment:${paymentId}:post`;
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
  const transaction = await store.createTransaction({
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
  });
  const now = new Date().toISOString();
  const newPaid = rationalAdd(paidSoFar, amount, "payment total");
  const fullyPaid = compareRational(newPaid, invoice.total) === 0;
  let strict = false;
  try {
    await driver.withTransaction(async (tx) => {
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
        await tx.execute(
          `UPDATE invoices SET status = ${ph(tx, 1)}, updated_at = ${ph(tx, 2)}, version = version + 1 WHERE id = ${ph(tx, 3)} AND company_id = ${ph(tx, 4)} AND book_id = ${ph(tx, 5)} AND status = ${ph(tx, 6)}`,
          ["paid", now, invoice.id, scope.companyId, scope.bookId, "posted"],
        );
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
      });
      if (ev?.strict) strict = true;
    });
  } catch (error) {
    if (/unique constraint|duplicate key|UNIQUE constraint/i.test(errorMessage(error))) {
      throw new AccountingError("E_CONFLICT", "payment idempotency key or id already exists");
    }
    throw error;
  }
  await flushIfStrict(store, strict, scope.companyId, scope.bookId);
  return {
    payment: await getInvoicePayment(driver, { companyId: scope.companyId, id: paymentId }),
    invoice: await getInvoice(driver, { ...scope, id: invoice.id }),
    transaction,
    replayed: false,
  };
}

// ------------------------------------------------------------- payment batches
export interface PaymentBatchRecord {
  id: string;
  companyId: string;
  bookId: string;
  batchDate: string;
  status: string;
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

function mapBatch(row: Record<string, unknown>, payments: InvoicePaymentRecord[]): PaymentBatchRecord {
  return {
    id: String(row.id),
    companyId: String(row.company_id),
    bookId: String(row.book_id),
    batchDate: String(row.batch_date),
    status: String(row.status),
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

async function loadBatch(driver: StoreDriver, scope: ReportScope, id: string): Promise<PaymentBatchRecord> {
  const rows = await driver.query(
    `SELECT * FROM payment_batches WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} AND book_id = ${ph(driver, 3)}`,
    [id, scope.companyId, scope.bookId],
  );
  if (!rows[0]) throw new AccountingError("E_SUBLEDGER_NOT_FOUND", `payment batch "${id}" not found`);
  const payments = await driver.query(
    `SELECT * FROM invoice_payments WHERE batch_id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} ORDER BY created_at, id`,
    [id, scope.companyId],
  );
  return mapBatch(rows[0], payments.map(mapPayment));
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
  if (!Array.isArray(input.items) || input.items.length === 0) {
    throw new AccountingError("E_CLI_ARGS", "payment batch requires at least one item");
  }
  if (input.items.length > 200) throw new AccountingError("E_CLI_ARGS", "payment batch exceeds 200 items");
  const batchDate = assertIsoDate(input.batchDate, "batchDate");
  const batchId = input.id ?? newId();
  const now = new Date().toISOString();
  let total = rationalZero();
  let currencyId: string | null = null;
  const prepared: Array<{ invoice: InvoiceRecord; amount: RationalAmount; paymentId: string }> = [];
  for (let index = 0; index < input.items.length; index += 1) {
    const item = input.items[index]!;
    const invoice = await getInvoice(driver, { ...scope, id: requiredText(item.invoiceId, `items[${index}].invoiceId`, 64) });
    if (invoice.docType === "credit_note" || invoice.docType === "bill_credit") {
      throw new AccountingError("E_CLI_ARGS", "credit notes/bill credits cannot be batched for payment");
    }
    if (invoice.status !== "posted" && invoice.status !== "paid") {
      throw new AccountingError("E_CLI_ARGS", `invoice/bill "${invoice.number}" must be posted before batching`);
    }
    if (currencyId === null) currencyId = invoice.currencyId;
    else if (currencyId !== invoice.currencyId) {
      throw new AccountingError("E_CLI_ARGS", "payment batch items must share one currency");
    }
    const paid = await sumPayments(driver, invoice.id, scope.companyId);
    const outstanding = rationalSub(invoice.total, paid, "outstanding");
    const amount = item.amount !== undefined ? parseRationalInput(item.amount, `items[${index}].amount`) : outstanding;
    if (amount.num <= 0n || compareRational(amount, outstanding) > 0) {
      throw new AccountingError("E_CLI_ARGS", `items[${index}].amount must be positive and no more than outstanding`);
    }
    total = rationalAdd(total, amount, "batch total");
    prepared.push({ invoice, amount, paymentId: newId() });
  }
  let strict = false;
  await driver.withTransaction(async (tx) => {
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
    });
    if (ev?.strict) strict = true;
  });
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
  let strict = false;
  await driver.withTransaction(async (tx) => {
    const result = await tx.execute(
      `UPDATE payment_batches SET status = ${ph(tx, 1)}, approved_by = ${ph(tx, 2)}, updated_at = ${ph(tx, 3)}, version = version + 1 WHERE id = ${ph(tx, 4)} AND company_id = ${ph(tx, 5)} AND book_id = ${ph(tx, 6)} AND status = ${ph(tx, 7)}${input.expectedVersion !== undefined ? ` AND version = ${ph(tx, 8)}` : ""}`,
      (input.expectedVersion !== undefined
        ? ["approved", approvedBy, now, batch.id, scope.companyId, scope.bookId, "draft", input.expectedVersion]
        : ["approved", approvedBy, now, batch.id, scope.companyId, scope.bookId, "draft"]) as never[],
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
    });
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
  const batch = await loadBatch(driver, scope, input.id);
  if (batch.status === "posted") {
    return {
      batch,
      transaction: batch.glTxId ? await store.getTransaction(batch.glTxId, { companyId: scope.companyId, bookId: scope.bookId }) : null,
      replayed: true,
    };
  }
  if (batch.status === "voided") throw new AccountingError("E_SUBLEDGER_IMMUTABLE", "voided payment batch is immutable");
  if (batch.status !== "approved") throw new AccountingError("E_CLI_ARGS", `payment batch is ${batch.status}; approve before posting`);
  if (batch.payments.length === 0) throw new AccountingError("E_CLI_ARGS", "payment batch has no items");
  if (input.actorRoles && input.actorRoles.length > 0 && !input.actorRoles.some((role) => ["controller", "company_owner", "system_admin"].includes(role))) {
    throw new AccountingError("E_AUTH_DENIED", "posting a payment batch requires controller, company_owner or system_admin role");
  }
  const currencyId = (await getInvoice(driver, { ...scope, id: batch.payments[0]!.invoiceId })).currencyId;
  const bankAccount = await resolveBankAccount(driver, store, scope, currencyId, input.bankAccountId);
  if (String(bankAccount.commodity_id) !== currencyId) {
    throw new AccountingError("E_CLI_ARGS", "bank account currency must match the payment batch currency");
  }
  const aggregates = new Map<string, RationalAmount>();
  const addAgg = (accountId: string, amount: RationalAmount): void => {
    const current = aggregates.get(accountId) ?? rationalZero();
    aggregates.set(accountId, rationalAdd(current, amount, "batch split"));
  };
  const invoices: InvoiceRecord[] = [];
  const invoiceStatusUpdates: Array<{ invoice: InvoiceRecord; fullyPaid: boolean }> = [];
  for (const payment of batch.payments) {
    const invoice = await getInvoice(driver, { ...scope, id: payment.invoiceId });
    invoices.push(invoice);
    const control = await resolveControlAccount(driver, scope, invoice.docType);
    if (invoice.docType === "invoice") {
      addAgg(String(control.id), negate(payment.amount));
      addAgg(String(bankAccount.id), payment.amount);
    } else {
      addAgg(String(control.id), payment.amount);
      addAgg(String(bankAccount.id), negate(payment.amount));
    }
    const paid = await sumPayments(driver, invoice.id, scope.companyId);
    invoiceStatusUpdates.push({
      invoice,
      fullyPaid: compareRational(rationalAdd(paid, payment.amount, "batch paid"), invoice.total) === 0,
    });
  }
  const splits = [...aggregates.entries()]
    .filter(([, amount]) => amount.num !== 0n)
    .map(([accountId, amount]) => splitFor(accountId, amount, `Payment batch ${batch.id}`));
  if (splits.length < 2) throw new AccountingError("E_UNBALANCED_TX", "payment batch nets to no splits");
  const postedBy = optionalText(input.postedBy ?? batch.approvedBy ?? batch.createdBy, "postedBy", 128) ?? "payment-batch-runner";
  const transaction = await store.createTransaction({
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
  });
  const now = new Date().toISOString();
  let strict = false;
  await driver.withTransaction(async (tx) => {
    await tx.execute(
      `UPDATE payment_batches SET status = ${ph(tx, 1)}, gl_tx_id = ${ph(tx, 2)}, updated_at = ${ph(tx, 3)}, version = version + 1 WHERE id = ${ph(tx, 4)} AND company_id = ${ph(tx, 5)} AND book_id = ${ph(tx, 6)} AND status = ${ph(tx, 7)}`,
      ["posted", transaction.id, now, batch.id, scope.companyId, scope.bookId, "approved"],
    );
    await tx.execute(
      `UPDATE invoice_payments SET gl_tx_id = ${ph(tx, 1)} WHERE batch_id = ${ph(tx, 2)} AND company_id = ${ph(tx, 3)}`,
      [transaction.id, batch.id, scope.companyId],
    );
    for (const item of invoiceStatusUpdates) {
      if (item.fullyPaid) {
        await tx.execute(
          `UPDATE invoices SET status = ${ph(tx, 1)}, updated_at = ${ph(tx, 2)}, version = version + 1 WHERE id = ${ph(tx, 3)} AND company_id = ${ph(tx, 4)} AND book_id = ${ph(tx, 5)} AND status = ${ph(tx, 6)}`,
          ["paid", now, item.invoice.id, scope.companyId, scope.bookId, "posted"],
        );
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
    });
    if (ev?.strict) strict = true;
  });
  await flushIfStrict(store, strict, scope.companyId, scope.bookId);
  return { batch: await loadBatch(driver, scope, batch.id), transaction, replayed: false };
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
    `SELECT * FROM invoices WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND doc_type = ${ph(driver, 3)} AND status IN ('posted', 'paid') AND issue_date <= ${ph(driver, 4)} ORDER BY due_date, number, id`,
    [scope.companyId, scope.bookId, docType, asOf],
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
    const total = rowRational(row.total_num, row.total_denom, "invoice total");
    const paid = await sumPayments(driver, invoiceId, scope.companyId, asOf);
    const outstanding = rationalSub(total, paid, "outstanding");
    if (outstanding.num <= 0n) continue;
    const dueDate = String(row.due_date);
    const ageDays = Math.max(0, daysBetween(dueDate, asOf));
    const bucket = bucketFor(ageDays);
    const contactType = String(row.contact_type);
    const table = contactType === "customer" ? "customers" : "vendors";
    const contactRows = await driver.query(
      `SELECT name FROM ${quoteId(table)} WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)}`,
      [String(row.contact_id), scope.companyId],
    );
    rows.push({
      invoiceId,
      docType: String(row.doc_type),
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
    `SELECT * FROM invoices WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND doc_type = 'bill' AND status IN ('posted', 'paid') AND issue_date >= ${ph(driver, 3)} AND issue_date <= ${ph(driver, 4)}`,
    [scope.companyId, scope.bookId, startDate, endDate],
  );
  const scopedBills = filterCurrencyId ? billRows.filter((row) => String(row.currency_id) === filterCurrencyId) : billRows;
  const currencyIds = new Set(scopedBills.map((row) => String(row.currency_id)));
  if (!filterCurrencyId && currencyIds.size > 1) {
    throw new AccountingError("E_CLI_ARGS", "vendor tax summary mixes multiple currencies; pass currency explicitly");
  }
  const rows: VendorTaxSummaryRow[] = [];
  let totalPaid = rationalZero();
  let totalBilled = rationalZero();
  for (const vendor of vendorRows) {
    const vendorId = String(vendor.id);
    const vendorBills = scopedBills.filter((row) => String(row.contact_id) === vendorId);
    if (vendorBills.length === 0) continue;
    let billed = rationalZero();
    let paid = rationalZero();
    let paymentCount = 0;
    for (const bill of vendorBills) {
      billed = rationalAdd(billed, rowRational(bill.total_num, bill.total_denom, "bill total"), "vendor billed");
      const payments = await driver.query(
        `SELECT amount_num, amount_denom FROM invoice_payments WHERE invoice_id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} AND gl_tx_id IS NOT NULL AND payment_date >= ${ph(driver, 3)} AND payment_date <= ${ph(driver, 4)}`,
        [String(bill.id), scope.companyId, startDate, endDate],
      );
      paymentCount += payments.length;
      for (const payment of payments) {
        paid = rationalAdd(paid, rowRational(payment.amount_num, payment.amount_denom, "payment amount"), "vendor paid");
      }
    }
    const taxId = vendor.tax_id == null ? null : String(vendor.tax_id);
    rows.push({
      vendorId,
      name: String(vendor.name),
      taxIdLast4: taxId ? taxId.slice(-4) : null,
      billCount: vendorBills.length,
      paymentCount,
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
  const id = input.id ?? newId();
  const now = new Date().toISOString();
  const lineSum = parsed.lines.reduce((total, line) => rationalAdd(total, line.amount, "statement sum"), rationalZero());
  const beginning = parsed.beginningBalance ?? rationalZero();
  const ending =
    parsed.endingBalance ??
    (parsed.beginningBalance ? rationalAdd(beginning, lineSum, "statement ending") : lineSum);
  let strict = false;
  try {
    await driver.withTransaction(async (tx) => {
      await insertRow(tx, "bank_statements", {
        id,
        company_id: scope.companyId,
        book_id: scope.bookId,
        account_id: input.accountId,
        source_format: parsed.format,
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
      });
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
  input: { companyId?: string; bookId: string; accountId?: string },
): Promise<BankStatementRecord[]> {
  await requireBankSchema(driver);
  const scope = scopeOf(input);
  const params: StoreValue[] = [scope.companyId, scope.bookId];
  let sql = `SELECT id FROM bank_statements WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)}`;
  if (input.accountId) {
    params.push(input.accountId);
    sql += ` AND account_id = ${ph(driver, params.length)}`;
  }
  sql += " ORDER BY imported_at, id";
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
  if (statement.status === "locked") throw new AccountingError("E_SUBLEDGER_IMMUTABLE", "bank statement is locked");
  const rules = await driver.query(
    `SELECT * FROM bank_rules WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND active = ${ph(driver, 3)} ORDER BY priority, id`,
    [scope.companyId, scope.bookId, boolParam(driver, true)],
  );
  const now = new Date().toISOString();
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
         AND s.account_id = ${ph(driver, 4)} AND s.value_denom = ${ph(driver, 5)}
         AND t.post_date >= ${ph(driver, 6)} AND t.post_date <= ${ph(driver, 7)}`,
      [
        scope.companyId,
        scope.bookId,
        "posted",
        statement.accountId,
        line.amount.denom,
        shiftDate(line.postDate, -7),
        shiftDate(line.postDate, 7),
      ],
    );
    const candidates = candidateRows.filter((row) => rawBigInt(row.value_num, "split value") === line.amount.num && rawBigInt(row.value_denom, "split denom") === line.amount.denom);
    // Prefer candidates not already matched by another line.
    let candidate: Record<string, unknown> | null = null;
    for (const row of candidates) {
      const used = await driver.query(
        `SELECT id FROM bank_statement_lines WHERE matched_split_id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} AND statement_id <> ${ph(driver, 3)}`,
        [String(row.split_id), scope.companyId, statement.id],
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
        await tx.execute(
          `UPDATE splits SET reconcile_state = ${ph(tx, 1)}, reconcile_date = ${ph(tx, 2)} WHERE id = ${ph(tx, 3)} AND company_id = ${ph(tx, 4)}`,
          ["y", line.postDate, String(candidate.split_id), scope.companyId],
        );
        matchedCount += 1;
      }
      const columns = Object.keys(update);
      const marks = columns.map((column, index) => `${quoteId(column)} = ${ph(tx, index + 1)}`).join(", ");
      const values = columns.map((column) => coerceValue(tx, update[column]));
      values.push(line.id);
      values.push(scope.companyId);
      await tx.execute(
        `UPDATE bank_statement_lines SET ${marks} WHERE id = ${ph(tx, values.length - 1)} AND company_id = ${ph(tx, values.length)}`,
        values as never[],
      );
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
      });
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
  if (String(lineRow.statement_status) === "locked") throw new AccountingError("E_SUBLEDGER_IMMUTABLE", "bank statement is locked");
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
  const now = new Date().toISOString();
  let strict = false;
  await driver.withTransaction(async (txExec) => {
    await txExec.execute(
      `UPDATE splits SET reconcile_state = ${ph(txExec, 1)}, reconcile_date = ${ph(txExec, 2)} WHERE id = ${ph(txExec, 3)} AND company_id = ${ph(txExec, 4)}`,
      ["y", String(lineRow.post_date ?? now.slice(0, 10)), split.id, scope.companyId],
    );
    await txExec.execute(
      `UPDATE bank_statement_lines SET reconcile_state = ${ph(txExec, 1)}, matched_tx_id = ${ph(txExec, 2)}, matched_split_id = ${ph(txExec, 3)} WHERE id = ${ph(txExec, 4)} AND company_id = ${ph(txExec, 5)}`,
      ["matched", tx.id, split.id, input.lineId, scope.companyId],
    );
    const ev = await appendWormEventSafe(store, txExec, {
      companyId: scope.companyId,
      bookId: scope.bookId,
      eventType: "subledger.bank_line.matched",
      objId: input.lineId,
      payload: { lineId: input.lineId, matchedTxId: tx.id, matchedSplitId: split.id, amount: wireRational(lineAmount) },
      actor: input.actor ?? null,
      occurredAt: now,
    });
    if (ev?.strict) strict = true;
  });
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
    if (statement.status === "locked") throw new AccountingError("E_SUBLEDGER_IMMUTABLE", "bank statement is already locked");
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
      });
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
  // Compute account ledger balance from posted splits (exact rational).
  const splitRows = await driver.query(
    `SELECT s.value_num, s.value_denom FROM splits s JOIN transactions t ON t.id = s.tx_id
     WHERE t.company_id = ${ph(driver, 1)} AND t.book_id = ${ph(driver, 2)} AND t.status = ${ph(driver, 3)} AND s.account_id = ${ph(driver, 4)}`,
    [scope.companyId, scope.bookId, "posted", accountId],
  );
  let ledgerBalance = rationalZero();
  for (const row of splitRows) {
    ledgerBalance = rationalAdd(ledgerBalance, rowRational(row.value_num, row.value_denom, "ledger split"), "ledger balance");
  }
  let statementEnding = rationalZero();
  let unmatchedCount = 0;
  if (statementId) {
    const statement = await getBankStatement(driver, { ...scope, id: statementId });
    statementEnding = statement.endingBalance;
    unmatchedCount = statement.lines.filter((line) => line.reconcileState === "unmatched").length;
  } else {
    statementEnding = ledgerBalance;
  }
  const difference = rationalSub(ledgerBalance, statementEnding, "reconciliation difference");
  const now = new Date().toISOString();
  let strict = false;
  await driver.withTransaction(async (tx) => {
    const updated = await tx.execute(
      `UPDATE reconciliation_sessions SET status = ${ph(tx, 1)}, closed_by = ${ph(tx, 2)}, closed_at = ${ph(tx, 3)}, difference_num = ${ph(tx, 4)}, difference_denom = ${ph(tx, 5)}, version = version + 1 WHERE id = ${ph(tx, 6)} AND company_id = ${ph(tx, 7)} AND book_id = ${ph(tx, 8)} AND status = ${ph(tx, 9)}`,
      ["locked", closedBy, now, difference.num, difference.denom, String(session.id), scope.companyId, scope.bookId, "open"],
    );
    if (updated.affectedRows === 0) throw new AccountingError("E_CONFLICT", "reconciliation session changed concurrently");
    if (statementId) {
      await tx.execute(
        `UPDATE bank_statements SET status = ${ph(tx, 1)}, version = version + 1 WHERE id = ${ph(tx, 2)} AND company_id = ${ph(tx, 3)} AND book_id = ${ph(tx, 4)}`,
        ["locked", statementId, scope.companyId, scope.bookId],
      );
    }
    // Note: completion with a non-zero difference or unmatched lines still
    // records the lock attempt for audit, then fails closed below.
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
    });
    if (ev?.strict) strict = true;
  });
  await flushIfStrict(store, strict, scope.companyId, scope.bookId);
  if (difference.num !== 0n || (statementId !== null && unmatchedCount > 0)) {
    throw new AccountingError("E_RECONCILIATION_MISMATCH", "reconciliation cannot close: differences or unmatched lines remain", {
      difference: wireRational(difference),
      unmatched: unmatchedCount,
      sessionId: String(session.id),
    });
  }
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
  driver: StoreDriver,
  store: AccountingStore,
  scope: ReportScope,
  baseCommodityId: string,
): Promise<{ gainId: string; lossId: string }> {
  const rows = await driver.query(
    `SELECT * FROM accounts WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND archived = ${ph(driver, 3)} ORDER BY COALESCE(code, ''), id`,
    [scope.companyId, scope.bookId, boolParam(driver, false)],
  );
  let gain = rows.find((row) => String(row.code ?? "") === "4900" || (String(row.account_type) === "INCOME" && /fx|foreign exchange|exchange gain/i.test(String(row.name))));
  let loss = rows.find((row) => String(row.code ?? "") === "5900" || (String(row.account_type) === "EXPENSE" && /fx|foreign exchange|exchange loss/i.test(String(row.name))));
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
  const { gainId, lossId } = await resolveFxGainLossAccounts(driver, store, scope, baseId);
  const entries: Array<Record<string, unknown>> = [];
  const transactions: Array<{ currency: string; transactionId: string; replayed: boolean }> = [];
  for (const foreign of commodities) {
    const foreignId = String(foreign.id);
    if (foreignId === baseId) continue;
    const foreignMnemonic = String(foreign.mnemonic).toUpperCase();
    const accounts = await driver.query(
      `SELECT * FROM accounts WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND archived = ${ph(driver, 3)} AND commodity_id = ${ph(driver, 4)} AND account_type IN ('ASSET','BANK','CASH','RECEIVABLE','LIABILITY','PAYABLE','CREDIT') ORDER BY COALESCE(code, ''), id`,
      [scope.companyId, scope.bookId, boolParam(driver, false), foreignId],
    );
    const deltas: Array<{ accountId: string; code: string | null; delta: RationalAmount; previous: RationalAmount; current: RationalAmount }> = [];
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
    for (const account of accounts) {
      const rows = await driver.query(
        `SELECT s.value_num, s.value_denom FROM splits s JOIN transactions t ON t.id = s.tx_id WHERE t.company_id = ${ph(driver, 1)} AND t.book_id = ${ph(driver, 2)} AND t.status = ${ph(driver, 3)} AND t.currency_id = ${ph(driver, 4)} AND s.account_id = ${ph(driver, 5)} AND t.post_date <= ${ph(driver, 6)}`,
        [scope.companyId, scope.bookId, "posted", foreignId, String(account.id), asOf],
      );
      let balance = rationalZero();
      for (const row of rows) balance = rationalAdd(balance, rowRational(row.value_num, row.value_denom, "fx balance"), "fx account balance");
      if (balance.num === 0n && rows.length === 0) continue;
      const current = rationalMul(balance, rateInfo.rate, "fx revalued carrying");
      const slotKey = `fx.reval.${baseCurrency}.${foreignMnemonic}`;
      const existingSlot = await driver.query(
        `SELECT * FROM metadata_slots WHERE obj_type = ${ph(driver, 1)} AND obj_id = ${ph(driver, 2)} AND slot_key = ${ph(driver, 3)}`,
        ["account", String(account.id), slotKey],
      );
      const previous = existingSlot[0]
        ? rowRational(existingSlot[0].num_val ?? 0, existingSlot[0].denom_val ?? 1, "prior fx reval")
        : rationalZero();
      const delta = rationalSub(current, previous, "fx reval delta");
      if (delta.num !== 0n) {
        deltas.push({ accountId: String(account.id), code: account.code == null ? null : String(account.code), delta, previous, current });
      }
    }
    if (deltas.length === 0) continue;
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
      splits.push(splitZeroQuantity(net.num > 0n ? gainId : lossId, negate(net), `Unrealized FX ${net.num > 0n ? "gain" : "loss"} ${foreignMnemonic}/${baseCurrency}`));
    }
    const transaction = await store.createTransaction({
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
    });
    let strict = false;
    await driver.withTransaction(async (tx) => {
      for (const item of deltas) {
        const slotKey = `fx.reval.${baseCurrency}.${foreignMnemonic}`;
        const existing = await tx.query(
          `SELECT id FROM metadata_slots WHERE obj_type = ${ph(tx, 1)} AND obj_id = ${ph(tx, 2)} AND slot_key = ${ph(tx, 3)}`,
          ["account", item.accountId, slotKey],
        );
        if (existing[0]) {
          await tx.execute(
            `UPDATE metadata_slots SET company_id = ${ph(tx, 1)}, slot_type = ${ph(tx, 2)}, num_val = ${ph(tx, 3)}, denom_val = ${ph(tx, 4)} WHERE id = ${ph(tx, 5)}`,
            [scope.companyId, "numeric", item.current.num, item.current.denom, String(existing[0].id)],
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
      });
      if (ev?.strict) strict = true;
    });
    await flushIfStrict(store, strict, scope.companyId, scope.bookId);
    transactions.push({ currency: foreignMnemonic, transactionId: transaction.id, replayed: (transaction as unknown as { replayed?: boolean }).replayed === true });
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
  const invoice = await getInvoice(driver, { ...scope, id: input.invoiceId });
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
  const control = await resolveControlAccount(driver, scope, invoice.docType);
  const { gainId, lossId } = await resolveFxGainLossAccounts(driver, store, scope, String(baseCommodity.id));
  const isAr = invoice.docType === "invoice" || invoice.docType === "credit_note";
  // Positive gain on AR asset: debit AR control, credit gain; negative: credit AR, debit loss.
  // For AP bill, positive gain (liability grew in base) debits loss and credits AP? We use
  // symmetric carrying adjustment on the control account.
  const controlSigned = isAr ? gainLoss : negate(gainLoss);
  const splits: ReturnType<typeof splitFor>[] = [
    splitZeroQuantity(String(control.id), controlSigned, `Realized FX on ${invoice.number}`),
  ];
  const offset = negate(controlSigned);
  const offsetAccount = offset.num > 0n ? lossId : gainId;
  splits.push(splitZeroQuantity(offsetAccount, offset, `Realized FX ${offset.num > 0n ? "loss" : "gain"} on ${invoice.number}`));
  const transaction = await store.createTransaction({
    companyId: scope.companyId,
    bookId: scope.bookId,
    currencyId: String(baseCommodity.id),
    postDate: settlementDate,
    description: `Realized FX ${gainLoss.num > 0n ? "gain" : "loss"} on ${invoice.docType} ${invoice.number}`,
    num: `FX-REALIZED-${invoice.number}`,
    status: "posted",
    idempotencyKey: `fx-realized:${invoice.id}:${settlementDate}`,
    createdBy: input.createdBy ?? "fx-realized",
    approvedBy: input.createdBy ?? "fx-realized",
    postedBy: input.createdBy ?? "fx-realized",
    ...(input.actorRole ? { actorRole: input.actorRole } : {}),
    ...(input.actorRoles ? { actorRoles: input.actorRoles } : {}),
    splits,
  });
  return {
    invoiceId: invoice.id,
    baseCurrency,
    gainLoss,
    transaction,
    replayed: false,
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
    `SELECT s.account_id, t.currency_id, s.value_num, s.value_denom, a.code, a.name, a.account_type, a.normal_balance
     FROM splits s JOIN transactions t ON t.id = s.tx_id JOIN accounts a ON a.id = s.account_id
     WHERE t.company_id = ${ph(driver, 1)} AND t.book_id = ${ph(driver, 2)} AND t.status = ${ph(driver, 3)} AND t.post_date <= ${ph(driver, 4)}`,
    [scope.companyId, scope.bookId, "posted", asOf],
  );
  const byAccount = new Map<string, { accountId: string; code: string | null; name: string; accountType: string; components: Map<string, RationalAmount> }>();
  for (const row of rows) {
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
  };
}

// ------------------------------------------------------------------- budgets
export interface BudgetAmountRecord {
  id: string;
  accountId: string;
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
    `SELECT * FROM budget_amounts WHERE budget_id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} ORDER BY period, account_id, id`,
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
    `SELECT id FROM accounts WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} AND book_id = ${ph(driver, 3)}`,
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
  return { id, accountId: input.accountId, period, amount, costCenterId: input.costCenterId ?? null, jobId: input.jobId ?? null };
}

function periodRange(period: string): { fromDate: string; toDate: string } {
  if (/^\d{4}$/.test(period)) return { fromDate: `${period}-01-01`, toDate: `${period}-12-31` };
  const year = Number(period.slice(0, 4));
  const month = Number(period.slice(5, 7));
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return { fromDate: `${period}-01`, toDate: `${period}-${String(lastDay).padStart(2, "0")}` };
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
    currencyIds.add(currencyId);
    const range = fromDate || toDate
      ? { fromDate: fromDate ?? periodRange(entry.period).fromDate, toDate: toDate ?? periodRange(entry.period).toDate }
      : periodRange(entry.period);
    const params: StoreValue[] = [scope.companyId, scope.bookId, "posted", entry.accountId, range.fromDate, range.toDate];
    let sql = `SELECT s.value_num, s.value_denom, t.id AS tx_id FROM splits s JOIN transactions t ON t.id = s.tx_id
      WHERE t.company_id = ${ph(driver, 1)} AND t.book_id = ${ph(driver, 2)} AND t.status = ${ph(driver, 3)}
        AND s.account_id = ${ph(driver, 4)} AND t.post_date >= ${ph(driver, 5)} AND t.post_date <= ${ph(driver, 6)}`;
    if (entry.costCenterId) {
      params.push(entry.costCenterId);
      const cc1 = ph(driver, params.length);
      params.push(entry.costCenterId);
      const cc2 = ph(driver, params.length);
      sql += ` AND EXISTS (SELECT 1 FROM metadata_slots m WHERE m.obj_type = 'transaction' AND m.obj_id = t.id AND m.slot_key = 'dim.cost_center' AND (m.guid_val = ${cc1} OR m.string_val = ${cc2}))`;
    }
    if (entry.jobId) {
      params.push(entry.jobId);
      const job1 = ph(driver, params.length);
      params.push(entry.jobId);
      const job2 = ph(driver, params.length);
      sql += ` AND EXISTS (SELECT 1 FROM metadata_slots m WHERE m.obj_type = 'transaction' AND m.obj_id = t.id AND m.slot_key = 'dim.job' AND (m.guid_val = ${job1} OR m.string_val = ${job2}))`;
    }
    const splitRows = await driver.query(sql, params as never[]);
    let actual = rationalZero();
    for (const split of splitRows) {
      const value = rowRational(split.value_num, split.value_denom, "budget actual split");
      // Present actuals in normal-balance positive orientation.
      const signed = String(account.normal_balance) === "CREDIT" ? negate(value) : value;
      actual = rationalAdd(actual, signed, "budget actual");
    }
    const variance = rationalSub(entry.amount, actual, "budget variance");
    rows.push({
      budgetId: budget.id,
      accountId: entry.accountId,
      code: account.code == null ? null : String(account.code),
      name: String(account.name),
      accountType: String(account.account_type),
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
  if (!Array.isArray(record.splits) || record.splits.length < 2 || record.splits.length > 500) {
    throw new AccountingError("E_CLI_ARGS", "template.splits must contain 2..500 lines");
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
    `SELECT s.id, s.next_date, s.status, r.id AS recurrence_id, r.frequency, r.interval_count, r.day_of_month, r.start_date, r.end_date, r.next_run_date, r.version AS recurrence_version
     FROM scheduled_transactions s JOIN recurrences r ON r.scheduled_tx_id = s.id
     WHERE s.company_id = ${ph(driver, 1)} AND s.book_id = ${ph(driver, 2)} AND s.status = ${ph(driver, 3)} AND r.next_run_date <= ${ph(driver, 4)}
     ORDER BY r.next_run_date, s.id`,
    [scope.companyId, scope.bookId, "active", asOf],
  );
  const runs: Array<{ scheduledId: string; runDate: string; txId: string; status: string; replayed: boolean }> = [];
  for (const schedule of schedules) {
    const scheduledId = String(schedule.id);
    const record = await getScheduledTransaction(driver, { ...scope, id: scheduledId });
    const template = parseTemplate(record.template);
    const frequency = record.recurrence.frequency;
    const interval = record.recurrence.intervalCount;
    const endDate = record.recurrence.endDate;
    let dueDate = record.recurrence.nextRunDate ?? record.nextDate;
    while (dueDate <= asOf) {
      if (endDate && dueDate > endDate) {
        await driver.execute(
          `UPDATE scheduled_transactions SET status = ${ph(driver, 1)}, updated_at = ${ph(driver, 2)}, version = version + 1 WHERE id = ${ph(driver, 3)} AND company_id = ${ph(driver, 4)} AND book_id = ${ph(driver, 5)}`,
          ["ended", new Date().toISOString(), scheduledId, scope.companyId, scope.bookId],
        );
        break;
      }
      const idempotencyKey = `schedule:${scheduledId}:${dueDate}`;
      const existingRun = await driver.query(
        `SELECT * FROM scheduled_runs WHERE scheduled_tx_id = ${ph(driver, 1)} AND run_date = ${ph(driver, 2)} AND company_id = ${ph(driver, 3)}`,
        [scheduledId, dueDate, scope.companyId],
      );
      let transaction: TransactionRecord;
      let replayed = false;
      if (existingRun[0]?.tx_id) {
        const existingTx = await store.getTransaction(String(existingRun[0].tx_id), { companyId: scope.companyId, bookId: scope.bookId });
        if (!existingTx) throw new AccountingError("E_TX_NOT_FOUND", "scheduled run references a missing transaction");
        transaction = existingTx;
        replayed = true;
      } else {
        transaction = await store.createTransaction({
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
        });
        replayed = transaction.idempotencyKey === idempotencyKey && existingRun.length > 0;
      }
      const nextDate = addScheduleDate(dueDate, frequency, interval, record.recurrence.dayOfMonth);
      let strict = false;
      await driver.withTransaction(async (tx) => {
        if (!existingRun[0]) {
          await insertRow(tx, "scheduled_runs", {
            id: newId(),
            company_id: scope.companyId,
            book_id: scope.bookId,
            scheduled_tx_id: scheduledId,
            run_date: dueDate,
            tx_id: transaction.id,
            status: "posted",
            idempotency_key: idempotencyKey,
            created_at: new Date().toISOString(),
          });
        }
        const nextStatus = endDate && nextDate > endDate ? "ended" : "active";
        await tx.execute(
          `UPDATE recurrences SET next_run_date = ${ph(tx, 1)}, version = version + 1 WHERE id = ${ph(tx, 2)}`,
          [nextDate, record.recurrence.id],
        );
        await tx.execute(
          `UPDATE scheduled_transactions SET next_date = ${ph(tx, 1)}, status = ${ph(tx, 2)}, updated_at = ${ph(tx, 3)}, version = version + 1 WHERE id = ${ph(tx, 4)} AND company_id = ${ph(tx, 5)} AND book_id = ${ph(tx, 6)}`,
          [nextDate, nextStatus, new Date().toISOString(), scheduledId, scope.companyId, scope.bookId],
        );
        const ev = await appendWormEventSafe(store, tx, {
          companyId: scope.companyId,
          bookId: scope.bookId,
          eventType: "subledger.schedule.executed",
          objId: scheduledId,
          payload: { scheduledId, runDate: dueDate, txId: transaction.id, idempotencyKey },
          occurredAt: new Date().toISOString(),
        });
        if (ev?.strict) strict = true;
      });
      await flushIfStrict(store, strict, scope.companyId, scope.bookId);
      runs.push({ scheduledId, runDate: dueDate, txId: transaction.id, status: "posted", replayed });
      dueDate = nextDate;
    }
  }
  return { asOf, runs };
}

export async function listScheduledRuns(
  driver: StoreDriver,
  input: { companyId?: string; bookId: string; scheduledId?: string },
): Promise<Array<Record<string, unknown>>> {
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
