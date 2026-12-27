// SPDX-License-Identifier: MIT
// Optional payroll store: mandatory transaction-bound ExecutionContext,
// optimistic conditional updates, strict SoD/demo override, orthogonal
// accounting/payment state machines, atomic GL/WORM posting & reversal,
// encrypted immutable NACHA artifacts and project/Solo-SE integration hooks.

import { createHash, randomUUID } from "node:crypto";
import type { StoreDriver, StoreTransaction } from "@shing.wong/sure-store";
import { AccountingError } from "./errors.js";
import {
  PAYROLL_NACHA_ARTIFACT_FIELD,
  PAYROLL_NACHA_ARTIFACT_SLOT,
  PII_FIELDS,
  assertPayrollTransactionScoped,
  bankAccountLast4,
  decryptPiiField,
  encryptPiiField,
  loadPiiKeyRingFromEnv,
  parsePiiEnvelope,
  rotateEmployeePiiKeys,
  validateAbaRoutingNumber,
  validateSsn,
  type PiiKeyRing,
} from "./pii.js";
import {
  calculatePayrollLine,
  calculateSelfEmployedTax,
  type FilingStatus,
  type PayrollDeductionInput,
  type PayrollLineInput,
  type SelfEmployedTaxResult,
  type YtdContext,
} from "./calc.js";
import {
  createTaxParamsSnapshot,
  getTaxTablesForYear,
  type TaxParamsSnapshot,
  type TaxYearTables,
} from "./tax-tables.js";
import {
  ZERO,
  add,
  compare,
  div,
  equal,
  mul,
  neg,
  parseNonNegativeRat,
  parseRat,
  roundHalfEvenCents,
  sub,
  toIntegerBigInt,
  wireRat,
  type Rat,
} from "./rational.js";
import {
  assertIsoDate,
  boolParam,
  engineOf,
  enumValue,
  insertRow,
  isUniqueViolation,
  newId,
  optionalBoolean,
  optionalText,
  ph,
  placeholders,
  readBool,
  requiredText,
  tableExists,
  toBigInt,
  type Executor,
} from "./sql.js";
import { buildNachaPpd } from "./nacha.js";

export interface PayrollExecutionContext {
  readonly tx: StoreTransaction;
  readonly companyId: string;
  readonly bookId: string;
  readonly actorId: string | null;
  readonly idempotencyKey?: string;
  readonly operationId: string;
  readonly now: Date;
}

export interface PayrollAccountingStorePort {
  createTransactionInTransaction(
    tx: StoreTransaction,
    input: any,
    options?: { wormSchema?: boolean },
  ): Promise<{ id: string; status: string }>;
  appendWormEventInTransaction?(tx: StoreTransaction, input: any): Promise<{
    id: string;
    seqNo: number;
    entryHash: string;
    strict: boolean;
  } | null>;
  hasWormSchema?: () => Promise<boolean>;
  flushStrictWorm?: (companyId: string, bookId: string) => Promise<void>;
}

export interface PayrollIntegrationPort {
  onPostPayrollRun?(ctx: PayrollExecutionContext, input: {
    readonly runId: string;
    readonly employeeIds: readonly string[];
    readonly run: PayrollRunRecord;
  }): Promise<void> | void;
  onReversePayrollRun?(ctx: PayrollExecutionContext, input: {
    readonly runId: string;
    readonly employeeIds: readonly string[];
    readonly run: PayrollRunRecord;
    readonly paymentStatus: string;
    readonly recoveryPending: boolean;
  }): Promise<void> | void;
}

export interface PayrollStoreOptions {
  readonly driver: StoreDriver;
  readonly accountingStore?: PayrollAccountingStorePort | null;
  readonly store?: PayrollAccountingStorePort | null;
  readonly integrationPort?: PayrollIntegrationPort | null;
  readonly keyRing?: PiiKeyRing;
  readonly wormSchema?: boolean;
}

export interface PayrollMutationOptions {
  readonly wormSchema?: boolean;
  readonly piiKeyRing?: PiiKeyRing;
  readonly actorRoles?: readonly string[];
  readonly demoSingleUserOverride?: boolean;
  readonly confirmPostExportReversal?: boolean;
  readonly expectedVersion?: number;
  readonly postDate?: string;
}

export interface PayrollScope {
  readonly companyId?: string;
  readonly bookId: string;
}

export interface PayrollLocationRecord {
  readonly id: string;
  readonly companyId: string;
  readonly bookId: string;
  readonly code: string;
  readonly name: string;
  readonly city: string;
  readonly state: string;
  readonly costCenterId: string | null;
  readonly active: boolean;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PayrollEmployeeRecord {
  readonly id: string;
  readonly companyId: string;
  readonly bookId: string;
  readonly empNo: string;
  readonly fullName: string;
  readonly email: string | null;
  readonly roleTitle: string;
  readonly locationId: string;
  readonly hireDate: string;
  readonly terminationDate: string | null;
  readonly status: "active" | "inactive" | "terminated";
  readonly payType: "salary" | "hourly" | "tipped";
  readonly flsaExempt: boolean;
  readonly rate: Rat;
  readonly filingStatus: FilingStatus;
  readonly w4Step2Higher: boolean;
  readonly w4Step3Dependents: Rat;
  readonly w4Step4aOtherIncome: Rat;
  readonly w4Step4bDeductions: Rat;
  readonly extraWithholding: Rat;
  readonly laFilingStatus: FilingStatus;
  readonly workState: string;
  readonly paymentMethod: "ach" | "check";
  readonly ssnLast4: string | null;
  readonly bankLast4: string | null;
  readonly bankAccountType: "checking" | "savings";
  readonly commissionPlanBps: number;
  readonly hasSsn: boolean;
  readonly hasBank: boolean;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PayrollDeductionPlanRecord {
  readonly id: string;
  readonly companyId: string;
  readonly bookId: string;
  readonly code: string;
  readonly name: string;
  readonly category: string;
  readonly priorityOrder: number;
  readonly exemptFit: boolean;
  readonly exemptFica: boolean;
  readonly exemptLa: boolean;
  readonly employerMatchBps: number;
  readonly employerMatchCapBps: number;
  readonly annualLimit: Rat | null;
  readonly liabilityAccountId: string;
  readonly expenseAccountId: string | null;
  readonly active: boolean;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PayrollEmployeeDeductionRecord {
  readonly id: string;
  readonly companyId: string;
  readonly employeeId: string;
  readonly planId: string;
  readonly mode: "percent" | "fixed";
  readonly value: Rat;
  readonly active: boolean;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PayrollScheduleRecord {
  readonly id: string;
  readonly companyId: string;
  readonly bookId: string;
  readonly name: string;
  readonly frequency: "weekly" | "biweekly" | "semimonthly" | "monthly";
  readonly periodsPerYear: number;
  readonly sutaState: string;
  readonly sutaRateBps: number;
  readonly sutaEffectiveDate: string;
  readonly wagesExpenseAccountId: string;
  readonly employerTaxExpenseAccountId: string;
  readonly benefitsExpenseAccountId: string;
  readonly taxLiabilityAccountId: string;
  readonly deductionsLiabilityAccountId: string;
  readonly payrollClearingAccountId: string;
  readonly cashAccountId: string;
  readonly active: boolean;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PayrollRunRecord {
  readonly id: string;
  readonly companyId: string;
  readonly bookId: string;
  readonly scheduleId: string;
  readonly runNumber: string;
  readonly taxYear: number;
  readonly taxRuleVersion: string;
  readonly taxParamsSnapshot: TaxParamsSnapshot | Record<string, unknown> | null;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly payDate: string;
  readonly accountingStatus:
    | "draft"
    | "calculated"
    | "approved"
    | "posted"
    | "reversed"
    | "cancelled";
  readonly paymentStatus:
    | "not_generated"
    | "generated"
    | "exported"
    | "submitted"
    | "settled"
    | "rejected"
    | "voided";
  readonly nachaSha256: string | null;
  readonly nachaExportedAt: string | null;
  readonly employeeCount: number;
  readonly gross: Rat;
  readonly tips: Rat;
  readonly eeTax: Rat;
  readonly erTax: Rat;
  readonly deductions: Rat;
  readonly erBenefits: Rat;
  readonly reimbursements: Rat;
  readonly net: Rat;
  readonly glTxId: string | null;
  readonly reversalGlTxId: string | null;
  readonly wormReceiptId: string | null;
  readonly createdBy: string | null;
  readonly approvedBy: string | null;
  readonly postedBy: string | null;
  readonly postedAt: string | null;
  readonly reversedBy: string | null;
  readonly reversedAt: string | null;
  readonly idempotencyKey: string | null;
  readonly memo: string | null;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lines?: readonly PayrollRunLineRecord[];
  readonly taxLines?: readonly PayrollRunTaxLineRecord[];
}

export interface PayrollRunLineRecord {
  readonly id: string;
  readonly companyId: string;
  readonly runId: string;
  readonly employeeId: string;
  readonly locationId: string;
  readonly regularHours: Rat;
  readonly otHours: Rat;
  readonly dtHours: Rat;
  readonly cashTips: Rat;
  readonly chargedTips: Rat;
  readonly bonus: Rat;
  readonly commission: Rat;
  readonly reimbursement: Rat;
  readonly tipMakeup: Rat;
  readonly ficaTipCredit: Rat;
  readonly gross: Rat;
  readonly pretaxDed: Rat;
  readonly posttaxDed: Rat;
  readonly erBenefit: Rat;
  readonly eeTax: Rat;
  readonly erTax: Rat;
  readonly net: Rat;
  readonly ytdGross: Rat;
  readonly deductions: readonly Record<string, unknown>[];
}

export interface PayrollRunTaxLineRecord {
  readonly id: string;
  readonly companyId: string;
  readonly runId: string;
  readonly runLineId: string;
  readonly employeeId: string;
  readonly taxCode: string;
  readonly payer: "employee" | "employer";
  readonly taxableWages: Rat;
  readonly priorYtdWages: Rat;
  readonly taxAmount: Rat;
}

export interface PayrollPostResult {
  readonly run: PayrollRunRecord;
  readonly glTransaction: { readonly id: string; readonly status: string };
  readonly wormReceiptId: string | null;
  readonly replayed: boolean;
}

export interface PayrollReverseResult {
  readonly run: PayrollRunRecord;
  readonly glTransaction: { readonly id: string; readonly status: string };
  readonly wormReceiptId: string | null;
  readonly replayed: boolean;
  readonly commissionsStatus: "released_approved" | "recovery_pending" | "unchanged";
}

export interface PayrollNachaResult {
  readonly run: PayrollRunRecord;
  readonly content: string;
  readonly sha256: string;
  readonly filename: string;
  readonly contentType: string;
  readonly entryCount: number;
  readonly totalCredits: Rat;
  readonly mode: "test-preview";
  readonly replayed: boolean;
}

export interface PayrollSelfEmployedSummary extends SelfEmployedTaxResult {
  readonly companyId: string;
  readonly bookId: string;
  readonly ownerDraws: Rat;
  readonly scheduleCNetProfit: Rat;
  readonly incomeTotal: Rat;
  readonly expenseTotal: Rat;
}

// ---------------------------------------------------------------- helpers

function assertContext(ctx: unknown): asserts ctx is PayrollExecutionContext {
  if (!ctx || typeof ctx !== "object") {
    throw new AccountingError("E_CLI_ARGS", "PayrollStore mutation requires an ExecutionContext");
  }
  const record = ctx as Record<string, unknown>;
  assertPayrollTransactionScoped(record.tx);
  if (typeof record.companyId !== "string" || !record.companyId) {
    throw new AccountingError("E_CLI_ARGS", "ExecutionContext.companyId is required");
  }
  if (typeof record.bookId !== "string" || !record.bookId) {
    throw new AccountingError("E_CLI_ARGS", "ExecutionContext.bookId is required");
  }
  if (!(record.now instanceof Date)) {
    throw new AccountingError("E_CLI_ARGS", "ExecutionContext.now must be a Date");
  }
}

function scopeFromInput(
  ctx: PayrollExecutionContext,
  input: { readonly companyId?: string; readonly bookId?: string },
): { companyId: string; bookId: string } {
  const companyId = input.companyId ?? ctx.companyId;
  const bookId = input.bookId ?? ctx.bookId;
  if (companyId !== ctx.companyId || bookId !== ctx.bookId) {
    throw new AccountingError("E_CLI_ARGS", "payroll input scope must match ExecutionContext scope");
  }
  return { companyId, bookId };
}

function payDateTaxYear(payDate: string): number {
  const year = Number(payDate.slice(0, 4));
  if (!Number.isInteger(year) || year < 2000 || year > 2100) {
    throw new AccountingError("E_CLI_ARGS", "taxYear must be a four-digit year");
  }
  return year;
}

function assertPayDateTaxYear(inputTaxYear: unknown, payDate: string): void {
  const derived = payDateTaxYear(payDate);
  if (inputTaxYear !== undefined && Number(inputTaxYear) !== derived) {
    throw new AccountingError("E_CLI_ARGS", "taxYear must match payDate calendar year", {
      taxYear: inputTaxYear,
      payDate,
      payDateYear: derived,
    });
  }
}

function resolveRunTaxYear(
  inputTaxYear: unknown,
  payDate: string,
): { readonly taxYear: number; readonly tables: TaxYearTables } {
  const taxYear = payDateTaxYear(payDate);
  assertPayDateTaxYear(inputTaxYear, payDate);
  return { taxYear, tables: getTaxTablesForYear(taxYear) };
}

function resolveRunTaxRuleVersion(requested: unknown, tables: TaxYearTables): string {
  if (requested === undefined || requested === null) return tables.taxRuleVersion;
  const value = optionalText(requested, "taxRuleVersion", 120);
  if (value === undefined) return tables.taxRuleVersion;
  if (value !== tables.taxRuleVersion) {
    throw new AccountingError("E_CLI_ARGS", "taxRuleVersion must match tax year", {
      taxRuleVersion: value,
      taxYear: tables.taxYear,
      expected: tables.taxRuleVersion,
    });
  }
  return value;
}

function assertRunTaxYearIntegrity(run: PayrollRunRecord): TaxYearTables {
  const derived = payDateTaxYear(run.payDate);
  if (!Number.isInteger(run.taxYear) || run.taxYear !== derived) {
    throw new AccountingError("E_CLI_ARGS", "taxYear must match payDate calendar year", {
      runId: run.id,
      taxYear: run.taxYear,
      payDate: run.payDate,
      payDateYear: derived,
    });
  }
  const tables = getTaxTablesForYear(run.taxYear);
  if (run.taxRuleVersion !== tables.taxRuleVersion) {
    throw new AccountingError("E_CLI_ARGS", "taxRuleVersion must match tax year", {
      runId: run.id,
      taxYear: run.taxYear,
      taxRuleVersion: run.taxRuleVersion,
      expected: tables.taxRuleVersion,
    });
  }
  return tables;
}

function readScope(input: PayrollScope): { companyId: string; bookId: string } {
  if (!input || typeof input !== "object") throw new AccountingError("E_CLI_ARGS", "scope is required");
  const bookId = typeof input.bookId === "string" ? input.bookId.trim() : "";
  if (!bookId) throw new AccountingError("E_CLI_ARGS", "bookId is required");
  const companyId =
    typeof input.companyId === "string" && input.companyId.trim() ? input.companyId.trim() : "default";
  return { companyId, bookId };
}

function idempotencyBase(ctx: PayrollExecutionContext): string {
  const base = (ctx.idempotencyKey && ctx.idempotencyKey.trim()) || ctx.operationId;
  if (!base) throw new AccountingError("E_CLI_ARGS", "payroll execution context has no idempotency base");
  return base;
}

function stepKey(ctx: PayrollExecutionContext, step: string): string {
  return `${idempotencyBase(ctx)}:${step}`;
}

function deterministicStepKey(ctx: PayrollExecutionContext, fallback: string, step: string): string {
  const base = ctx.idempotencyKey && ctx.idempotencyKey.trim();
  return base ? `${base}:${step}` : `${fallback}:${step}`;
}

function isTransientConflict(error: unknown): boolean {
  if (error instanceof AccountingError) return false;
  if (!error || typeof error !== "object") return false;
  const record = error as { code?: unknown; errcode?: unknown; message?: unknown };
  const code = record.code === undefined ? "" : String(record.code);
  if (code.startsWith("E_")) return false;
  if (code === "40001" || code === "40P01" || code.includes("SQLITE_BUSY") || code.includes("SQLITE_LOCKED")) {
    return true;
  }
  const numeric = Number(record.errcode);
  if (numeric === 5 || numeric === 6) return true;
  return /SQLITE_BUSY|SQLITE_LOCKED|database (?:table )?is locked|serialization failure|deadlock detected/i.test(
    typeof record.message === "string" ? record.message : "",
  );
}

export async function runPayrollTransaction<T>(
  driver: StoreDriver,
  input: {
    readonly companyId: string;
    readonly bookId: string;
    readonly actorId?: string | null;
    readonly idempotencyKey?: string | null;
    readonly operationId?: string | null;
    readonly now?: Date;
  },
  fn: (ctx: PayrollExecutionContext) => Promise<T>,
): Promise<T> {
  const operationId = input.operationId?.trim() || randomUUID();
  const idempotencyKey = input.idempotencyKey?.trim() || undefined;
  let attempt = 0;
  while (true) {
    attempt += 1;
    try {
      return await driver.withTransaction(async (tx) => {
        assertPayrollTransactionScoped(tx);
        const ctx: PayrollExecutionContext = {
          tx,
          companyId: input.companyId,
          bookId: input.bookId,
          actorId: input.actorId ?? null,
          ...(idempotencyKey ? { idempotencyKey } : {}),
          operationId,
          now: input.now instanceof Date ? input.now : new Date(),
        };
        return fn(ctx);
      });
    } catch (error) {
      if (attempt >= 3 || !isTransientConflict(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10 * attempt));
    }
  }
}

function rowString(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

function rowNullable(value: unknown): string | null {
  return value === null || value === undefined || value === "" ? null : String(value);
}

function rowNumber(value: unknown): number {
  return Number(value ?? 0);
}

function rowBool(value: unknown): boolean {
  return readBool(value);
}

function rowRat(row: Record<string, unknown>, prefix: string): Rat {
  return parseRat(
    {
      num: toBigInt(row[`${prefix}_num`] ?? 0, `${prefix}_num`),
      denom: toBigInt(row[`${prefix}_denom`] ?? 1, `${prefix}_denom`),
    },
    prefix,
  );
}

function ratColumns(prefix: string, value: Rat): Record<string, bigint> {
  const normalized = parseRat(value, prefix);
  return {
    [`${prefix}_num`]: normalized.num,
    [`${prefix}_denom`]: normalized.denom,
  };
}

function wireJsonSafe(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(wireJsonSafe);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.num === "bigint" && typeof record.denom === "bigint") {
      return wireRat({ num: record.num, denom: record.denom });
    }
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(record)) {
      if (child !== undefined) out[key] = wireJsonSafe(child);
    }
    return out;
  }
  return value;
}

function serializeDeductions(
  deductions: readonly {
    readonly sequence: number;
    readonly tier: number;
    readonly code: string;
    readonly name?: string;
    readonly category: string;
    readonly mode: string;
    readonly amount: Rat;
    readonly exemptFit: boolean;
    readonly exemptFica: boolean;
    readonly exemptLa: boolean;
    readonly employerMatch: Rat;
    readonly annualLimit?: Rat;
  }[],
): Array<Record<string, unknown>> {
  return deductions.map((entry) => ({
    sequence: entry.sequence,
    tier: entry.tier,
    code: entry.code,
    ...(entry.name !== undefined ? { name: entry.name } : {}),
    category: entry.category,
    mode: entry.mode,
    amount: wireRat(entry.amount),
    exemptFit: entry.exemptFit,
    exemptFica: entry.exemptFica,
    exemptLa: entry.exemptLa,
    employerMatch: wireRat(entry.employerMatch),
    ...(entry.annualLimit !== undefined ? { annualLimit: wireRat(entry.annualLimit) } : {}),
  }));
}

function parseStoredDeductions(value: unknown): Array<Record<string, unknown>> {
  if (value === null || value === undefined || value === "") return [];
  try {
    const parsed = typeof value === "string" ? JSON.parse(value) : value;
    return Array.isArray(parsed) ? (parsed as Array<Record<string, unknown>>) : [];
  } catch {
    return [];
  }
}

function deductions401kTotalFromStored(rows: readonly Record<string, unknown>[]): Rat {
  let total = ZERO;
  for (const row of rows) {
    if (String(row.category ?? "") !== "401k_trad") continue;
    const amount = row.amount as { num?: unknown; denom?: unknown } | undefined;
    if (amount && amount.num !== undefined && amount.denom !== undefined) {
      total = add(total, parseRat({ num: amount.num, denom: amount.denom }, "401k amount"), "401k ytd");
    }
  }
  return total;
}

async function defaultCurrencyId(executor: Executor, companyId: string): Promise<string> {
  let baseCode: string | null = null;
  if (await tableExists(executor, engineOf(executor), "companies", "companies")) {
    const rows = await executor.query(
      `SELECT base_currency_code FROM companies WHERE id = ${ph(executor, 1)} LIMIT 1`,
      [companyId],
    );
    if (rows[0]?.base_currency_code) baseCode = String(rows[0].base_currency_code).toUpperCase();
  }
  if (baseCode) {
    const rows = await executor.query(
      `SELECT id FROM commodities WHERE company_id = ${ph(executor, 1)} AND namespace = ${ph(executor, 2)} AND upper(mnemonic) = ${ph(executor, 3)} ORDER BY id LIMIT 1`,
      [companyId, "CURRENCY", baseCode],
    );
    if (rows[0]?.id) return String(rows[0].id);
  }
  const rows = await executor.query(
    `SELECT id FROM commodities WHERE company_id = ${ph(executor, 1)} AND namespace = ${ph(executor, 2)} ORDER BY id LIMIT 1`,
    [companyId, "CURRENCY"],
  );
  if (!rows[0]?.id) {
    throw new AccountingError("E_COMPANY_NOT_FOUND", `no currency commodity exists for company "${companyId}"`);
  }
  return String(rows[0].id);
}

async function requireAccount(
  executor: Executor,
  scope: { companyId: string; bookId: string },
  accountId: string,
  label: string,
  allowedTypes?: readonly string[],
): Promise<Record<string, unknown>> {
  const id = requiredText(accountId, label, 128);
  const rows = await executor.query(
    `SELECT * FROM accounts WHERE id = ${ph(executor, 1)} AND company_id = ${ph(executor, 2)} AND book_id = ${ph(executor, 3)} LIMIT 1`,
    [id, scope.companyId, scope.bookId],
  );
  if (!rows[0]) throw new AccountingError("E_ACCOUNT_NOT_FOUND", `${label} "${id}" not found`);
  if (readBool(rows[0].archived)) {
    throw new AccountingError("E_ACCOUNT_ARCHIVED", `${label} "${id}" is archived`);
  }
  if (allowedTypes && allowedTypes.length > 0) {
    const type = String(rows[0].account_type ?? "");
    if (!allowedTypes.includes(type)) {
      throw new AccountingError(
        "E_CLI_ARGS",
        `${label} must be one of: ${allowedTypes.join(", ")}`,
      );
    }
  }
  return rows[0] as Record<string, unknown>;
}

async function requireBook(
  executor: Executor,
  scope: { companyId: string; bookId: string },
): Promise<void> {
  const rows = await executor.query(
    `SELECT id FROM books WHERE id = ${ph(executor, 1)} AND company_id = ${ph(executor, 2)} LIMIT 1`,
    [scope.bookId, scope.companyId],
  );
  if (!rows[0]) {
    throw new AccountingError("E_PAYROLL_NOT_FOUND", `book "${scope.bookId}" not found in company "${scope.companyId}"`);
  }
}

function parseFiling(value: unknown, label: string): FilingStatus {
  return enumValue(value, ["single", "married_joint", "head_of_household", "none"] as const, label);
}

function parseStatusEmployee(value: unknown, label: string): "active" | "inactive" | "terminated" {
  return enumValue(value, ["active", "inactive", "terminated"] as const, label);
}

function parsePayTypeValue(value: unknown): "salary" | "hourly" | "tipped" {
  return enumValue(value, ["salary", "hourly", "tipped"] as const, "payType");
}

function parsePaymentMethod(value: unknown): "ach" | "check" {
  return enumValue(value, ["ach", "check"] as const, "paymentMethod");
}

function parseBankAccountType(value: unknown): "checking" | "savings" {
  return enumValue(value, ["checking", "savings"] as const, "bankAccountType");
}

function parseFrequency(value: unknown): "weekly" | "biweekly" | "semimonthly" | "monthly" {
  return enumValue(value, ["weekly", "biweekly", "semimonthly", "monthly"] as const, "frequency");
}

function parseDeductionCategoryValue(value: unknown): string {
  return enumValue(
    value,
    ["401k_trad", "401k_roth", "sec125_health", "hsa", "garnishment", "other"] as const,
    "category",
  );
}

function parseDeductionModeValue(value: unknown): "percent" | "fixed" {
  return enumValue(value, ["percent", "fixed"] as const, "mode");
}

function percentToBps(value: unknown, label: string, allowedFraction = false): number {
  const rat = parseNonNegativeRat(value, label);
  const scaled = mul(rat, parseRat(allowedFraction ? "100" : "100"), label);
  const integer = toIntegerBigInt(scaled, label);
  if (integer < 0n || integer > 10000n) {
    throw new AccountingError("E_CLI_ARGS", `${label} must be between 0 and 100`);
  }
  return Number(integer);
}

function periodCountFor(frequency: "weekly" | "biweekly" | "semimonthly" | "monthly"): number {
  switch (frequency) {
    case "weekly":
      return 52;
    case "biweekly":
      return 26;
    case "semimonthly":
      return 24;
    case "monthly":
      return 12;
  }
}

function pickFirst(record: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) {
    if (record[key] !== undefined) return record[key];
  }
  return undefined;
}

function mapLocation(row: Record<string, unknown>): PayrollLocationRecord {
  return {
    id: rowString(row.id),
    companyId: rowString(row.company_id),
    bookId: rowString(row.book_id),
    code: rowString(row.code),
    name: rowString(row.name),
    city: rowString(row.city),
    state: rowString(row.state),
    costCenterId: rowNullable(row.cost_center_id),
    active: rowBool(row.active),
    version: rowNumber(row.version),
    createdAt: rowString(row.created_at),
    updatedAt: rowString(row.updated_at),
  };
}

function mapEmployee(row: Record<string, unknown>): PayrollEmployeeRecord {
  return {
    id: rowString(row.id),
    companyId: rowString(row.company_id),
    bookId: rowString(row.book_id),
    empNo: rowString(row.emp_no),
    fullName: rowString(row.full_name),
    email: rowNullable(row.email),
    roleTitle: rowString(row.role_title),
    locationId: rowString(row.location_id),
    hireDate: rowString(row.hire_date),
    terminationDate: rowNullable(row.termination_date),
    status: rowString(row.status) as PayrollEmployeeRecord["status"],
    payType: rowString(row.pay_type) as PayrollEmployeeRecord["payType"],
    flsaExempt: rowBool(row.flsa_exempt),
    rate: rowRat(row, "rate"),
    filingStatus: rowString(row.filing_status) as FilingStatus,
    w4Step2Higher: rowBool(row.w4_step2_higher),
    w4Step3Dependents: rowRat(row, "w4_step3_dependents"),
    w4Step4aOtherIncome: rowRat(row, "w4_step4a_other_income"),
    w4Step4bDeductions: rowRat(row, "w4_step4b_deductions"),
    extraWithholding: rowRat(row, "extra_withholding"),
    laFilingStatus: rowString(row.la_filing_status) as FilingStatus,
    workState: rowString(row.work_state),
    paymentMethod: rowString(row.payment_method) as "ach" | "check",
    ssnLast4: rowNullable(row.ssn_last4),
    bankLast4: rowNullable(row.bank_last4),
    bankAccountType: rowString(row.bank_account_type) as "checking" | "savings",
    commissionPlanBps: rowNumber(row.commission_plan_bps),
    hasSsn: Boolean(row.ssn_enc),
    hasBank: Boolean(row.bank_routing_enc && row.bank_account_enc),
    version: rowNumber(row.version),
    createdAt: rowString(row.created_at),
    updatedAt: rowString(row.updated_at),
  };
}

function mapDeductionPlan(row: Record<string, unknown>): PayrollDeductionPlanRecord {
  const annualLimit =
    row.annual_limit_num === null || row.annual_limit_num === undefined
      ? null
      : parseRat(
          {
            num: toBigInt(row.annual_limit_num ?? 0),
            denom: toBigInt(row.annual_limit_denom ?? 1),
          },
          "annualLimit",
        );
  return {
    id: rowString(row.id),
    companyId: rowString(row.company_id),
    bookId: rowString(row.book_id),
    code: rowString(row.code),
    name: rowString(row.name),
    category: rowString(row.category),
    priorityOrder: rowNumber(row.priority_order),
    exemptFit: rowBool(row.exempt_fit),
    exemptFica: rowBool(row.exempt_fica),
    exemptLa: rowBool(row.exempt_la),
    employerMatchBps: rowNumber(row.employer_match_bps),
    employerMatchCapBps: rowNumber(row.employer_match_cap_bps),
    annualLimit,
    liabilityAccountId: rowString(row.liability_account_id),
    expenseAccountId: rowNullable(row.expense_account_id),
    active: rowBool(row.active),
    version: rowNumber(row.version),
    createdAt: rowString(row.created_at),
    updatedAt: rowString(row.updated_at),
  };
}

function mapEmployeeDeduction(row: Record<string, unknown>): PayrollEmployeeDeductionRecord {
  return {
    id: rowString(row.id),
    companyId: rowString(row.company_id),
    employeeId: rowString(row.employee_id),
    planId: rowString(row.plan_id),
    mode: rowString(row.mode) as "percent" | "fixed",
    value: rowRat(row, "value"),
    active: rowBool(row.active),
    version: rowNumber(row.version),
    createdAt: rowString(row.created_at),
    updatedAt: rowString(row.updated_at),
  };
}

function mapSchedule(row: Record<string, unknown>): PayrollScheduleRecord {
  return {
    id: rowString(row.id),
    companyId: rowString(row.company_id),
    bookId: rowString(row.book_id),
    name: rowString(row.name),
    frequency: rowString(row.frequency) as PayrollScheduleRecord["frequency"],
    periodsPerYear: rowNumber(row.periods_per_year),
    sutaState: rowString(row.suta_state),
    sutaRateBps: rowNumber(row.suta_rate_bps),
    sutaEffectiveDate: rowString(row.suta_effective_date),
    wagesExpenseAccountId: rowString(row.wages_expense_account_id),
    employerTaxExpenseAccountId: rowString(row.employer_tax_expense_account_id),
    benefitsExpenseAccountId: rowString(row.benefits_expense_account_id),
    taxLiabilityAccountId: rowString(row.tax_liability_account_id),
    deductionsLiabilityAccountId: rowString(row.deductions_liability_account_id),
    payrollClearingAccountId: rowString(row.payroll_clearing_account_id),
    cashAccountId: rowString(row.cash_account_id),
    active: rowBool(row.active),
    version: rowNumber(row.version),
    createdAt: rowString(row.created_at),
    updatedAt: rowString(row.updated_at),
  };
}

function mapRun(
  row: Record<string, unknown>,
  lines?: readonly PayrollRunLineRecord[],
  taxLines?: readonly PayrollRunTaxLineRecord[],
): PayrollRunRecord {
  let snapshot: TaxParamsSnapshot | Record<string, unknown> | null = null;
  if (row.tax_params_snapshot_json !== null && row.tax_params_snapshot_json !== undefined) {
    try {
      const parsed =
        typeof row.tax_params_snapshot_json === "string"
          ? JSON.parse(row.tax_params_snapshot_json)
          : row.tax_params_snapshot_json;
      if (parsed && typeof parsed === "object") snapshot = parsed as Record<string, unknown>;
    } catch {
      snapshot = null;
    }
  }
  return {
    id: rowString(row.id),
    companyId: rowString(row.company_id),
    bookId: rowString(row.book_id),
    scheduleId: rowString(row.schedule_id),
    runNumber: rowString(row.run_number),
    taxYear: rowNumber(row.tax_year),
    taxRuleVersion: rowString(row.tax_rule_version),
    taxParamsSnapshot: snapshot,
    periodStart: rowString(row.period_start),
    periodEnd: rowString(row.period_end),
    payDate: rowString(row.pay_date),
    accountingStatus: rowString(row.accounting_status) as PayrollRunRecord["accountingStatus"],
    paymentStatus: rowString(row.payment_status) as PayrollRunRecord["paymentStatus"],
    nachaSha256: rowNullable(row.nacha_sha256),
    nachaExportedAt: rowNullable(row.nacha_exported_at),
    employeeCount: rowNumber(row.employee_count),
    gross: rowRat(row, "gross"),
    tips: rowRat(row, "tips"),
    eeTax: rowRat(row, "ee_tax"),
    erTax: rowRat(row, "er_tax"),
    deductions: rowRat(row, "deductions"),
    erBenefits: rowRat(row, "er_benefits"),
    reimbursements: rowRat(row, "reimbursements"),
    net: rowRat(row, "net"),
    glTxId: rowNullable(row.gl_tx_id),
    reversalGlTxId: rowNullable(row.reversal_gl_tx_id),
    wormReceiptId: rowNullable(row.worm_receipt_id),
    createdBy: rowNullable(row.created_by),
    approvedBy: rowNullable(row.approved_by),
    postedBy: rowNullable(row.posted_by),
    postedAt: rowNullable(row.posted_at),
    reversedBy: rowNullable(row.reversed_by),
    reversedAt: rowNullable(row.reversed_at),
    idempotencyKey: rowNullable(row.idempotency_key),
    memo: rowNullable(row.memo),
    version: rowNumber(row.version),
    createdAt: rowString(row.created_at),
    updatedAt: rowString(row.updated_at),
    ...(lines ? { lines } : {}),
    ...(taxLines ? { taxLines } : {}),
  };
}

function mapRunLine(row: Record<string, unknown>): PayrollRunLineRecord {
  return {
    id: rowString(row.id),
    companyId: rowString(row.company_id),
    runId: rowString(row.run_id),
    employeeId: rowString(row.employee_id),
    locationId: rowString(row.location_id),
    regularHours: rowRat(row, "regular_hours"),
    otHours: rowRat(row, "ot_hours"),
    dtHours: rowRat(row, "dt_hours"),
    cashTips: rowRat(row, "cash_tips"),
    chargedTips: rowRat(row, "charged_tips"),
    bonus: rowRat(row, "bonus"),
    commission: rowRat(row, "commission"),
    reimbursement: rowRat(row, "reimbursement"),
    tipMakeup: rowRat(row, "tip_makeup"),
    ficaTipCredit: rowRat(row, "fica_tip_credit"),
    gross: rowRat(row, "gross"),
    pretaxDed: rowRat(row, "pretax_ded"),
    posttaxDed: rowRat(row, "posttax_ded"),
    erBenefit: rowRat(row, "er_benefit"),
    eeTax: rowRat(row, "ee_tax"),
    erTax: rowRat(row, "er_tax"),
    net: rowRat(row, "net"),
    ytdGross: rowRat(row, "ytd_gross"),
    deductions: parseStoredDeductions(row.deductions_json),
  };
}

function mapTaxLine(row: Record<string, unknown>): PayrollRunTaxLineRecord {
  return {
    id: rowString(row.id),
    companyId: rowString(row.company_id),
    runId: rowString(row.run_id),
    runLineId: rowString(row.run_line_id),
    employeeId: rowString(row.employee_id),
    taxCode: rowString(row.tax_code),
    payer: rowString(row.payer) as "employee" | "employer",
    taxableWages: rowRat(row, "taxable_wages"),
    priorYtdWages: rowRat(row, "prior_ytd_wages"),
    taxAmount: rowRat(row, "tax_amount"),
  };
}

async function loadLocationRow(
  executor: Executor,
  scope: { companyId: string; bookId: string },
  id: string,
): Promise<Record<string, unknown>> {
  const locationId = requiredText(id, "locationId", 128);
  const rows = await executor.query(
    `SELECT * FROM payroll_locations WHERE id = ${ph(executor, 1)} AND company_id = ${ph(executor, 2)} AND book_id = ${ph(executor, 3)} LIMIT 1`,
    [locationId, scope.companyId, scope.bookId],
  );
  if (!rows[0]) throw new AccountingError("E_PAYROLL_NOT_FOUND", `payroll location "${locationId}" not found`);
  return rows[0] as Record<string, unknown>;
}

async function loadEmployeeRawRow(
  executor: Executor,
  scope: { companyId: string; bookId: string },
  id: string,
): Promise<Record<string, unknown>> {
  const employeeId = requiredText(id, "employeeId", 128);
  const rows = await executor.query(
    `SELECT * FROM payroll_employees WHERE id = ${ph(executor, 1)} AND company_id = ${ph(executor, 2)} AND book_id = ${ph(executor, 3)} LIMIT 1`,
    [employeeId, scope.companyId, scope.bookId],
  );
  if (!rows[0]) throw new AccountingError("E_PAYROLL_NOT_FOUND", `payroll employee "${employeeId}" not found`);
  return rows[0] as Record<string, unknown>;
}

async function loadEmployee(
  executor: Executor,
  scope: { companyId: string; bookId: string },
  id: string,
): Promise<PayrollEmployeeRecord> {
  return mapEmployee(await loadEmployeeRawRow(executor, scope, id));
}

async function loadDeductionPlan(
  executor: Executor,
  scope: { companyId: string; bookId: string },
  id: string,
): Promise<PayrollDeductionPlanRecord> {
  const planId = requiredText(id, "planId", 128);
  const rows = await executor.query(
    `SELECT * FROM payroll_deduction_plans WHERE id = ${ph(executor, 1)} AND company_id = ${ph(executor, 2)} AND book_id = ${ph(executor, 3)} LIMIT 1`,
    [planId, scope.companyId, scope.bookId],
  );
  if (!rows[0]) throw new AccountingError("E_PAYROLL_NOT_FOUND", `payroll deduction plan "${planId}" not found`);
  return mapDeductionPlan(rows[0]);
}

async function loadSchedule(
  executor: Executor,
  scope: { companyId: string; bookId: string },
  id: string,
): Promise<PayrollScheduleRecord> {
  const scheduleId = requiredText(id, "scheduleId", 128);
  const rows = await executor.query(
    `SELECT * FROM payroll_schedules WHERE id = ${ph(executor, 1)} AND company_id = ${ph(executor, 2)} AND book_id = ${ph(executor, 3)} LIMIT 1`,
    [scheduleId, scope.companyId, scope.bookId],
  );
  if (!rows[0]) throw new AccountingError("E_PAYROLL_NOT_FOUND", `payroll schedule "${scheduleId}" not found`);
  return mapSchedule(rows[0]);
}

async function loadRunRow(
  executor: Executor,
  scope: { companyId: string; bookId: string },
  id: string,
): Promise<Record<string, unknown>> {
  const runId = requiredText(id, "runId", 128);
  const rows = await executor.query(
    `SELECT * FROM payroll_runs WHERE id = ${ph(executor, 1)} AND company_id = ${ph(executor, 2)} AND book_id = ${ph(executor, 3)} LIMIT 1`,
    [runId, scope.companyId, scope.bookId],
  );
  if (!rows[0]) throw new AccountingError("E_PAYROLL_NOT_FOUND", `payroll run "${runId}" not found`);
  return rows[0] as Record<string, unknown>;
}

async function loadRunWithDetails(
  executor: Executor,
  scope: { companyId: string; bookId: string },
  id: string,
): Promise<PayrollRunRecord> {
  const row = await loadRunRow(executor, scope, id);
  const runId = rowString(row.id);
  const lineRows = await executor.query(
    `SELECT * FROM payroll_run_lines WHERE run_id = ${ph(executor, 1)} AND company_id = ${ph(executor, 2)} ORDER BY employee_id, id`,
    [runId, scope.companyId],
  );
  const taxRows = await executor.query(
    `SELECT * FROM payroll_run_tax_lines WHERE run_id = ${ph(executor, 1)} AND company_id = ${ph(executor, 2)} ORDER BY employee_id, tax_code, id`,
    [runId, scope.companyId],
  );
  return mapRun(row, lineRows.map(mapRunLine), taxRows.map(mapTaxLine));
}

async function appendAuditEventInTransaction(
  ctx: PayrollExecutionContext,
  input: {
    readonly companyId: string;
    readonly actorId: string | null;
    readonly actorRole: string | null;
    readonly eventType: string;
    readonly objType: string;
    readonly objId: string | null;
    readonly summary: Record<string, unknown>;
  },
): Promise<void> {
  if (!(await tableExists(ctx.tx, engineOf(ctx.tx), "audit_events", "audit_events"))) return;
  const now = ctx.now.toISOString();
  const id = newId();
  const prevRows = await ctx.tx.query(
    `SELECT audit_hash FROM audit_events WHERE company_id = ${ph(ctx.tx, 1)} ORDER BY created_at DESC, id DESC LIMIT 1`,
    [input.companyId],
  );
  const prev = prevRows[0]?.audit_hash ? String(prevRows[0].audit_hash) : "";
  const summaryJson = JSON.stringify(input.summary);
  const hash = createHash("sha256")
    .update(
      `${prev}|${input.companyId}|${input.eventType}|${input.objType}|${input.objId ?? ""}|${summaryJson}|${now}`,
      "utf8",
    )
    .digest("hex");
  await insertRow(ctx.tx, "audit_events", {
    id,
    company_id: input.companyId,
    actor_user_id: input.actorId,
    actor_role: input.actorRole,
    event_type: input.eventType,
    obj_type: input.objType,
    obj_id: input.objId,
    summary_json: summaryJson,
    prev_audit_hash: prev || null,
    audit_hash: hash,
    created_at: now,
  });
}

async function assertEmployeeTerminationAllowed(
  executor: Executor,
  scope: { companyId: string; bookId: string },
  employeeId: string,
): Promise<void> {
  const engine = engineOf(executor);
  if (await tableExists(executor, engine, "sales_commissions", "sales_commissions")) {
    const rows = await executor.query(
      `SELECT id FROM sales_commissions WHERE company_id = ${ph(executor, 1)} AND book_id = ${ph(executor, 2)} ` +
        `AND employee_id = ${ph(executor, 3)} AND status IN ('accrued', 'approved', 'recovery_pending') LIMIT 1`,
      [scope.companyId, scope.bookId, employeeId],
    );
    if (rows[0]) {
      throw new AccountingError(
        "E_PAYROLL_INVALID_STATE",
        "cannot terminate or delete an employee with unpaid sales commissions",
      );
    }
  }
  if (await tableExists(executor, engine, "project_time_entries", "project_time_entries")) {
    const rows = await executor.query(
      `SELECT id FROM project_time_entries WHERE company_id = ${ph(executor, 1)} AND book_id = ${ph(executor, 2)} ` +
        `AND employee_id = ${ph(executor, 3)} AND status <> 'billed' LIMIT 1`,
      [scope.companyId, scope.bookId, employeeId],
    );
    if (rows[0]) {
      throw new AccountingError(
        "E_PAYROLL_INVALID_STATE",
        "cannot terminate or delete an employee with unbilled project time entries",
      );
    }
  }
  if (await tableExists(executor, engine, "project_expenses", "project_expenses")) {
    const rows = await executor.query(
      `SELECT id FROM project_expenses WHERE company_id = ${ph(executor, 1)} AND book_id = ${ph(executor, 2)} ` +
        `AND employee_id = ${ph(executor, 3)} AND status <> 'billed' LIMIT 1`,
      [scope.companyId, scope.bookId, employeeId],
    );
    if (rows[0]) {
      throw new AccountingError(
        "E_PAYROLL_INVALID_STATE",
        "cannot terminate or delete an employee with unbilled project expenses",
      );
    }
  }
}

async function companyIsDemo(
  executor: Executor,
  companyId: string,
): Promise<boolean> {
  if (!(await tableExists(executor, engineOf(executor), "companies", "companies"))) return false;
  const rows = await executor.query(
    `SELECT is_demo FROM companies WHERE id = ${ph(executor, 1)} LIMIT 1`,
    [companyId],
  );
  return rows[0] ? readBool(rows[0].is_demo) : false;
}

async function assertPayrollSoD(
  ctx: PayrollExecutionContext,
  run: PayrollRunRecord,
  options: PayrollMutationOptions | undefined,
  action: "approve" | "post" | "reverse",
): Promise<{ readonly demoOverrideUsed: boolean }> {
  const isDemo = await companyIsDemo(ctx.tx, ctx.companyId);
  const creator = run.createdBy;
  const actor = ctx.actorId;
  const actorDifferent = actor !== null && actor !== creator;
  if (!isDemo) {
    if (!actorDifferent) {
      throw new AccountingError(
        "E_PAYROLL_SOD_VIOLATION",
        `separation of duties: payroll run creator cannot ${action} the same run`,
        { runId: run.id, action },
      );
    }
    return { demoOverrideUsed: false };
  }
  if (actorDifferent) return { demoOverrideUsed: false };
  if (options?.demoSingleUserOverride !== true) {
    throw new AccountingError(
      "E_PAYROLL_SOD_VIOLATION",
      "separation of duties requires a different actor or an authorized demo single-user override",
      { runId: run.id, action },
    );
  }
  const roles = options.actorRoles ?? [];
  if (!roles.includes("company_owner") && !roles.includes("system_admin")) {
    throw new AccountingError(
      "E_PAYROLL_SOD_VIOLATION",
      "demo single-user override is restricted to company_owner or system_admin",
      { runId: run.id, action },
    );
  }
  await appendAuditEventInTransaction(ctx, {
    companyId: ctx.companyId,
    actorId: actor,
    actorRole: roles[0] ?? null,
    eventType: "payroll.demo_sod_override",
    objType: "payroll_run",
    objId: run.id,
    summary: {
      runId: run.id,
      actorId: actor,
      action,
      companyId: ctx.companyId,
      isDemo: true,
    },
  });
  return { demoOverrideUsed: true };
}

export interface CreateLocationInput {
  readonly id?: string;
  readonly companyId?: string;
  readonly bookId?: string;
  readonly code: string;
  readonly name: string;
  readonly city: string;
  readonly state?: string;
  readonly costCenterId?: string | null;
  readonly active?: boolean;
}

export interface UpdateLocationInput {
  readonly id: string;
  readonly companyId?: string;
  readonly bookId?: string;
  readonly expectedVersion?: number;
  readonly code?: string;
  readonly name?: string;
  readonly city?: string;
  readonly state?: string;
  readonly costCenterId?: string | null;
  readonly active?: boolean;
}

export interface CreateEmployeeInput {
  readonly id?: string;
  readonly companyId?: string;
  readonly bookId?: string;
  readonly empNo: string;
  readonly fullName: string;
  readonly email?: string | null;
  readonly roleTitle: string;
  readonly locationId: string;
  readonly hireDate: string;
  readonly terminationDate?: string | null;
  readonly status?: string;
  readonly payType: string;
  readonly flsaExempt?: boolean;
  readonly rate: unknown;
  readonly filingStatus?: string;
  readonly w4Step2Higher?: boolean;
  readonly w4Step3Dependents?: unknown;
  readonly w4Step4aOtherIncome?: unknown;
  readonly w4Step4bDeductions?: unknown;
  readonly extraWithholding?: unknown;
  readonly laFilingStatus?: string;
  readonly workState?: string;
  readonly paymentMethod?: string;
  readonly ssn?: string | null;
  readonly ssnPlain?: string | null;
  readonly bankRouting?: string | null;
  readonly bankRoutingNumber?: string | null;
  readonly bankAccount?: string | null;
  readonly bankAccountNumber?: string | null;
  readonly bankAccountType?: string;
  readonly commissionPlanBps?: number;
  readonly commissionPlanPct?: unknown;
}

export interface UpdateEmployeeInput {
  readonly id: string;
  readonly companyId?: string;
  readonly bookId?: string;
  readonly expectedVersion?: number;
  readonly empNo?: string;
  readonly fullName?: string;
  readonly email?: string | null;
  readonly roleTitle?: string;
  readonly locationId?: string;
  readonly hireDate?: string;
  readonly terminationDate?: string | null;
  readonly status?: string;
  readonly payType?: string;
  readonly flsaExempt?: boolean;
  readonly rate?: unknown;
  readonly filingStatus?: string;
  readonly w4Step2Higher?: boolean;
  readonly w4Step3Dependents?: unknown;
  readonly w4Step4aOtherIncome?: unknown;
  readonly w4Step4bDeductions?: unknown;
  readonly extraWithholding?: unknown;
  readonly laFilingStatus?: string;
  readonly workState?: string;
  readonly paymentMethod?: string;
  readonly ssn?: string | null;
  readonly ssnPlain?: string | null;
  readonly bankRouting?: string | null;
  readonly bankRoutingNumber?: string | null;
  readonly bankAccount?: string | null;
  readonly bankAccountNumber?: string | null;
  readonly bankAccountType?: string;
  readonly commissionPlanBps?: number;
  readonly commissionPlanPct?: unknown;
}

export interface CreateDeductionPlanInput {
  readonly id?: string;
  readonly companyId?: string;
  readonly bookId?: string;
  readonly code: string;
  readonly name: string;
  readonly category: string;
  readonly priorityOrder?: number;
  readonly exemptFit?: boolean;
  readonly exemptFica?: boolean;
  readonly exemptLa?: boolean;
  readonly employerMatchBps?: number;
  readonly employerMatchPct?: unknown;
  readonly employerMatchCapBps?: number;
  readonly employerMatchCapPct?: unknown;
  readonly annualLimit?: unknown;
  readonly annualLimitNum?: unknown;
  readonly annualLimitDenom?: unknown;
  readonly liabilityAccountId: string;
  readonly expenseAccountId?: string | null;
  readonly active?: boolean;
}

export interface UpdateDeductionPlanInput {
  readonly id: string;
  readonly companyId?: string;
  readonly bookId?: string;
  readonly expectedVersion?: number;
  readonly code?: string;
  readonly name?: string;
  readonly category?: string;
  readonly priorityOrder?: number;
  readonly exemptFit?: boolean;
  readonly exemptFica?: boolean;
  readonly exemptLa?: boolean;
  readonly employerMatchBps?: number;
  readonly employerMatchPct?: unknown;
  readonly employerMatchCapBps?: number;
  readonly employerMatchCapPct?: unknown;
  readonly annualLimit?: unknown;
  readonly annualLimitNum?: unknown;
  readonly annualLimitDenom?: unknown;
  readonly liabilityAccountId?: string;
  readonly expenseAccountId?: string | null;
  readonly active?: boolean;
}

export interface CreateEmployeeDeductionInput {
  readonly id?: string;
  readonly companyId?: string;
  readonly bookId?: string;
  readonly employeeId: string;
  readonly planId: string;
  readonly mode: string;
  readonly value: unknown;
  readonly active?: boolean;
}

export interface UpdateEmployeeDeductionInput {
  readonly id: string;
  readonly companyId?: string;
  readonly bookId?: string;
  readonly expectedVersion?: number;
  readonly mode?: string;
  readonly value?: unknown;
  readonly active?: boolean;
}

export interface CreateScheduleInput {
  readonly id?: string;
  readonly companyId?: string;
  readonly bookId?: string;
  readonly name: string;
  readonly frequency: string;
  readonly periodsPerYear?: number;
  readonly sutaState?: string;
  readonly sutaRateBps?: number;
  readonly sutaRatePct?: unknown;
  readonly sutaEffectiveDate?: string;
  readonly wagesExpenseAccountId: string;
  readonly employerTaxExpenseAccountId: string;
  readonly benefitsExpenseAccountId: string;
  readonly taxLiabilityAccountId: string;
  readonly deductionsLiabilityAccountId: string;
  readonly payrollClearingAccountId: string;
  readonly cashAccountId: string;
  readonly active?: boolean;
}

export interface UpdateScheduleInput {
  readonly id: string;
  readonly companyId?: string;
  readonly bookId?: string;
  readonly expectedVersion?: number;
  readonly name?: string;
  readonly frequency?: string;
  readonly periodsPerYear?: number;
  readonly sutaState?: string;
  readonly sutaRateBps?: number;
  readonly sutaRatePct?: unknown;
  readonly sutaEffectiveDate?: string;
  readonly wagesExpenseAccountId?: string;
  readonly employerTaxExpenseAccountId?: string;
  readonly benefitsExpenseAccountId?: string;
  readonly taxLiabilityAccountId?: string;
  readonly deductionsLiabilityAccountId?: string;
  readonly payrollClearingAccountId?: string;
  readonly cashAccountId?: string;
  readonly active?: boolean;
}

export class PayrollStore {
  readonly driver: StoreDriver;
  readonly accountingStore: PayrollAccountingStorePort | null;
  readonly integrationPort: PayrollIntegrationPort | null;
  private readonly defaultKeyRing: PiiKeyRing | undefined;
  private readonly defaultWormSchema: boolean;

  constructor(
    optionsOrDriver: PayrollStoreOptions | StoreDriver,
    maybeStore?: PayrollAccountingStorePort | null,
    maybeOptions: Partial<PayrollStoreOptions> = {},
  ) {
    if (
      optionsOrDriver &&
      typeof optionsOrDriver === "object" &&
      "engineName" in optionsOrDriver
    ) {
      this.driver = optionsOrDriver as StoreDriver;
      this.accountingStore = maybeStore ?? null;
      this.integrationPort = maybeOptions.integrationPort ?? null;
      this.defaultKeyRing = maybeOptions.keyRing;
      this.defaultWormSchema = maybeOptions.wormSchema === true;
    } else {
      const options = optionsOrDriver as PayrollStoreOptions;
      this.driver = options.driver;
      this.accountingStore = options.accountingStore ?? options.store ?? null;
      this.integrationPort = options.integrationPort ?? null;
      this.defaultKeyRing = options.keyRing;
      this.defaultWormSchema = options.wormSchema === true;
    }
  }

  private keyRing(options?: PayrollMutationOptions): PiiKeyRing {
    return (
      options?.piiKeyRing ??
      this.defaultKeyRing ??
      loadPiiKeyRingFromEnv(process.env)
    );
  }

  private mutationOptions(options?: PayrollMutationOptions): { wormSchema: boolean } {
    return { wormSchema: options?.wormSchema ?? this.defaultWormSchema };
  }

  // ------------------------------------------------------------- locations
  async createLocation(
    ctx: PayrollExecutionContext,
    input: CreateLocationInput,
  ): Promise<PayrollLocationRecord> {
    assertContext(ctx);
    const scope = scopeFromInput(ctx, input);
    await requireBook(ctx.tx, scope);
    const id = input.id ? requiredText(input.id, "id", 128) : newId();
    const code = requiredText(input.code, "code", 80);
    const name = requiredText(input.name, "name", 200);
    const city = requiredText(input.city, "city", 120);
    const state = optionalText(input.state, "state", 40) ?? "LA";
    const costCenterId = optionalText(input.costCenterId, "costCenterId", 128);
    const active = input.active !== undefined ? optionalBoolean(input.active, "active")! : true;
    if (costCenterId) {
      const ccRows = await ctx.tx.query(
        `SELECT id FROM cost_centers WHERE id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)} AND book_id = ${ph(ctx.tx, 3)} LIMIT 1`,
        [costCenterId, scope.companyId, scope.bookId],
      );
      if (!ccRows[0]) throw new AccountingError("E_PAYROLL_NOT_FOUND", `cost center "${costCenterId}" not found`);
    }
    const now = ctx.now.toISOString();
    try {
      await insertRow(ctx.tx, "payroll_locations", {
        id,
        company_id: scope.companyId,
        book_id: scope.bookId,
        code,
        name,
        city,
        state,
        cost_center_id: costCenterId,
        active: boolParam(ctx.tx, active),
        version: 1,
        created_at: now,
        updated_at: now,
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AccountingError("E_CONFLICT", `payroll location code "${code}" already exists in the active book`);
      }
      throw error;
    }
    return mapLocation(await loadLocationRow(ctx.tx, scope, id));
  }

  async updateLocation(
    ctx: PayrollExecutionContext,
    input: UpdateLocationInput,
  ): Promise<PayrollLocationRecord> {
    assertContext(ctx);
    const scope = scopeFromInput(ctx, input);
    const existing = mapLocation(await loadLocationRow(ctx.tx, scope, input.id));
    if (input.expectedVersion !== undefined && input.expectedVersion !== existing.version) {
      throw new AccountingError("E_CONFLICT", "payroll location version mismatch; re-fetch and retry");
    }
    const code = input.code !== undefined ? requiredText(input.code, "code", 80) : existing.code;
    const name = input.name !== undefined ? requiredText(input.name, "name", 200) : existing.name;
    const city = input.city !== undefined ? requiredText(input.city, "city", 120) : existing.city;
    const state = input.state !== undefined ? requiredText(input.state, "state", 40) : existing.state;
    const costCenterId =
      input.costCenterId !== undefined ? optionalText(input.costCenterId, "costCenterId", 128) : existing.costCenterId;
    const active =
      input.active !== undefined ? optionalBoolean(input.active, "active")! : existing.active;
    if (costCenterId) {
      const ccRows = await ctx.tx.query(
        `SELECT id FROM cost_centers WHERE id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)} AND book_id = ${ph(ctx.tx, 3)} LIMIT 1`,
        [costCenterId, scope.companyId, scope.bookId],
      );
      if (!ccRows[0]) throw new AccountingError("E_PAYROLL_NOT_FOUND", `cost center "${costCenterId}" not found`);
    }
    const now = ctx.now.toISOString();
    let result;
    try {
      result = await ctx.tx.execute(
        `UPDATE payroll_locations SET code = ${ph(ctx.tx, 1)}, name = ${ph(ctx.tx, 2)}, city = ${ph(ctx.tx, 3)}, ` +
          `state = ${ph(ctx.tx, 4)}, cost_center_id = ${ph(ctx.tx, 5)}, active = ${ph(ctx.tx, 6)}, ` +
          `updated_at = ${ph(ctx.tx, 7)}, version = version + 1 WHERE id = ${ph(ctx.tx, 8)} ` +
          `AND company_id = ${ph(ctx.tx, 9)} AND book_id = ${ph(ctx.tx, 10)} AND version = ${ph(ctx.tx, 11)}`,
        [
          code,
          name,
          city,
          state,
          costCenterId,
          boolParam(ctx.tx, active),
          now,
          existing.id,
          scope.companyId,
          scope.bookId,
          existing.version,
        ],
      );
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AccountingError("E_CONFLICT", `payroll location code "${code}" already exists in the active book`);
      }
      throw error;
    }
    if (result.affectedRows !== 1) throw new AccountingError("E_CONFLICT", "payroll location changed concurrently");
    return mapLocation(await loadLocationRow(ctx.tx, scope, existing.id));
  }

  async getLocation(input: { companyId?: string; bookId: string; id: string }): Promise<PayrollLocationRecord> {
    const scope = readScope(input);
    await requireBook(this.driver, scope);
    return mapLocation(await loadLocationRow(this.driver, scope, input.id));
  }

  async listLocations(
    input: PayrollScope & { readonly active?: boolean },
  ): Promise<PayrollLocationRecord[]> {
    const scope = readScope(input);
    const params: unknown[] = [scope.companyId, scope.bookId];
    let sql = `SELECT * FROM payroll_locations WHERE company_id = ${ph(this.driver, 1)} AND book_id = ${ph(this.driver, 2)}`;
    if (input.active !== undefined) {
      params.push(boolParam(this.driver, input.active));
      sql += ` AND active = ${ph(this.driver, params.length)}`;
    }
    sql += " ORDER BY code, id";
    const rows = await this.driver.query(sql, params as never[]);
    return rows.map(mapLocation);
  }

  // ------------------------------------------------------------- employees
  async createEmployee(
    ctx: PayrollExecutionContext,
    input: CreateEmployeeInput,
    options?: PayrollMutationOptions,
  ): Promise<PayrollEmployeeRecord> {
    assertContext(ctx);
    const scope = scopeFromInput(ctx, input);
    await requireBook(ctx.tx, scope);
    const rawInput = input as unknown as Record<string, unknown>;
    const id = input.id ? requiredText(input.id, "id", 128) : newId();
    const empNo = requiredText(input.empNo, "empNo", 80);
    const fullName = requiredText(input.fullName, "fullName", 200);
    const email = optionalText(input.email, "email", 320);
    const roleTitle = requiredText(input.roleTitle, "roleTitle", 160);
    const locationId = requiredText(input.locationId, "locationId", 128);
    await loadLocationRow(ctx.tx, scope, locationId);
    const hireDate = assertIsoDate(input.hireDate, "hireDate");
    const terminationDate =
      input.terminationDate === undefined || input.terminationDate === null
        ? null
        : assertIsoDate(input.terminationDate, "terminationDate");
    const status = input.status !== undefined ? parseStatusEmployee(input.status, "status") : "active";
    const payType = parsePayTypeValue(input.payType);
    const flsaExempt = input.flsaExempt !== undefined ? optionalBoolean(input.flsaExempt, "flsaExempt")! : false;
    const rate = parseNonNegativeRat(input.rate, "rate");
    const filingStatus = parseFiling(input.filingStatus ?? "single", "filingStatus");
    const w4Step2Higher =
      input.w4Step2Higher !== undefined ? optionalBoolean(input.w4Step2Higher, "w4Step2Higher")! : false;
    const w4Step3Dependents = parseNonNegativeRat(input.w4Step3Dependents ?? 0, "w4Step3Dependents");
    const w4Step4aOtherIncome = parseNonNegativeRat(
      input.w4Step4aOtherIncome ?? 0,
      "w4Step4aOtherIncome",
    );
    const w4Step4bDeductions = parseNonNegativeRat(
      input.w4Step4bDeductions ?? 0,
      "w4Step4bDeductions",
    );
    const extraWithholding = parseNonNegativeRat(input.extraWithholding ?? 0, "extraWithholding");
    const laFilingStatus = parseFiling(input.laFilingStatus ?? "single", "laFilingStatus");
    const workState = (optionalText(input.workState, "workState", 40) ?? "LA").toUpperCase();
    const paymentMethod = parsePaymentMethod(input.paymentMethod ?? "ach");
    const bankAccountType = parseBankAccountType(input.bankAccountType ?? "checking");
    const commissionPlanBps =
      input.commissionPlanBps !== undefined
        ? Number(input.commissionPlanBps)
        : input.commissionPlanPct !== undefined
          ? percentToBps(input.commissionPlanPct, "commissionPlanPct")
          : 0;
    if (!Number.isInteger(commissionPlanBps) || commissionPlanBps < 0 || commissionPlanBps > 10000) {
      throw new AccountingError("E_CLI_ARGS", "commissionPlanBps must be between 0 and 10000");
    }
    if (status === "terminated" || terminationDate !== null) {
      await assertEmployeeTerminationAllowed(ctx.tx, scope, id);
    }
    const ssnRaw = pickFirst(rawInput, "ssn", "ssnPlain");
    const routingRaw = pickFirst(rawInput, "bankRouting", "bankRoutingNumber");
    const accountRaw = pickFirst(rawInput, "bankAccount", "bankAccountNumber");
    let ssnEnc: string | null = null;
    let ssnLast4: string | null = null;
    let routingEnc: string | null = null;
    let accountEnc: string | null = null;
    let bankLast4: string | null = null;
    if (ssnRaw !== undefined && ssnRaw !== null && String(ssnRaw).trim() !== "") {
      const ssnText = String(ssnRaw).trim();
      validateSsn(ssnText);
      const ring = this.keyRing(options);
      ssnEnc = encryptPiiField(ssnText, {
        keyRing: ring,
        companyId: scope.companyId,
        employeeId: id,
        field: PII_FIELDS.ssn.field,
      });
      ssnLast4 = ssnText.replace(/[-\s]/g, "").slice(-4);
    }
    if (routingRaw !== undefined && routingRaw !== null && String(routingRaw).trim() !== "") {
      const routingText = validateAbaRoutingNumber(String(routingRaw));
      const ring = this.keyRing(options);
      routingEnc = encryptPiiField(routingText, {
        keyRing: ring,
        companyId: scope.companyId,
        employeeId: id,
        field: PII_FIELDS.bankRouting.field,
      });
    }
    if (accountRaw !== undefined && accountRaw !== null && String(accountRaw).trim() !== "") {
      const accountText = String(accountRaw).trim();
      bankLast4 = bankAccountLast4(accountText);
      const ring = this.keyRing(options);
      accountEnc = encryptPiiField(accountText, {
        keyRing: ring,
        companyId: scope.companyId,
        employeeId: id,
        field: PII_FIELDS.bankAccount.field,
      });
    }
    const now = ctx.now.toISOString();
    try {
      await insertRow(ctx.tx, "payroll_employees", {
        id,
        company_id: scope.companyId,
        book_id: scope.bookId,
        emp_no: empNo,
        full_name: fullName,
        email,
        role_title: roleTitle,
        location_id: locationId,
        hire_date: hireDate,
        termination_date: terminationDate,
        status,
        pay_type: payType,
        flsa_exempt: boolParam(ctx.tx, flsaExempt),
        ...ratColumns("rate", rate),
        filing_status: filingStatus,
        w4_step2_higher: boolParam(ctx.tx, w4Step2Higher),
        ...ratColumns("w4_step3_dependents", w4Step3Dependents),
        ...ratColumns("w4_step4a_other_income", w4Step4aOtherIncome),
        ...ratColumns("w4_step4b_deductions", w4Step4bDeductions),
        ...ratColumns("extra_withholding", extraWithholding),
        la_filing_status: laFilingStatus,
        work_state: workState,
        payment_method: paymentMethod,
        ssn_enc: ssnEnc,
        ssn_last4: ssnLast4,
        bank_routing_enc: routingEnc,
        bank_account_enc: accountEnc,
        bank_last4: bankLast4,
        bank_account_type: bankAccountType,
        commission_plan_bps: commissionPlanBps,
        version: 1,
        created_at: now,
        updated_at: now,
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AccountingError("E_CONFLICT", `employee number "${empNo}" already exists in the active book`);
      }
      throw error;
    }
    return loadEmployee(ctx.tx, scope, id);
  }

  async updateEmployee(
    ctx: PayrollExecutionContext,
    input: UpdateEmployeeInput,
    options?: PayrollMutationOptions,
  ): Promise<PayrollEmployeeRecord> {
    assertContext(ctx);
    const scope = scopeFromInput(ctx, input);
    const rawExisting = await loadEmployeeRawRow(ctx.tx, scope, input.id);
    const existing = mapEmployee(rawExisting);
    if (input.expectedVersion !== undefined && input.expectedVersion !== existing.version) {
      throw new AccountingError("E_CONFLICT", "payroll employee version mismatch; re-fetch and retry");
    }
    const rawInput = input as unknown as Record<string, unknown>;
    const empNo = input.empNo !== undefined ? requiredText(input.empNo, "empNo", 80) : existing.empNo;
    const fullName = input.fullName !== undefined ? requiredText(input.fullName, "fullName", 200) : existing.fullName;
    const email = input.email !== undefined ? optionalText(input.email, "email", 320) : existing.email;
    const roleTitle = input.roleTitle !== undefined ? requiredText(input.roleTitle, "roleTitle", 160) : existing.roleTitle;
    const locationId = input.locationId !== undefined ? requiredText(input.locationId, "locationId", 128) : existing.locationId;
    if (input.locationId !== undefined) await loadLocationRow(ctx.tx, scope, locationId);
    const hireDate = input.hireDate !== undefined ? assertIsoDate(input.hireDate, "hireDate") : existing.hireDate;
    const terminationDate =
      input.terminationDate !== undefined
        ? input.terminationDate === null
          ? null
          : assertIsoDate(input.terminationDate, "terminationDate")
        : existing.terminationDate;
    const status = input.status !== undefined ? parseStatusEmployee(input.status, "status") : existing.status;
    const payType = input.payType !== undefined ? parsePayTypeValue(input.payType) : existing.payType;
    const flsaExempt =
      input.flsaExempt !== undefined ? optionalBoolean(input.flsaExempt, "flsaExempt")! : existing.flsaExempt;
    const rate = input.rate !== undefined ? parseNonNegativeRat(input.rate, "rate") : existing.rate;
    const filingStatus = input.filingStatus !== undefined ? parseFiling(input.filingStatus, "filingStatus") : existing.filingStatus;
    const w4Step2Higher =
      input.w4Step2Higher !== undefined
        ? optionalBoolean(input.w4Step2Higher, "w4Step2Higher")!
        : existing.w4Step2Higher;
    const w4Step3Dependents =
      input.w4Step3Dependents !== undefined
        ? parseNonNegativeRat(input.w4Step3Dependents, "w4Step3Dependents")
        : existing.w4Step3Dependents;
    const w4Step4aOtherIncome =
      input.w4Step4aOtherIncome !== undefined
        ? parseNonNegativeRat(input.w4Step4aOtherIncome, "w4Step4aOtherIncome")
        : existing.w4Step4aOtherIncome;
    const w4Step4bDeductions =
      input.w4Step4bDeductions !== undefined
        ? parseNonNegativeRat(input.w4Step4bDeductions, "w4Step4bDeductions")
        : existing.w4Step4bDeductions;
    const extraWithholding =
      input.extraWithholding !== undefined
        ? parseNonNegativeRat(input.extraWithholding, "extraWithholding")
        : existing.extraWithholding;
    const laFilingStatus =
      input.laFilingStatus !== undefined
        ? parseFiling(input.laFilingStatus, "laFilingStatus")
        : existing.laFilingStatus;
    const workState =
      input.workState !== undefined
        ? (optionalText(input.workState, "workState", 40) ?? "LA").toUpperCase()
        : existing.workState;
    const paymentMethod =
      input.paymentMethod !== undefined
        ? parsePaymentMethod(input.paymentMethod)
        : existing.paymentMethod;
    const bankAccountType =
      input.bankAccountType !== undefined
        ? parseBankAccountType(input.bankAccountType)
        : existing.bankAccountType;
    const commissionPlanBps =
      input.commissionPlanBps !== undefined
        ? Number(input.commissionPlanBps)
        : input.commissionPlanPct !== undefined
          ? percentToBps(input.commissionPlanPct, "commissionPlanPct")
          : existing.commissionPlanBps;
    if (!Number.isInteger(commissionPlanBps) || commissionPlanBps < 0 || commissionPlanBps > 10000) {
      throw new AccountingError("E_CLI_ARGS", "commissionPlanBps must be between 0 and 10000");
    }
    if (
      (input.status === "terminated" || (input.terminationDate !== undefined && input.terminationDate !== null)) &&
      (existing.status !== "terminated" || status === "terminated")
    ) {
      await assertEmployeeTerminationAllowed(ctx.tx, scope, existing.id);
    }
    let ssnEnc = rawNullable(rawExisting.ssn_enc);
    let ssnLast4 = existing.ssnLast4;
    let routingEnc = rawNullable(rawExisting.bank_routing_enc);
    let accountEnc = rawNullable(rawExisting.bank_account_enc);
    let bankLast4 = existing.bankLast4;
    const ssnProvided = Object.prototype.hasOwnProperty.call(rawInput, "ssn") || Object.prototype.hasOwnProperty.call(rawInput, "ssnPlain");
    if (ssnProvided) {
      const ssnRaw = pickFirst(rawInput, "ssn", "ssnPlain");
      if (ssnRaw === null || ssnRaw === undefined || String(ssnRaw).trim() === "") {
        ssnEnc = null;
        ssnLast4 = null;
      } else {
        const ssnText = String(ssnRaw).trim();
        validateSsn(ssnText);
        const ring = this.keyRing(options);
        ssnEnc = encryptPiiField(ssnText, {
          keyRing: ring,
          companyId: scope.companyId,
          employeeId: existing.id,
          field: PII_FIELDS.ssn.field,
        });
        ssnLast4 = ssnText.replace(/[-\s]/g, "").slice(-4);
      }
    }
    const routingProvided =
      Object.prototype.hasOwnProperty.call(rawInput, "bankRouting") ||
      Object.prototype.hasOwnProperty.call(rawInput, "bankRoutingNumber");
    if (routingProvided) {
      const routingRaw = pickFirst(rawInput, "bankRouting", "bankRoutingNumber");
      if (routingRaw === null || routingRaw === undefined || String(routingRaw).trim() === "") {
        routingEnc = null;
      } else {
        const routingText = validateAbaRoutingNumber(String(routingRaw));
        const ring = this.keyRing(options);
        routingEnc = encryptPiiField(routingText, {
          keyRing: ring,
          companyId: scope.companyId,
          employeeId: existing.id,
          field: PII_FIELDS.bankRouting.field,
        });
      }
    }
    const accountProvided =
      Object.prototype.hasOwnProperty.call(rawInput, "bankAccount") ||
      Object.prototype.hasOwnProperty.call(rawInput, "bankAccountNumber");
    if (accountProvided) {
      const accountRaw = pickFirst(rawInput, "bankAccount", "bankAccountNumber");
      if (accountRaw === null || accountRaw === undefined || String(accountRaw).trim() === "") {
        accountEnc = null;
        bankLast4 = null;
      } else {
        const accountText = String(accountRaw).trim();
        bankLast4 = bankAccountLast4(accountText);
        const ring = this.keyRing(options);
        accountEnc = encryptPiiField(accountText, {
          keyRing: ring,
          companyId: scope.companyId,
          employeeId: existing.id,
          field: PII_FIELDS.bankAccount.field,
        });
      }
    }
    const now = ctx.now.toISOString();
    let result;
    try {
      result = await ctx.tx.execute(
        `UPDATE payroll_employees SET emp_no = ${ph(ctx.tx, 1)}, full_name = ${ph(ctx.tx, 2)}, email = ${ph(ctx.tx, 3)}, ` +
          `role_title = ${ph(ctx.tx, 4)}, location_id = ${ph(ctx.tx, 5)}, hire_date = ${ph(ctx.tx, 6)}, termination_date = ${ph(ctx.tx, 7)}, ` +
          `status = ${ph(ctx.tx, 8)}, pay_type = ${ph(ctx.tx, 9)}, flsa_exempt = ${ph(ctx.tx, 10)}, ` +
          `rate_num = ${ph(ctx.tx, 11)}, rate_denom = ${ph(ctx.tx, 12)}, filing_status = ${ph(ctx.tx, 13)}, w4_step2_higher = ${ph(ctx.tx, 14)}, ` +
          `w4_step3_dependents_num = ${ph(ctx.tx, 15)}, w4_step3_dependents_denom = ${ph(ctx.tx, 16)}, ` +
          `w4_step4a_other_income_num = ${ph(ctx.tx, 17)}, w4_step4a_other_income_denom = ${ph(ctx.tx, 18)}, ` +
          `w4_step4b_deductions_num = ${ph(ctx.tx, 19)}, w4_step4b_deductions_denom = ${ph(ctx.tx, 20)}, ` +
          `extra_withholding_num = ${ph(ctx.tx, 21)}, extra_withholding_denom = ${ph(ctx.tx, 22)}, la_filing_status = ${ph(ctx.tx, 23)}, ` +
          `work_state = ${ph(ctx.tx, 24)}, payment_method = ${ph(ctx.tx, 25)}, ssn_enc = ${ph(ctx.tx, 26)}, ssn_last4 = ${ph(ctx.tx, 27)}, ` +
          `bank_routing_enc = ${ph(ctx.tx, 28)}, bank_account_enc = ${ph(ctx.tx, 29)}, bank_last4 = ${ph(ctx.tx, 30)}, ` +
          `bank_account_type = ${ph(ctx.tx, 31)}, commission_plan_bps = ${ph(ctx.tx, 32)}, updated_at = ${ph(ctx.tx, 33)}, version = version + 1 ` +
          `WHERE id = ${ph(ctx.tx, 34)} AND company_id = ${ph(ctx.tx, 35)} AND book_id = ${ph(ctx.tx, 36)} AND version = ${ph(ctx.tx, 37)}`,
        [
          empNo,
          fullName,
          email,
          roleTitle,
          locationId,
          hireDate,
          terminationDate,
          status,
          payType,
          boolParam(ctx.tx, flsaExempt),
          rate.num,
          rate.denom,
          filingStatus,
          boolParam(ctx.tx, w4Step2Higher),
          w4Step3Dependents.num,
          w4Step3Dependents.denom,
          w4Step4aOtherIncome.num,
          w4Step4aOtherIncome.denom,
          w4Step4bDeductions.num,
          w4Step4bDeductions.denom,
          extraWithholding.num,
          extraWithholding.denom,
          laFilingStatus,
          workState,
          paymentMethod,
          ssnEnc,
          ssnLast4,
          routingEnc,
          accountEnc,
          bankLast4,
          bankAccountType,
          commissionPlanBps,
          now,
          existing.id,
          scope.companyId,
          scope.bookId,
          existing.version,
        ],
      );
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AccountingError("E_CONFLICT", `employee number "${empNo}" already exists in the active book`);
      }
      throw error;
    }
    if (result.affectedRows !== 1) throw new AccountingError("E_CONFLICT", "payroll employee changed concurrently");
    return loadEmployee(ctx.tx, scope, existing.id);
  }

  async terminateEmployee(
    ctx: PayrollExecutionContext,
    id: string,
    input: { readonly terminationDate?: string | null; readonly expectedVersion?: number } = {},
  ): Promise<PayrollEmployeeRecord> {
    return this.updateEmployee(ctx, {
      id,
      status: "terminated",
      ...(input.terminationDate !== undefined
        ? { terminationDate: input.terminationDate ?? ctx.now.toISOString().slice(0, 10) }
        : { terminationDate: ctx.now.toISOString().slice(0, 10) }),
      ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}),
    });
  }

  async deleteEmployee(
    ctx: PayrollExecutionContext,
    id: string,
  ): Promise<{ readonly deleted: true; readonly id: string }> {
    assertContext(ctx);
    const scope = { companyId: ctx.companyId, bookId: ctx.bookId };
    const existing = await loadEmployee(ctx.tx, scope, id);
    await assertEmployeeTerminationAllowed(ctx.tx, scope, existing.id);
    const history = await ctx.tx.query(
      `SELECT id FROM payroll_run_lines WHERE employee_id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)} LIMIT 1`,
      [existing.id, scope.companyId],
    );
    if (history[0]) {
      throw new AccountingError(
        "E_PAYROLL_INVALID_STATE",
        "cannot delete an employee with payroll history; terminate instead",
      );
    }
    await ctx.tx.execute(
      `DELETE FROM payroll_employee_deductions WHERE employee_id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)}`,
      [existing.id, scope.companyId],
    );
    await ctx.tx.execute(
      `DELETE FROM payroll_employees WHERE id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)} AND book_id = ${ph(ctx.tx, 3)}`,
      [existing.id, scope.companyId, scope.bookId],
    );
    return { deleted: true, id: existing.id };
  }

  async getEmployee(input: { companyId?: string; bookId: string; id: string }): Promise<PayrollEmployeeRecord> {
    const scope = readScope(input);
    await requireBook(this.driver, scope);
    return loadEmployee(this.driver, scope, input.id);
  }

  async listEmployees(
    input: PayrollScope & { readonly active?: boolean; readonly status?: string; readonly locationId?: string },
  ): Promise<PayrollEmployeeRecord[]> {
    const scope = readScope(input);
    const params: unknown[] = [scope.companyId, scope.bookId];
    let sql = `SELECT * FROM payroll_employees WHERE company_id = ${ph(this.driver, 1)} AND book_id = ${ph(this.driver, 2)}`;
    if (input.status) {
      params.push(parseStatusEmployee(input.status, "status"));
      sql += ` AND status = ${ph(this.driver, params.length)}`;
    }
    if (input.active !== undefined) {
      params.push(parseStatusEmployee(input.active ? "active" : "inactive", "active"));
      sql += ` AND status = ${ph(this.driver, params.length)}`;
    }
    if (input.locationId) {
      params.push(requiredText(input.locationId, "locationId", 128));
      sql += ` AND location_id = ${ph(this.driver, params.length)}`;
    }
    sql += " ORDER BY emp_no, id";
    const rows = await this.driver.query(sql, params as never[]);
    return rows.map(mapEmployee);
  }

  // -------------------------------------------------------- deduction plans
  async createDeductionPlan(
    ctx: PayrollExecutionContext,
    input: CreateDeductionPlanInput,
  ): Promise<PayrollDeductionPlanRecord> {
    assertContext(ctx);
    const scope = scopeFromInput(ctx, input);
    await requireBook(ctx.tx, scope);
    const id = input.id ? requiredText(input.id, "id", 128) : newId();
    const code = requiredText(input.code, "code", 80);
    const name = requiredText(input.name, "name", 200);
    const category = parseDeductionCategoryValue(input.category);
    const priorityOrder = input.priorityOrder !== undefined ? Number(input.priorityOrder) : 10;
    if (!Number.isInteger(priorityOrder)) throw new AccountingError("E_CLI_ARGS", "priorityOrder must be an integer");
    const employerMatchBps =
      input.employerMatchBps !== undefined
        ? Number(input.employerMatchBps)
        : input.employerMatchPct !== undefined
          ? percentToBps(input.employerMatchPct, "employerMatchPct")
          : 0;
    const employerMatchCapBps =
      input.employerMatchCapBps !== undefined
        ? Number(input.employerMatchCapBps)
        : input.employerMatchCapPct !== undefined
          ? percentToBps(input.employerMatchCapPct, "employerMatchCapPct")
          : 0;
    if (!Number.isInteger(employerMatchBps) || employerMatchBps < 0 || employerMatchBps > 10000) {
      throw new AccountingError("E_CLI_ARGS", "employerMatchBps must be between 0 and 10000");
    }
    if (!Number.isInteger(employerMatchCapBps) || employerMatchCapBps < 0 || employerMatchCapBps > 10000) {
      throw new AccountingError("E_CLI_ARGS", "employerMatchCapBps must be between 0 and 10000");
    }
    const annualLimit = parseOptionalPlanLimit(input);
    const liabilityAccountId = requiredText(input.liabilityAccountId, "liabilityAccountId", 128);
    await requireAccount(ctx.tx, scope, liabilityAccountId, "liabilityAccountId");
    const expenseAccountId = optionalText(input.expenseAccountId, "expenseAccountId", 128);
    if (expenseAccountId) await requireAccount(ctx.tx, scope, expenseAccountId, "expenseAccountId");
    const now = ctx.now.toISOString();
    try {
      await insertRow(ctx.tx, "payroll_deduction_plans", {
        id,
        company_id: scope.companyId,
        book_id: scope.bookId,
        code,
        name,
        category,
        priority_order: priorityOrder,
        exempt_fit: boolParam(ctx.tx, input.exemptFit === true),
        exempt_fica: boolParam(ctx.tx, input.exemptFica === true),
        exempt_la: boolParam(ctx.tx, input.exemptLa === true),
        employer_match_bps: employerMatchBps,
        employer_match_cap_bps: employerMatchCapBps,
        annual_limit_num: annualLimit ? annualLimit.num : null,
        annual_limit_denom: annualLimit ? annualLimit.denom : 1n,
        liability_account_id: liabilityAccountId,
        expense_account_id: expenseAccountId,
        active: boolParam(ctx.tx, input.active !== undefined ? optionalBoolean(input.active, "active")! : true),
        version: 1,
        created_at: now,
        updated_at: now,
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AccountingError("E_CONFLICT", `deduction plan code "${code}" already exists in the active book`);
      }
      throw error;
    }
    return loadDeductionPlan(ctx.tx, scope, id);
  }

  async updateDeductionPlan(
    ctx: PayrollExecutionContext,
    input: UpdateDeductionPlanInput,
  ): Promise<PayrollDeductionPlanRecord> {
    assertContext(ctx);
    const scope = scopeFromInput(ctx, input);
    const existing = await loadDeductionPlan(ctx.tx, scope, input.id);
    if (input.expectedVersion !== undefined && input.expectedVersion !== existing.version) {
      throw new AccountingError("E_CONFLICT", "payroll deduction plan version mismatch; re-fetch and retry");
    }
    const code = input.code !== undefined ? requiredText(input.code, "code", 80) : existing.code;
    const name = input.name !== undefined ? requiredText(input.name, "name", 200) : existing.name;
    const category = input.category !== undefined ? parseDeductionCategoryValue(input.category) : existing.category;
    const priorityOrder =
      input.priorityOrder !== undefined ? Number(input.priorityOrder) : existing.priorityOrder;
    if (!Number.isInteger(priorityOrder)) throw new AccountingError("E_CLI_ARGS", "priorityOrder must be an integer");
    const employerMatchBps =
      input.employerMatchBps !== undefined
        ? Number(input.employerMatchBps)
        : input.employerMatchPct !== undefined
          ? percentToBps(input.employerMatchPct, "employerMatchPct")
          : existing.employerMatchBps;
    const employerMatchCapBps =
      input.employerMatchCapBps !== undefined
        ? Number(input.employerMatchCapBps)
        : input.employerMatchCapPct !== undefined
          ? percentToBps(input.employerMatchCapPct, "employerMatchCapPct")
          : existing.employerMatchCapBps;
    if (!Number.isInteger(employerMatchBps) || employerMatchBps < 0 || employerMatchBps > 10000) {
      throw new AccountingError("E_CLI_ARGS", "employerMatchBps must be between 0 and 10000");
    }
    if (!Number.isInteger(employerMatchCapBps) || employerMatchCapBps < 0 || employerMatchCapBps > 10000) {
      throw new AccountingError("E_CLI_ARGS", "employerMatchCapBps must be between 0 and 10000");
    }
    const limitProvided =
      input.annualLimit !== undefined ||
      input.annualLimitNum !== undefined ||
      input.annualLimitDenom !== undefined;
    const annualLimit = limitProvided ? parseOptionalPlanLimit(input) : existing.annualLimit;
    const liabilityAccountId =
      input.liabilityAccountId !== undefined
        ? requiredText(input.liabilityAccountId, "liabilityAccountId", 128)
        : existing.liabilityAccountId;
    if (input.liabilityAccountId !== undefined) {
      await requireAccount(ctx.tx, scope, liabilityAccountId, "liabilityAccountId");
    }
    const expenseAccountId =
      input.expenseAccountId !== undefined
        ? optionalText(input.expenseAccountId, "expenseAccountId", 128)
        : existing.expenseAccountId;
    if (input.expenseAccountId !== undefined && expenseAccountId) {
      await requireAccount(ctx.tx, scope, expenseAccountId, "expenseAccountId");
    }
    const active =
      input.active !== undefined ? optionalBoolean(input.active, "active")! : existing.active;
    const now = ctx.now.toISOString();
    let result;
    try {
      result = await ctx.tx.execute(
        `UPDATE payroll_deduction_plans SET code = ${ph(ctx.tx, 1)}, name = ${ph(ctx.tx, 2)}, category = ${ph(ctx.tx, 3)}, ` +
          `priority_order = ${ph(ctx.tx, 4)}, exempt_fit = ${ph(ctx.tx, 5)}, exempt_fica = ${ph(ctx.tx, 6)}, exempt_la = ${ph(ctx.tx, 7)}, ` +
          `employer_match_bps = ${ph(ctx.tx, 8)}, employer_match_cap_bps = ${ph(ctx.tx, 9)}, annual_limit_num = ${ph(ctx.tx, 10)}, ` +
          `annual_limit_denom = ${ph(ctx.tx, 11)}, liability_account_id = ${ph(ctx.tx, 12)}, expense_account_id = ${ph(ctx.tx, 13)}, ` +
          `active = ${ph(ctx.tx, 14)}, updated_at = ${ph(ctx.tx, 15)}, version = version + 1 WHERE id = ${ph(ctx.tx, 16)} ` +
          `AND company_id = ${ph(ctx.tx, 17)} AND book_id = ${ph(ctx.tx, 18)} AND version = ${ph(ctx.tx, 19)}`,
        [
          code,
          name,
          category,
          priorityOrder,
          boolParam(ctx.tx, input.exemptFit !== undefined ? input.exemptFit : existing.exemptFit),
          boolParam(ctx.tx, input.exemptFica !== undefined ? input.exemptFica : existing.exemptFica),
          boolParam(ctx.tx, input.exemptLa !== undefined ? input.exemptLa : existing.exemptLa),
          employerMatchBps,
          employerMatchCapBps,
          annualLimit ? annualLimit.num : null,
          annualLimit ? annualLimit.denom : 1n,
          liabilityAccountId,
          expenseAccountId,
          boolParam(ctx.tx, active),
          now,
          existing.id,
          scope.companyId,
          scope.bookId,
          existing.version,
        ],
      );
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AccountingError("E_CONFLICT", `deduction plan code "${code}" already exists in the active book`);
      }
      throw error;
    }
    if (result.affectedRows !== 1) throw new AccountingError("E_CONFLICT", "payroll deduction plan changed concurrently");
    return loadDeductionPlan(ctx.tx, scope, existing.id);
  }

  async getDeductionPlan(input: { companyId?: string; bookId: string; id: string }): Promise<PayrollDeductionPlanRecord> {
    const scope = readScope(input);
    await requireBook(this.driver, scope);
    return loadDeductionPlan(this.driver, scope, input.id);
  }

  async listDeductionPlans(
    input: PayrollScope & { readonly active?: boolean },
  ): Promise<PayrollDeductionPlanRecord[]> {
    const scope = readScope(input);
    const params: unknown[] = [scope.companyId, scope.bookId];
    let sql = `SELECT * FROM payroll_deduction_plans WHERE company_id = ${ph(this.driver, 1)} AND book_id = ${ph(this.driver, 2)}`;
    if (input.active !== undefined) {
      params.push(boolParam(this.driver, input.active));
      sql += ` AND active = ${ph(this.driver, params.length)}`;
    }
    sql += " ORDER BY priority_order, code, id";
    const rows = await this.driver.query(sql, params as never[]);
    return rows.map(mapDeductionPlan);
  }

  // ----------------------------------------------------- employee deductions
  async createEmployeeDeduction(
    ctx: PayrollExecutionContext,
    input: CreateEmployeeDeductionInput,
  ): Promise<PayrollEmployeeDeductionRecord> {
    assertContext(ctx);
    const scope = scopeFromInput(ctx, input);
    const employee = await loadEmployee(ctx.tx, scope, input.employeeId);
    await loadDeductionPlan(ctx.tx, scope, input.planId);
    const mode = parseDeductionModeValue(input.mode);
    const value = parseNonNegativeRat(input.value, "value");
    const active = input.active !== undefined ? optionalBoolean(input.active, "active")! : true;
    const id = input.id ? requiredText(input.id, "id", 128) : newId();
    const now = ctx.now.toISOString();
    try {
      await insertRow(ctx.tx, "payroll_employee_deductions", {
        id,
        company_id: scope.companyId,
        employee_id: employee.id,
        plan_id: input.planId,
        mode,
        ...ratColumns("value", value),
        active: boolParam(ctx.tx, active),
        version: 1,
        created_at: now,
        updated_at: now,
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AccountingError("E_CONFLICT", "employee already has an enrollment for this deduction plan");
      }
      throw error;
    }
    const rows = await ctx.tx.query(
      `SELECT * FROM payroll_employee_deductions WHERE id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)} LIMIT 1`,
      [id, scope.companyId],
    );
    return mapEmployeeDeduction(rows[0]!);
  }

  async updateEmployeeDeduction(
    ctx: PayrollExecutionContext,
    input: UpdateEmployeeDeductionInput,
  ): Promise<PayrollEmployeeDeductionRecord> {
    assertContext(ctx);
    const scope = scopeFromInput(ctx, input);
    const id = requiredText(input.id, "id", 128);
    const rows = await ctx.tx.query(
      `SELECT * FROM payroll_employee_deductions WHERE id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)} LIMIT 1`,
      [id, scope.companyId],
    );
    if (!rows[0]) throw new AccountingError("E_PAYROLL_NOT_FOUND", `payroll employee deduction "${id}" not found`);
    const existing = mapEmployeeDeduction(rows[0]);
    if (input.expectedVersion !== undefined && input.expectedVersion !== existing.version) {
      throw new AccountingError("E_CONFLICT", "payroll employee deduction version mismatch; re-fetch and retry");
    }
    const mode = input.mode !== undefined ? parseDeductionModeValue(input.mode) : existing.mode;
    const value = input.value !== undefined ? parseNonNegativeRat(input.value, "value") : existing.value;
    const active =
      input.active !== undefined ? optionalBoolean(input.active, "active")! : existing.active;
    const now = ctx.now.toISOString();
    const result = await ctx.tx.execute(
      `UPDATE payroll_employee_deductions SET mode = ${ph(ctx.tx, 1)}, value_num = ${ph(ctx.tx, 2)}, value_denom = ${ph(ctx.tx, 3)}, ` +
        `active = ${ph(ctx.tx, 4)}, updated_at = ${ph(ctx.tx, 5)}, version = version + 1 WHERE id = ${ph(ctx.tx, 6)} ` +
        `AND company_id = ${ph(ctx.tx, 7)} AND version = ${ph(ctx.tx, 8)}`,
      [mode, value.num, value.denom, boolParam(ctx.tx, active), now, existing.id, scope.companyId, existing.version],
    );
    if (result.affectedRows !== 1) throw new AccountingError("E_CONFLICT", "payroll employee deduction changed concurrently");
    const updatedRows = await ctx.tx.query(
      `SELECT * FROM payroll_employee_deductions WHERE id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)} LIMIT 1`,
      [existing.id, scope.companyId],
    );
    return mapEmployeeDeduction(updatedRows[0]!);
  }

  async deleteEmployeeDeduction(
    ctx: PayrollExecutionContext,
    id: string,
  ): Promise<{ readonly deleted: true; readonly id: string }> {
    assertContext(ctx);
    const deductionId = requiredText(id, "id", 128);
    const rows = await ctx.tx.query(
      `SELECT ed.id FROM payroll_employee_deductions ed JOIN payroll_deduction_plans p ON p.id = ed.plan_id ` +
        `WHERE ed.id = ${ph(ctx.tx, 1)} AND ed.company_id = ${ph(ctx.tx, 2)} AND p.company_id = ${ph(ctx.tx, 3)} ` +
        `AND p.book_id = ${ph(ctx.tx, 4)} LIMIT 1`,
      [deductionId, ctx.companyId, ctx.companyId, ctx.bookId],
    );
    if (!rows[0]) throw new AccountingError("E_PAYROLL_NOT_FOUND", `payroll employee deduction "${deductionId}" not found`);
    await ctx.tx.execute(
      `DELETE FROM payroll_employee_deductions WHERE id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)}`,
      [deductionId, ctx.companyId],
    );
    return { deleted: true, id: deductionId };
  }

  async listEmployeeDeductions(
    input: PayrollScope & { readonly employeeId?: string },
  ): Promise<PayrollEmployeeDeductionRecord[]> {
    const scope = readScope(input);
    const params: unknown[] = [scope.companyId, scope.companyId, scope.bookId];
    let sql =
      `SELECT ed.* FROM payroll_employee_deductions ed JOIN payroll_deduction_plans p ON p.id = ed.plan_id ` +
      `WHERE ed.company_id = ${ph(this.driver, 1)} AND p.company_id = ${ph(this.driver, 2)} AND p.book_id = ${ph(this.driver, 3)}`;
    if (input.employeeId) {
      params.push(requiredText(input.employeeId, "employeeId", 128));
      sql += ` AND ed.employee_id = ${ph(this.driver, params.length)}`;
    }
    sql += " ORDER BY ed.employee_id, ed.plan_id, ed.id";
    const rows = await this.driver.query(sql, params as never[]);
    return rows.map(mapEmployeeDeduction);
  }

  // ------------------------------------------------------------- schedules
  async createSchedule(
    ctx: PayrollExecutionContext,
    input: CreateScheduleInput,
  ): Promise<PayrollScheduleRecord> {
    assertContext(ctx);
    const scope = scopeFromInput(ctx, input);
    await requireBook(ctx.tx, scope);
    const id = input.id ? requiredText(input.id, "id", 128) : newId();
    const name = requiredText(input.name, "name", 200);
    const frequency = parseFrequency(input.frequency);
    const expectedPeriods = periodCountFor(frequency);
    const periodsPerYear = input.periodsPerYear !== undefined ? Number(input.periodsPerYear) : expectedPeriods;
    if (!Number.isInteger(periodsPerYear) || periodsPerYear !== expectedPeriods) {
      throw new AccountingError("E_CLI_ARGS", `periodsPerYear must be ${expectedPeriods} for ${frequency}`);
    }
    const sutaRateBps =
      input.sutaRateBps !== undefined
        ? Number(input.sutaRateBps)
        : input.sutaRatePct !== undefined
          ? percentToBps(input.sutaRatePct, "sutaRatePct")
          : 240;
    if (!Number.isInteger(sutaRateBps) || sutaRateBps < 0 || sutaRateBps > 10000) {
      throw new AccountingError("E_CLI_ARGS", "sutaRateBps must be between 0 and 10000");
    }
    const sutaEffectiveDate =
      input.sutaEffectiveDate !== undefined
        ? assertIsoDate(input.sutaEffectiveDate, "sutaEffectiveDate")
        : "2026-01-01";
    const accounts = [
      ["wagesExpenseAccountId", input.wagesExpenseAccountId],
      ["employerTaxExpenseAccountId", input.employerTaxExpenseAccountId],
      ["benefitsExpenseAccountId", input.benefitsExpenseAccountId],
      ["taxLiabilityAccountId", input.taxLiabilityAccountId],
      ["deductionsLiabilityAccountId", input.deductionsLiabilityAccountId],
      ["payrollClearingAccountId", input.payrollClearingAccountId],
      ["cashAccountId", input.cashAccountId],
    ] as const;
    for (const [label, accountId] of accounts) {
      await requireAccount(ctx.tx, scope, accountId, label);
    }
    const now = ctx.now.toISOString();
    try {
      await insertRow(ctx.tx, "payroll_schedules", {
        id,
        company_id: scope.companyId,
        book_id: scope.bookId,
        name,
        frequency,
        periods_per_year: periodsPerYear,
        suta_state: optionalText(input.sutaState, "sutaState", 40) ?? "LA",
        suta_rate_bps: sutaRateBps,
        suta_effective_date: sutaEffectiveDate,
        wages_expense_account_id: input.wagesExpenseAccountId,
        employer_tax_expense_account_id: input.employerTaxExpenseAccountId,
        benefits_expense_account_id: input.benefitsExpenseAccountId,
        tax_liability_account_id: input.taxLiabilityAccountId,
        deductions_liability_account_id: input.deductionsLiabilityAccountId,
        payroll_clearing_account_id: input.payrollClearingAccountId,
        cash_account_id: input.cashAccountId,
        active: boolParam(ctx.tx, input.active !== undefined ? optionalBoolean(input.active, "active")! : true),
        version: 1,
        created_at: now,
        updated_at: now,
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AccountingError("E_CONFLICT", `payroll schedule name "${name}" already exists in the active book`);
      }
      throw error;
    }
    return loadSchedule(ctx.tx, scope, id);
  }

  async updateSchedule(
    ctx: PayrollExecutionContext,
    input: UpdateScheduleInput,
  ): Promise<PayrollScheduleRecord> {
    assertContext(ctx);
    const scope = scopeFromInput(ctx, input);
    const existing = await loadSchedule(ctx.tx, scope, input.id);
    if (input.expectedVersion !== undefined && input.expectedVersion !== existing.version) {
      throw new AccountingError("E_CONFLICT", "payroll schedule version mismatch; re-fetch and retry");
    }
    const name = input.name !== undefined ? requiredText(input.name, "name", 200) : existing.name;
    const frequency = input.frequency !== undefined ? parseFrequency(input.frequency) : existing.frequency;
    const expectedPeriods = periodCountFor(frequency);
    const periodsPerYear =
      input.periodsPerYear !== undefined ? Number(input.periodsPerYear) : expectedPeriods;
    if (!Number.isInteger(periodsPerYear) || periodsPerYear !== expectedPeriods) {
      throw new AccountingError("E_CLI_ARGS", `periodsPerYear must be ${expectedPeriods} for ${frequency}`);
    }
    const sutaRateBps =
      input.sutaRateBps !== undefined
        ? Number(input.sutaRateBps)
        : input.sutaRatePct !== undefined
          ? percentToBps(input.sutaRatePct, "sutaRatePct")
          : existing.sutaRateBps;
    if (!Number.isInteger(sutaRateBps) || sutaRateBps < 0 || sutaRateBps > 10000) {
      throw new AccountingError("E_CLI_ARGS", "sutaRateBps must be between 0 and 10000");
    }
    const sutaEffectiveDate =
      input.sutaEffectiveDate !== undefined
        ? assertIsoDate(input.sutaEffectiveDate, "sutaEffectiveDate")
        : existing.sutaEffectiveDate;
    const accountUpdates: Array<[keyof UpdateScheduleInput, keyof PayrollScheduleRecord, string]> = [
      ["wagesExpenseAccountId", "wagesExpenseAccountId", "wagesExpenseAccountId"],
      ["employerTaxExpenseAccountId", "employerTaxExpenseAccountId", "employerTaxExpenseAccountId"],
      ["benefitsExpenseAccountId", "benefitsExpenseAccountId", "benefitsExpenseAccountId"],
      ["taxLiabilityAccountId", "taxLiabilityAccountId", "taxLiabilityAccountId"],
      ["deductionsLiabilityAccountId", "deductionsLiabilityAccountId", "deductionsLiabilityAccountId"],
      ["payrollClearingAccountId", "payrollClearingAccountId", "payrollClearingAccountId"],
      ["cashAccountId", "cashAccountId", "cashAccountId"],
    ];
    const accountIds: Record<string, string> = {
      wagesExpenseAccountId: existing.wagesExpenseAccountId,
      employerTaxExpenseAccountId: existing.employerTaxExpenseAccountId,
      benefitsExpenseAccountId: existing.benefitsExpenseAccountId,
      taxLiabilityAccountId: existing.taxLiabilityAccountId,
      deductionsLiabilityAccountId: existing.deductionsLiabilityAccountId,
      payrollClearingAccountId: existing.payrollClearingAccountId,
      cashAccountId: existing.cashAccountId,
    };
    for (const [inputKey, recordKey, label] of accountUpdates) {
      const value = input[inputKey] !== undefined ? String(input[inputKey]) : String(existing[recordKey]);
      if (input[inputKey] !== undefined) await requireAccount(ctx.tx, scope, value, label);
      accountIds[recordKey] = value;
    }
    const active =
      input.active !== undefined ? optionalBoolean(input.active, "active")! : existing.active;
    const now = ctx.now.toISOString();
    let result;
    try {
      result = await ctx.tx.execute(
        `UPDATE payroll_schedules SET name = ${ph(ctx.tx, 1)}, frequency = ${ph(ctx.tx, 2)}, periods_per_year = ${ph(ctx.tx, 3)}, ` +
          `suta_state = ${ph(ctx.tx, 4)}, suta_rate_bps = ${ph(ctx.tx, 5)}, suta_effective_date = ${ph(ctx.tx, 6)}, ` +
          `wages_expense_account_id = ${ph(ctx.tx, 7)}, employer_tax_expense_account_id = ${ph(ctx.tx, 8)}, ` +
          `benefits_expense_account_id = ${ph(ctx.tx, 9)}, tax_liability_account_id = ${ph(ctx.tx, 10)}, ` +
          `deductions_liability_account_id = ${ph(ctx.tx, 11)}, payroll_clearing_account_id = ${ph(ctx.tx, 12)}, ` +
          `cash_account_id = ${ph(ctx.tx, 13)}, active = ${ph(ctx.tx, 14)}, updated_at = ${ph(ctx.tx, 15)}, version = version + 1 ` +
          `WHERE id = ${ph(ctx.tx, 16)} AND company_id = ${ph(ctx.tx, 17)} AND book_id = ${ph(ctx.tx, 18)} AND version = ${ph(ctx.tx, 19)}`,
        [
          name,
          frequency,
          periodsPerYear,
          input.sutaState !== undefined ? optionalText(input.sutaState, "sutaState", 40) ?? "LA" : existing.sutaState,
          sutaRateBps,
          sutaEffectiveDate,
          accountIds.wagesExpenseAccountId ?? existing.wagesExpenseAccountId,
          accountIds.employerTaxExpenseAccountId ?? existing.employerTaxExpenseAccountId,
          accountIds.benefitsExpenseAccountId ?? existing.benefitsExpenseAccountId,
          accountIds.taxLiabilityAccountId ?? existing.taxLiabilityAccountId,
          accountIds.deductionsLiabilityAccountId ?? existing.deductionsLiabilityAccountId,
          accountIds.payrollClearingAccountId ?? existing.payrollClearingAccountId,
          accountIds.cashAccountId ?? existing.cashAccountId,
          boolParam(ctx.tx, active),
          now,
          existing.id,
          scope.companyId,
          scope.bookId,
          existing.version,
        ],
      );
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AccountingError("E_CONFLICT", `payroll schedule name "${name}" already exists in the active book`);
      }
      throw error;
    }
    if (result.affectedRows !== 1) throw new AccountingError("E_CONFLICT", "payroll schedule changed concurrently");
    return loadSchedule(ctx.tx, scope, existing.id);
  }

  async getSchedule(input: { companyId?: string; bookId: string; id: string }): Promise<PayrollScheduleRecord> {
    const scope = readScope(input);
    await requireBook(this.driver, scope);
    return loadSchedule(this.driver, scope, input.id);
  }

  async listSchedules(input: PayrollScope & { readonly active?: boolean }): Promise<PayrollScheduleRecord[]> {
    const scope = readScope(input);
    const params: unknown[] = [scope.companyId, scope.bookId];
    let sql = `SELECT * FROM payroll_schedules WHERE company_id = ${ph(this.driver, 1)} AND book_id = ${ph(this.driver, 2)}`;
    if (input.active !== undefined) {
      params.push(boolParam(this.driver, input.active));
      sql += ` AND active = ${ph(this.driver, params.length)}`;
    }
    sql += " ORDER BY name, id";
    const rows = await this.driver.query(sql, params as never[]);
    return rows.map(mapSchedule);
  }

  // ------------------------------------------------------------------ runs
  async createRun(
    ctx: PayrollExecutionContext,
    input: CreateRunInput,
    options?: PayrollMutationOptions,
  ): Promise<PayrollRunRecord> {
    assertContext(ctx);
    const scope = scopeFromInput(ctx, input);
    const scheduleId = requiredText(input.scheduleId, "scheduleId", 128);
    const periodStart = assertIsoDate(input.periodStart, "periodStart");
    const periodEnd = assertIsoDate(input.periodEnd, "periodEnd");
    if (periodStart > periodEnd) throw new AccountingError("E_CLI_ARGS", "periodStart must be on or before periodEnd");
    const payDate = assertIsoDate(input.payDate, "payDate");
    const { taxYear, tables: taxTables } = resolveRunTaxYear(input.taxYear, payDate);
    const taxRuleVersion = resolveRunTaxRuleVersion(input.taxRuleVersion, taxTables);
    const memo = optionalText(input.memo, "memo", 1000);
    const requestedRunNumber =
      input.runNumber !== undefined ? requiredText(input.runNumber, "runNumber", 80) : undefined;
    const runKey = ctx.idempotencyKey ? stepKey(ctx, "run") : undefined;
    if (runKey) {
      const existingRows = await ctx.tx.query(
        `SELECT * FROM payroll_runs WHERE book_id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)} AND idempotency_key = ${ph(ctx.tx, 3)} LIMIT 1`,
        [scope.bookId, scope.companyId, runKey],
      );
      if (existingRows[0]) {
        const existing = mapRun(existingRows[0] as Record<string, unknown>);
        const scalarMatches =
          existing.scheduleId === scheduleId &&
          existing.periodStart === periodStart &&
          existing.periodEnd === periodEnd &&
          existing.payDate === payDate &&
          existing.taxYear === taxYear &&
          existing.taxRuleVersion === taxRuleVersion &&
          (existing.memo ?? null) === memo &&
          (requestedRunNumber === undefined || existing.runNumber === requestedRunNumber);
        if (!scalarMatches) {
          throw new AccountingError(
            "E_CONFLICT",
            `idempotency key "${runKey}" was reused with a different payroll run payload`,
            { idempotencyKey: runKey },
          );
        }
        const existingDetails = await loadRunWithDetails(ctx.tx, scope, existing.id);
        const incomingLines = normalizeReplayRunLines(input.lines ?? []);
        const existingLines = normalizedReplayLinesFromRecords(existingDetails.lines ?? []);
        if (!replayRunLinesEqual(incomingLines, existingLines)) {
          throw new AccountingError(
            "E_CONFLICT",
            `idempotency key "${runKey}" was reused with a different payroll run payload`,
            { idempotencyKey: runKey },
          );
        }
        return existingDetails;
      }
    }
    await requireBook(ctx.tx, scope);
    await loadSchedule(ctx.tx, scope, scheduleId);
    const id = input.id ? requiredText(input.id, "id", 128) : newId();
    let runNumber: string;
    if (requestedRunNumber !== undefined) {
      runNumber = requestedRunNumber;
    } else {
      const countRows = await ctx.tx.query(
        `SELECT COUNT(*) AS n FROM payroll_runs WHERE company_id = ${ph(ctx.tx, 1)} AND book_id = ${ph(ctx.tx, 2)} AND tax_year = ${ph(ctx.tx, 3)}`,
        [scope.companyId, scope.bookId, taxYear],
      );
      runNumber = `PR-${taxYear}-${String(Number(countRows[0]?.n ?? 0) + 1).padStart(4, "0")}`;
    }
    const lines = input.lines ?? [];
    const preparedLines = await prepareRunLineRows(ctx, scope, lines);
    const now = ctx.now.toISOString();
    try {
      await insertRow(ctx.tx, "payroll_runs", {
        id,
        company_id: scope.companyId,
        book_id: scope.bookId,
        schedule_id: scheduleId,
        run_number: runNumber,
        tax_year: taxYear,
        tax_rule_version: taxRuleVersion,
        tax_params_snapshot_json: null,
        period_start: periodStart,
        period_end: periodEnd,
        pay_date: payDate,
        accounting_status: "draft",
        payment_status: "not_generated",
        nacha_sha256: null,
        nacha_exported_at: null,
        employee_count: preparedLines.length,
        ...ratColumns("gross", ZERO),
        ...ratColumns("tips", ZERO),
        ...ratColumns("ee_tax", ZERO),
        ...ratColumns("er_tax", ZERO),
        ...ratColumns("deductions", ZERO),
        ...ratColumns("er_benefits", ZERO),
        ...ratColumns("reimbursements", ZERO),
        ...ratColumns("net", ZERO),
        gl_tx_id: null,
        reversal_gl_tx_id: null,
        worm_receipt_id: null,
        created_by: ctx.actorId,
        approved_by: null,
        posted_by: null,
        posted_at: null,
        reversed_by: null,
        reversed_at: null,
        idempotency_key: runKey ?? null,
        memo,
        version: 1,
        created_at: now,
        updated_at: now,
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AccountingError("E_CONFLICT", `payroll run "${runNumber}" or id already exists in the active book`);
      }
      throw error;
    }
    for (const line of preparedLines) {
      await insertPreparedRunLine(ctx.tx, scope, id, line);
    }
    return loadRunWithDetails(ctx.tx, scope, id);
  }

  async updateRun(
    ctx: PayrollExecutionContext,
    input: UpdateRunInput,
    options?: PayrollMutationOptions,
  ): Promise<PayrollRunRecord> {
    assertContext(ctx);
    const scope = scopeFromInput(ctx, input);
    const existingRow = await loadRunRow(ctx.tx, scope, input.id);
    const existing = mapRun(existingRow);
    if (existing.accountingStatus !== "draft" && existing.accountingStatus !== "calculated") {
      throw new AccountingError(
        "E_PAYROLL_INVALID_STATE",
        `payroll run in accounting_status "${existing.accountingStatus}" is immutable`,
      );
    }
    const expectedVersion = input.expectedVersion ?? options?.expectedVersion ?? existing.version;
    if (expectedVersion !== existing.version) {
      throw new AccountingError("E_CONFLICT", "payroll run version mismatch; re-fetch and retry");
    }
    const scheduleId =
      input.scheduleId !== undefined ? requiredText(input.scheduleId, "scheduleId", 128) : existing.scheduleId;
    if (input.scheduleId !== undefined) await loadSchedule(ctx.tx, scope, scheduleId);
    const periodStart =
      input.periodStart !== undefined ? assertIsoDate(input.periodStart, "periodStart") : existing.periodStart;
    const periodEnd =
      input.periodEnd !== undefined ? assertIsoDate(input.periodEnd, "periodEnd") : existing.periodEnd;
    if (periodStart > periodEnd) throw new AccountingError("E_CLI_ARGS", "periodStart must be on or before periodEnd");
    const payDate = input.payDate !== undefined ? assertIsoDate(input.payDate, "payDate") : existing.payDate;
    const payDateYear = payDateTaxYear(payDate);
    if (input.taxYear !== undefined && Number(input.taxYear) !== payDateYear) {
      throw new AccountingError("E_CLI_ARGS", "taxYear must match payDate calendar year", {
        taxYear: input.taxYear,
        payDate,
        payDateYear,
      });
    }
    if (input.taxYear === undefined && input.payDate === undefined && existing.taxYear !== payDateYear) {
      throw new AccountingError("E_CLI_ARGS", "taxYear must match payDate calendar year", {
        taxYear: existing.taxYear,
        payDate,
        payDateYear,
      });
    }
    const taxYear =
      input.taxYear !== undefined
        ? Number(input.taxYear)
        : input.payDate !== undefined
          ? payDateYear
          : existing.taxYear;
    if (!Number.isInteger(taxYear) || taxYear < 2000 || taxYear > 2100) {
      throw new AccountingError("E_CLI_ARGS", "taxYear must be a four-digit year");
    }
    const taxTables = getTaxTablesForYear(taxYear);
    const taxRuleVersion =
      input.taxRuleVersion !== undefined
        ? resolveRunTaxRuleVersion(input.taxRuleVersion, taxTables)
        : taxTables.taxRuleVersion;
    const memo = input.memo !== undefined ? optionalText(input.memo, "memo", 1000) : existing.memo;
    const editingLines = input.lines !== undefined;
    const taxYearChanged =
      taxYear !== existing.taxYear || taxRuleVersion !== existing.taxRuleVersion;
    let preparedLines: PreparedRunLine[] | null = null;
    if (editingLines) {
      preparedLines = await prepareRunLineRows(ctx, scope, input.lines ?? []);
    }
    const resetToDraft =
      (editingLines || taxYearChanged) && existing.accountingStatus === "calculated";
    const nextAccountingStatus = resetToDraft ? "draft" : existing.accountingStatus;
    const nextSnapshot = resetToDraft ? null : existingRow.tax_params_snapshot_json ?? null;
    const nextGross = resetToDraft ? ZERO : existing.gross;
    const nextTips = resetToDraft ? ZERO : existing.tips;
    const nextEeTax = resetToDraft ? ZERO : existing.eeTax;
    const nextErTax = resetToDraft ? ZERO : existing.erTax;
    const nextDeductions = resetToDraft ? ZERO : existing.deductions;
    const nextErBenefits = resetToDraft ? ZERO : existing.erBenefits;
    const nextReimbursements = resetToDraft ? ZERO : existing.reimbursements;
    const nextNet = resetToDraft ? ZERO : existing.net;
    const employeeCount = preparedLines ? preparedLines.length : existing.employeeCount;
    if (resetToDraft) {
      await ctx.tx.execute(
        `DELETE FROM payroll_run_tax_lines WHERE run_id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)}`,
        [existing.id, scope.companyId],
      );
    }
    if (preparedLines) {
      await ctx.tx.execute(
        `DELETE FROM payroll_run_lines WHERE run_id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)}`,
        [existing.id, scope.companyId],
      );
      for (const line of preparedLines) {
        await insertPreparedRunLine(ctx.tx, scope, existing.id, line);
      }
    }
    const now = ctx.now.toISOString();
    let result;
    try {
      result = await ctx.tx.execute(
        `UPDATE payroll_runs SET schedule_id = ${ph(ctx.tx, 1)}, run_number = ${ph(ctx.tx, 2)}, tax_year = ${ph(ctx.tx, 3)}, ` +
          `tax_rule_version = ${ph(ctx.tx, 4)}, tax_params_snapshot_json = ${ph(ctx.tx, 5)}, period_start = ${ph(ctx.tx, 6)}, ` +
          `period_end = ${ph(ctx.tx, 7)}, pay_date = ${ph(ctx.tx, 8)}, accounting_status = ${ph(ctx.tx, 9)}, ` +
          `employee_count = ${ph(ctx.tx, 10)}, gross_num = ${ph(ctx.tx, 11)}, gross_denom = ${ph(ctx.tx, 12)}, ` +
          `tips_num = ${ph(ctx.tx, 13)}, tips_denom = ${ph(ctx.tx, 14)}, ee_tax_num = ${ph(ctx.tx, 15)}, ee_tax_denom = ${ph(ctx.tx, 16)}, ` +
          `er_tax_num = ${ph(ctx.tx, 17)}, er_tax_denom = ${ph(ctx.tx, 18)}, deductions_num = ${ph(ctx.tx, 19)}, deductions_denom = ${ph(ctx.tx, 20)}, ` +
          `er_benefits_num = ${ph(ctx.tx, 21)}, er_benefits_denom = ${ph(ctx.tx, 22)}, reimbursements_num = ${ph(ctx.tx, 23)}, ` +
          `reimbursements_denom = ${ph(ctx.tx, 24)}, net_num = ${ph(ctx.tx, 25)}, net_denom = ${ph(ctx.tx, 26)}, ` +
          `memo = ${ph(ctx.tx, 27)}, updated_at = ${ph(ctx.tx, 28)}, version = version + 1 ` +
          `WHERE id = ${ph(ctx.tx, 29)} AND company_id = ${ph(ctx.tx, 30)} AND book_id = ${ph(ctx.tx, 31)} AND version = ${ph(ctx.tx, 32)}`,
        [
          scheduleId,
          input.runNumber !== undefined ? requiredText(input.runNumber, "runNumber", 80) : existing.runNumber,
          taxYear,
          taxRuleVersion,
          nextSnapshot === null ? null : typeof nextSnapshot === "string" ? nextSnapshot : JSON.stringify(nextSnapshot),
          periodStart,
          periodEnd,
          payDate,
          nextAccountingStatus,
          employeeCount,
          nextGross.num,
          nextGross.denom,
          nextTips.num,
          nextTips.denom,
          nextEeTax.num,
          nextEeTax.denom,
          nextErTax.num,
          nextErTax.denom,
          nextDeductions.num,
          nextDeductions.denom,
          nextErBenefits.num,
          nextErBenefits.denom,
          nextReimbursements.num,
          nextReimbursements.denom,
          nextNet.num,
          nextNet.denom,
          memo,
          now,
          existing.id,
          scope.companyId,
          scope.bookId,
          existing.version,
        ],
      );
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AccountingError("E_CONFLICT", "payroll run number already exists in the active book");
      }
      throw error;
    }
    if (result.affectedRows !== 1) throw new AccountingError("E_CONFLICT", "payroll run changed concurrently");
    return loadRunWithDetails(ctx.tx, scope, existing.id);
  }

  async updateRunLines(
    ctx: PayrollExecutionContext,
    runId: string,
    lines: readonly RunLineInput[],
    options?: PayrollMutationOptions & { readonly expectedVersion?: number },
  ): Promise<PayrollRunRecord> {
    return this.updateRun(
      ctx,
      {
        id: runId,
        lines,
        ...(options?.expectedVersion !== undefined ? { expectedVersion: options.expectedVersion } : {}),
      },
      options,
    );
  }

  async cancelRun(
    ctx: PayrollExecutionContext,
    runId: string,
    options?: PayrollMutationOptions & { readonly expectedVersion?: number },
  ): Promise<PayrollRunRecord> {
    assertContext(ctx);
    const scope = { companyId: ctx.companyId, bookId: ctx.bookId };
    const run = mapRun(await loadRunRow(ctx.tx, scope, runId));
    if (run.accountingStatus === "cancelled") return loadRunWithDetails(ctx.tx, scope, run.id);
    if (!["draft", "calculated", "approved"].includes(run.accountingStatus)) {
      throw new AccountingError(
        "E_PAYROLL_INVALID_STATE",
        `payroll run in accounting_status "${run.accountingStatus}" cannot be cancelled`,
      );
    }
    const expectedVersion = options?.expectedVersion ?? run.version;
    if (expectedVersion !== run.version) {
      throw new AccountingError("E_CONFLICT", "payroll run version mismatch; re-fetch and retry");
    }
    const now = ctx.now.toISOString();
    const update = await ctx.tx.execute(
      `UPDATE payroll_runs SET accounting_status = 'cancelled', updated_at = ${ph(ctx.tx, 1)}, version = version + 1 ` +
        `WHERE id = ${ph(ctx.tx, 2)} AND company_id = ${ph(ctx.tx, 3)} AND book_id = ${ph(ctx.tx, 4)} ` +
        `AND version = ${ph(ctx.tx, 5)} AND accounting_status IN ('draft', 'calculated', 'approved')`,
      [now, run.id, scope.companyId, scope.bookId, run.version],
    );
    if (update.affectedRows !== 1) throw new AccountingError("E_CONFLICT", "payroll run changed concurrently while cancelling");
    await appendAuditEventInTransaction(ctx, {
      companyId: scope.companyId,
      actorId: ctx.actorId,
      actorRole: options?.actorRoles?.[0] ?? null,
      eventType: "payroll.cancelled",
      objType: "payroll_run",
      objId: run.id,
      summary: { runId: run.id, previousAccountingStatus: run.accountingStatus, accountingStatus: "cancelled", actorId: ctx.actorId },
    });
    return loadRunWithDetails(ctx.tx, scope, run.id);
  }

  async calculateRun(
    ctx: PayrollExecutionContext,
    runId: string,
    options?: PayrollMutationOptions,
  ): Promise<PayrollRunRecord> {
    assertContext(ctx);
    const scope = { companyId: ctx.companyId, bookId: ctx.bookId };
    const runRow = await loadRunRow(ctx.tx, scope, runId);
    const run = mapRun(runRow);
    const runTaxTables = assertRunTaxYearIntegrity(run);
    if (run.accountingStatus !== "draft" && run.accountingStatus !== "calculated") {
      throw new AccountingError(
        "E_PAYROLL_INVALID_STATE",
        `payroll run in accounting_status "${run.accountingStatus}" cannot be recalculated`,
      );
    }
    const expectedVersion = options?.expectedVersion ?? run.version;
    if (expectedVersion !== run.version) {
      throw new AccountingError("E_CONFLICT", "payroll run version mismatch; re-fetch and retry");
    }
    const schedule = await loadSchedule(ctx.tx, scope, run.scheduleId);
    const lineRows = await ctx.tx.query(
      `SELECT * FROM payroll_run_lines WHERE run_id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)} ORDER BY employee_id, id`,
      [run.id, scope.companyId],
    );
    const priorYtdMap = await loadPriorYtd(ctx.tx, scope, run.taxYear);
    const calcTotals = {
      gross: ZERO,
      tips: ZERO,
      eeTax: ZERO,
      erTax: ZERO,
      deductions: ZERO,
      erBenefits: ZERO,
      reimbursements: ZERO,
      net: ZERO,
    };
    const computed: Array<{
      readonly lineRow: Record<string, unknown>;
      readonly input: PayrollLineInput;
      readonly result: ReturnType<typeof calculatePayrollLine>;
    }> = [];
    for (const row of lineRows) {
      const line = mapRunLine(row);
      const employeeRaw = await loadEmployeeRawRow(ctx.tx, scope, line.employeeId);
      const employeeRow = mapEmployee(employeeRaw);
      const deductions = await loadEmployeeDeductionInputs(ctx.tx, scope, employeeRow.id);
      const lineInput: PayrollLineInput = {
        employee: {
          id: employeeRow.id,
          empNo: employeeRow.empNo,
          fullName: employeeRow.fullName,
          payType: employeeRow.payType,
          flsaExempt: employeeRow.flsaExempt,
          rate: employeeRow.rate,
          workState: employeeRow.workState,
          paymentMethod: employeeRow.paymentMethod,
          filingStatus: employeeRow.filingStatus,
          w4Step2Higher: employeeRow.w4Step2Higher,
          w4Step3Dependents: employeeRow.w4Step3Dependents,
          w4Step4aOtherIncome: employeeRow.w4Step4aOtherIncome,
          w4Step4bDeductions: employeeRow.w4Step4bDeductions,
          extraWithholding: employeeRow.extraWithholding,
          laFilingStatus: employeeRow.laFilingStatus,
          commissionPlanBps: employeeRow.commissionPlanBps,
          deductions,
        },
        regularHours: line.regularHours,
        otHours: line.otHours,
        dtHours: line.dtHours,
        cashTips: line.cashTips,
        chargedTips: line.chargedTips,
        bonus: line.bonus,
        commission: line.commission,
        reimbursement: line.reimbursement,
        frequency: schedule.frequency,
        periodsPerYear: schedule.periodsPerYear,
        sutaRateBps: schedule.sutaRateBps,
        taxYear: run.taxYear,
        taxRuleVersion: run.taxRuleVersion,
        ...(priorYtdMap.get(employeeRow.id)
          ? { priorYtd: priorYtdMap.get(employeeRow.id)! }
          : {}),
      };
      const result = calculatePayrollLine(lineInput);
      computed.push({ lineRow: row as Record<string, unknown>, input: lineInput, result });
    }
    await ctx.tx.execute(
      `DELETE FROM payroll_run_tax_lines WHERE run_id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)}`,
      [run.id, scope.companyId],
    );
    const now = ctx.now.toISOString();
    for (const entry of computed) {
      const lineId = rowString(entry.lineRow.id);
      const result = entry.result;
      await ctx.tx.execute(
        `UPDATE payroll_run_lines SET tip_makeup_num = ${ph(ctx.tx, 1)}, tip_makeup_denom = ${ph(ctx.tx, 2)}, ` +
          `fica_tip_credit_num = ${ph(ctx.tx, 3)}, fica_tip_credit_denom = ${ph(ctx.tx, 4)}, gross_num = ${ph(ctx.tx, 5)}, gross_denom = ${ph(ctx.tx, 6)}, ` +
          `pretax_ded_num = ${ph(ctx.tx, 7)}, pretax_ded_denom = ${ph(ctx.tx, 8)}, posttax_ded_num = ${ph(ctx.tx, 9)}, posttax_ded_denom = ${ph(ctx.tx, 10)}, ` +
          `er_benefit_num = ${ph(ctx.tx, 11)}, er_benefit_denom = ${ph(ctx.tx, 12)}, ee_tax_num = ${ph(ctx.tx, 13)}, ee_tax_denom = ${ph(ctx.tx, 14)}, ` +
          `er_tax_num = ${ph(ctx.tx, 15)}, er_tax_denom = ${ph(ctx.tx, 16)}, net_num = ${ph(ctx.tx, 17)}, net_denom = ${ph(ctx.tx, 18)}, ` +
          `ytd_gross_num = ${ph(ctx.tx, 19)}, ytd_gross_denom = ${ph(ctx.tx, 20)}, deductions_json = ${ph(ctx.tx, 21)} ` +
          `WHERE id = ${ph(ctx.tx, 22)} AND run_id = ${ph(ctx.tx, 23)} AND company_id = ${ph(ctx.tx, 24)}`,
        [
          result.tipMakeup.num,
          result.tipMakeup.denom,
          result.ficaTipCredit.num,
          result.ficaTipCredit.denom,
          result.gross.num,
          result.gross.denom,
          result.pretaxDed.num,
          result.pretaxDed.denom,
          result.posttaxDed.num,
          result.posttaxDed.denom,
          result.erBenefit.num,
          result.erBenefit.denom,
          result.eeTax.num,
          result.eeTax.denom,
          result.erTax.num,
          result.erTax.denom,
          result.net.num,
          result.net.denom,
          result.ytdGross.num,
          result.ytdGross.denom,
          JSON.stringify(serializeDeductions(result.deductions)),
          lineId,
          run.id,
          scope.companyId,
        ],
      );
      for (const tax of result.taxLines) {
        await insertRow(ctx.tx, "payroll_run_tax_lines", {
          id: newId(),
          company_id: scope.companyId,
          run_id: run.id,
          run_line_id: lineId,
          employee_id: rowString(entry.lineRow.employee_id),
          tax_code: tax.taxCode,
          payer: tax.payer,
          ...ratColumns("taxable_wages", tax.taxableWages),
          ...ratColumns("prior_ytd_wages", tax.priorYtdWages),
          ...ratColumns("tax_amount", tax.taxAmount),
        });
      }
      calcTotals.gross = add(calcTotals.gross, result.gross, "run gross");
      calcTotals.tips = add(calcTotals.tips, result.tips, "run tips");
      calcTotals.eeTax = add(calcTotals.eeTax, result.eeTax, "run ee tax");
      calcTotals.erTax = add(calcTotals.erTax, result.erTax, "run er tax");
      calcTotals.deductions = add(calcTotals.deductions, result.totalDeductions, "run deductions");
      calcTotals.erBenefits = add(calcTotals.erBenefits, result.erBenefit, "run er benefits");
      calcTotals.reimbursements = add(calcTotals.reimbursements, result.reimbursement, "run reimbursements");
      calcTotals.net = add(calcTotals.net, result.net, "run net");
    }
    const snapshot = createTaxParamsSnapshot({
      taxYear: run.taxYear,
      generatedAt: now,
      sutaRateBps: schedule.sutaRateBps,
    });
    const update = await ctx.tx.execute(
      `UPDATE payroll_runs SET tax_rule_version = ${ph(ctx.tx, 1)}, tax_params_snapshot_json = ${ph(ctx.tx, 2)}, ` +
        `accounting_status = 'calculated', employee_count = ${ph(ctx.tx, 3)}, ` +
        `gross_num = ${ph(ctx.tx, 4)}, gross_denom = ${ph(ctx.tx, 5)}, tips_num = ${ph(ctx.tx, 6)}, tips_denom = ${ph(ctx.tx, 7)}, ` +
        `ee_tax_num = ${ph(ctx.tx, 8)}, ee_tax_denom = ${ph(ctx.tx, 9)}, er_tax_num = ${ph(ctx.tx, 10)}, er_tax_denom = ${ph(ctx.tx, 11)}, ` +
        `deductions_num = ${ph(ctx.tx, 12)}, deductions_denom = ${ph(ctx.tx, 13)}, er_benefits_num = ${ph(ctx.tx, 14)}, er_benefits_denom = ${ph(ctx.tx, 15)}, ` +
        `reimbursements_num = ${ph(ctx.tx, 16)}, reimbursements_denom = ${ph(ctx.tx, 17)}, net_num = ${ph(ctx.tx, 18)}, net_denom = ${ph(ctx.tx, 19)}, ` +
        `updated_at = ${ph(ctx.tx, 20)}, version = version + 1 ` +
        `WHERE id = ${ph(ctx.tx, 21)} AND company_id = ${ph(ctx.tx, 22)} AND book_id = ${ph(ctx.tx, 23)} AND version = ${ph(ctx.tx, 24)} ` +
        `AND accounting_status IN ('draft', 'calculated')`,
      [
        runTaxTables.taxRuleVersion,
        JSON.stringify(snapshot),
        computed.length,
        calcTotals.gross.num,
        calcTotals.gross.denom,
        calcTotals.tips.num,
        calcTotals.tips.denom,
        calcTotals.eeTax.num,
        calcTotals.eeTax.denom,
        calcTotals.erTax.num,
        calcTotals.erTax.denom,
        calcTotals.deductions.num,
        calcTotals.deductions.denom,
        calcTotals.erBenefits.num,
        calcTotals.erBenefits.denom,
        calcTotals.reimbursements.num,
        calcTotals.reimbursements.denom,
        calcTotals.net.num,
        calcTotals.net.denom,
        now,
        run.id,
        scope.companyId,
        scope.bookId,
        run.version,
      ],
    );
    if (update.affectedRows !== 1) {
      throw new AccountingError("E_CONFLICT", "payroll run changed concurrently while calculating");
    }
    return loadRunWithDetails(ctx.tx, scope, run.id);
  }

  async approveRun(
    ctx: PayrollExecutionContext,
    runId: string,
    options?: PayrollMutationOptions & { readonly expectedVersion?: number },
  ): Promise<PayrollRunRecord> {
    assertContext(ctx);
    const scope = { companyId: ctx.companyId, bookId: ctx.bookId };
    const runRow = await loadRunRow(ctx.tx, scope, runId);
    const run = mapRun(runRow);
    assertRunTaxYearIntegrity(run);
    if (run.accountingStatus === "approved") return loadRunWithDetails(ctx.tx, scope, run.id);
    if (run.accountingStatus !== "calculated") {
      throw new AccountingError(
        "E_PAYROLL_INVALID_STATE",
        `payroll run must be calculated before approval (current: ${run.accountingStatus})`,
      );
    }
    const expectedVersion = options?.expectedVersion ?? run.version;
    if (expectedVersion !== run.version) {
      throw new AccountingError("E_CONFLICT", "payroll run version mismatch; re-fetch and retry");
    }
    await assertPayrollSoD(ctx, run, options, "approve");
    const schedule = await loadSchedule(ctx.tx, scope, run.scheduleId);
    const snapshotJson =
      runRow.tax_params_snapshot_json !== null && runRow.tax_params_snapshot_json !== undefined
        ? typeof runRow.tax_params_snapshot_json === "string"
          ? runRow.tax_params_snapshot_json
          : JSON.stringify(runRow.tax_params_snapshot_json)
        : JSON.stringify(
            createTaxParamsSnapshot({
              taxYear: run.taxYear,
              generatedAt: ctx.now.toISOString(),
              sutaRateBps: schedule.sutaRateBps,
            }),
          );
    const now = ctx.now.toISOString();
    const update = await ctx.tx.execute(
      `UPDATE payroll_runs SET accounting_status = 'approved', approved_by = ${ph(ctx.tx, 1)}, ` +
        `tax_params_snapshot_json = ${ph(ctx.tx, 2)}, updated_at = ${ph(ctx.tx, 3)}, version = version + 1 ` +
        `WHERE id = ${ph(ctx.tx, 4)} AND company_id = ${ph(ctx.tx, 5)} AND book_id = ${ph(ctx.tx, 6)} ` +
        `AND version = ${ph(ctx.tx, 7)} AND accounting_status = 'calculated'`,
      [ctx.actorId, snapshotJson, now, run.id, scope.companyId, scope.bookId, run.version],
    );
    if (update.affectedRows !== 1) {
      throw new AccountingError("E_CONFLICT", "payroll run changed concurrently while approving");
    }
    return loadRunWithDetails(ctx.tx, scope, run.id);
  }

  async setPaymentStatus(
    ctx: PayrollExecutionContext,
    runId: string,
    nextStatus: string,
    options?: PayrollMutationOptions & { readonly expectedVersion?: number },
  ): Promise<PayrollRunRecord> {
    assertContext(ctx);
    const scope = { companyId: ctx.companyId, bookId: ctx.bookId };
    const run = mapRun(await loadRunRow(ctx.tx, scope, runId));
    const target = enumValue(
      nextStatus,
      ["not_generated", "generated", "exported", "submitted", "settled", "rejected", "voided"] as const,
      "paymentStatus",
    );
    const transitions: Record<string, readonly string[]> = {
      not_generated: ["generated", "voided"],
      generated: ["exported", "voided"],
      exported: ["submitted"],
      submitted: ["settled", "rejected"],
      settled: [],
      rejected: [],
      voided: [],
    };
    if (!(transitions[run.paymentStatus] ?? []).includes(target)) {
      throw new AccountingError(
        "E_PAYROLL_INVALID_STATE",
        `invalid payroll payment_status transition ${run.paymentStatus} -> ${target}`,
      );
    }
    const expectedVersion = options?.expectedVersion ?? run.version;
    if (expectedVersion !== run.version) {
      throw new AccountingError("E_CONFLICT", "payroll run version mismatch; re-fetch and retry");
    }
    const update = await ctx.tx.execute(
      `UPDATE payroll_runs SET payment_status = ${ph(ctx.tx, 1)}, updated_at = ${ph(ctx.tx, 2)}, version = version + 1 ` +
        `WHERE id = ${ph(ctx.tx, 3)} AND company_id = ${ph(ctx.tx, 4)} AND book_id = ${ph(ctx.tx, 5)} ` +
        `AND version = ${ph(ctx.tx, 6)} AND payment_status = ${ph(ctx.tx, 7)}`,
      [target, ctx.now.toISOString(), run.id, scope.companyId, scope.bookId, run.version, run.paymentStatus],
    );
    if (update.affectedRows !== 1) throw new AccountingError("E_CONFLICT", "payroll run changed concurrently");
    return loadRunWithDetails(ctx.tx, scope, run.id);
  }

  async postRun(
    ctx: PayrollExecutionContext,
    runId: string,
    options?: PayrollMutationOptions & { readonly expectedVersion?: number },
  ): Promise<PayrollPostResult> {
    assertContext(ctx);
    const scope = { companyId: ctx.companyId, bookId: ctx.bookId };
    const runRow = await loadRunRow(ctx.tx, scope, runId);
    const run = mapRun(runRow);
    assertRunTaxYearIntegrity(run);
    if (run.accountingStatus === "posted") {
      const glId = run.glTxId;
      if (!glId) throw new AccountingError("E_PAYROLL_INVALID_STATE", "posted payroll run is missing gl_tx_id");
      const txRows = await ctx.tx.query(
        `SELECT status FROM transactions WHERE id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)} AND book_id = ${ph(ctx.tx, 3)} LIMIT 1`,
        [glId, scope.companyId, scope.bookId],
      );
      return {
        run: await loadRunWithDetails(ctx.tx, scope, run.id),
        glTransaction: { id: glId, status: rowString(txRows[0]?.status ?? "posted") },
        wormReceiptId: run.wormReceiptId,
        replayed: true,
      };
    }
    if (run.accountingStatus === "reversed") {
      throw new AccountingError("E_PAYROLL_INVALID_STATE", "reversed payroll run cannot be posted again");
    }
    if (run.accountingStatus !== "approved") {
      throw new AccountingError(
        "E_PAYROLL_INVALID_STATE",
        `payroll run must be approved before posting (current: ${run.accountingStatus})`,
      );
    }
    const expectedVersion = options?.expectedVersion ?? run.version;
    if (expectedVersion !== run.version) {
      throw new AccountingError("E_CONFLICT", "payroll run version mismatch; re-fetch and retry");
    }
    await assertPayrollSoD(ctx, run, options, "post");
    if (!this.accountingStore) {
      throw new AccountingError("E_CLI_ARGS", "AccountingStore is required to post payroll GL");
    }
    const schedule = await loadSchedule(ctx.tx, scope, run.scheduleId);
    const currencyId = await defaultCurrencyId(ctx.tx, scope.companyId);
    const wagesDebit = add(run.gross, run.reimbursements, "wages debit");
    const erTaxDebit = run.erTax;
    const benefitsDebit = run.erBenefits;
    const taxCredit = neg(add(run.eeTax, run.erTax, "tax liability"));
    const deductionsCredit = neg(add(run.deductions, run.erBenefits, "deductions and benefits liability"));
    const clearingCredit = neg(run.net);
    const rawSplits: Array<{ accountId: string; value: Rat; memo?: string }> = [
      { accountId: schedule.wagesExpenseAccountId, value: wagesDebit, memo: "Payroll wages and reimbursements" },
      { accountId: schedule.employerTaxExpenseAccountId, value: erTaxDebit, memo: "Employer payroll taxes" },
      { accountId: schedule.benefitsExpenseAccountId, value: benefitsDebit, memo: "Employer benefits" },
      { accountId: schedule.taxLiabilityAccountId, value: taxCredit, memo: "Payroll tax liabilities" },
      { accountId: schedule.deductionsLiabilityAccountId, value: deductionsCredit, memo: "Payroll deductions and benefits withheld" },
      { accountId: schedule.payrollClearingAccountId, value: clearingCredit, memo: "Payroll net clearing" },
    ];
    const splits = rawSplits.filter((split) => split.value.num !== 0n);
    if (splits.length < 2) {
      throw new AccountingError("E_PAYROLL_INVALID_STATE", "payroll run has no balanced GL postings to create");
    }
    const glKey = deterministicStepKey(ctx, `payroll-run-${run.id}`, "post:gl");
    const glTx = await this.accountingStore.createTransactionInTransaction(
      ctx.tx,
      {
        companyId: scope.companyId,
        bookId: scope.bookId,
        currencyId,
        postDate: options?.postDate ?? run.payDate,
        description: `Payroll run ${run.runNumber}`,
        num: run.runNumber,
        status: "posted",
        idempotencyKey: glKey,
        createdBy: run.createdBy,
        approvedBy: run.approvedBy,
        postedBy: ctx.actorId,
        splits: splits.map((split) => ({
          accountId: split.accountId,
          valueNum: split.value.num,
          valueDenom: split.value.denom,
          ...(split.memo ? { memo: split.memo } : {}),
        })),
      },
      this.mutationOptions(options),
    );
    const now = ctx.now.toISOString();
    let wormReceiptId: string | null = null;
    if (this.accountingStore.appendWormEventInTransaction && this.mutationOptions(options).wormSchema) {
      const worm = await this.accountingStore.appendWormEventInTransaction(ctx.tx, {
        companyId: scope.companyId,
        bookId: scope.bookId,
        eventType: "payroll.posted",
        objId: run.id,
        occurredAt: now,
        payload: {
          runId: run.id,
          companyId: scope.companyId,
          bookId: scope.bookId,
          runNumber: run.runNumber,
          taxYear: run.taxYear,
          periodStart: run.periodStart,
          periodEnd: run.periodEnd,
          payDate: run.payDate,
          accountingStatus: "posted",
          paymentStatus: run.paymentStatus,
          employeeCount: run.employeeCount,
          gross: wireRat(run.gross),
          tips: wireRat(run.tips),
          eeTax: wireRat(run.eeTax),
          erTax: wireRat(run.erTax),
          deductions: wireRat(run.deductions),
          erBenefits: wireRat(run.erBenefits),
          reimbursements: wireRat(run.reimbursements),
          net: wireRat(run.net),
          glTxId: glTx.id,
          approvedBy: run.approvedBy,
          postedBy: ctx.actorId,
          piiRedacted: true,
        },
      });
      wormReceiptId = worm?.id ?? null;
    }
    const update = await ctx.tx.execute(
      `UPDATE payroll_runs SET accounting_status = 'posted', gl_tx_id = ${ph(ctx.tx, 1)}, posted_by = ${ph(ctx.tx, 2)}, ` +
        `posted_at = ${ph(ctx.tx, 3)}, worm_receipt_id = ${ph(ctx.tx, 4)}, updated_at = ${ph(ctx.tx, 5)}, version = version + 1 ` +
        `WHERE id = ${ph(ctx.tx, 6)} AND company_id = ${ph(ctx.tx, 7)} AND book_id = ${ph(ctx.tx, 8)} ` +
        `AND version = ${ph(ctx.tx, 9)} AND accounting_status = 'approved'`,
      [glTx.id, ctx.actorId, now, wormReceiptId, now, run.id, scope.companyId, scope.bookId, run.version],
    );
    if (update.affectedRows !== 1) {
      throw new AccountingError("E_CONFLICT", "payroll run changed concurrently while posting");
    }
    const lineRows = await ctx.tx.query(
      `SELECT DISTINCT employee_id FROM payroll_run_lines WHERE run_id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)} ORDER BY employee_id`,
      [run.id, scope.companyId],
    );
    const employeeIds = lineRows.map((row) => rowString(row.employee_id));
    if (this.integrationPort?.onPostPayrollRun) {
      await this.integrationPort.onPostPayrollRun(
        ctx,
        { runId: run.id, employeeIds, run: { ...run, accountingStatus: "posted", glTxId: glTx.id, wormReceiptId } },
      );
    } else {
      await postPayrollProjectIntegrations(ctx.tx, scope, run.id, employeeIds, ctx.now);
    }
    return {
      run: await loadRunWithDetails(ctx.tx, scope, run.id),
      glTransaction: { id: glTx.id, status: glTx.status },
      wormReceiptId,
      replayed: false,
    };
  }

  async reverseRun(
    ctx: PayrollExecutionContext,
    runId: string,
    options?: PayrollMutationOptions & { readonly expectedVersion?: number },
  ): Promise<PayrollReverseResult> {
    assertContext(ctx);
    const scope = { companyId: ctx.companyId, bookId: ctx.bookId };
    const runRow = await loadRunRow(ctx.tx, scope, runId);
    const run = mapRun(runRow);
    if (run.accountingStatus === "reversed") {
      const glId = run.reversalGlTxId;
      if (!glId) throw new AccountingError("E_PAYROLL_INVALID_STATE", "reversed payroll run is missing reversal_gl_tx_id");
      return {
        run: await loadRunWithDetails(ctx.tx, scope, run.id),
        glTransaction: { id: glId, status: "posted" },
        wormReceiptId: run.wormReceiptId,
        replayed: true,
        commissionsStatus: "unchanged",
      };
    }
    if (run.accountingStatus !== "posted") {
      throw new AccountingError(
        "E_PAYROLL_INVALID_STATE",
        `only posted payroll runs can be reversed (current: ${run.accountingStatus})`,
      );
    }
    const expectedVersion = options?.expectedVersion ?? run.version;
    if (expectedVersion !== run.version) {
      throw new AccountingError("E_CONFLICT", "payroll run version mismatch; re-fetch and retry");
    }
    if (!this.accountingStore) {
      throw new AccountingError("E_CLI_ARGS", "AccountingStore is required to reverse payroll GL");
    }
    await assertPayrollSoD(ctx, run, options, "reverse");
    const postExport = ["exported", "submitted", "settled"].includes(run.paymentStatus);
    if (postExport && options?.confirmPostExportReversal !== true) {
      throw new AccountingError(
        "E_PAYROLL_INVALID_STATE",
        "reversing a post-export payroll run requires confirmPostExportReversal=true",
      );
    }
    if (!postExport && !["not_generated", "voided", "rejected"].includes(run.paymentStatus)) {
      throw new AccountingError(
        "E_PAYROLL_INVALID_STATE",
        `payroll payment_status "${run.paymentStatus}" must be voided before reversal`,
      );
    }
    if (!run.glTxId) throw new AccountingError("E_PAYROLL_INVALID_STATE", "posted payroll run is missing gl_tx_id");
    const originalSplits = await ctx.tx.query(
      `SELECT s.account_id, s.value_num, s.value_denom, s.memo, s.line_order FROM splits s ` +
        `JOIN transactions t ON t.id = s.tx_id WHERE s.tx_id = ${ph(ctx.tx, 1)} ` +
        `AND t.company_id = ${ph(ctx.tx, 2)} AND t.book_id = ${ph(ctx.tx, 3)} ORDER BY s.line_order, s.id`,
      [run.glTxId, scope.companyId, scope.bookId],
    );
    if (originalSplits.length < 2) {
      throw new AccountingError("E_PAYROLL_INVALID_STATE", "original payroll GL transaction splits are missing");
    }
    const currencyId = await defaultCurrencyId(ctx.tx, scope.companyId);
    const glKey = deterministicStepKey(ctx, `payroll-run-${run.id}`, "reverse:gl");
    const reversal = await this.accountingStore.createTransactionInTransaction(
      ctx.tx,
      {
        companyId: scope.companyId,
        bookId: scope.bookId,
        currencyId,
        postDate: options?.postDate ?? ctx.now.toISOString().slice(0, 10),
        description: `Reversal of payroll run ${run.runNumber}`,
        num: run.runNumber,
        status: "posted",
        idempotencyKey: glKey,
        createdBy: ctx.actorId,
        approvedBy: run.approvedBy,
        postedBy: ctx.actorId,
        reversesTxId: run.glTxId,
        splits: originalSplits.map((split) => ({
          accountId: rowString(split.account_id),
          valueNum: -toBigInt(split.value_num),
          valueDenom: toBigInt(split.value_denom),
          ...(split.memo ? { memo: `Reversal: ${rowString(split.memo)}` } : {}),
        })),
      },
      this.mutationOptions(options),
    );
    const now = ctx.now.toISOString();
    let wormReceiptId: string | null = run.wormReceiptId;
    if (this.accountingStore.appendWormEventInTransaction && this.mutationOptions(options).wormSchema) {
      const worm = await this.accountingStore.appendWormEventInTransaction(ctx.tx, {
        companyId: scope.companyId,
        bookId: scope.bookId,
        eventType: "payroll.reversed",
        objId: run.id,
        occurredAt: now,
        payload: {
          runId: run.id,
          companyId: scope.companyId,
          bookId: scope.bookId,
          runNumber: run.runNumber,
          accountingStatus: "reversed",
          paymentStatus: run.paymentStatus,
          originalGlTxId: run.glTxId,
          reversalGlTxId: reversal.id,
          postExportReversal: postExport,
          confirmPostExportReversal: options?.confirmPostExportReversal === true,
          reversedBy: ctx.actorId,
          piiRedacted: true,
        },
      });
      wormReceiptId = worm?.id ?? wormReceiptId;
    }
    const update = await ctx.tx.execute(
      `UPDATE payroll_runs SET accounting_status = 'reversed', reversal_gl_tx_id = ${ph(ctx.tx, 1)}, ` +
        `reversed_by = ${ph(ctx.tx, 2)}, reversed_at = ${ph(ctx.tx, 3)}, worm_receipt_id = ${ph(ctx.tx, 4)}, ` +
        `updated_at = ${ph(ctx.tx, 5)}, version = version + 1 ` +
        `WHERE id = ${ph(ctx.tx, 6)} AND company_id = ${ph(ctx.tx, 7)} AND book_id = ${ph(ctx.tx, 8)} ` +
        `AND version = ${ph(ctx.tx, 9)} AND accounting_status = 'posted'`,
      [reversal.id, ctx.actorId, now, wormReceiptId, now, run.id, scope.companyId, scope.bookId, run.version],
    );
    if (update.affectedRows !== 1) {
      throw new AccountingError("E_CONFLICT", "payroll run changed concurrently while reversing");
    }
    const lineRows = await ctx.tx.query(
      `SELECT DISTINCT employee_id FROM payroll_run_lines WHERE run_id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)} ORDER BY employee_id`,
      [run.id, scope.companyId],
    );
    const employeeIds = lineRows.map((row) => rowString(row.employee_id));
    let commissionsStatus: PayrollReverseResult["commissionsStatus"] = "unchanged";
    if (this.integrationPort?.onReversePayrollRun) {
      await this.integrationPort.onReversePayrollRun(ctx, {
        runId: run.id,
        employeeIds,
        run: { ...run, accountingStatus: "reversed", reversalGlTxId: reversal.id },
        paymentStatus: run.paymentStatus,
        recoveryPending: postExport,
      });
      commissionsStatus = postExport ? "recovery_pending" : "released_approved";
    } else {
      commissionsStatus = await reversePayrollProjectIntegrations(
        ctx.tx,
        scope,
        run.id,
        postExport,
        ctx.now,
      );
    }
    await appendAuditEventInTransaction(ctx, {
      companyId: scope.companyId,
      actorId: ctx.actorId,
      actorRole: options?.actorRoles?.[0] ?? null,
      eventType: "payroll.reversed",
      objType: "payroll_run",
      objId: run.id,
      summary: {
        runId: run.id,
        accountingStatus: "reversed",
        paymentStatus: run.paymentStatus,
        originalGlTxId: run.glTxId,
        reversalGlTxId: reversal.id,
        postExportReversal: postExport,
        confirmPostExportReversal: options?.confirmPostExportReversal === true,
        reversedBy: ctx.actorId,
        commissionsStatus,
        piiRedacted: true,
      },
    });
    return {
      run: await loadRunWithDetails(ctx.tx, scope, run.id),
      glTransaction: { id: reversal.id, status: reversal.status },
      wormReceiptId,
      replayed: false,
      commissionsStatus,
    };
  }

  async exportRunNacha(
    ctx: PayrollExecutionContext,
    runId: string,
    options?: PayrollMutationOptions & { readonly actorRole?: string | null },
  ): Promise<PayrollNachaResult> {
    assertContext(ctx);
    const scope = { companyId: ctx.companyId, bookId: ctx.bookId };
    const runRow = await loadRunRow(ctx.tx, scope, runId);
    const run = mapRun(runRow);
    if (options?.expectedVersion !== undefined && options.expectedVersion !== run.version) {
      throw new AccountingError("E_CONFLICT", "payroll run version mismatch; re-fetch and retry");
    }
    const ring = this.keyRing(options);
    const existingSlot = await ctx.tx.query(
      `SELECT id, string_val FROM metadata_slots WHERE company_id = ${ph(ctx.tx, 1)} AND obj_type = 'payroll_run' ` +
        `AND obj_id = ${ph(ctx.tx, 2)} AND slot_key = ${ph(ctx.tx, 3)} LIMIT 1`,
      [scope.companyId, run.id, PAYROLL_NACHA_ARTIFACT_SLOT],
    );
    const artifactFilename = (sha: string) =>
      `payroll-nacha-${run.runNumber.replace(/[^A-Za-z0-9_-]/g, "_")}-${sha.slice(0, 12)}.ach`;
    if (run.nachaSha256 && existingSlot[0]?.string_val) {
      const envelope = String(existingSlot[0].string_val);
      parsePiiEnvelope(envelope);
      const content = decryptPiiField(envelope, {
        keyRing: ring,
        companyId: scope.companyId,
        employeeId: run.id,
        field: PAYROLL_NACHA_ARTIFACT_FIELD,
      });
      const sha = createHash("sha256").update(content, "utf8").digest("hex");
      if (sha !== run.nachaSha256) {
        throw new AccountingError(
          "E_PAYROLL_INVALID_STATE",
          "stored NACHA artifact failed SHA-256 immutability verification",
        );
      }
      let storedEntryCount = 0;
      let storedCreditCents = 0n;
      for (const record of content.split("\n")) {
        if (record.length === 94 && record[0] === "6") {
          storedEntryCount += 1;
          storedCreditCents += BigInt(record.slice(29, 39));
        }
      }
      const storedTotalCredits =
        storedCreditCents === 0n
          ? ZERO
          : parseRat({ num: storedCreditCents, denom: 100n }, "NACHA total credits");
      return {
        run: await loadRunWithDetails(ctx.tx, scope, run.id),
        content,
        sha256: sha,
        filename: artifactFilename(sha),
        contentType: "text/plain; charset=us-ascii",
        entryCount: storedEntryCount,
        totalCredits: storedTotalCredits,
        mode: "test-preview",
        replayed: true,
      };
    }
    if (run.accountingStatus !== "posted") {
      throw new AccountingError(
        "E_PAYROLL_INVALID_STATE",
        `payroll run must be posted before NACHA export (current: ${run.accountingStatus})`,
      );
    }
    if (!["not_generated", "generated"].includes(run.paymentStatus)) {
      throw new AccountingError(
        "E_PAYROLL_INVALID_STATE",
        `payroll payment_status "${run.paymentStatus}" cannot generate a new NACHA export`,
      );
    }
    if (run.nachaSha256 && !existingSlot[0]) {
      throw new AccountingError("E_PAYROLL_INVALID_STATE", "payroll NACHA artifact slot is missing");
    }
    const lineRows = await ctx.tx.query(
      `SELECT l.*, e.emp_no, e.full_name, e.payment_method, e.bank_routing_enc, e.bank_account_enc, e.bank_account_type ` +
        `FROM payroll_run_lines l JOIN payroll_employees e ON e.id = l.employee_id ` +
        `WHERE l.run_id = ${ph(ctx.tx, 1)} AND l.company_id = ${ph(ctx.tx, 2)} ORDER BY e.emp_no, e.id`,
      [run.id, scope.companyId],
    );
    const companyRows = await tableExists(ctx.tx, engineOf(ctx.tx), "companies", "companies")
      ? await ctx.tx.query(`SELECT legal_name FROM companies WHERE id = ${ph(ctx.tx, 1)} LIMIT 1`, [scope.companyId])
      : [];
    const companyName =
      rowNullable(companyRows[0]?.legal_name) ?? `Payroll ${scope.companyId}`;
    const entries: Array<{
      routingNumber: string;
      accountNumber: string;
      accountType: string;
      amount: string;
      individualId: string;
      individualName: string;
    }> = [];
    for (const line of lineRows) {
      if (rowString(line.payment_method || "ach") === "check") continue;
      const net = rowRat(line, "net");
      if (net.num <= 0n) continue;
      const employeeId = rowString(line.employee_id);
      if (!line.bank_routing_enc || !line.bank_account_enc) {
        throw new AccountingError(
          "E_PAYROLL_INVALID_BANK",
          `employee "${rowString(line.emp_no)}" is missing encrypted banking details for ACH`,
        );
      }
      const routing = decryptPiiField(String(line.bank_routing_enc), {
        keyRing: ring,
        companyId: scope.companyId,
        employeeId,
        field: PII_FIELDS.bankRouting.field,
      });
      const account = decryptPiiField(String(line.bank_account_enc), {
        keyRing: ring,
        companyId: scope.companyId,
        employeeId,
        field: PII_FIELDS.bankAccount.field,
      });
      entries.push({
        routingNumber: validateAbaRoutingNumber(routing),
        accountNumber: account,
        accountType: rowString(line.bank_account_type || "checking"),
        amount: `${wireRat(net).num}/${wireRat(net).denom}`,
        individualId: rowString(line.emp_no || employeeId),
        individualName: rowString(line.full_name || "EMPLOYEE"),
      });
    }
    const built = buildNachaPpd({
      companyName,
      companyId: scope.companyId,
      immediateDestination: "000000000",
      immediateDestinationName: "TEST/PREVIEW PAYROLL",
      immediateOrigin: "000000000",
      immediateOriginName: companyName,
      originRouting: "000000000",
      fileCreationDate: run.payDate,
      fileCreationTime: "0000",
      fileIdModifier: "A",
      effectiveEntryDate: run.payDate,
      batchNumber: 1,
      referenceCode: run.runNumber,
      entries,
    });
    const envelope = encryptPiiField(built.content, {
      keyRing: ring,
      companyId: scope.companyId,
      employeeId: run.id,
      field: PAYROLL_NACHA_ARTIFACT_FIELD,
    });
    const now = ctx.now.toISOString();
    if (existingSlot[0]) {
      await ctx.tx.execute(
        `UPDATE metadata_slots SET slot_type = 'string', string_val = ${ph(ctx.tx, 1)}, json_val = NULL WHERE id = ${ph(ctx.tx, 2)} AND company_id = ${ph(ctx.tx, 3)}`,
        [envelope, rowString(existingSlot[0].id), scope.companyId],
      );
    } else {
      await insertRow(ctx.tx, "metadata_slots", {
        id: newId(),
        company_id: scope.companyId,
        obj_type: "payroll_run",
        obj_id: run.id,
        slot_key: PAYROLL_NACHA_ARTIFACT_SLOT,
        slot_type: "string",
        int_val: null,
        num_val: null,
        denom_val: null,
        string_val: envelope,
        json_val: null,
        guid_val: null,
      });
    }
    const update = await ctx.tx.execute(
      `UPDATE payroll_runs SET payment_status = 'exported', nacha_sha256 = ${ph(ctx.tx, 1)}, ` +
        `nacha_exported_at = ${ph(ctx.tx, 2)}, updated_at = ${ph(ctx.tx, 3)}, version = version + 1 ` +
        `WHERE id = ${ph(ctx.tx, 4)} AND company_id = ${ph(ctx.tx, 5)} AND book_id = ${ph(ctx.tx, 6)} ` +
        `AND version = ${ph(ctx.tx, 7)} AND payment_status IN ('not_generated', 'generated')`,
      [built.sha256, now, now, run.id, scope.companyId, scope.bookId, run.version],
    );
    if (update.affectedRows !== 1) {
      throw new AccountingError("E_CONFLICT", "payroll run changed concurrently during NACHA export");
    }
    await appendAuditEventInTransaction(ctx, {
      companyId: scope.companyId,
      actorId: ctx.actorId,
      actorRole: options?.actorRole ?? (options?.actorRoles?.[0] ?? null),
      eventType: "payroll.nacha_exported",
      objType: "payroll_run",
      objId: run.id,
      summary: {
        runId: run.id,
        actorId: ctx.actorId,
        entryCount: built.entryCount,
        totalCredits: wireRat(built.totalCredit),
        nachaSha256: built.sha256,
        mode: "test-preview",
      },
    });
    return {
      run: await loadRunWithDetails(ctx.tx, scope, run.id),
      content: built.content,
      sha256: built.sha256,
      filename: artifactFilename(built.sha256),
      contentType: "text/plain; charset=us-ascii",
      entryCount: built.entryCount,
      totalCredits: built.totalCredit,
      mode: "test-preview",
      replayed: false,
    };
  }

  async getRun(input: { companyId?: string; bookId: string; id: string }): Promise<PayrollRunRecord> {
    const scope = readScope(input);
    await requireBook(this.driver, scope);
    return loadRunWithDetails(this.driver, scope, input.id);
  }

  async listRuns(
    input: PayrollScope & {
      readonly accountingStatus?: string;
      readonly paymentStatus?: string;
      readonly taxYear?: number;
    },
  ): Promise<PayrollRunRecord[]> {
    const scope = readScope(input);
    const params: unknown[] = [scope.companyId, scope.bookId];
    let sql = `SELECT * FROM payroll_runs WHERE company_id = ${ph(this.driver, 1)} AND book_id = ${ph(this.driver, 2)}`;
    if (input.accountingStatus) {
      params.push(
        enumValue(
          input.accountingStatus,
          ["draft", "calculated", "approved", "posted", "reversed", "cancelled"] as const,
          "accountingStatus",
        ),
      );
      sql += ` AND accounting_status = ${ph(this.driver, params.length)}`;
    }
    if (input.paymentStatus) {
      params.push(
        enumValue(
          input.paymentStatus,
          ["not_generated", "generated", "exported", "submitted", "settled", "rejected", "voided"] as const,
          "paymentStatus",
        ),
      );
      sql += ` AND payment_status = ${ph(this.driver, params.length)}`;
    }
    if (input.taxYear !== undefined) {
      params.push(Number(input.taxYear));
      sql += ` AND tax_year = ${ph(this.driver, params.length)}`;
    }
    sql += " ORDER BY pay_date DESC, run_number DESC, id DESC";
    const rows = await this.driver.query(sql, params as never[]);
    const out: PayrollRunRecord[] = [];
    for (const row of rows) {
      out.push(await loadRunWithDetails(this.driver, scope, rowString(row.id)));
    }
    return out;
  }

  async getSelfEmployedSummary(input: {
    readonly companyId?: string;
    readonly bookId: string;
    readonly taxYear: number;
    readonly filingStatus?: FilingStatus | string;
  }): Promise<PayrollSelfEmployedSummary> {
    return getSelfEmployedSummary(this.driver, input);
  }
}

// ------------------------------------------------------------ store helpers

function rawNullable(value: unknown): string | null {
  return rowNullable(value);
}

function parseOptionalPlanLimit(input: {
  readonly annualLimit?: unknown;
  readonly annualLimitNum?: unknown;
  readonly annualLimitDenom?: unknown;
}): Rat | null {
  if (input.annualLimit !== undefined && input.annualLimit !== null) {
    return parseNonNegativeRat(input.annualLimit, "annualLimit");
  }
  if (input.annualLimitNum !== undefined && input.annualLimitNum !== null) {
    const num = parseNonNegativeRat(input.annualLimitNum, "annualLimitNum");
    const denom =
      input.annualLimitDenom !== undefined && input.annualLimitDenom !== null
        ? parseNonNegativeRat(input.annualLimitDenom, "annualLimitDenom")
        : parseRat("1");
    if (denom.num <= 0n) throw new AccountingError("E_CLI_ARGS", "annualLimitDenom must be positive");
    return div(num, denom, "annualLimit");
  }
  return null;
}

export interface RunLineInput {
  readonly id?: string;
  readonly companyId?: string;
  readonly bookId?: string;
  readonly employeeId: string;
  readonly locationId?: string;
  readonly regularHours?: unknown;
  readonly otHours?: unknown;
  readonly dtHours?: unknown;
  readonly cashTips?: unknown;
  readonly chargedTips?: unknown;
  readonly bonus?: unknown;
  readonly commission?: unknown;
  readonly reimbursement?: unknown;
}

export interface CreateRunInput {
  readonly id?: string;
  readonly companyId?: string;
  readonly bookId?: string;
  readonly scheduleId: string;
  readonly runNumber?: string;
  readonly taxYear?: number;
  readonly taxRuleVersion?: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly payDate: string;
  readonly memo?: string | null;
  readonly lines?: readonly RunLineInput[];
}

export interface UpdateRunInput {
  readonly id: string;
  readonly companyId?: string;
  readonly bookId?: string;
  readonly expectedVersion?: number;
  readonly scheduleId?: string;
  readonly runNumber?: string;
  readonly taxYear?: number;
  readonly taxRuleVersion?: string;
  readonly periodStart?: string;
  readonly periodEnd?: string;
  readonly payDate?: string;
  readonly memo?: string | null;
  readonly lines?: readonly RunLineInput[];
}

interface PreparedRunLine {
  readonly id: string;
  readonly employeeId: string;
  readonly locationId: string;
  readonly regularHours: Rat;
  readonly otHours: Rat;
  readonly dtHours: Rat;
  readonly cashTips: Rat;
  readonly chargedTips: Rat;
  readonly bonus: Rat;
  readonly commission: Rat;
  readonly reimbursement: Rat;
}

interface NormalizedReplayLine {
  readonly employeeId: string;
  readonly regularHours: Rat;
  readonly otHours: Rat;
  readonly dtHours: Rat;
  readonly cashTips: Rat;
  readonly chargedTips: Rat;
  readonly bonus: Rat;
  readonly commission: Rat;
  readonly reimbursement: Rat;
}

function normalizeReplayRunLines(
  lines: readonly RunLineInput[],
): NormalizedReplayLine[] {
  const out: NormalizedReplayLine[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const raw = (lines[index] ?? {}) as unknown as Record<string, unknown>;
    const ratField = (camel: string, snake: string): Rat =>
      parseNonNegativeRat(
        raw[camel] ?? raw[snake] ?? 0,
        `lines[${index}].${camel}`,
      );
    out.push({
      employeeId: requiredText(
        raw.employeeId ?? raw.employee_id,
        `lines[${index}].employeeId`,
        128,
      ),
      regularHours: ratField("regularHours", "regular_hours"),
      otHours: ratField("otHours", "ot_hours"),
      dtHours: ratField("dtHours", "dt_hours"),
      cashTips: ratField("cashTips", "cash_tips"),
      chargedTips: ratField("chargedTips", "charged_tips"),
      bonus: ratField("bonus", "bonus"),
      commission: ratField("commission", "commission"),
      reimbursement: ratField("reimbursement", "reimbursement"),
    });
  }
  out.sort((left, right) => left.employeeId.localeCompare(right.employeeId));
  return out;
}

function normalizedReplayLinesFromRecords(
  lines: readonly PayrollRunLineRecord[],
): NormalizedReplayLine[] {
  const out = lines.map((line) => ({
    employeeId: line.employeeId,
    regularHours: line.regularHours,
    otHours: line.otHours,
    dtHours: line.dtHours,
    cashTips: line.cashTips,
    chargedTips: line.chargedTips,
    bonus: line.bonus,
    commission: line.commission,
    reimbursement: line.reimbursement,
  }));
  out.sort((left, right) => left.employeeId.localeCompare(right.employeeId));
  return out;
}

function replayRunLinesEqual(
  incoming: readonly NormalizedReplayLine[],
  existing: readonly NormalizedReplayLine[],
): boolean {
  if (incoming.length !== existing.length) return false;
  for (let index = 0; index < incoming.length; index += 1) {
    const left = incoming[index]!;
    const right = existing[index]!;
    if (left.employeeId !== right.employeeId) return false;
    if (
      !equal(left.regularHours, right.regularHours) ||
      !equal(left.otHours, right.otHours) ||
      !equal(left.dtHours, right.dtHours) ||
      !equal(left.cashTips, right.cashTips) ||
      !equal(left.chargedTips, right.chargedTips) ||
      !equal(left.bonus, right.bonus) ||
      !equal(left.commission, right.commission) ||
      !equal(left.reimbursement, right.reimbursement)
    ) {
      return false;
    }
  }
  return true;
}

async function prepareRunLineRows(
  ctx: PayrollExecutionContext,
  scope: { companyId: string; bookId: string },
  lines: readonly RunLineInput[],
): Promise<PreparedRunLine[]> {
  const seen = new Set<string>();
  const prepared: PreparedRunLine[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index] as unknown as Record<string, unknown>;
    const employeeId = requiredText(raw.employeeId ?? raw.employee_id, `lines[${index}].employeeId`, 128);
    if (seen.has(employeeId)) {
      throw new AccountingError("E_CLI_ARGS", `duplicate payroll line for employee "${employeeId}"`);
    }
    seen.add(employeeId);
    const employeeRaw = await loadEmployeeRawRow(ctx.tx, scope, employeeId);
    const locationId =
      raw.locationId !== undefined || raw.location_id !== undefined
        ? requiredText(raw.locationId ?? raw.location_id, `lines[${index}].locationId`, 128)
        : rowString(employeeRaw.location_id);
    if (raw.locationId !== undefined || raw.location_id !== undefined) {
      await loadLocationRow(ctx.tx, scope, locationId);
    }
    const ratField = (camel: string, snake?: string): Rat =>
      parseNonNegativeRat(raw[camel] ?? (snake ? raw[snake] : undefined) ?? 0, camel);
    prepared.push({
      id: requiredText(raw.id ?? newId(), "id", 128),
      employeeId,
      locationId,
      regularHours: ratField("regularHours", "regular_hours"),
      otHours: ratField("otHours", "ot_hours"),
      dtHours: ratField("dtHours", "dt_hours"),
      cashTips: ratField("cashTips", "cash_tips"),
      chargedTips: ratField("chargedTips", "charged_tips"),
      bonus: ratField("bonus"),
      commission: ratField("commission"),
      reimbursement: ratField("reimbursement"),
    });
  }
  return prepared;
}

async function insertPreparedRunLine(
  executor: Executor,
  scope: { companyId: string; bookId: string },
  runId: string,
  line: PreparedRunLine,
): Promise<void> {
  await insertRow(executor, "payroll_run_lines", {
    id: line.id,
    company_id: scope.companyId,
    run_id: runId,
    employee_id: line.employeeId,
    location_id: line.locationId,
    ...ratColumns("regular_hours", line.regularHours),
    ...ratColumns("ot_hours", line.otHours),
    ...ratColumns("dt_hours", line.dtHours),
    ...ratColumns("cash_tips", line.cashTips),
    ...ratColumns("charged_tips", line.chargedTips),
    ...ratColumns("bonus", line.bonus),
    ...ratColumns("commission", line.commission),
    ...ratColumns("reimbursement", line.reimbursement),
    ...ratColumns("tip_makeup", ZERO),
    ...ratColumns("fica_tip_credit", ZERO),
    ...ratColumns("gross", ZERO),
    ...ratColumns("pretax_ded", ZERO),
    ...ratColumns("posttax_ded", ZERO),
    ...ratColumns("er_benefit", ZERO),
    ...ratColumns("ee_tax", ZERO),
    ...ratColumns("er_tax", ZERO),
    ...ratColumns("net", ZERO),
    ...ratColumns("ytd_gross", ZERO),
    deductions_json: null,
  });
}

async function loadEmployeeDeductionInputs(
  executor: Executor,
  scope: { companyId: string; bookId: string },
  employeeId: string,
): Promise<PayrollDeductionInput[]> {
  const rows = await executor.query(
    `SELECT ed.mode, ed.value_num, ed.value_denom, ed.active AS enrollment_active, p.* ` +
      `FROM payroll_employee_deductions ed JOIN payroll_deduction_plans p ON p.id = ed.plan_id ` +
      `WHERE ed.company_id = ${ph(executor, 1)} AND p.book_id = ${ph(executor, 2)} AND ed.employee_id = ${ph(executor, 3)} ` +
      `AND p.active = ${ph(executor, 4)} ORDER BY p.priority_order, p.code, p.id`,
    [scope.companyId, scope.bookId, employeeId, boolParam(executor, true)],
  );
  const out: PayrollDeductionInput[] = [];
  for (const row of rows) {
    if (!readBool(row.enrollment_active)) continue;
    const annualLimit =
      row.annual_limit_num === null || row.annual_limit_num === undefined
        ? undefined
        : { num: toBigInt(row.annual_limit_num), denom: toBigInt(row.annual_limit_denom ?? 1) };
    out.push({
      code: rowString(row.code),
      name: rowString(row.name),
      category: rowString(row.category),
      priorityOrder: rowNumber(row.priority_order),
      exemptFit: readBool(row.exempt_fit),
      exemptFica: readBool(row.exempt_fica),
      exemptLa: readBool(row.exempt_la),
      employerMatchBps: rowNumber(row.employer_match_bps),
      employerMatchCapBps: rowNumber(row.employer_match_cap_bps),
      ...(annualLimit !== undefined ? { annualLimit } : {}),
      mode: rowString(row.mode),
      value: parseRat(
        { num: toBigInt(row.value_num ?? 0), denom: toBigInt(row.value_denom ?? 1) },
        "deduction value",
      ),
      active: true,
    });
  }
  return out;
}

async function loadPriorYtd(
  executor: Executor,
  scope: { companyId: string; bookId: string },
  taxYear: number,
  excludeRunId?: string,
): Promise<Map<string, YtdContext>> {
  const result = new Map<string, YtdContext>();
  const lineRows = await executor.query(
    `SELECT l.employee_id, l.gross_num, l.gross_denom, l.deductions_json, r.id AS run_id ` +
      `FROM payroll_run_lines l JOIN payroll_runs r ON r.id = l.run_id ` +
      `WHERE r.company_id = ${ph(executor, 1)} AND r.book_id = ${ph(executor, 2)} AND r.tax_year = ${ph(executor, 3)} ` +
      `AND r.accounting_status = 'posted'`,
    [scope.companyId, scope.bookId, taxYear],
  );
  const grossByEmployee = new Map<string, Rat>();
  const tradByEmployee = new Map<string, Rat>();
  for (const row of lineRows) {
    const employeeId = rowString(row.employee_id);
    if (excludeRunId && rowString(row.run_id) === excludeRunId) continue;
    const gross = parseRat(
      { num: toBigInt(row.gross_num ?? 0), denom: toBigInt(row.gross_denom ?? 1) },
      "prior gross",
    );
    grossByEmployee.set(employeeId, add(grossByEmployee.get(employeeId) ?? ZERO, gross, "prior gross sum"));
    const stored = parseStoredDeductions(row.deductions_json);
    const trad = deductions401kTotalFromStored(stored);
    if (trad.num !== 0n) {
      tradByEmployee.set(
        employeeId,
        add(tradByEmployee.get(employeeId) ?? ZERO, trad, "prior 401k sum"),
      );
    }
  }
  const taxRows = await executor.query(
    `SELECT tl.employee_id, tl.tax_code, tl.taxable_wages_num, tl.taxable_wages_denom ` +
      `FROM payroll_run_tax_lines tl JOIN payroll_runs r ON r.id = tl.run_id ` +
      `WHERE r.company_id = ${ph(executor, 1)} AND r.book_id = ${ph(executor, 2)} AND r.tax_year = ${ph(executor, 3)} ` +
      `AND r.accounting_status = 'posted'`,
    [scope.companyId, scope.bookId, taxYear],
  );
  const taxByEmployee = new Map<string, Map<string, Rat>>();
  for (const row of taxRows) {
    const employeeId = rowString(row.employee_id);
    const code = rowString(row.tax_code);
    const value = parseRat(
      { num: toBigInt(row.taxable_wages_num ?? 0), denom: toBigInt(row.taxable_wages_denom ?? 1) },
      "prior taxable wages",
    );
    const map = taxByEmployee.get(employeeId) ?? new Map<string, Rat>();
    map.set(code, add(map.get(code) ?? ZERO, value, "prior taxable sum"));
    taxByEmployee.set(employeeId, map);
  }
  const employeeIds = new Set<string>([...grossByEmployee.keys(), ...taxByEmployee.keys()]);
  for (const employeeId of employeeIds) {
    const taxes = taxByEmployee.get(employeeId) ?? new Map<string, Rat>();
    result.set(employeeId, {
      gross: grossByEmployee.get(employeeId) ?? ZERO,
      fitWages: taxes.get("FED_FIT") ?? ZERO,
      ssWages: taxes.get("FED_SS_EE") ?? ZERO,
      medicareWages: taxes.get("FED_MED_EE") ?? ZERO,
      additionalMedicareWages: taxes.get("FED_MED_EE") ?? ZERO,
      futaWages: taxes.get("FED_FUTA") ?? ZERO,
      sutaWages: taxes.get("LA_SUTA") ?? ZERO,
      laWages: taxes.get("LA_SIT") ?? ZERO,
      traditional401k: tradByEmployee.get(employeeId) ?? ZERO,
    });
  }
  return result;
}

async function postPayrollProjectIntegrations(
  executor: Executor,
  scope: { companyId: string; bookId: string },
  runId: string,
  employeeIds: readonly string[],
  now: Date,
): Promise<void> {
  const engine = engineOf(executor);
  const timestamp = now.toISOString();
  if (await tableExists(executor, engine, "sales_commissions", "sales_commissions")) {
    await executor.execute(
      `UPDATE sales_commissions SET status = 'paid', updated_at = ${ph(executor, 1)}, version = version + 1 ` +
        `WHERE company_id = ${ph(executor, 2)} AND book_id = ${ph(executor, 3)} AND payroll_run_id = ${ph(executor, 4)} ` +
        `AND status IN ('approved', 'accrued')`,
      [timestamp, scope.companyId, scope.bookId, runId],
    );
  }
  if (employeeIds.length === 0) return;
  const inMarks = employeeIds.map((_, index) => ph(executor, index + 5)).join(", ");
  if (await tableExists(executor, engine, "project_time_entries", "project_time_entries")) {
    await executor.execute(
      `UPDATE project_time_entries SET payroll_run_id = ${ph(executor, 1)}, updated_at = ${ph(executor, 2)}, version = version + 1 ` +
        `WHERE company_id = ${ph(executor, 3)} AND book_id = ${ph(executor, 4)} AND payroll_run_id IS NULL ` +
        `AND status = 'approved' AND employee_id IN (${inMarks})`,
      [runId, timestamp, scope.companyId, scope.bookId, ...employeeIds],
    );
  }
  if (await tableExists(executor, engine, "project_expenses", "project_expenses")) {
    await executor.execute(
      `UPDATE project_expenses SET payroll_run_id = ${ph(executor, 1)}, updated_at = ${ph(executor, 2)}, version = version + 1 ` +
        `WHERE company_id = ${ph(executor, 3)} AND book_id = ${ph(executor, 4)} AND payroll_run_id IS NULL ` +
        `AND status = 'approved' AND employee_id IN (${inMarks})`,
      [runId, timestamp, scope.companyId, scope.bookId, ...employeeIds],
    );
  }
}

async function reversePayrollProjectIntegrations(
  executor: Executor,
  scope: { companyId: string; bookId: string },
  runId: string,
  postExport: boolean,
  now: Date,
): Promise<"released_approved" | "recovery_pending" | "unchanged"> {
  const engine = engineOf(executor);
  const timestamp = now.toISOString();
  let commissionsStatus: "released_approved" | "recovery_pending" | "unchanged" = "unchanged";
  if (await tableExists(executor, engine, "sales_commissions", "sales_commissions")) {
    if (postExport) {
      const update = await executor.execute(
        `UPDATE sales_commissions SET status = 'recovery_pending', updated_at = ${ph(executor, 1)}, version = version + 1 ` +
          `WHERE company_id = ${ph(executor, 2)} AND book_id = ${ph(executor, 3)} AND payroll_run_id = ${ph(executor, 4)} ` +
          `AND status = 'paid'`,
        [timestamp, scope.companyId, scope.bookId, runId],
      );
      commissionsStatus = update.affectedRows > 0 ? "recovery_pending" : "unchanged";
    } else {
      const update = await executor.execute(
        `UPDATE sales_commissions SET status = 'approved', payroll_run_id = NULL, updated_at = ${ph(executor, 1)}, version = version + 1 ` +
          `WHERE company_id = ${ph(executor, 2)} AND book_id = ${ph(executor, 3)} AND payroll_run_id = ${ph(executor, 4)} ` +
          `AND status IN ('paid', 'recovery_pending')`,
        [timestamp, scope.companyId, scope.bookId, runId],
      );
      commissionsStatus = update.affectedRows > 0 ? "released_approved" : "unchanged";
    }
  }
  if (!postExport) {
    if (await tableExists(executor, engine, "project_time_entries", "project_time_entries")) {
      await executor.execute(
        `UPDATE project_time_entries SET payroll_run_id = NULL, updated_at = ${ph(executor, 1)}, version = version + 1 ` +
          `WHERE company_id = ${ph(executor, 2)} AND book_id = ${ph(executor, 3)} AND payroll_run_id = ${ph(executor, 4)}`,
        [timestamp, scope.companyId, scope.bookId, runId],
      );
    }
    if (await tableExists(executor, engine, "project_expenses", "project_expenses")) {
      await executor.execute(
        `UPDATE project_expenses SET payroll_run_id = NULL, updated_at = ${ph(executor, 1)}, version = version + 1 ` +
          `WHERE company_id = ${ph(executor, 2)} AND book_id = ${ph(executor, 3)} AND payroll_run_id = ${ph(executor, 4)}`,
        [timestamp, scope.companyId, scope.bookId, runId],
      );
    }
  }
  return commissionsStatus;
}

export async function getSelfEmployedSummary(
  driver: StoreDriver,
  input: {
    readonly companyId?: string;
    readonly bookId: string;
    readonly taxYear: number;
    readonly filingStatus?: FilingStatus | string;
  },
): Promise<PayrollSelfEmployedSummary> {
  const scope = readScope(input);
  const taxYear = Number(input.taxYear);
  if (!Number.isInteger(taxYear) || taxYear < 2000 || taxYear > 2100) {
    throw new AccountingError("E_CLI_ARGS", "taxYear must be a four-digit year");
  }
  getTaxTablesForYear(taxYear);
  await requireBook(driver, scope);
  const startDate = `${taxYear}-01-01`;
  const endDate = `${taxYear}-12-31`;
  const rows = await driver.query(
    `SELECT a.account_type, a.code, a.name, s.value_num, s.value_denom ` +
      `FROM splits s JOIN transactions t ON t.id = s.tx_id JOIN accounts a ON a.id = s.account_id ` +
      `WHERE t.company_id = ${ph(driver, 1)} AND t.book_id = ${ph(driver, 2)} AND t.status = 'posted' ` +
      `AND t.post_date >= ${ph(driver, 3)} AND t.post_date <= ${ph(driver, 4)} ` +
      `AND a.account_type IN ('INCOME', 'EXPENSE', 'EQUITY')`,
    [scope.companyId, scope.bookId, startDate, endDate],
  );
  let incomeRaw = ZERO;
  let expenseRaw = ZERO;
  let drawsRaw = ZERO;
  for (const row of rows) {
    const value = parseRat(
      { num: toBigInt(row.value_num ?? 0), denom: toBigInt(row.value_denom ?? 1) },
      "Schedule C split",
    );
    const accountType = rowString(row.account_type);
    if (accountType === "INCOME") {
      incomeRaw = add(incomeRaw, value, "income total");
    } else if (accountType === "EXPENSE") {
      expenseRaw = add(expenseRaw, value, "expense total");
    } else if (accountType === "EQUITY") {
      const label = `${rowString(row.code)} ${rowString(row.name)}`;
      if (/draw|distribution/i.test(label)) {
        drawsRaw = add(drawsRaw, value, "owner draws");
      }
    }
  }
  const incomeTotal = neg(incomeRaw);
  const scheduleCNetProfitRaw = sub(incomeTotal, expenseRaw, "Schedule C net profit");
  const taxNetBase = scheduleCNetProfitRaw.num < 0n ? ZERO : scheduleCNetProfitRaw;
  const result = calculateSelfEmployedTax({
    netSelfEmploymentIncome: taxNetBase,
    filingStatus: input.filingStatus ?? "single",
    taxYear,
    workState: "LA",
    currency: "USD",
  });
  return {
    ...result,
    companyId: scope.companyId,
    bookId: scope.bookId,
    ownerDraws: drawsRaw,
    scheduleCNetProfit: scheduleCNetProfitRaw,
    incomeTotal,
    expenseTotal: expenseRaw,
  };
}

export async function getPayrollPortfolioSummary(input: {
  readonly driver: StoreDriver;
  readonly companyId: string;
  readonly bookId: string;
  readonly effective?: unknown;
}): Promise<Record<string, unknown> | null> {
  const { driver, companyId, bookId } = input;
  if (!driver || !companyId || !bookId) return null;
  const engine = engineOf(driver);
  if (!(await tableExists(driver, engine, "payroll_employees", "payroll_employees"))) return null;
  if (!(await tableExists(driver, engine, "payroll_runs", "payroll_runs"))) return null;
  const employeeRows = await driver.query(
    `SELECT status FROM payroll_employees WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)}`,
    [companyId, bookId],
  );
  const runRows = await driver.query(
    `SELECT accounting_status, pay_date, gross_num, gross_denom, net_num, net_denom FROM payroll_runs ` +
      `WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)}`,
    [companyId, bookId],
  );
  let activeEmployeeCount = 0;
  for (const row of employeeRows) {
    if (rowString(row.status) === "active") activeEmployeeCount += 1;
  }
  let postedRunCount = 0;
  let totalGross = ZERO;
  let totalNet = ZERO;
  let lastPayDate: string | null = null;
  for (const row of runRows) {
    if (rowString(row.accounting_status) !== "posted") continue;
    postedRunCount += 1;
    totalGross = add(
      totalGross,
      parseRat(
        { num: toBigInt(row.gross_num ?? 0), denom: toBigInt(row.gross_denom ?? 1) },
        "portfolio gross",
      ),
      "portfolio gross total",
    );
    totalNet = add(
      totalNet,
      parseRat(
        { num: toBigInt(row.net_num ?? 0), denom: toBigInt(row.net_denom ?? 1) },
        "portfolio net",
      ),
      "portfolio net total",
    );
    const payDate = rowNullable(row.pay_date);
    if (payDate && (!lastPayDate || payDate > lastPayDate)) lastPayDate = payDate;
  }
  return {
    module: "payroll",
    companyId,
    bookId,
    employeeCount: employeeRows.length,
    activeEmployeeCount,
    runCount: runRows.length,
    postedRunCount,
    totalGross: wireRat(totalGross),
    totalNet: wireRat(totalNet),
    ...(lastPayDate ? { lastPayDate } : {}),
  };
}

export const getPortfolioSummary = getPayrollPortfolioSummary;

export function createPayrollStore(options: PayrollStoreOptions): PayrollStore {
  return new PayrollStore(options);
}
