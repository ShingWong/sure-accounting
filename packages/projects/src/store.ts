// SPDX-License-Identifier: MIT
// Optional projects store: proposals, job T&E, commissions, host subledger
// invoice/job orchestration, inventory reserve/issue/COGS compensation,
// payroll pull/payment linking, profitability and portfolio summaries.
// Every financial mutation requires a transaction-bound ExecutionContext.

import { randomUUID } from "node:crypto";
import type { StoreDriver, StoreTransaction } from "@shing.wong/sure-store";
import { AccountingError } from "./errors.js";
import {
  ZERO,
  add,
  compare,
  div,
  equal,
  mul,
  neg,
  parseNonNegativeRat,
  parsePositiveRat,
  parseRat,
  roundHalfEvenCents,
  sub,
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

export interface ProjectsExecutionContext {
  readonly tx: StoreTransaction;
  readonly companyId: string;
  readonly bookId: string;
  readonly actorId: string | null;
  readonly idempotencyKey?: string;
  readonly operationId: string;
  readonly now: Date;
}

export interface ProjectsAccountingStorePort {
  createTransactionInTransaction(
    tx: StoreTransaction,
    input: any,
    options?: { wormSchema?: boolean },
  ): Promise<{ id: string; status: string }>;
  appendWormEventInTransaction?(tx: StoreTransaction, input: any): Promise<unknown>;
  hasWormSchema?: () => Promise<boolean>;
  flushStrictWorm?: (companyId: string, bookId: string) => Promise<void>;
}

export interface ProjectsSubledgerPort {
  createJobInTransaction(
    tx: StoreTransaction,
    input: {
      readonly id?: string;
      readonly companyId?: string;
      readonly bookId: string;
      readonly code: string;
      readonly name: string;
      readonly customerId?: string | null;
    },
  ): Promise<{ readonly id: string; readonly [key: string]: unknown }>;
  createInvoiceInTransaction(
    tx: StoreTransaction,
    store: unknown,
    input: Record<string, unknown>,
    options?: { readonly wormSchema?: boolean; readonly now?: Date },
  ): Promise<{
    readonly invoice: { readonly id: string; readonly status?: string; readonly [key: string]: unknown };
    readonly replayed?: boolean;
    readonly strict?: boolean;
  }>;
}

export interface ProjectsInventoryPort {
  reserveForProposal(
    ctx: ProjectsExecutionContext,
    input: Record<string, unknown>,
    options?: { readonly wormSchema?: boolean },
  ): Promise<Record<string, unknown>>;
  releaseReservation(
    ctx: ProjectsExecutionContext,
    input: Record<string, unknown>,
    options?: { readonly wormSchema?: boolean },
  ): Promise<Record<string, unknown>>;
  issueForInvoiceOrProject(
    ctx: ProjectsExecutionContext,
    input: Record<string, unknown>,
    options?: { readonly wormSchema?: boolean },
  ): Promise<Record<string, unknown>>;
  getAvailableStock?(inputOrCtx: unknown, maybeInput?: unknown): Promise<Rat>;
}

export interface ProjectsCompanyModules {
  readonly inventory?: boolean;
  readonly payroll?: boolean;
  readonly projects?: boolean;
  readonly selfEmployedTax?: boolean;
}

export interface ProjectsStoreOptions {
  readonly driver: StoreDriver;
  readonly accountingStore?: ProjectsAccountingStorePort | null;
  readonly store?: ProjectsAccountingStorePort | null;
  readonly subledgerPort?: ProjectsSubledgerPort | null;
  readonly subledgers?: ProjectsSubledgerPort | null;
  readonly inventoryPort?: ProjectsInventoryPort | null;
  readonly inventoryStore?: ProjectsInventoryPort | null;
  readonly companyModules?: ProjectsCompanyModules | null;
  readonly payrollEnabled?: boolean;
  readonly inventoryEnabled?: boolean;
  readonly wormSchema?: boolean;
}

export interface ProjectsMutationOptions {
  readonly wormSchema?: boolean;
  readonly expectedVersion?: number;
}

export interface ProjectsScope {
  readonly companyId?: string;
  readonly bookId: string;
}

export interface ProjectProposalLineRecord {
  readonly id: string;
  readonly companyId: string;
  readonly proposalId: string;
  readonly lineNo: number;
  readonly lineType: "equipment" | "service" | "labor" | "expense";
  readonly itemId: string | null;
  readonly locationId: string | null;
  readonly serialId: string | null;
  readonly description: string;
  readonly accountId: string;
  readonly quantity: Rat;
  readonly unitPrice: Rat;
  readonly unitCost: Rat;
  readonly amount: Rat;
  readonly commissionable: boolean;
}

export interface ProjectProposalRecord {
  readonly id: string;
  readonly companyId: string;
  readonly bookId: string;
  readonly proposalNumber: string;
  readonly customerId: string;
  readonly jobId: string | null;
  readonly title: string;
  readonly status: "draft" | "sent" | "won" | "lost" | "billed";
  readonly salesEmployeeId: string | null;
  readonly equipmentCommBps: number;
  readonly serviceCommBps: number;
  readonly issueDate: string;
  readonly validUntil: string;
  readonly subtotal: Rat;
  readonly tax: Rat;
  readonly total: Rat;
  readonly estCost: Rat;
  readonly convertedInvoiceId: string | null;
  readonly idempotencyKey: string | null;
  readonly notes: string | null;
  readonly createdBy: string | null;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lines?: readonly ProjectProposalLineRecord[];
}

export interface ProjectTimeEntryRecord {
  readonly id: string;
  readonly companyId: string;
  readonly bookId: string;
  readonly jobId: string;
  readonly employeeId: string;
  readonly workDate: string;
  readonly hours: Rat;
  readonly costRate: Rat;
  readonly billRate: Rat;
  readonly billable: boolean;
  readonly status: "draft" | "approved" | "billed";
  readonly invoiceId: string | null;
  readonly payrollRunId: string | null;
  readonly description: string;
  readonly createdBy: string | null;
  readonly approvedBy: string | null;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ProjectExpenseRecord {
  readonly id: string;
  readonly companyId: string;
  readonly bookId: string;
  readonly jobId: string;
  readonly employeeId: string | null;
  readonly vendorId: string | null;
  readonly itemId: string | null;
  readonly locationId: string | null;
  readonly expenseDate: string;
  readonly category: "material" | "equipment" | "travel" | "subcontractor" | "permit" | "other";
  readonly cost: Rat;
  readonly billAmount: Rat;
  readonly markupBps: number;
  readonly billable: boolean;
  readonly reimbursable: boolean;
  readonly status: "draft" | "approved" | "billed";
  readonly invoiceId: string | null;
  readonly payrollRunId: string | null;
  readonly description: string;
  readonly createdBy: string | null;
  readonly approvedBy: string | null;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SalesCommissionRecord {
  readonly id: string;
  readonly companyId: string;
  readonly bookId: string;
  readonly employeeId: string;
  readonly proposalId: string | null;
  readonly invoiceId: string | null;
  readonly jobId: string | null;
  readonly commissionDate: string;
  readonly commissionType: "equipment" | "service" | "retail" | "manual";
  readonly basis: Rat;
  readonly amount: Rat;
  readonly rateBps: number;
  readonly status: "accrued" | "approved" | "paid" | "recovery_pending" | "voided";
  readonly payrollRunId: string | null;
  readonly memo: string | null;
  readonly approvedBy: string | null;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ProposalLineInput {
  readonly id?: string;
  readonly lineNo?: number;
  readonly lineType: string;
  readonly itemId?: string | null;
  readonly locationId?: string | null;
  readonly serialId?: string | null;
  readonly description?: string | null;
  readonly accountId: string;
  readonly quantity?: unknown;
  readonly unitPrice?: unknown;
  readonly unitCost?: unknown;
  readonly amount?: unknown;
  readonly commissionable?: boolean;
  readonly companyId?: string;
  readonly bookId?: string;
}

export interface CreateProposalInput {
  readonly id?: string;
  readonly companyId?: string;
  readonly bookId?: string;
  readonly proposalNumber: string;
  readonly customerId: string;
  readonly title: string;
  readonly salesEmployeeId?: string | null;
  readonly equipmentCommBps?: number;
  readonly equipmentCommPct?: unknown;
  readonly serviceCommBps?: number;
  readonly serviceCommPct?: unknown;
  readonly issueDate: string;
  readonly validUntil: string;
  readonly tax?: unknown;
  readonly taxAmount?: unknown;
  readonly estCost?: unknown;
  readonly notes?: string | null;
  readonly lines: readonly ProposalLineInput[];
}

export interface UpdateProposalInput {
  readonly id: string;
  readonly companyId?: string;
  readonly bookId?: string;
  readonly expectedVersion?: number;
  readonly proposalNumber?: string;
  readonly customerId?: string;
  readonly title?: string;
  readonly salesEmployeeId?: string | null;
  readonly equipmentCommBps?: number;
  readonly equipmentCommPct?: unknown;
  readonly serviceCommBps?: number;
  readonly serviceCommPct?: unknown;
  readonly issueDate?: string;
  readonly validUntil?: string;
  readonly tax?: unknown;
  readonly taxAmount?: unknown;
  readonly estCost?: unknown;
  readonly notes?: string | null;
  readonly lines?: readonly ProposalLineInput[];
}

export interface WinProposalOptions extends ProjectsMutationOptions {
  readonly expectedVersion?: number;
  readonly createJob?: boolean;
  readonly jobId?: string;
  readonly jobCode?: string;
  readonly jobName?: string;
  readonly reserveInventory?: boolean;
}

export interface ConvertToInvoiceOptions extends ProjectsMutationOptions {
  readonly expectedVersion?: number;
  readonly invoiceNumber?: string;
  readonly issueDate?: string;
  readonly dueDate?: string;
  readonly includeProposalLines?: boolean;
  readonly includeUnbilledTime?: boolean;
  readonly includeUnbilledExpenses?: boolean;
  readonly issueInventory?: boolean;
  readonly accrueCommissions?: boolean;
  readonly currencyId?: string;
  readonly memo?: string | null;
  readonly revenueAccountId?: string;
  readonly taxAmount?: unknown;
}

export interface ProjectConvertResult {
  readonly proposal: ProjectProposalRecord;
  readonly invoice: Record<string, unknown> & { readonly id: string; readonly status?: string };
  readonly inventoryIssue: Record<string, unknown> | null;
  readonly commissions: readonly SalesCommissionRecord[];
  readonly timeEntriesBilled: readonly string[];
  readonly expensesBilled: readonly string[];
  readonly replayed: boolean;
}

export interface CompensateInvoiceOptions extends ProjectsMutationOptions {
  readonly expectedVersion?: number;
  readonly postDate?: string;
  readonly memo?: string | null;
}

export interface ProjectCompensationResult {
  readonly proposal: ProjectProposalRecord;
  readonly invoice: Record<string, unknown> & { readonly id: string };
  readonly voidedCommissions: readonly string[];
  readonly unlinkedTimeEntries: readonly string[];
  readonly unlinkedExpenses: readonly string[];
  readonly reversedInventoryCost: Rat;
  readonly glTransaction: { readonly id: string; readonly status: string } | null;
  readonly replayed: boolean;
}

export interface CreateTimeEntryInput {
  readonly id?: string;
  readonly companyId?: string;
  readonly bookId?: string;
  readonly jobId: string;
  readonly employeeId: string;
  readonly workDate: string;
  readonly hours: unknown;
  readonly costRate?: unknown;
  readonly billRate?: unknown;
  readonly billable?: boolean;
  readonly status?: string;
  readonly description: string;
}

export interface UpdateTimeEntryInput {
  readonly id: string;
  readonly companyId?: string;
  readonly bookId?: string;
  readonly expectedVersion?: number;
  readonly jobId?: string;
  readonly employeeId?: string;
  readonly workDate?: string;
  readonly hours?: unknown;
  readonly costRate?: unknown;
  readonly billRate?: unknown;
  readonly billable?: boolean;
  readonly status?: string;
  readonly description?: string;
}

export interface CreateExpenseInput {
  readonly id?: string;
  readonly companyId?: string;
  readonly bookId?: string;
  readonly jobId: string;
  readonly employeeId?: string | null;
  readonly vendorId?: string | null;
  readonly itemId?: string | null;
  readonly locationId?: string | null;
  readonly expenseDate: string;
  readonly category: string;
  readonly cost: unknown;
  readonly costAmount?: unknown;
  readonly billAmount?: unknown;
  readonly markupBps?: number;
  readonly markupPct?: unknown;
  readonly billable?: boolean;
  readonly reimbursable?: boolean;
  readonly status?: string;
  readonly description: string;
}

export interface UpdateExpenseInput {
  readonly id: string;
  readonly companyId?: string;
  readonly bookId?: string;
  readonly expectedVersion?: number;
  readonly jobId?: string;
  readonly employeeId?: string | null;
  readonly vendorId?: string | null;
  readonly itemId?: string | null;
  readonly locationId?: string | null;
  readonly expenseDate?: string;
  readonly category?: string;
  readonly cost?: unknown;
  readonly costAmount?: unknown;
  readonly billAmount?: unknown;
  readonly markupBps?: number;
  readonly markupPct?: unknown;
  readonly billable?: boolean;
  readonly reimbursable?: boolean;
  readonly status?: string;
  readonly description?: string;
}

export interface BillTimeAndExpensesInput {
  readonly companyId?: string;
  readonly bookId?: string;
  readonly jobId: string;
  readonly invoiceId?: string | null;
  readonly invoiceNumber?: string;
  readonly issueDate?: string;
  readonly dueDate?: string;
  readonly timeEntryIds?: readonly string[];
  readonly expenseIds?: readonly string[];
  readonly revenueAccountId?: string;
  readonly currencyId?: string;
  readonly memo?: string | null;
}

export interface CreateCommissionInput {
  readonly id?: string;
  readonly companyId?: string;
  readonly bookId?: string;
  readonly employeeId: string;
  readonly proposalId?: string | null;
  readonly invoiceId?: string | null;
  readonly jobId?: string | null;
  readonly commissionDate: string;
  readonly commissionType: string;
  readonly basisAmount?: unknown;
  readonly basis?: unknown;
  readonly amount?: unknown;
  readonly rateBps?: number;
  readonly ratePct?: unknown;
  readonly memo?: string | null;
  readonly status?: string;
}

export interface ProfitabilityRow {
  readonly jobId: string;
  readonly jobCode: string;
  readonly jobName: string;
  readonly customerId: string | null;
  readonly proposalId: string | null;
  readonly proposalNumber: string | null;
  readonly bidAmount: Rat;
  readonly billedAmount: Rat;
  readonly laborCost: Rat;
  readonly expenseCost: Rat;
  readonly commissionCost: Rat;
  readonly totalCost: Rat;
  readonly grossMargin: Rat;
}

export interface ProjectProfitabilitySummary {
  readonly rows: readonly ProfitabilityRow[];
  readonly totals: {
    readonly bidAmount: Rat;
    readonly billedAmount: Rat;
    readonly laborCost: Rat;
    readonly expenseCost: Rat;
    readonly commissionCost: Rat;
    readonly totalCost: Rat;
    readonly grossMargin: Rat;
  };
}

export interface SalesCommissionRecordList {
  readonly rows: readonly SalesCommissionRecord[];
}

// ------------------------------------------------------------------ helpers

export function assertProjectsTransactionScoped(tx: unknown): asserts tx is StoreTransaction {
  if (!tx || typeof tx !== "object") {
    throw new AccountingError("E_CLI_ARGS", "projects mutation requires a transaction-bound ExecutionContext.tx");
  }
  const handle = tx as Record<string, unknown>;
  if (typeof handle.query !== "function" || typeof handle.execute !== "function") {
    throw new AccountingError("E_CLI_ARGS", "projects context tx must expose query() and execute()");
  }
  if (
    typeof handle.withTransaction === "function" ||
    typeof handle.schemaVersion === "function" ||
    typeof handle.close === "function"
  ) {
    throw new AccountingError(
      "E_CLI_ARGS",
      "projects mutation requires a transaction-bound handle, not the root StoreDriver",
    );
  }
}

function assertContext(ctx: unknown): asserts ctx is ProjectsExecutionContext {
  if (!ctx || typeof ctx !== "object") {
    throw new AccountingError("E_CLI_ARGS", "ProjectsStore mutation requires an ExecutionContext");
  }
  const record = ctx as Record<string, unknown>;
  assertProjectsTransactionScoped(record.tx);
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

export function deriveProjectsStepKey(
  baseKey: string | null | undefined,
  step: string,
): string {
  const base = typeof baseKey === "string" ? baseKey.trim() : "";
  const suffix = String(step ?? "").trim();
  if (!base) throw new AccountingError("E_CLI_ARGS", "projects idempotency base is required");
  if (!suffix) throw new AccountingError("E_CLI_ARGS", "projects idempotency step is required");
  return `${base}:${suffix}`;
}

function contextBaseKey(ctx: ProjectsExecutionContext): string {
  const base = (ctx.idempotencyKey && ctx.idempotencyKey.trim()) || ctx.operationId;
  if (!base) throw new AccountingError("E_CLI_ARGS", "projects execution context has no idempotency base");
  return base;
}

function contextStepKey(ctx: ProjectsExecutionContext, step: string): string {
  return deriveProjectsStepKey(contextBaseKey(ctx), step);
}

function withStepKey(ctx: ProjectsExecutionContext, key: string): ProjectsExecutionContext {
  return { ...ctx, idempotencyKey: key };
}

function scopeFromInput(
  ctx: ProjectsExecutionContext,
  input: { readonly companyId?: string; readonly bookId?: string },
): { companyId: string; bookId: string } {
  const companyId = input.companyId ?? ctx.companyId;
  const bookId = input.bookId ?? ctx.bookId;
  if (companyId !== ctx.companyId || bookId !== ctx.bookId) {
    throw new AccountingError("E_CLI_ARGS", "projects input scope must match ExecutionContext scope");
  }
  return { companyId, bookId };
}

function readScope(input: ProjectsScope): { companyId: string; bookId: string } {
  if (!input || typeof input !== "object") throw new AccountingError("E_CLI_ARGS", "scope is required");
  const bookId = typeof input.bookId === "string" ? input.bookId.trim() : "";
  if (!bookId) throw new AccountingError("E_CLI_ARGS", "bookId is required");
  const companyId =
    typeof input.companyId === "string" && input.companyId.trim() ? input.companyId.trim() : "default";
  return { companyId, bookId };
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

export async function runProjectsTransaction<T>(
  driver: StoreDriver,
  input: {
    readonly companyId: string;
    readonly bookId: string;
    readonly actorId?: string | null;
    readonly idempotencyKey?: string | null;
    readonly operationId?: string | null;
    readonly now?: Date;
  },
  fn: (ctx: ProjectsExecutionContext) => Promise<T>,
): Promise<T> {
  const operationId = input.operationId?.trim() || randomUUID();
  const idempotencyKey = input.idempotencyKey?.trim() || undefined;
  let attempt = 0;
  while (true) {
    attempt += 1;
    try {
      return await driver.withTransaction(async (tx) => {
        assertProjectsTransactionScoped(tx);
        const ctx: ProjectsExecutionContext = {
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
function rowRat(row: Record<string, unknown>, prefix: string): Rat {
  return parseRat(
    { num: toBigInt(row[`${prefix}_num`] ?? 0, `${prefix}_num`), denom: toBigInt(row[`${prefix}_denom`] ?? 1, `${prefix}_denom`) },
    prefix,
  );
}
function ratColumns(prefix: string, value: Rat): Record<string, bigint> {
  const normalized = parseRat(value, prefix);
  return { [`${prefix}_num`]: normalized.num, [`${prefix}_denom`]: normalized.denom };
}

async function requireBook(executor: Executor, scope: { companyId: string; bookId: string }): Promise<void> {
  const rows = await executor.query(
    `SELECT id FROM books WHERE id = ${ph(executor, 1)} AND company_id = ${ph(executor, 2)} LIMIT 1`,
    [scope.bookId, scope.companyId],
  );
  if (!rows[0]) {
    throw new AccountingError("E_PROJECT_NOT_FOUND", `book "${scope.bookId}" not found in company "${scope.companyId}"`);
  }
}

async function loadRowOrThrow(
  executor: Executor,
  table: string,
  scope: { companyId: string; bookId?: string },
  id: string,
  label: string,
): Promise<Record<string, unknown>> {
  const bookClause = scope.bookId !== undefined ? ` AND book_id = ${ph(executor, 3)}` : "";
  const params: unknown[] = scope.bookId !== undefined ? [id, scope.companyId, scope.bookId] : [id, scope.companyId];
  const rows = await executor.query(
    `SELECT * FROM ${table} WHERE id = ${ph(executor, 1)} AND company_id = ${ph(executor, 2)}${bookClause} LIMIT 1`,
    params as never[],
  );
  if (!rows[0]) throw new AccountingError("E_PROJECT_NOT_FOUND", `${label} "${id}" not found`);
  return rows[0] as Record<string, unknown>;
}

async function validateAccount(
  executor: Executor,
  scope: { companyId: string; bookId: string },
  accountId: string,
  label = "accountId",
): Promise<void> {
  const id = requiredText(accountId, label, 128);
  const rows = await executor.query(
    `SELECT id, archived, placeholder FROM accounts WHERE id = ${ph(executor, 1)} AND company_id = ${ph(executor, 2)} AND book_id = ${ph(executor, 3)} LIMIT 1`,
    [id, scope.companyId, scope.bookId],
  );
  if (!rows[0]) throw new AccountingError("E_PROJECT_NOT_FOUND", `${label} "${id}" not found`);
  if (readBool(rows[0].archived)) throw new AccountingError("E_ACCOUNT_ARCHIVED", `${label} "${id}" is archived`);
  if (readBool(rows[0].placeholder)) throw new AccountingError("E_PLACEHOLDER_ACCOUNT", `${label} "${id}" is placeholder`);
}

async function validateCustomer(
  executor: Executor,
  scope: { companyId: string; bookId: string },
  customerId: string,
): Promise<Record<string, unknown>> {
  if (!(await tableExists(executor, engineOf(executor), "customers", "customers"))) {
    throw new AccountingError("E_SUBLEDGER_NOT_FOUND", "customers table is unavailable");
  }
  const rows = await executor.query(
    `SELECT * FROM customers WHERE id = ${ph(executor, 1)} AND company_id = ${ph(executor, 2)} AND book_id = ${ph(executor, 3)} LIMIT 1`,
    [customerId, scope.companyId, scope.bookId],
  );
  if (!rows[0]) throw new AccountingError("E_PROJECT_NOT_FOUND", `customer "${customerId}" not found in the active book`);
  return rows[0] as Record<string, unknown>;
}

async function validateJob(
  executor: Executor,
  scope: { companyId: string; bookId: string },
  jobId: string,
): Promise<Record<string, unknown>> {
  if (!(await tableExists(executor, engineOf(executor), "jobs", "jobs"))) {
    throw new AccountingError("E_PROJECT_NOT_FOUND", `job "${jobId}" not found`);
  }
  const rows = await executor.query(
    `SELECT * FROM jobs WHERE id = ${ph(executor, 1)} AND company_id = ${ph(executor, 2)} AND book_id = ${ph(executor, 3)} LIMIT 1`,
    [jobId, scope.companyId, scope.bookId],
  );
  if (!rows[0]) throw new AccountingError("E_PROJECT_NOT_FOUND", `job "${jobId}" not found in the active book`);
  return rows[0] as Record<string, unknown>;
}

async function validateVendor(
  executor: Executor,
  scope: { companyId: string; bookId: string },
  vendorId: string,
): Promise<void> {
  if (!(await tableExists(executor, engineOf(executor), "vendors", "vendors"))) {
    throw new AccountingError("E_PROJECT_NOT_FOUND", `vendor "${vendorId}" not found`);
  }
  const rows = await executor.query(
    `SELECT id FROM vendors WHERE id = ${ph(executor, 1)} AND company_id = ${ph(executor, 2)} AND book_id = ${ph(executor, 3)} LIMIT 1`,
    [vendorId, scope.companyId, scope.bookId],
  );
  if (!rows[0]) throw new AccountingError("E_PROJECT_NOT_FOUND", `vendor "${vendorId}" not found in the active book`);
}

async function validateInventoryRef(
  executor: Executor,
  scope: { companyId: string; bookId: string },
  table: "inventory_items" | "inventory_locations" | "inventory_serials",
  id: string,
  label: string,
): Promise<void> {
  if (!(await tableExists(executor, engineOf(executor), table, table))) {
    throw new AccountingError("E_PROJECT_NOT_FOUND", `${label} "${id}" not found`);
  }
  const rows = await executor.query(
    `SELECT id FROM ${table} WHERE id = ${ph(executor, 1)} AND company_id = ${ph(executor, 2)} AND book_id = ${ph(executor, 3)} LIMIT 1`,
    [id, scope.companyId, scope.bookId],
  );
  if (!rows[0]) throw new AccountingError("E_PROJECT_NOT_FOUND", `${label} "${id}" not found in the active book`);
}

async function defaultCurrencyId(executor: Executor, companyId: string): Promise<string> {
  if (await tableExists(executor, engineOf(executor), "companies", "companies")) {
    const companyRows = await executor.query(
      `SELECT base_currency_code FROM companies WHERE id = ${ph(executor, 1)} LIMIT 1`,
      [companyId],
    );
    const base = rowNullable(companyRows[0]?.base_currency_code);
    if (base) {
      const rows = await executor.query(
        `SELECT id FROM commodities WHERE company_id = ${ph(executor, 1)} AND namespace = ${ph(executor, 2)} AND upper(mnemonic) = ${ph(executor, 3)} ORDER BY id LIMIT 1`,
        [companyId, "CURRENCY", base.toUpperCase()],
      );
      if (rows[0]) return rowString(rows[0].id);
    }
  }
  const rows = await executor.query(
    `SELECT id FROM commodities WHERE company_id = ${ph(executor, 1)} AND namespace = ${ph(executor, 2)} ORDER BY id LIMIT 1`,
    [companyId, "CURRENCY"],
  );
  if (!rows[0]) throw new AccountingError("E_PROJECT_NOT_FOUND", `no currency commodity found for company "${companyId}"`);
  return rowString(rows[0].id);
}

function parseLineType(value: unknown): "equipment" | "service" | "labor" | "expense" {
  return enumValue(value, ["equipment", "service", "labor", "expense"] as const, "lineType");
}
function parseExpenseCategory(value: unknown): "material" | "equipment" | "travel" | "subcontractor" | "permit" | "other" {
  return enumValue(value, ["material", "equipment", "travel", "subcontractor", "permit", "other"] as const, "category");
}
function parseCommissionType(value: unknown): "equipment" | "service" | "retail" | "manual" {
  return enumValue(value, ["equipment", "service", "retail", "manual"] as const, "commissionType");
}
function parsePercentBps(value: unknown, label: string): number {
  const pct = parseNonNegativeRat(value, label);
  const scaled = mul(pct, parseRat("100"), label);
  const n = scaled.num / scaled.denom;
  if (scaled.num % scaled.denom !== 0n || n < 0n || n > 10000n) {
    throw new AccountingError("E_CLI_ARGS", `${label} must map to integer basis points between 0 and 10000`);
  }
  return Number(n);
}
function parseBps(value: unknown, label: string, max: number): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > max) {
    throw new AccountingError("E_CLI_ARGS", `${label} must be an integer between 0 and ${max}`);
  }
  return n;
}
function parseStatusFilter(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  return String(value);
}

function mapProposalLine(row: Record<string, unknown>): ProjectProposalLineRecord {
  return {
    id: rowString(row.id),
    companyId: rowString(row.company_id),
    proposalId: rowString(row.proposal_id),
    lineNo: rowNumber(row.line_no),
    lineType: rowString(row.line_type) as ProjectProposalLineRecord["lineType"],
    itemId: rowNullable(row.item_id),
    locationId: rowNullable(row.location_id),
    serialId: rowNullable(row.serial_id),
    description: rowString(row.description),
    accountId: rowString(row.account_id),
    quantity: rowRat(row, "quantity"),
    unitPrice: rowRat(row, "unit_price"),
    unitCost: rowRat(row, "unit_cost"),
    amount: rowRat(row, "amount"),
    commissionable: readBool(row.commissionable),
  };
}

function mapProposal(row: Record<string, unknown>, lines?: readonly ProjectProposalLineRecord[]): ProjectProposalRecord {
  return {
    id: rowString(row.id),
    companyId: rowString(row.company_id),
    bookId: rowString(row.book_id),
    proposalNumber: rowString(row.proposal_number),
    customerId: rowString(row.customer_id),
    jobId: rowNullable(row.job_id),
    title: rowString(row.title),
    status: rowString(row.status) as ProjectProposalRecord["status"],
    salesEmployeeId: rowNullable(row.sales_employee_id),
    equipmentCommBps: rowNumber(row.equipment_comm_bps),
    serviceCommBps: rowNumber(row.service_comm_bps),
    issueDate: rowString(row.issue_date),
    validUntil: rowString(row.valid_until),
    subtotal: rowRat(row, "subtotal"),
    tax: rowRat(row, "tax"),
    total: rowRat(row, "total"),
    estCost: rowRat(row, "est_cost"),
    convertedInvoiceId: rowNullable(row.converted_invoice_id),
    idempotencyKey: rowNullable(row.idempotency_key),
    notes: rowNullable(row.notes),
    createdBy: rowNullable(row.created_by),
    version: rowNumber(row.version),
    createdAt: rowString(row.created_at),
    updatedAt: rowString(row.updated_at),
    ...(lines ? { lines } : {}),
  };
}

function mapTimeEntry(row: Record<string, unknown>): ProjectTimeEntryRecord {
  return {
    id: rowString(row.id),
    companyId: rowString(row.company_id),
    bookId: rowString(row.book_id),
    jobId: rowString(row.job_id),
    employeeId: rowString(row.employee_id),
    workDate: rowString(row.work_date),
    hours: rowRat(row, "hours"),
    costRate: rowRat(row, "cost_rate"),
    billRate: rowRat(row, "bill_rate"),
    billable: readBool(row.billable),
    status: rowString(row.status) as ProjectTimeEntryRecord["status"],
    invoiceId: rowNullable(row.invoice_id),
    payrollRunId: rowNullable(row.payroll_run_id),
    description: rowString(row.description),
    createdBy: rowNullable(row.created_by),
    approvedBy: rowNullable(row.approved_by),
    version: rowNumber(row.version),
    createdAt: rowString(row.created_at),
    updatedAt: rowString(row.updated_at),
  };
}

function mapExpense(row: Record<string, unknown>): ProjectExpenseRecord {
  return {
    id: rowString(row.id),
    companyId: rowString(row.company_id),
    bookId: rowString(row.book_id),
    jobId: rowString(row.job_id),
    employeeId: rowNullable(row.employee_id),
    vendorId: rowNullable(row.vendor_id),
    itemId: rowNullable(row.item_id),
    locationId: rowNullable(row.location_id),
    expenseDate: rowString(row.expense_date),
    category: rowString(row.category) as ProjectExpenseRecord["category"],
    cost: rowRat(row, "cost"),
    billAmount: rowRat(row, "bill_amount"),
    markupBps: rowNumber(row.markup_bps),
    billable: readBool(row.billable),
    reimbursable: readBool(row.reimbursable),
    status: rowString(row.status) as ProjectExpenseRecord["status"],
    invoiceId: rowNullable(row.invoice_id),
    payrollRunId: rowNullable(row.payroll_run_id),
    description: rowString(row.description),
    createdBy: rowNullable(row.created_by),
    approvedBy: rowNullable(row.approved_by),
    version: rowNumber(row.version),
    createdAt: rowString(row.created_at),
    updatedAt: rowString(row.updated_at),
  };
}

function mapInvoiceLite(value: Record<string, unknown>): Record<string, unknown> & { readonly id: string; readonly status?: string } {
  if ("doc_type" in value || "company_id" in value) {
    return {
      id: rowString(value.id),
      companyId: rowString(value.company_id),
      bookId: rowString(value.book_id),
      docType: rowString(value.doc_type),
      number: rowString(value.number),
      contactType: rowString(value.contact_type),
      contactId: rowString(value.contact_id),
      issueDate: rowString(value.issue_date),
      dueDate: rowString(value.due_date),
      currencyId: rowString(value.currency_id),
      memo: rowNullable(value.memo),
      subtotal: rowRat(value, "subtotal"),
      tax: rowRat(value, "tax"),
      total: rowRat(value, "total"),
      status: rowString(value.status),
      glTxId: rowNullable(value.gl_tx_id),
      createdBy: rowNullable(value.created_by),
      lastEditedBy: rowNullable(value.last_edited_by),
      approvedBy: rowNullable(value.approved_by),
      postedBy: rowNullable(value.posted_by),
      postedAt: rowNullable(value.posted_at),
      idempotencyKey: rowNullable(value.idempotency_key),
      version: rowNumber(value.version),
      createdAt: rowString(value.created_at),
      updatedAt: rowString(value.updated_at),
    };
  }
  return { ...value, id: rowString(value.id), ...(value.status !== undefined ? { status: rowString(value.status) } : {}) };
}

function mapCommission(row: Record<string, unknown>): SalesCommissionRecord {
  return {
    id: rowString(row.id),
    companyId: rowString(row.company_id),
    bookId: rowString(row.book_id),
    employeeId: rowString(row.employee_id),
    proposalId: rowNullable(row.proposal_id),
    invoiceId: rowNullable(row.invoice_id),
    jobId: rowNullable(row.job_id),
    commissionDate: rowString(row.commission_date),
    commissionType: rowString(row.commission_type) as SalesCommissionRecord["commissionType"],
    basis: rowRat(row, "basis"),
    amount: rowRat(row, "amount"),
    rateBps: rowNumber(row.rate_bps),
    status: rowString(row.status) as SalesCommissionRecord["status"],
    payrollRunId: rowNullable(row.payroll_run_id),
    memo: rowNullable(row.memo),
    approvedBy: rowNullable(row.approved_by),
    version: rowNumber(row.version),
    createdAt: rowString(row.created_at),
    updatedAt: rowString(row.updated_at),
  };
}

interface PreparedProposalLine {
  readonly id: string;
  readonly lineNo: number;
  readonly lineType: "equipment" | "service" | "labor" | "expense";
  readonly itemId: string | null;
  readonly locationId: string | null;
  readonly serialId: string | null;
  readonly description: string;
  readonly accountId: string;
  readonly quantity: Rat;
  readonly unitPrice: Rat;
  readonly unitCost: Rat;
  readonly amount: Rat;
  readonly commissionable: boolean;
}

async function prepareProposalLines(
  executor: Executor,
  scope: { companyId: string; bookId: string },
  lines: readonly ProposalLineInput[],
): Promise<{ lines: PreparedProposalLine[]; subtotal: Rat; estCost: Rat }> {
  if (!Array.isArray(lines) || lines.length === 0) {
    throw new AccountingError("E_CLI_ARGS", "proposal requires at least one line");
  }
  const prepared: PreparedProposalLine[] = [];
  let subtotal = ZERO;
  let estCost = ZERO;
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index] as unknown as Record<string, unknown>;
    const lineType = parseLineType(raw.lineType ?? raw.line_type);
    const accountId = requiredText(raw.accountId ?? raw.account_id, `lines[${index}].accountId`, 128);
    await validateAccount(executor, scope, accountId, `lines[${index}].accountId`);
    const itemId = optionalText(raw.itemId ?? raw.item_id, `lines[${index}].itemId`, 128);
    const locationId = optionalText(raw.locationId ?? raw.location_id, `lines[${index}].locationId`, 128);
    const serialId = optionalText(raw.serialId ?? raw.serial_id, `lines[${index}].serialId`, 128);
    if (itemId) await validateInventoryRef(executor, scope, "inventory_items", itemId, "itemId");
    if (locationId) await validateInventoryRef(executor, scope, "inventory_locations", locationId, "locationId");
    if (serialId) {
      await validateInventoryRef(executor, scope, "inventory_serials", serialId, "serialId");
      const serialRows = await executor.query(
        `SELECT item_id, location_id FROM inventory_serials WHERE id = ${ph(executor, 1)} AND company_id = ${ph(executor, 2)} AND book_id = ${ph(executor, 3)} LIMIT 1`,
        [serialId, scope.companyId, scope.bookId],
      );
      if (!serialRows[0]) throw new AccountingError("E_PROJECT_NOT_FOUND", `serial "${serialId}" not found`);
      if (itemId && rowString(serialRows[0].item_id) !== itemId) {
        throw new AccountingError(
          "E_INVENTORY_SERIAL_CONFLICT",
          `serial "${serialId}" does not belong to item "${itemId}"`,
        );
      }
      if (locationId && rowString(serialRows[0].location_id) !== locationId) {
        throw new AccountingError(
          "E_INVENTORY_SERIAL_CONFLICT",
          `serial "${serialId}" does not belong to location "${locationId}"`,
        );
      }
    }
    const quantity = raw.quantity !== undefined ? parsePositiveRat(raw.quantity, `lines[${index}].quantity`) : parseRat("1");
    let unitPrice = raw.unitPrice !== undefined || raw.unit_price !== undefined
      ? parseNonNegativeRat(raw.unitPrice ?? raw.unit_price, `lines[${index}].unitPrice`)
      : parseRat("0");
    let amount: Rat;
    if (raw.amount !== undefined) {
      amount = parseNonNegativeRat(raw.amount, `lines[${index}].amount`);
      if (raw.unitPrice === undefined && raw.unit_price === undefined) {
        unitPrice = div(amount, quantity, `lines[${index}].unitPrice`);
      }
    } else {
      amount = mul(quantity, unitPrice, `lines[${index}].amount`);
    }
    const unitCost = raw.unitCost !== undefined || raw.unit_cost !== undefined
      ? parseNonNegativeRat(raw.unitCost ?? raw.unit_cost, `lines[${index}].unitCost`)
      : ZERO;
    const description = requiredText(
      raw.description ?? `Line ${index + 1}`,
      `lines[${index}].description`,
      500,
    );
    const lineNo = raw.lineNo !== undefined || raw.line_no !== undefined ? Number(raw.lineNo ?? raw.line_no) : index + 1;
    if (!Number.isInteger(lineNo) || lineNo < 0) throw new AccountingError("E_CLI_ARGS", `lines[${index}].lineNo must be a non-negative integer`);
    const commissionable = raw.commissionable !== undefined ? optionalBoolean(raw.commissionable, `lines[${index}].commissionable`)! : true;
    prepared.push({
      id: raw.id !== undefined ? requiredText(raw.id, `lines[${index}].id`, 128) : newId(),
      lineNo,
      lineType,
      itemId,
      locationId,
      serialId,
      description,
      accountId,
      quantity,
      unitPrice,
      unitCost,
      amount,
      commissionable,
    });
    subtotal = add(subtotal, amount, "proposal subtotal");
    estCost = add(estCost, mul(quantity, unitCost, "proposal estimated cost"), "proposal estCost");
  }
  return { lines: prepared, subtotal, estCost };
}

function normalizeProposalLinesForCompare(lines: readonly ProjectProposalLineRecord[]): string {
  return JSON.stringify(
    [...lines]
      .sort((a, b) => a.lineNo - b.lineNo || a.id.localeCompare(b.id))
      .map((line) => ({
        lineNo: line.lineNo,
        lineType: line.lineType,
        itemId: line.itemId,
        locationId: line.locationId,
        serialId: line.serialId,
        description: line.description,
        accountId: line.accountId,
        quantity: wireRat(line.quantity),
        unitPrice: wireRat(line.unitPrice),
        unitCost: wireRat(line.unitCost),
        amount: wireRat(line.amount),
        commissionable: line.commissionable,
      })),
  );
}

async function loadProposalWithLines(
  executor: Executor,
  scope: { companyId: string; bookId: string },
  id: string,
): Promise<ProjectProposalRecord> {
  const row = await loadRowOrThrow(executor, "project_proposals", scope, id, "project proposal");
  const lineRows = await executor.query(
    `SELECT * FROM project_proposal_lines WHERE proposal_id = ${ph(executor, 1)} AND company_id = ${ph(executor, 2)} ORDER BY line_no, id`,
    [id, scope.companyId],
  );
  return mapProposal(row, lineRows.map(mapProposalLine));
}

async function writeProposalLines(
  executor: Executor,
  scope: { companyId: string; bookId: string },
  proposalId: string,
  lines: readonly PreparedProposalLine[],
): Promise<void> {
  for (const line of lines) {
    await insertRow(executor, "project_proposal_lines", {
      id: line.id,
      company_id: scope.companyId,
      proposal_id: proposalId,
      line_no: line.lineNo,
      line_type: line.lineType,
      item_id: line.itemId,
      location_id: line.locationId,
      serial_id: line.serialId,
      description: line.description,
      account_id: line.accountId,
      ...ratColumns("quantity", line.quantity),
      ...ratColumns("unit_price", line.unitPrice),
      ...ratColumns("unit_cost", line.unitCost),
      ...ratColumns("amount", line.amount),
      commissionable: boolParam(executor, line.commissionable),
    });
  }
}

async function getProposalByIdempotencyKey(
  executor: Executor,
  scope: { companyId: string; bookId: string },
  key: string,
): Promise<ProjectProposalRecord | null> {
  const rows = await executor.query(
    `SELECT id FROM project_proposals WHERE company_id = ${ph(executor, 1)} AND book_id = ${ph(executor, 2)} AND idempotency_key = ${ph(executor, 3)} LIMIT 1`,
    [scope.companyId, scope.bookId, key],
  );
  if (!rows[0]) return null;
  return loadProposalWithLines(executor, scope, rowString(rows[0].id));
}

async function loadMetaJson(
  executor: Executor,
  scope: { companyId: string; bookId: string },
  objType: string,
  objId: string,
  slotKey: string,
): Promise<unknown | null> {
  if (!(await tableExists(executor, engineOf(executor), "metadata_slots", "metadata_slots"))) return null;
  const rows = await executor.query(
    `SELECT json_val FROM metadata_slots WHERE company_id = ${ph(executor, 1)} AND obj_type = ${ph(executor, 2)} AND obj_id = ${ph(executor, 3)} AND slot_key = ${ph(executor, 4)} LIMIT 1`,
    [scope.companyId, objType, objId, slotKey],
  );
  if (!rows[0]) return null;
  const raw = rows[0].json_val;
  if (typeof raw === "string") {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  return raw;
}

async function upsertMetaJson(
  executor: Executor,
  scope: { companyId: string; bookId: string },
  objType: string,
  objId: string,
  slotKey: string,
  value: unknown,
): Promise<void> {
  if (!(await tableExists(executor, engineOf(executor), "metadata_slots", "metadata_slots"))) return;
  const encoded = JSON.stringify(value);
  const rows = await executor.query(
    `SELECT id FROM metadata_slots WHERE company_id = ${ph(executor, 1)} AND obj_type = ${ph(executor, 2)} AND obj_id = ${ph(executor, 3)} AND slot_key = ${ph(executor, 4)} LIMIT 1`,
    [scope.companyId, objType, objId, slotKey],
  );
  if (rows[0]) {
    await executor.execute(
      `UPDATE metadata_slots SET slot_type = 'json', json_val = ${ph(executor, 1)}, string_val = NULL WHERE id = ${ph(executor, 2)} AND company_id = ${ph(executor, 3)}`,
      [encoded, rowString(rows[0].id), scope.companyId],
    );
  } else {
    await insertRow(executor, "metadata_slots", {
      id: newId(),
      company_id: scope.companyId,
      obj_type: objType,
      obj_id: objId,
      slot_key: slotKey,
      slot_type: "json",
      int_val: null,
      num_val: null,
      denom_val: null,
      string_val: null,
      json_val: encoded,
      guid_val: null,
    });
  }
}

async function deleteMetaSlot(
  executor: Executor,
  scope: { companyId: string; bookId: string },
  objType: string,
  objId: string,
  slotKey: string,
): Promise<void> {
  if (!(await tableExists(executor, engineOf(executor), "metadata_slots", "metadata_slots"))) return;
  await executor.execute(
    `DELETE FROM metadata_slots WHERE company_id = ${ph(executor, 1)} AND obj_type = ${ph(executor, 2)} AND obj_id = ${ph(executor, 3)} AND slot_key = ${ph(executor, 4)}`,
    [scope.companyId, objType, objId, slotKey],
  );
}

export class ProjectsStore {
  readonly driver: StoreDriver;
  readonly accountingStore: ProjectsAccountingStorePort | null;
  private readonly explicitSubledgerPort: ProjectsSubledgerPort | null;
  private readonly explicitInventoryPort: ProjectsInventoryPort | null;
  private readonly companyModules: ProjectsCompanyModules | null;
  private readonly explicitPayrollEnabled: boolean | undefined;
  private readonly explicitInventoryEnabled: boolean | undefined;
  private readonly defaultWormSchema: boolean;
  private subledgerCache: ProjectsSubledgerPort | null;
  private inventoryCache: ProjectsInventoryPort | null;

  constructor(
    optionsOrDriver: ProjectsStoreOptions | StoreDriver,
    maybeStore?: ProjectsAccountingStorePort | null,
    maybeOptions: Partial<ProjectsStoreOptions> = {},
  ) {
    if (optionsOrDriver && typeof optionsOrDriver === "object" && "engineName" in optionsOrDriver) {
      this.driver = optionsOrDriver as StoreDriver;
      this.accountingStore = maybeStore ?? null;
      this.explicitSubledgerPort = maybeOptions.subledgerPort ?? maybeOptions.subledgers ?? null;
      this.explicitInventoryPort = maybeOptions.inventoryPort ?? maybeOptions.inventoryStore ?? null;
      this.companyModules = maybeOptions.companyModules ?? null;
      this.explicitPayrollEnabled = maybeOptions.payrollEnabled;
      this.explicitInventoryEnabled = maybeOptions.inventoryEnabled;
      this.defaultWormSchema = maybeOptions.wormSchema === true;
      this.subledgerCache = null;
      this.inventoryCache = null;
    } else {
      const options = optionsOrDriver as ProjectsStoreOptions;
      this.driver = options.driver;
      this.accountingStore = options.accountingStore ?? options.store ?? null;
      this.explicitSubledgerPort = options.subledgerPort ?? options.subledgers ?? null;
      this.explicitInventoryPort = options.inventoryPort ?? options.inventoryStore ?? null;
      this.companyModules = options.companyModules ?? null;
      this.explicitPayrollEnabled = options.payrollEnabled;
      this.explicitInventoryEnabled = options.inventoryEnabled;
      this.defaultWormSchema = options.wormSchema === true;
      this.subledgerCache = null;
      this.inventoryCache = null;
    }
  }

  private async wormSchema(
    options?: ProjectsMutationOptions,
    executor?: Executor,
  ): Promise<boolean> {
    if (options?.wormSchema !== undefined) return options.wormSchema;
    if (this.defaultWormSchema) return true;
    if (executor) {
      try {
        return await tableExists(executor, engineOf(executor), "worm_archives", "worm_archives");
      } catch {
        return false;
      }
    }
    return false;
  }

  private async subledgerPort(): Promise<ProjectsSubledgerPort> {
    if (this.explicitSubledgerPort) return this.explicitSubledgerPort;
    if (this.subledgerCache) return this.subledgerCache;
    const specifier = "@shing.wong/sure-accounting-host-node/subledgers";
    let mod: Record<string, unknown>;
    try {
      mod = (await import(specifier)) as Record<string, unknown>;
    } catch (error) {
      throw new AccountingError(
        "E_CLI_FAILED",
        "host subledger helpers are unavailable for projects integration",
        undefined,
        { cause: error },
      );
    }
    if (
      typeof mod.createJobInTransaction !== "function" ||
      typeof mod.createInvoiceInTransaction !== "function"
    ) {
      throw new AccountingError("E_CLI_FAILED", "host subledger helpers are incomplete");
    }
    this.subledgerCache = {
      createJobInTransaction: (tx, input) =>
        (mod.createJobInTransaction as ProjectsSubledgerPort["createJobInTransaction"])(tx, input),
      createInvoiceInTransaction: (tx, store, input, options) =>
        (mod.createInvoiceInTransaction as ProjectsSubledgerPort["createInvoiceInTransaction"])(tx, store, input, options),
    };
    return this.subledgerCache;
  }

  private async companyModuleSetting(
    executor: Executor,
    companyId: string,
    key: "payroll" | "inventory",
  ): Promise<boolean | null> {
    if (!(await tableExists(executor, engineOf(executor), "companies", "companies"))) return null;
    const rows = await executor.query(
      `SELECT enabled_modules_json FROM companies WHERE id = ${ph(executor, 1)} LIMIT 1`,
      [companyId],
    );
    if (!rows[0]) return null;
    const raw = rows[0].enabled_modules_json;
    if (raw === null || raw === undefined || raw === "") return null;
    try {
      const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        if (key in record) return record[key] === true;
      }
    } catch {
      return null;
    }
    return null;
  }

  private async payrollMode(
    executor: Executor,
    companyId: string,
  ): Promise<boolean | null> {
    if (this.explicitPayrollEnabled !== undefined) return this.explicitPayrollEnabled;
    if (this.companyModules?.payroll !== undefined) return this.companyModules.payroll === true;
    const stored = await this.companyModuleSetting(executor, companyId, "payroll");
    return stored;
  }

  private async inventoryEnabled(
    executor: Executor,
    companyId: string,
  ): Promise<boolean> {
    if (this.explicitInventoryEnabled !== undefined) return this.explicitInventoryEnabled;
    if (this.companyModules?.inventory !== undefined) return this.companyModules.inventory === true;
    if (this.explicitInventoryPort) return true;
    const stored = await this.companyModuleSetting(executor, companyId, "inventory");
    // Direct store usage without configured modules still permits the lazy
    // inventory integration; explicit false / stored false disables it.
    return stored !== false;
  }

  private async inventoryPortFor(
    executor: Executor,
    scope: { companyId: string },
    wormSchema = false,
  ): Promise<ProjectsInventoryPort> {
    if (!(await this.inventoryEnabled(executor, scope.companyId))) {
      throw new AccountingError("E_MODULE_DISABLED", "inventory module is not enabled for this company");
    }
    if (this.explicitInventoryPort) return this.explicitInventoryPort;
    if (this.inventoryCache) return this.inventoryCache;
    const specifier = "@shing.wong/sure-accounting-inventory";
    let mod: Record<string, unknown>;
    try {
      mod = (await import(specifier)) as Record<string, unknown>;
    } catch (error) {
      throw new AccountingError("E_MODULE_DISABLED", "inventory package is unavailable for projects integration", undefined, {
        cause: error,
      });
    }
    const InventoryStoreCtor = mod.InventoryStore as
      | (new (options: Record<string, unknown>) => ProjectsInventoryPort)
      | undefined;
    if (typeof InventoryStoreCtor !== "function") {
      throw new AccountingError("E_MODULE_DISABLED", "inventory package does not expose InventoryStore");
    }
    this.inventoryCache = new InventoryStoreCtor({
      driver: this.driver,
      accountingStore: this.accountingStore,
      wormSchema,
    });
    return this.inventoryCache;
  }

  private async validateEmployee(
    executor: Executor,
    scope: { companyId: string; bookId: string },
    employeeIdInput: unknown,
    label = "employeeId",
  ): Promise<string> {
    const employeeId = requiredText(employeeIdInput, label, 128);
    const payrollMode = await this.payrollMode(executor, scope.companyId);
    const hasPayrollEmployees = await tableExists(executor, engineOf(executor), "payroll_employees", "payroll_employees");
    if (payrollMode === true) {
      if (!hasPayrollEmployees) {
        throw new AccountingError("E_PROJECT_NOT_FOUND", `${label} "${employeeId}" not found in payroll employees`);
      }
      const rows = await executor.query(
        `SELECT id FROM payroll_employees WHERE id = ${ph(executor, 1)} AND company_id = ${ph(executor, 2)} AND book_id = ${ph(executor, 3)} LIMIT 1`,
        [employeeId, scope.companyId, scope.bookId],
      );
      if (!rows[0]) {
        throw new AccountingError("E_PROJECT_NOT_FOUND", `${label} "${employeeId}" not found in the active payroll book`);
      }
      return employeeId;
    }
    const hasMemberships = await tableExists(executor, engineOf(executor), "company_memberships", "company_memberships");
    const checkMembership = async (): Promise<boolean> => {
      if (!hasMemberships) return false;
      const rows = await executor.query(
        `SELECT m.user_id FROM company_memberships m LEFT JOIN users u ON u.id = m.user_id ` +
          `WHERE m.company_id = ${ph(executor, 1)} AND m.user_id = ${ph(executor, 2)} ` +
          `AND (u.status = 'active' OR u.status IS NULL) LIMIT 1`,
        [scope.companyId, employeeId],
      );
      return Boolean(rows[0]);
    };
    if (payrollMode === false) {
      if (hasMemberships) {
        if (!(await checkMembership())) {
          throw new AccountingError("E_PROJECT_NOT_FOUND", `${label} "${employeeId}" is not an active company member`);
        }
      }
      return employeeId;
    }
    // Unspecified mode: accept a scoped payroll employee or active membership.
    if (hasPayrollEmployees) {
      const payrollRows = await executor.query(
        `SELECT id FROM payroll_employees WHERE id = ${ph(executor, 1)} AND company_id = ${ph(executor, 2)} AND book_id = ${ph(executor, 3)} LIMIT 1`,
        [employeeId, scope.companyId, scope.bookId],
      );
      if (payrollRows[0]) return employeeId;
    }
    if (await checkMembership()) return employeeId;
    if (hasMemberships || hasPayrollEmployees) {
      throw new AccountingError("E_PROJECT_NOT_FOUND", `${label} "${employeeId}" not found in the active book`);
    }
    return employeeId;
  }

  // ------------------------------------------------------------- proposals
  async createProposal(
    ctx: ProjectsExecutionContext,
    input: CreateProposalInput,
    options?: ProjectsMutationOptions,
  ): Promise<ProjectProposalRecord> {
    assertContext(ctx);
    const scope = scopeFromInput(ctx, input);
    await requireBook(ctx.tx, scope);
    const proposalNumber = requiredText(input.proposalNumber, "proposalNumber", 120);
    const customerId = requiredText(input.customerId, "customerId", 128);
    await validateCustomer(ctx.tx, scope, customerId);
    const title = requiredText(input.title, "title", 500);
    const salesEmployeeId =
      input.salesEmployeeId !== undefined && input.salesEmployeeId !== null && String(input.salesEmployeeId).trim() !== ""
        ? await this.validateEmployee(ctx.tx, scope, input.salesEmployeeId, "salesEmployeeId")
        : null;
    const equipmentCommBps =
      input.equipmentCommBps !== undefined
        ? parseBps(input.equipmentCommBps, "equipmentCommBps", 10000)
        : input.equipmentCommPct !== undefined
          ? parsePercentBps(input.equipmentCommPct, "equipmentCommPct")
          : 400;
    const serviceCommBps =
      input.serviceCommBps !== undefined
        ? parseBps(input.serviceCommBps, "serviceCommBps", 10000)
        : input.serviceCommPct !== undefined
          ? parsePercentBps(input.serviceCommPct, "serviceCommPct")
          : 800;
    const issueDate = assertIsoDate(input.issueDate, "issueDate");
    const validUntil = assertIsoDate(input.validUntil, "validUntil");
    if (validUntil < issueDate) throw new AccountingError("E_CLI_ARGS", "validUntil must not precede issueDate");
    const taxInput = input.tax ?? input.taxAmount ?? 0;
    const tax = parseNonNegativeRat(taxInput, "tax");
    const notes = optionalText(input.notes, "notes", 4000);
    const prepared = await prepareProposalLines(ctx.tx, scope, input.lines);
    const estCost =
      input.estCost !== undefined
        ? parseNonNegativeRat(input.estCost, "estCost")
        : prepared.estCost;
    const total = add(prepared.subtotal, tax, "proposal total");
    const idemBase = contextBaseKey(ctx);
    const idempotencyKey = deriveProjectsStepKey(idemBase, "proposal");
    const existing = await getProposalByIdempotencyKey(ctx.tx, scope, idempotencyKey);
    if (existing) {
      const matches =
        existing.proposalNumber === proposalNumber &&
        existing.customerId === customerId &&
        existing.title === title &&
        (existing.salesEmployeeId ?? null) === salesEmployeeId &&
        existing.equipmentCommBps === equipmentCommBps &&
        existing.serviceCommBps === serviceCommBps &&
        existing.issueDate === issueDate &&
        existing.validUntil === validUntil &&
        equal(existing.tax, tax) &&
        equal(existing.estCost, estCost) &&
        (existing.notes ?? null) === notes &&
        normalizeProposalLinesForCompare(existing.lines ?? []) ===
          normalizeProposalLinesForCompare(
            prepared.lines.map((line) => ({
              id: line.id,
              companyId: scope.companyId,
              proposalId: existing.id,
              lineNo: line.lineNo,
              lineType: line.lineType,
              itemId: line.itemId,
              locationId: line.locationId,
              serialId: line.serialId,
              description: line.description,
              accountId: line.accountId,
              quantity: line.quantity,
              unitPrice: line.unitPrice,
              unitCost: line.unitCost,
              amount: line.amount,
              commissionable: line.commissionable,
            })),
          );
      if (!matches) {
        throw new AccountingError("E_CONFLICT", "idempotency key was reused with a different proposal payload", {
          idempotencyKey,
        });
      }
      return existing;
    }
    const id = input.id ? requiredText(input.id, "id", 128) : newId();
    const now = ctx.now.toISOString();
    try {
      await insertRow(ctx.tx, "project_proposals", {
        id,
        company_id: scope.companyId,
        book_id: scope.bookId,
        proposal_number: proposalNumber,
        customer_id: customerId,
        job_id: null,
        title,
        status: "draft",
        sales_employee_id: salesEmployeeId,
        equipment_comm_bps: equipmentCommBps,
        service_comm_bps: serviceCommBps,
        issue_date: issueDate,
        valid_until: validUntil,
        ...ratColumns("subtotal", prepared.subtotal),
        ...ratColumns("tax", tax),
        ...ratColumns("total", total),
        ...ratColumns("est_cost", estCost),
        converted_invoice_id: null,
        idempotency_key: idempotencyKey,
        notes,
        created_by: ctx.actorId,
        version: 1,
        created_at: now,
        updated_at: now,
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AccountingError("E_CONFLICT", `proposal number "${proposalNumber}" or id already exists in the active book`);
      }
      throw error;
    }
    await writeProposalLines(ctx.tx, scope, id, prepared.lines);
    return loadProposalWithLines(ctx.tx, scope, id);
  }

  async updateProposal(
    ctx: ProjectsExecutionContext,
    input: UpdateProposalInput,
    options?: ProjectsMutationOptions,
  ): Promise<ProjectProposalRecord> {
    assertContext(ctx);
    const scope = scopeFromInput(ctx, input);
    const existing = await loadProposalWithLines(ctx.tx, scope, requiredText(input.id, "id", 128));
    if (existing.status !== "draft" && existing.status !== "sent") {
      throw new AccountingError(
        "E_PROJECT_INVALID_STATE",
        `proposal in status "${existing.status}" cannot be edited`,
      );
    }
    if (existing.convertedInvoiceId) {
      throw new AccountingError("E_PROJECT_ALREADY_BILLED", "proposal is already converted to an invoice");
    }
    const expectedVersion = input.expectedVersion ?? options?.expectedVersion ?? existing.version;
    if (expectedVersion !== existing.version) {
      throw new AccountingError("E_CONFLICT", "project proposal version mismatch; re-fetch and retry");
    }
    const proposalNumber =
      input.proposalNumber !== undefined ? requiredText(input.proposalNumber, "proposalNumber", 120) : existing.proposalNumber;
    const customerId =
      input.customerId !== undefined ? requiredText(input.customerId, "customerId", 128) : existing.customerId;
    if (input.customerId !== undefined) await validateCustomer(ctx.tx, scope, customerId);
    const title = input.title !== undefined ? requiredText(input.title, "title", 500) : existing.title;
    const salesEmployeeId =
      input.salesEmployeeId !== undefined
        ? input.salesEmployeeId === null || String(input.salesEmployeeId).trim() === ""
          ? null
          : await this.validateEmployee(ctx.tx, scope, input.salesEmployeeId, "salesEmployeeId")
        : existing.salesEmployeeId;
    const equipmentCommBps =
      input.equipmentCommBps !== undefined
        ? parseBps(input.equipmentCommBps, "equipmentCommBps", 10000)
        : input.equipmentCommPct !== undefined
          ? parsePercentBps(input.equipmentCommPct, "equipmentCommPct")
          : existing.equipmentCommBps;
    const serviceCommBps =
      input.serviceCommBps !== undefined
        ? parseBps(input.serviceCommBps, "serviceCommBps", 10000)
        : input.serviceCommPct !== undefined
          ? parsePercentBps(input.serviceCommPct, "serviceCommPct")
          : existing.serviceCommBps;
    const issueDate = input.issueDate !== undefined ? assertIsoDate(input.issueDate, "issueDate") : existing.issueDate;
    const validUntil = input.validUntil !== undefined ? assertIsoDate(input.validUntil, "validUntil") : existing.validUntil;
    if (validUntil < issueDate) throw new AccountingError("E_CLI_ARGS", "validUntil must not precede issueDate");
    const tax =
      input.tax !== undefined || input.taxAmount !== undefined
        ? parseNonNegativeRat(input.tax ?? input.taxAmount, "tax")
        : existing.tax;
    const notes = input.notes !== undefined ? optionalText(input.notes, "notes", 4000) : existing.notes;
    const prepared = input.lines !== undefined ? await prepareProposalLines(ctx.tx, scope, input.lines) : null;
    const subtotal = prepared ? prepared.subtotal : existing.subtotal;
    const estCost =
      input.estCost !== undefined
        ? parseNonNegativeRat(input.estCost, "estCost")
        : prepared
          ? prepared.estCost
          : existing.estCost;
    const total = add(subtotal, tax, "proposal total");
    const now = ctx.now.toISOString();
    let result;
    try {
      result = await ctx.tx.execute(
        `UPDATE project_proposals SET proposal_number = ${ph(ctx.tx, 1)}, customer_id = ${ph(ctx.tx, 2)}, title = ${ph(ctx.tx, 3)}, ` +
          `sales_employee_id = ${ph(ctx.tx, 4)}, equipment_comm_bps = ${ph(ctx.tx, 5)}, service_comm_bps = ${ph(ctx.tx, 6)}, ` +
          `issue_date = ${ph(ctx.tx, 7)}, valid_until = ${ph(ctx.tx, 8)}, subtotal_num = ${ph(ctx.tx, 9)}, subtotal_denom = ${ph(ctx.tx, 10)}, ` +
          `tax_num = ${ph(ctx.tx, 11)}, tax_denom = ${ph(ctx.tx, 12)}, total_num = ${ph(ctx.tx, 13)}, total_denom = ${ph(ctx.tx, 14)}, ` +
          `est_cost_num = ${ph(ctx.tx, 15)}, est_cost_denom = ${ph(ctx.tx, 16)}, notes = ${ph(ctx.tx, 17)}, updated_at = ${ph(ctx.tx, 18)}, version = version + 1 ` +
          `WHERE id = ${ph(ctx.tx, 19)} AND company_id = ${ph(ctx.tx, 20)} AND book_id = ${ph(ctx.tx, 21)} AND version = ${ph(ctx.tx, 22)} ` +
          `AND status IN ('draft', 'sent') AND converted_invoice_id IS NULL`,
        [
          proposalNumber,
          customerId,
          title,
          salesEmployeeId,
          equipmentCommBps,
          serviceCommBps,
          issueDate,
          validUntil,
          subtotal.num,
          subtotal.denom,
          tax.num,
          tax.denom,
          total.num,
          total.denom,
          estCost.num,
          estCost.denom,
          notes,
          now,
          existing.id,
          scope.companyId,
          scope.bookId,
          existing.version,
        ],
      );
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AccountingError("E_CONFLICT", `proposal number "${proposalNumber}" already exists in the active book`);
      }
      throw error;
    }
    if (result.affectedRows !== 1) throw new AccountingError("E_CONFLICT", "project proposal changed concurrently");
    if (prepared) {
      await ctx.tx.execute(
        `DELETE FROM project_proposal_lines WHERE proposal_id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)}`,
        [existing.id, scope.companyId],
      );
      await writeProposalLines(ctx.tx, scope, existing.id, prepared.lines);
    }
    return loadProposalWithLines(ctx.tx, scope, existing.id);
  }

  async sendProposal(
    ctx: ProjectsExecutionContext,
    proposalId: string,
    options?: ProjectsMutationOptions,
  ): Promise<ProjectProposalRecord> {
    assertContext(ctx);
    const scope = { companyId: ctx.companyId, bookId: ctx.bookId };
    const existing = await loadProposalWithLines(ctx.tx, scope, requiredText(proposalId, "proposalId", 128));
    if (existing.status === "sent") return existing;
    if (existing.status !== "draft") {
      throw new AccountingError("E_PROJECT_INVALID_STATE", `proposal in status "${existing.status}" cannot be sent`);
    }
    const expectedVersion = options?.expectedVersion ?? existing.version;
    if (expectedVersion !== existing.version) throw new AccountingError("E_CONFLICT", "project proposal version mismatch");
    const result = await ctx.tx.execute(
      `UPDATE project_proposals SET status = 'sent', updated_at = ${ph(ctx.tx, 1)}, version = version + 1 ` +
        `WHERE id = ${ph(ctx.tx, 2)} AND company_id = ${ph(ctx.tx, 3)} AND book_id = ${ph(ctx.tx, 4)} AND status = 'draft' AND version = ${ph(ctx.tx, 5)}`,
      [ctx.now.toISOString(), existing.id, scope.companyId, scope.bookId, existing.version],
    );
    if (result.affectedRows !== 1) throw new AccountingError("E_CONFLICT", "project proposal changed concurrently");
    return loadProposalWithLines(ctx.tx, scope, existing.id);
  }

  async loseProposal(
    ctx: ProjectsExecutionContext,
    proposalId: string,
    options?: ProjectsMutationOptions,
  ): Promise<ProjectProposalRecord> {
    assertContext(ctx);
    const scope = { companyId: ctx.companyId, bookId: ctx.bookId };
    const existing = await loadProposalWithLines(ctx.tx, scope, requiredText(proposalId, "proposalId", 128));
    if (existing.status === "lost") return existing;
    if (existing.status === "billed" || existing.status === "won") {
      throw new AccountingError("E_PROJECT_INVALID_STATE", `proposal in status "${existing.status}" cannot be lost`);
    }
    if (existing.status !== "draft" && existing.status !== "sent") {
      throw new AccountingError("E_PROJECT_INVALID_STATE", `proposal in status "${existing.status}" cannot be lost`);
    }
    const expectedVersion = options?.expectedVersion ?? existing.version;
    if (expectedVersion !== existing.version) throw new AccountingError("E_CONFLICT", "project proposal version mismatch");
    const result = await ctx.tx.execute(
      `UPDATE project_proposals SET status = 'lost', updated_at = ${ph(ctx.tx, 1)}, version = version + 1 ` +
        `WHERE id = ${ph(ctx.tx, 2)} AND company_id = ${ph(ctx.tx, 3)} AND book_id = ${ph(ctx.tx, 4)} AND status IN ('draft','sent') AND version = ${ph(ctx.tx, 5)}`,
      [ctx.now.toISOString(), existing.id, scope.companyId, scope.bookId, existing.version],
    );
    if (result.affectedRows !== 1) throw new AccountingError("E_CONFLICT", "project proposal changed concurrently");
    return loadProposalWithLines(ctx.tx, scope, existing.id);
  }

  async deleteProposal(ctx: ProjectsExecutionContext, proposalId: string): Promise<{ deleted: true; id: string }> {
    assertContext(ctx);
    const scope = { companyId: ctx.companyId, bookId: ctx.bookId };
    const existing = await loadProposalWithLines(ctx.tx, scope, requiredText(proposalId, "proposalId", 128));
    if (existing.status !== "draft" && existing.status !== "sent" && existing.status !== "lost") {
      throw new AccountingError("E_PROJECT_INVALID_STATE", `proposal in status "${existing.status}" cannot be deleted`);
    }
    await ctx.tx.execute(
      `DELETE FROM project_proposal_lines WHERE proposal_id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)}`,
      [existing.id, scope.companyId],
    );
    await ctx.tx.execute(
      `DELETE FROM project_proposals WHERE id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)} AND book_id = ${ph(ctx.tx, 3)}`,
      [existing.id, scope.companyId, scope.bookId],
    );
    return { deleted: true, id: existing.id };
  }

  async getProposal(input: { companyId?: string; bookId: string; id: string }): Promise<ProjectProposalRecord> {
    const scope = readScope(input);
    await requireBook(this.driver, scope);
    return loadProposalWithLines(this.driver, scope, requiredText(input.id, "id", 128));
  }

  async listProposals(
    input: ProjectsScope & { readonly status?: string; readonly customerId?: string; readonly jobId?: string },
  ): Promise<ProjectProposalRecord[]> {
    const scope = readScope(input);
    await requireBook(this.driver, scope);
    const params: unknown[] = [scope.companyId, scope.bookId];
    let sql = `SELECT * FROM project_proposals WHERE company_id = ${ph(this.driver, 1)} AND book_id = ${ph(this.driver, 2)}`;
    if (input.status) {
      params.push(input.status);
      sql += ` AND status = ${ph(this.driver, params.length)}`;
    }
    if (input.customerId) {
      params.push(input.customerId);
      sql += ` AND customer_id = ${ph(this.driver, params.length)}`;
    }
    if (input.jobId) {
      params.push(input.jobId);
      sql += ` AND job_id = ${ph(this.driver, params.length)}`;
    }
    sql += ` ORDER BY issue_date DESC, proposal_number, id`;
    const rows = await this.driver.query(sql, params as never[]);
    const out: ProjectProposalRecord[] = [];
    for (const row of rows) out.push(await loadProposalWithLines(this.driver, scope, rowString(row.id)));
    return out;
  }

  async winProposal(
    ctx: ProjectsExecutionContext,
    proposalId: string,
    options: WinProposalOptions = {},
  ): Promise<{ proposal: ProjectProposalRecord; job: Record<string, unknown>; reservations: Record<string, unknown>[]; replayed: boolean }> {
    assertContext(ctx);
    const scope = { companyId: ctx.companyId, bookId: ctx.bookId };
    const existing = await loadProposalWithLines(ctx.tx, scope, requiredText(proposalId, "proposalId", 128));
    if (existing.status === "billed") {
      throw new AccountingError("E_PROJECT_ALREADY_BILLED", `proposal "${existing.proposalNumber}" is already billed`);
    }
    if (existing.status === "won") {
      if (!existing.jobId) throw new AccountingError("E_PROJECT_INVALID_STATE", "won proposal is missing job_id");
      const job = await validateJob(ctx.tx, scope, existing.jobId);
      return { proposal: existing, job, reservations: [], replayed: true };
    }
    if (existing.status !== "sent") {
      throw new AccountingError(
        "E_PROJECT_INVALID_STATE",
        `proposal must be sent before winning (current: ${existing.status})`,
      );
    }
    const expectedVersion = options.expectedVersion ?? existing.version;
    if (expectedVersion !== existing.version) throw new AccountingError("E_CONFLICT", "project proposal version mismatch");
    let job: Record<string, unknown>;
    if (existing.jobId) {
      job = await validateJob(ctx.tx, scope, existing.jobId);
    } else if (options.createJob === false) {
      if (!options.jobId) throw new AccountingError("E_CLI_ARGS", "createJob=false requires jobId");
      job = await validateJob(ctx.tx, scope, requiredText(options.jobId, "jobId", 128));
    } else {
      const sub = await this.subledgerPort();
      const created = await sub.createJobInTransaction(ctx.tx, {
        ...(options.jobId ? { id: requiredText(options.jobId, "jobId", 128) } : {}),
        companyId: scope.companyId,
        bookId: scope.bookId,
        code: requiredText(options.jobCode ?? existing.proposalNumber, "jobCode", 64),
        name: requiredText(options.jobName ?? existing.title, "jobName", 200),
        customerId: existing.customerId,
      });
      job = created as Record<string, unknown>;
    }
    const jobId = requiredText(job.id, "job.id", 128);
    const reservations: Record<string, unknown>[] = [];
    if (options.reserveInventory !== false) {
      const equipmentLines = (existing.lines ?? []).filter((line) => line.itemId !== null);
      if (equipmentLines.length > 0) {
        const wormSchema = await this.wormSchema(options, ctx.tx);
        const inv = await this.inventoryPortFor(ctx.tx, scope, wormSchema);
        const invOpts = { wormSchema };
        for (const line of equipmentLines) {
          if (!line.locationId) {
            throw new AccountingError(
              "E_CLI_ARGS",
              `proposal equipment line ${line.lineNo} requires locationId for inventory reservation`,
            );
          }
          const lineCtx = withStepKey(ctx, deriveProjectsStepKey(contextBaseKey(ctx), `reserve:${line.id}`));
          const result = await inv.reserveForProposal(
            lineCtx,
            {
              companyId: scope.companyId,
              bookId: scope.bookId,
              itemId: line.itemId!,
              locationId: line.locationId,
              quantity: line.quantity,
              ...(line.serialId ? { serialId: line.serialId } : {}),
              proposalId: existing.id,
              jobId,
              memo: `Reservation for proposal ${existing.proposalNumber}`,
            },
            invOpts,
          );
          reservations.push(result);
        }
      }
    }
    const now = ctx.now.toISOString();
    const updated = await ctx.tx.execute(
      `UPDATE project_proposals SET status = 'won', job_id = ${ph(ctx.tx, 1)}, updated_at = ${ph(ctx.tx, 2)}, version = version + 1 ` +
        `WHERE id = ${ph(ctx.tx, 3)} AND company_id = ${ph(ctx.tx, 4)} AND book_id = ${ph(ctx.tx, 5)} AND status = 'sent' AND version = ${ph(ctx.tx, 6)}`,
      [jobId, now, existing.id, scope.companyId, scope.bookId, existing.version],
    );
    if (updated.affectedRows !== 1) {
      throw new AccountingError("E_CONFLICT", "project proposal changed concurrently while winning");
    }
    return {
      proposal: await loadProposalWithLines(ctx.tx, scope, existing.id),
      job,
      reservations,
      replayed: false,
    };
  }

  // --------------------------------------------------------------- T&E CRUD
  async createTimeEntry(
    ctx: ProjectsExecutionContext,
    input: CreateTimeEntryInput,
  ): Promise<ProjectTimeEntryRecord> {
    assertContext(ctx);
    const scope = scopeFromInput(ctx, input);
    await requireBook(ctx.tx, scope);
    await validateJob(ctx.tx, scope, requiredText(input.jobId, "jobId", 128));
    const employeeId = await this.validateEmployee(ctx.tx, scope, input.employeeId, "employeeId");
    const workDate = assertIsoDate(input.workDate, "workDate");
    const hours = parsePositiveRat(input.hours, "hours");
    const costRate = input.costRate !== undefined ? parseNonNegativeRat(input.costRate, "costRate") : ZERO;
    const billRate = input.billRate !== undefined ? parseNonNegativeRat(input.billRate, "billRate") : ZERO;
    const billable = input.billable !== undefined ? optionalBoolean(input.billable, "billable")! : true;
    const status = input.status !== undefined ? enumValue(input.status, ["draft", "approved"] as const, "status") : "draft";
    const description = requiredText(input.description, "description", 1000);
    const id = input.id ? requiredText(input.id, "id", 128) : newId();
    const now = ctx.now.toISOString();
    await insertRow(ctx.tx, "project_time_entries", {
      id,
      company_id: scope.companyId,
      book_id: scope.bookId,
      job_id: input.jobId,
      employee_id: employeeId,
      work_date: workDate,
      ...ratColumns("hours", hours),
      ...ratColumns("cost_rate", costRate),
      ...ratColumns("bill_rate", billRate),
      billable: boolParam(ctx.tx, billable),
      status,
      invoice_id: null,
      payroll_run_id: null,
      description,
      created_by: ctx.actorId,
      approved_by: status === "approved" ? ctx.actorId : null,
      version: 1,
      created_at: now,
      updated_at: now,
    });
    return this.loadTimeEntry(ctx.tx, scope, id);
  }

  async updateTimeEntry(
    ctx: ProjectsExecutionContext,
    input: UpdateTimeEntryInput,
    options?: ProjectsMutationOptions,
  ): Promise<ProjectTimeEntryRecord> {
    assertContext(ctx);
    const scope = scopeFromInput(ctx, input);
    const existing = await this.loadTimeEntry(ctx.tx, scope, requiredText(input.id, "id", 128));
    if (existing.status === "billed") {
      throw new AccountingError("E_PROJECT_INVALID_STATE", "billed time entry is immutable");
    }
    const expectedVersion = input.expectedVersion ?? options?.expectedVersion ?? existing.version;
    if (expectedVersion !== existing.version) throw new AccountingError("E_CONFLICT", "time entry version mismatch");
    const jobId = input.jobId !== undefined ? requiredText(input.jobId, "jobId", 128) : existing.jobId;
    if (input.jobId !== undefined) await validateJob(ctx.tx, scope, jobId);
    const employeeId =
      input.employeeId !== undefined
        ? await this.validateEmployee(ctx.tx, scope, input.employeeId, "employeeId")
        : existing.employeeId;
    const workDate = input.workDate !== undefined ? assertIsoDate(input.workDate, "workDate") : existing.workDate;
    const hours = input.hours !== undefined ? parsePositiveRat(input.hours, "hours") : existing.hours;
    const costRate = input.costRate !== undefined ? parseNonNegativeRat(input.costRate, "costRate") : existing.costRate;
    const billRate = input.billRate !== undefined ? parseNonNegativeRat(input.billRate, "billRate") : existing.billRate;
    const billable = input.billable !== undefined ? optionalBoolean(input.billable, "billable")! : existing.billable;
    const status =
      input.status !== undefined
        ? enumValue(input.status, ["draft", "approved"] as const, "status")
        : existing.status;
    const description = input.description !== undefined ? requiredText(input.description, "description", 1000) : existing.description;
    const approvedBy = status === "approved" ? existing.approvedBy ?? ctx.actorId : null;
    const now = ctx.now.toISOString();
    const result = await ctx.tx.execute(
      `UPDATE project_time_entries SET job_id = ${ph(ctx.tx, 1)}, employee_id = ${ph(ctx.tx, 2)}, work_date = ${ph(ctx.tx, 3)}, ` +
        `hours_num = ${ph(ctx.tx, 4)}, hours_denom = ${ph(ctx.tx, 5)}, cost_rate_num = ${ph(ctx.tx, 6)}, cost_rate_denom = ${ph(ctx.tx, 7)}, ` +
        `bill_rate_num = ${ph(ctx.tx, 8)}, bill_rate_denom = ${ph(ctx.tx, 9)}, billable = ${ph(ctx.tx, 10)}, status = ${ph(ctx.tx, 11)}, ` +
        `description = ${ph(ctx.tx, 12)}, approved_by = ${ph(ctx.tx, 13)}, updated_at = ${ph(ctx.tx, 14)}, version = version + 1 ` +
        `WHERE id = ${ph(ctx.tx, 15)} AND company_id = ${ph(ctx.tx, 16)} AND book_id = ${ph(ctx.tx, 17)} AND version = ${ph(ctx.tx, 18)} AND status <> 'billed'`,
      [
        jobId,
        employeeId,
        workDate,
        hours.num,
        hours.denom,
        costRate.num,
        costRate.denom,
        billRate.num,
        billRate.denom,
        boolParam(ctx.tx, billable),
        status,
        description,
        approvedBy,
        now,
        existing.id,
        scope.companyId,
        scope.bookId,
        existing.version,
      ],
    );
    if (result.affectedRows !== 1) throw new AccountingError("E_CONFLICT", "time entry changed concurrently");
    return this.loadTimeEntry(ctx.tx, scope, existing.id);
  }

  async approveTimeEntry(
    ctx: ProjectsExecutionContext,
    id: string,
    options?: ProjectsMutationOptions,
  ): Promise<ProjectTimeEntryRecord> {
    assertContext(ctx);
    const scope = { companyId: ctx.companyId, bookId: ctx.bookId };
    const existing = await this.loadTimeEntry(ctx.tx, scope, requiredText(id, "id", 128));
    if (existing.status === "approved") return existing;
    if (existing.status !== "draft") {
      throw new AccountingError("E_PROJECT_INVALID_STATE", `time entry in status "${existing.status}" cannot be approved`);
    }
    const expectedVersion = options?.expectedVersion ?? existing.version;
    if (expectedVersion !== existing.version) throw new AccountingError("E_CONFLICT", "time entry version mismatch");
    const result = await ctx.tx.execute(
      `UPDATE project_time_entries SET status = 'approved', approved_by = ${ph(ctx.tx, 1)}, updated_at = ${ph(ctx.tx, 2)}, version = version + 1 ` +
        `WHERE id = ${ph(ctx.tx, 3)} AND company_id = ${ph(ctx.tx, 4)} AND book_id = ${ph(ctx.tx, 5)} AND status = 'draft' AND version = ${ph(ctx.tx, 6)}`,
      [ctx.actorId, ctx.now.toISOString(), existing.id, scope.companyId, scope.bookId, existing.version],
    );
    if (result.affectedRows !== 1) throw new AccountingError("E_CONFLICT", "time entry changed concurrently");
    return this.loadTimeEntry(ctx.tx, scope, existing.id);
  }

  async deleteTimeEntry(ctx: ProjectsExecutionContext, id: string): Promise<{ deleted: true; id: string }> {
    assertContext(ctx);
    const scope = { companyId: ctx.companyId, bookId: ctx.bookId };
    const existing = await this.loadTimeEntry(ctx.tx, scope, requiredText(id, "id", 128));
    if (existing.status !== "draft") {
      throw new AccountingError("E_PROJECT_INVALID_STATE", `time entry in status "${existing.status}" cannot be deleted`);
    }
    await ctx.tx.execute(
      `DELETE FROM project_time_entries WHERE id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)} AND book_id = ${ph(ctx.tx, 3)} AND status = 'draft'`,
      [existing.id, scope.companyId, scope.bookId],
    );
    return { deleted: true, id: existing.id };
  }

  async getTimeEntry(input: { companyId?: string; bookId: string; id: string }): Promise<ProjectTimeEntryRecord> {
    const scope = readScope(input);
    await requireBook(this.driver, scope);
    return this.loadTimeEntry(this.driver, scope, requiredText(input.id, "id", 128));
  }

  async listTimeEntries(
    input: ProjectsScope & { readonly jobId?: string; readonly employeeId?: string; readonly status?: string; readonly invoiceId?: string },
  ): Promise<ProjectTimeEntryRecord[]> {
    const scope = readScope(input);
    await requireBook(this.driver, scope);
    const params: unknown[] = [scope.companyId, scope.bookId];
    let sql = `SELECT * FROM project_time_entries WHERE company_id = ${ph(this.driver, 1)} AND book_id = ${ph(this.driver, 2)}`;
    if (input.jobId) {
      params.push(requiredText(input.jobId, "jobId", 128));
      sql += ` AND job_id = ${ph(this.driver, params.length)}`;
    }
    if (input.employeeId) {
      params.push(requiredText(input.employeeId, "employeeId", 128));
      sql += ` AND employee_id = ${ph(this.driver, params.length)}`;
    }
    if (input.status) {
      params.push(enumValue(input.status, ["draft", "approved", "billed"] as const, "status"));
      sql += ` AND status = ${ph(this.driver, params.length)}`;
    }
    if (input.invoiceId) {
      params.push(requiredText(input.invoiceId, "invoiceId", 128));
      sql += ` AND invoice_id = ${ph(this.driver, params.length)}`;
    }
    sql += ` ORDER BY work_date, id`;
    const rows = await this.driver.query(sql, params as never[]);
    return rows.map(mapTimeEntry);
  }

  private async loadTimeEntry(
    executor: Executor,
    scope: { companyId: string; bookId: string },
    id: string,
  ): Promise<ProjectTimeEntryRecord> {
    return mapTimeEntry(await loadRowOrThrow(executor, "project_time_entries", scope, id, "project time entry"));
  }

  async createExpense(
    ctx: ProjectsExecutionContext,
    input: CreateExpenseInput,
  ): Promise<ProjectExpenseRecord> {
    assertContext(ctx);
    const scope = scopeFromInput(ctx, input);
    await requireBook(ctx.tx, scope);
    await validateJob(ctx.tx, scope, requiredText(input.jobId, "jobId", 128));
    const employeeId =
      input.employeeId !== undefined && input.employeeId !== null && String(input.employeeId).trim() !== ""
        ? await this.validateEmployee(ctx.tx, scope, input.employeeId, "employeeId")
        : null;
    const vendorId = optionalText(input.vendorId, "vendorId", 128);
    if (vendorId) await validateVendor(ctx.tx, scope, vendorId);
    const itemId = optionalText(input.itemId, "itemId", 128);
    if (itemId) await validateInventoryRef(ctx.tx, scope, "inventory_items", itemId, "itemId");
    const locationId = optionalText(input.locationId, "locationId", 128);
    if (locationId) await validateInventoryRef(ctx.tx, scope, "inventory_locations", locationId, "locationId");
    const expenseDate = assertIsoDate(input.expenseDate, "expenseDate");
    const category = parseExpenseCategory(input.category);
    const costRaw = input.cost ?? input.costAmount;
    const cost = parseNonNegativeRat(costRaw, "cost");
    const markupBps =
      input.markupBps !== undefined
        ? parseBps(input.markupBps, "markupBps", 100000)
        : input.markupPct !== undefined
          ? parsePercentBps(input.markupPct, "markupPct")
          : 0;
    const billAmount =
      input.billAmount !== undefined
        ? parseNonNegativeRat(input.billAmount, "billAmount")
        : markupBps === 0
          ? cost
          : roundHalfEvenCents(
              mul(cost, div(parseRat(String(10000 + markupBps)), parseRat("10000")), "expense bill amount"),
            );
    const billable = input.billable !== undefined ? optionalBoolean(input.billable, "billable")! : true;
    const reimbursable = input.reimbursable !== undefined ? optionalBoolean(input.reimbursable, "reimbursable")! : false;
    const status = input.status !== undefined ? enumValue(input.status, ["draft", "approved"] as const, "status") : "draft";
    const description = requiredText(input.description, "description", 1000);
    const id = input.id ? requiredText(input.id, "id", 128) : newId();
    const now = ctx.now.toISOString();
    await insertRow(ctx.tx, "project_expenses", {
      id,
      company_id: scope.companyId,
      book_id: scope.bookId,
      job_id: input.jobId,
      employee_id: employeeId,
      vendor_id: vendorId,
      item_id: itemId,
      location_id: locationId,
      expense_date: expenseDate,
      category,
      ...ratColumns("cost", cost),
      ...ratColumns("bill_amount", billAmount),
      markup_bps: markupBps,
      billable: boolParam(ctx.tx, billable),
      reimbursable: boolParam(ctx.tx, reimbursable),
      status,
      invoice_id: null,
      payroll_run_id: null,
      description,
      created_by: ctx.actorId,
      approved_by: status === "approved" ? ctx.actorId : null,
      version: 1,
      created_at: now,
      updated_at: now,
    });
    return this.loadExpense(ctx.tx, scope, id);
  }

  async updateExpense(
    ctx: ProjectsExecutionContext,
    input: UpdateExpenseInput,
    options?: ProjectsMutationOptions,
  ): Promise<ProjectExpenseRecord> {
    assertContext(ctx);
    const scope = scopeFromInput(ctx, input);
    const existing = await this.loadExpense(ctx.tx, scope, requiredText(input.id, "id", 128));
    if (existing.status === "billed") {
      throw new AccountingError("E_PROJECT_INVALID_STATE", "billed expense is immutable");
    }
    const expectedVersion = input.expectedVersion ?? options?.expectedVersion ?? existing.version;
    if (expectedVersion !== existing.version) throw new AccountingError("E_CONFLICT", "expense version mismatch");
    const jobId = input.jobId !== undefined ? requiredText(input.jobId, "jobId", 128) : existing.jobId;
    if (input.jobId !== undefined) await validateJob(ctx.tx, scope, jobId);
    const employeeId =
      input.employeeId !== undefined
        ? input.employeeId === null || String(input.employeeId).trim() === ""
          ? null
          : await this.validateEmployee(ctx.tx, scope, input.employeeId, "employeeId")
        : existing.employeeId;
    const vendorId = input.vendorId !== undefined ? optionalText(input.vendorId, "vendorId", 128) : existing.vendorId;
    if (input.vendorId !== undefined && vendorId) await validateVendor(ctx.tx, scope, vendorId);
    const itemId = input.itemId !== undefined ? optionalText(input.itemId, "itemId", 128) : existing.itemId;
    if (input.itemId !== undefined && itemId) await validateInventoryRef(ctx.tx, scope, "inventory_items", itemId, "itemId");
    const locationId =
      input.locationId !== undefined ? optionalText(input.locationId, "locationId", 128) : existing.locationId;
    if (input.locationId !== undefined && locationId) {
      await validateInventoryRef(ctx.tx, scope, "inventory_locations", locationId, "locationId");
    }
    const expenseDate = input.expenseDate !== undefined ? assertIsoDate(input.expenseDate, "expenseDate") : existing.expenseDate;
    const category = input.category !== undefined ? parseExpenseCategory(input.category) : existing.category;
    const cost =
      input.cost !== undefined || input.costAmount !== undefined
        ? parseNonNegativeRat(input.cost ?? input.costAmount, "cost")
        : existing.cost;
    const markupBps =
      input.markupBps !== undefined
        ? parseBps(input.markupBps, "markupBps", 100000)
        : input.markupPct !== undefined
          ? parsePercentBps(input.markupPct, "markupPct")
          : existing.markupBps;
    const billAmount =
      input.billAmount !== undefined
        ? parseNonNegativeRat(input.billAmount, "billAmount")
        : input.cost !== undefined || input.costAmount !== undefined || input.markupBps !== undefined || input.markupPct !== undefined
          ? markupBps === 0
            ? cost
            : roundHalfEvenCents(
                mul(cost, div(parseRat(String(10000 + markupBps)), parseRat("10000")), "expense bill amount"),
              )
          : existing.billAmount;
    const billable = input.billable !== undefined ? optionalBoolean(input.billable, "billable")! : existing.billable;
    const reimbursable =
      input.reimbursable !== undefined ? optionalBoolean(input.reimbursable, "reimbursable")! : existing.reimbursable;
    const status =
      input.status !== undefined
        ? enumValue(input.status, ["draft", "approved"] as const, "status")
        : existing.status;
    const description = input.description !== undefined ? requiredText(input.description, "description", 1000) : existing.description;
    const approvedBy = status === "approved" ? existing.approvedBy ?? ctx.actorId : null;
    const now = ctx.now.toISOString();
    const result = await ctx.tx.execute(
      `UPDATE project_expenses SET job_id = ${ph(ctx.tx, 1)}, employee_id = ${ph(ctx.tx, 2)}, vendor_id = ${ph(ctx.tx, 3)}, ` +
        `item_id = ${ph(ctx.tx, 4)}, location_id = ${ph(ctx.tx, 5)}, expense_date = ${ph(ctx.tx, 6)}, category = ${ph(ctx.tx, 7)}, ` +
        `cost_num = ${ph(ctx.tx, 8)}, cost_denom = ${ph(ctx.tx, 9)}, bill_amount_num = ${ph(ctx.tx, 10)}, bill_amount_denom = ${ph(ctx.tx, 11)}, ` +
        `markup_bps = ${ph(ctx.tx, 12)}, billable = ${ph(ctx.tx, 13)}, reimbursable = ${ph(ctx.tx, 14)}, status = ${ph(ctx.tx, 15)}, ` +
        `description = ${ph(ctx.tx, 16)}, approved_by = ${ph(ctx.tx, 17)}, updated_at = ${ph(ctx.tx, 18)}, version = version + 1 ` +
        `WHERE id = ${ph(ctx.tx, 19)} AND company_id = ${ph(ctx.tx, 20)} AND book_id = ${ph(ctx.tx, 21)} AND version = ${ph(ctx.tx, 22)} AND status <> 'billed'`,
      [
        jobId,
        employeeId,
        vendorId,
        itemId,
        locationId,
        expenseDate,
        category,
        cost.num,
        cost.denom,
        billAmount.num,
        billAmount.denom,
        markupBps,
        boolParam(ctx.tx, billable),
        boolParam(ctx.tx, reimbursable),
        status,
        description,
        approvedBy,
        now,
        existing.id,
        scope.companyId,
        scope.bookId,
        existing.version,
      ],
    );
    if (result.affectedRows !== 1) throw new AccountingError("E_CONFLICT", "expense changed concurrently");
    return this.loadExpense(ctx.tx, scope, existing.id);
  }

  async approveExpense(
    ctx: ProjectsExecutionContext,
    id: string,
    options?: ProjectsMutationOptions,
  ): Promise<ProjectExpenseRecord> {
    assertContext(ctx);
    const scope = { companyId: ctx.companyId, bookId: ctx.bookId };
    const existing = await this.loadExpense(ctx.tx, scope, requiredText(id, "id", 128));
    if (existing.status === "approved") return existing;
    if (existing.status !== "draft") {
      throw new AccountingError("E_PROJECT_INVALID_STATE", `expense in status "${existing.status}" cannot be approved`);
    }
    const expectedVersion = options?.expectedVersion ?? existing.version;
    if (expectedVersion !== existing.version) throw new AccountingError("E_CONFLICT", "expense version mismatch");
    const result = await ctx.tx.execute(
      `UPDATE project_expenses SET status = 'approved', approved_by = ${ph(ctx.tx, 1)}, updated_at = ${ph(ctx.tx, 2)}, version = version + 1 ` +
        `WHERE id = ${ph(ctx.tx, 3)} AND company_id = ${ph(ctx.tx, 4)} AND book_id = ${ph(ctx.tx, 5)} AND status = 'draft' AND version = ${ph(ctx.tx, 6)}`,
      [ctx.actorId, ctx.now.toISOString(), existing.id, scope.companyId, scope.bookId, existing.version],
    );
    if (result.affectedRows !== 1) throw new AccountingError("E_CONFLICT", "expense changed concurrently");
    return this.loadExpense(ctx.tx, scope, existing.id);
  }

  async deleteExpense(ctx: ProjectsExecutionContext, id: string): Promise<{ deleted: true; id: string }> {
    assertContext(ctx);
    const scope = { companyId: ctx.companyId, bookId: ctx.bookId };
    const existing = await this.loadExpense(ctx.tx, scope, requiredText(id, "id", 128));
    if (existing.status !== "draft") {
      throw new AccountingError("E_PROJECT_INVALID_STATE", `expense in status "${existing.status}" cannot be deleted`);
    }
    await ctx.tx.execute(
      `DELETE FROM project_expenses WHERE id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)} AND book_id = ${ph(ctx.tx, 3)} AND status = 'draft'`,
      [existing.id, scope.companyId, scope.bookId],
    );
    return { deleted: true, id: existing.id };
  }

  async getExpense(input: { companyId?: string; bookId: string; id: string }): Promise<ProjectExpenseRecord> {
    const scope = readScope(input);
    await requireBook(this.driver, scope);
    return this.loadExpense(this.driver, scope, requiredText(input.id, "id", 128));
  }

  async listExpenses(
    input: ProjectsScope & { readonly jobId?: string; readonly employeeId?: string; readonly status?: string; readonly invoiceId?: string },
  ): Promise<ProjectExpenseRecord[]> {
    const scope = readScope(input);
    await requireBook(this.driver, scope);
    const params: unknown[] = [scope.companyId, scope.bookId];
    let sql = `SELECT * FROM project_expenses WHERE company_id = ${ph(this.driver, 1)} AND book_id = ${ph(this.driver, 2)}`;
    if (input.jobId) {
      params.push(requiredText(input.jobId, "jobId", 128));
      sql += ` AND job_id = ${ph(this.driver, params.length)}`;
    }
    if (input.employeeId) {
      params.push(requiredText(input.employeeId, "employeeId", 128));
      sql += ` AND employee_id = ${ph(this.driver, params.length)}`;
    }
    if (input.status) {
      params.push(enumValue(input.status, ["draft", "approved", "billed"] as const, "status"));
      sql += ` AND status = ${ph(this.driver, params.length)}`;
    }
    if (input.invoiceId) {
      params.push(requiredText(input.invoiceId, "invoiceId", 128));
      sql += ` AND invoice_id = ${ph(this.driver, params.length)}`;
    }
    sql += ` ORDER BY expense_date, id`;
    const rows = await this.driver.query(sql, params as never[]);
    return rows.map(mapExpense);
  }

  private async loadExpense(
    executor: Executor,
    scope: { companyId: string; bookId: string },
    id: string,
  ): Promise<ProjectExpenseRecord> {
    return mapExpense(await loadRowOrThrow(executor, "project_expenses", scope, id, "project expense"));
  }

  // ------------------------------------------------------------- commissions
  async createCommission(
    ctx: ProjectsExecutionContext,
    input: CreateCommissionInput,
  ): Promise<SalesCommissionRecord> {
    assertContext(ctx);
    const scope = scopeFromInput(ctx, input);
    await requireBook(ctx.tx, scope);
    const employeeId = await this.validateEmployee(ctx.tx, scope, input.employeeId, "employeeId");
    const commissionType = parseCommissionType(input.commissionType);
    const commissionDate = assertIsoDate(input.commissionDate, "commissionDate");
    const proposalId = optionalText(input.proposalId, "proposalId", 128);
    if (proposalId) {
      const rows = await ctx.tx.query(
        `SELECT id FROM project_proposals WHERE id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)} AND book_id = ${ph(ctx.tx, 3)} LIMIT 1`,
        [proposalId, scope.companyId, scope.bookId],
      );
      if (!rows[0]) throw new AccountingError("E_PROJECT_NOT_FOUND", `proposal "${proposalId}" not found`);
    }
    const invoiceId = optionalText(input.invoiceId, "invoiceId", 128);
    if (invoiceId) {
      const rows = await ctx.tx.query(
        `SELECT id FROM invoices WHERE id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)} AND book_id = ${ph(ctx.tx, 3)} LIMIT 1`,
        [invoiceId, scope.companyId, scope.bookId],
      );
      if (!rows[0]) throw new AccountingError("E_PROJECT_NOT_FOUND", `invoice "${invoiceId}" not found`);
    }
    const jobId = optionalText(input.jobId, "jobId", 128);
    if (jobId) await validateJob(ctx.tx, scope, jobId);
    const basisInput = input.basisAmount ?? input.basis ?? 0;
    const basis = parseNonNegativeRat(basisInput, "basisAmount");
    const rateBps =
      input.rateBps !== undefined
        ? parseBps(input.rateBps, "rateBps", 10000)
        : input.ratePct !== undefined
          ? parsePercentBps(input.ratePct, "ratePct")
          : 0;
    const amount =
      input.amount !== undefined
        ? parseNonNegativeRat(input.amount, "amount")
        : roundHalfEvenCents(
            mul(basis, div(parseRat(String(rateBps)), parseRat("10000"), "commission rate"), "commission amount"),
          );
    const memo = optionalText(input.memo, "memo", 1000);
    const id = input.id ? requiredText(input.id, "id", 128) : newId();
    const now = ctx.now.toISOString();
    await insertRow(ctx.tx, "sales_commissions", {
      id,
      company_id: scope.companyId,
      book_id: scope.bookId,
      employee_id: employeeId,
      proposal_id: proposalId,
      invoice_id: invoiceId,
      job_id: jobId,
      commission_date: commissionDate,
      commission_type: commissionType,
      ...ratColumns("basis", basis),
      ...ratColumns("amount", amount),
      rate_bps: rateBps,
      status: "accrued",
      payroll_run_id: null,
      memo,
      approved_by: null,
      version: 1,
      created_at: now,
      updated_at: now,
    });
    return this.loadCommission(ctx.tx, scope, id);
  }

  async createManualCommission(
    ctx: ProjectsExecutionContext,
    input: Omit<CreateCommissionInput, "commissionType"> & { commissionType?: string },
  ): Promise<SalesCommissionRecord> {
    return this.createCommission(ctx, { ...input, commissionType: input.commissionType ?? "manual" });
  }

  async createRetailCommission(
    ctx: ProjectsExecutionContext,
    input: Omit<CreateCommissionInput, "commissionType"> & { commissionType?: string },
  ): Promise<SalesCommissionRecord> {
    return this.createCommission(ctx, { ...input, commissionType: input.commissionType ?? "retail" });
  }

  async approveCommission(
    ctx: ProjectsExecutionContext,
    id: string,
    options?: ProjectsMutationOptions,
  ): Promise<SalesCommissionRecord> {
    assertContext(ctx);
    const scope = { companyId: ctx.companyId, bookId: ctx.bookId };
    const existing = await this.loadCommission(ctx.tx, scope, requiredText(id, "id", 128));
    if (existing.status === "approved") return existing;
    if (existing.status === "paid" || existing.status === "recovery_pending") {
      throw new AccountingError("E_COMMISSION_ALREADY_PAID", "commission was already paid or is recovery pending");
    }
    if (existing.status !== "accrued") {
      throw new AccountingError("E_PROJECT_INVALID_STATE", `commission in status "${existing.status}" cannot be approved`);
    }
    const expectedVersion = options?.expectedVersion ?? existing.version;
    if (expectedVersion !== existing.version) throw new AccountingError("E_CONFLICT", "commission version mismatch");
    const result = await ctx.tx.execute(
      `UPDATE sales_commissions SET status = 'approved', approved_by = ${ph(ctx.tx, 1)}, updated_at = ${ph(ctx.tx, 2)}, version = version + 1 ` +
        `WHERE id = ${ph(ctx.tx, 3)} AND company_id = ${ph(ctx.tx, 4)} AND book_id = ${ph(ctx.tx, 5)} AND status = 'accrued' AND version = ${ph(ctx.tx, 6)}`,
      [ctx.actorId, ctx.now.toISOString(), existing.id, scope.companyId, scope.bookId, existing.version],
    );
    if (result.affectedRows !== 1) {
      const current = await this.loadCommission(ctx.tx, scope, existing.id);
      if (current.status === "paid" || current.status === "recovery_pending") {
        throw new AccountingError("E_COMMISSION_ALREADY_PAID", "commission was already paid or is recovery pending");
      }
      throw new AccountingError("E_CONFLICT", "commission changed concurrently");
    }
    return this.loadCommission(ctx.tx, scope, existing.id);
  }

  async approveCommissions(
    ctx: ProjectsExecutionContext,
    ids: readonly string[],
  ): Promise<SalesCommissionRecord[]> {
    assertContext(ctx);
    const out: SalesCommissionRecord[] = [];
    for (const id of ids) out.push(await this.approveCommission(ctx, id));
    return out;
  }

  async voidCommission(
    ctx: ProjectsExecutionContext,
    id: string,
    options?: ProjectsMutationOptions,
  ): Promise<SalesCommissionRecord> {
    assertContext(ctx);
    const scope = { companyId: ctx.companyId, bookId: ctx.bookId };
    const existing = await this.loadCommission(ctx.tx, scope, requiredText(id, "id", 128));
    if (existing.status === "voided") return existing;
    if (existing.status === "paid" || existing.status === "recovery_pending") {
      throw new AccountingError("E_COMMISSION_ALREADY_PAID", "paid or recovery-pending commission cannot be voided");
    }
    if (existing.status !== "accrued" && existing.status !== "approved") {
      throw new AccountingError("E_PROJECT_INVALID_STATE", `commission in status "${existing.status}" cannot be voided`);
    }
    const expectedVersion = options?.expectedVersion ?? existing.version;
    if (expectedVersion !== existing.version) throw new AccountingError("E_CONFLICT", "commission version mismatch");
    const result = await ctx.tx.execute(
      `UPDATE sales_commissions SET status = 'voided', updated_at = ${ph(ctx.tx, 1)}, version = version + 1 ` +
        `WHERE id = ${ph(ctx.tx, 2)} AND company_id = ${ph(ctx.tx, 3)} AND book_id = ${ph(ctx.tx, 4)} AND version = ${ph(ctx.tx, 5)} AND status IN ('accrued', 'approved')`,
      [ctx.now.toISOString(), existing.id, scope.companyId, scope.bookId, existing.version],
    );
    if (result.affectedRows !== 1) throw new AccountingError("E_CONFLICT", "commission changed concurrently");
    return this.loadCommission(ctx.tx, scope, existing.id);
  }

  async getCommission(input: { companyId?: string; bookId: string; id: string }): Promise<SalesCommissionRecord> {
    const scope = readScope(input);
    await requireBook(this.driver, scope);
    return this.loadCommission(this.driver, scope, requiredText(input.id, "id", 128));
  }

  async listCommissions(
    input: ProjectsScope & {
      readonly employeeId?: string;
      readonly status?: string;
      readonly proposalId?: string;
      readonly invoiceId?: string;
      readonly jobId?: string;
      readonly payrollRunId?: string;
    },
  ): Promise<SalesCommissionRecord[]> {
    const scope = readScope(input);
    await requireBook(this.driver, scope);
    const params: unknown[] = [scope.companyId, scope.bookId];
    let sql = `SELECT * FROM sales_commissions WHERE company_id = ${ph(this.driver, 1)} AND book_id = ${ph(this.driver, 2)}`;
    for (const [column, value] of [
      ["employee_id", input.employeeId],
      ["status", input.status],
      ["proposal_id", input.proposalId],
      ["invoice_id", input.invoiceId],
      ["job_id", input.jobId],
      ["payroll_run_id", input.payrollRunId],
    ] as const) {
      if (value !== undefined && value !== "") {
        params.push(requiredText(value, column, 128));
        sql += ` AND ${column} = ${ph(this.driver, params.length)}`;
      }
    }
    sql += ` ORDER BY commission_date, id`;
    const rows = await this.driver.query(sql, params as never[]);
    return rows.map(mapCommission);
  }

  private async loadCommission(
    executor: Executor,
    scope: { companyId: string; bookId: string },
    id: string,
  ): Promise<SalesCommissionRecord> {
    return mapCommission(await loadRowOrThrow(executor, "sales_commissions", scope, id, "sales commission"));
  }

  // ------------------------------------------------- proposal conversion flow
  private async resolveRevenueAccount(
    executor: Executor,
    scope: { companyId: string; bookId: string },
    preferred?: string,
  ): Promise<string> {
    if (preferred) {
      await validateAccount(executor, scope, preferred, "revenueAccountId");
      return preferred;
    }
    const rows = await executor.query(
      `SELECT id FROM accounts WHERE company_id = ${ph(executor, 1)} AND book_id = ${ph(executor, 2)} AND account_type = 'INCOME' AND archived = ${ph(executor, 3)} AND placeholder = ${ph(executor, 4)} ORDER BY code, id LIMIT 1`,
      [scope.companyId, scope.bookId, boolParam(executor, false), boolParam(executor, false)],
    );
    if (!rows[0]) throw new AccountingError("E_PROJECT_NOT_FOUND", "no income/revenue account found for billing");
    return rowString(rows[0].id);
  }

  private normalizeConvertRequest(
    proposalId: string,
    options: ConvertToInvoiceOptions,
  ): Record<string, unknown> {
    return {
      proposalId,
      invoiceNumber: options.invoiceNumber ?? null,
      issueDate: options.issueDate ?? null,
      dueDate: options.dueDate ?? null,
      includeProposalLines: options.includeProposalLines !== false,
      includeUnbilledTime: options.includeUnbilledTime !== false,
      includeUnbilledExpenses: options.includeUnbilledExpenses !== false,
      issueInventory: options.issueInventory !== false,
      accrueCommissions: options.accrueCommissions !== false,
      currencyId: options.currencyId ?? null,
      memo: options.memo ?? null,
      revenueAccountId: options.revenueAccountId ?? null,
      taxAmount:
        options.taxAmount !== undefined
          ? wireRat(parseNonNegativeRat(options.taxAmount, "taxAmount"))
          : null,
    };
  }

  private async buildBillingLines(
    executor: Executor,
    scope: { companyId: string; bookId: string },
    proposal: ProjectProposalRecord,
    options: ConvertToInvoiceOptions,
  ): Promise<{
    lines: Array<Record<string, unknown>>;
    timeEntries: ProjectTimeEntryRecord[];
    expenses: ProjectExpenseRecord[];
    tax: Rat;
  }> {
    const lines: Array<Record<string, unknown>> = [];
    const jobId = requiredText(proposal.jobId, "jobId", 128);
    if (options.includeProposalLines !== false) {
      for (const line of proposal.lines ?? []) {
        if (line.amount.num <= 0n) continue;
        lines.push({
          description: line.description,
          accountId: line.accountId,
          quantity: wireRat(line.quantity),
          unitPrice: wireRat(line.unitPrice),
          amount: wireRat(line.amount),
          jobId,
        });
      }
    }
    const timeEntries: ProjectTimeEntryRecord[] = [];
    if (options.includeUnbilledTime !== false) {
      const rows = await executor.query(
        `SELECT * FROM project_time_entries WHERE company_id = ${ph(executor, 1)} AND book_id = ${ph(executor, 2)} AND job_id = ${ph(executor, 3)} ` +
          `AND status = 'approved' AND billable = ${ph(executor, 4)} AND invoice_id IS NULL ORDER BY work_date, id`,
        [scope.companyId, scope.bookId, jobId, boolParam(executor, true)],
      );
      for (const row of rows) {
        const entry = mapTimeEntry(row);
        const amount = roundHalfEvenCents(mul(entry.hours, entry.billRate, "time entry bill amount"));
        if (amount.num <= 0n) continue;
        timeEntries.push(entry);
      }
    }
    const expenses: ProjectExpenseRecord[] = [];
    if (options.includeUnbilledExpenses !== false) {
      const rows = await executor.query(
        `SELECT * FROM project_expenses WHERE company_id = ${ph(executor, 1)} AND book_id = ${ph(executor, 2)} AND job_id = ${ph(executor, 3)} ` +
          `AND status = 'approved' AND billable = ${ph(executor, 4)} AND invoice_id IS NULL ORDER BY expense_date, id`,
        [scope.companyId, scope.bookId, jobId, boolParam(executor, true)],
      );
      for (const row of rows) {
        const expense = mapExpense(row);
        if (expense.billAmount.num <= 0n) continue;
        expenses.push(expense);
      }
    }
    const proposalRevenue = (proposal.lines ?? [])[0]?.accountId;
    let revenueAccountId: string | null = null;
    const ensureRevenue = async (): Promise<string> => {
      if (!revenueAccountId) {
        revenueAccountId = await this.resolveRevenueAccount(
          executor,
          scope,
          options.revenueAccountId ?? proposalRevenue,
        );
      }
      return revenueAccountId;
    };
    for (const entry of timeEntries) {
      lines.push({
        description: entry.description || `Labor ${entry.workDate}`,
        accountId: await ensureRevenue(),
        quantity: wireRat(entry.hours),
        unitPrice: wireRat(entry.billRate),
        amount: wireRat(roundHalfEvenCents(mul(entry.hours, entry.billRate, "time entry billing"))),
        jobId,
      });
    }
    for (const expense of expenses) {
      lines.push({
        description: expense.description || `Expense ${expense.expenseDate}`,
        accountId: await ensureRevenue(),
        quantity: "1",
        unitPrice: wireRat(expense.billAmount),
        amount: wireRat(expense.billAmount),
        jobId,
      });
    }
    const tax =
      options.taxAmount !== undefined
        ? parseNonNegativeRat(options.taxAmount, "taxAmount")
        : options.includeProposalLines !== false
          ? proposal.tax
          : ZERO;
    if (tax.num > 0n) {
      if (lines.length === 0) throw new AccountingError("E_PROJECT_INVALID_STATE", "no invoice lines available to carry proposal tax");
      lines[0] = { ...lines[0], taxAmount: wireRat(tax) };
    }
    if (lines.length === 0) {
      throw new AccountingError("E_PROJECT_INVALID_STATE", "proposal has no billable lines, unbilled time or unbilled expenses");
    }
    return { lines, timeEntries, expenses, tax };
  }

  async convertToInvoice(
    ctx: ProjectsExecutionContext,
    proposalIdInput: string,
    options: ConvertToInvoiceOptions = {},
  ): Promise<ProjectConvertResult> {
    assertContext(ctx);
    const scope = { companyId: ctx.companyId, bookId: ctx.bookId };
    const proposalId = requiredText(proposalIdInput, "proposalId", 128);
    const base = contextBaseKey(ctx);
    const invoiceKey = deriveProjectsStepKey(base, "invoice");
    const request = this.normalizeConvertRequest(proposalId, options);
    const incomingIdempotencyKey = ctx.idempotencyKey?.trim() || null;
    const existingRequest = await loadMetaJson(
      ctx.tx,
      scope,
      "project_proposal",
      proposalId,
      "project.convert_request",
    );
    if (existingRequest !== null && typeof existingRequest === "object" && !Array.isArray(existingRequest)) {
      const storedEnvelope = existingRequest as Record<string, unknown>;
      const storedKey =
        typeof storedEnvelope.idempotencyKey === "string" && storedEnvelope.idempotencyKey.trim()
          ? storedEnvelope.idempotencyKey.trim()
          : null;
      if (incomingIdempotencyKey !== null && storedKey === incomingIdempotencyKey) {
        const same = JSON.stringify(storedEnvelope.request) === JSON.stringify(request);
        if (!same) {
          throw new AccountingError(
            "E_CONFLICT",
            "idempotency key was reused with a different proposal conversion payload",
            { idempotencyKey: invoiceKey },
          );
        }
        const proposal = await loadProposalWithLines(ctx.tx, scope, proposalId);
        if (proposal.status !== "billed" || !proposal.convertedInvoiceId) {
          throw new AccountingError("E_CONFLICT", "stored conversion replay metadata does not match proposal state");
        }
        const invoiceRows = await ctx.tx.query(
          `SELECT * FROM invoices WHERE id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)} AND book_id = ${ph(ctx.tx, 3)} LIMIT 1`,
          [proposal.convertedInvoiceId, scope.companyId, scope.bookId],
        );
        if (!invoiceRows[0]) throw new AccountingError("E_CONFLICT", "converted invoice for replay is missing");
        const commissionRows = await ctx.tx.query(
          `SELECT * FROM sales_commissions WHERE company_id = ${ph(ctx.tx, 1)} AND book_id = ${ph(ctx.tx, 2)} AND invoice_id = ${ph(ctx.tx, 3)} ORDER BY id`,
          [scope.companyId, scope.bookId, proposal.convertedInvoiceId],
        );
        const timeRows = await ctx.tx.query(
          `SELECT id FROM project_time_entries WHERE company_id = ${ph(ctx.tx, 1)} AND book_id = ${ph(ctx.tx, 2)} AND invoice_id = ${ph(ctx.tx, 3)} ORDER BY id`,
          [scope.companyId, scope.bookId, proposal.convertedInvoiceId],
        );
        const expenseRows = await ctx.tx.query(
          `SELECT id FROM project_expenses WHERE company_id = ${ph(ctx.tx, 1)} AND book_id = ${ph(ctx.tx, 2)} AND invoice_id = ${ph(ctx.tx, 3)} ORDER BY id`,
          [scope.companyId, scope.bookId, proposal.convertedInvoiceId],
        );
        return {
          proposal,
          invoice: mapInvoiceLite(invoiceRows[0]),
          inventoryIssue: null,
          commissions: commissionRows.map(mapCommission),
          timeEntriesBilled: timeRows.map((row) => rowString(row.id)),
          expensesBilled: expenseRows.map((row) => rowString(row.id)),
          replayed: true,
        };
      }
    }
    const proposal = await loadProposalWithLines(ctx.tx, scope, proposalId);
    if (proposal.status === "billed" || proposal.convertedInvoiceId) {
      throw new AccountingError("E_PROJECT_ALREADY_BILLED", `proposal "${proposal.proposalNumber}" is already billed`);
    }
    if (proposal.status !== "won") {
      throw new AccountingError(
        "E_PROJECT_INVALID_STATE",
        `proposal must be won before conversion (current: ${proposal.status})`,
      );
    }
    if (!proposal.jobId) throw new AccountingError("E_PROJECT_INVALID_STATE", "won proposal is missing job_id");
    const expectedVersion = options.expectedVersion ?? proposal.version;
    if (expectedVersion !== proposal.version) throw new AccountingError("E_CONFLICT", "project proposal version mismatch");
    const claim = await ctx.tx.execute(
      `UPDATE project_proposals SET updated_at = updated_at WHERE id = ${ph(ctx.tx, 1)} ` +
        `AND company_id = ${ph(ctx.tx, 2)} AND book_id = ${ph(ctx.tx, 3)} AND status = 'won' ` +
        `AND converted_invoice_id IS NULL AND version = ${ph(ctx.tx, 4)}`,
      [proposal.id, scope.companyId, scope.bookId, proposal.version],
    );
    if (claim.affectedRows !== 1) {
      const current = await loadProposalWithLines(ctx.tx, scope, proposal.id);
      if (current.status === "billed" || current.convertedInvoiceId) {
        throw new AccountingError("E_PROJECT_ALREADY_BILLED", `proposal "${proposal.proposalNumber}" is already billed`);
      }
      throw new AccountingError("E_CONFLICT", "project proposal changed concurrently before conversion");
    }
    const built = await this.buildBillingLines(ctx.tx, scope, proposal, options);
    const issueDate = options.issueDate !== undefined ? assertIsoDate(options.issueDate, "issueDate") : proposal.issueDate;
    const dueDate = options.dueDate !== undefined ? assertIsoDate(options.dueDate, "dueDate") : issueDate;
    if (dueDate < issueDate) throw new AccountingError("E_CLI_ARGS", "dueDate must not precede issueDate");
    const currencyId = options.currencyId ?? (await defaultCurrencyId(ctx.tx, scope.companyId));
    const invoiceNumber = requiredText(
      options.invoiceNumber ?? `${proposal.proposalNumber}-INV`,
      "invoiceNumber",
      120,
    );
    const memo = optionalText(options.memo, "memo", 2000);
    const sub = await this.subledgerPort();
    if (!this.accountingStore && !this.explicitSubledgerPort) {
      throw new AccountingError("E_CLI_ARGS", "AccountingStore is required to convert a proposal to an invoice");
    }
    const created = await sub.createInvoiceInTransaction(
      ctx.tx,
      this.accountingStore,
      {
        companyId: scope.companyId,
        bookId: scope.bookId,
        docType: "invoice",
        number: invoiceNumber,
        contactId: proposal.customerId,
        issueDate,
        dueDate,
        currencyId,
        memo,
        lines: built.lines,
        createdBy: ctx.actorId,
        idempotencyKey: invoiceKey,
      },
      { wormSchema: await this.wormSchema(options, ctx.tx), now: ctx.now },
    );
    const invoice = created.invoice;
    if (created.replayed) {
      throw new AccountingError(
        "E_CONFLICT",
        "invoice idempotency key already exists outside this proposal conversion",
      );
    }
    let inventoryIssue: Record<string, unknown> | null = null;
    const equipmentLines = (proposal.lines ?? []).filter((line) => line.itemId !== null);
    if (options.issueInventory !== false && equipmentLines.length > 0) {
      const issueWormSchema = await this.wormSchema(options, ctx.tx);
      const inv = await this.inventoryPortFor(ctx.tx, scope, issueWormSchema);
      const invCtx = withStepKey(ctx, deriveProjectsStepKey(base, "inventory-issue"));
      const invLines = equipmentLines.map((line) => ({
        itemId: line.itemId!,
        ...(line.locationId ? { locationId: line.locationId } : {}),
        quantity: wireRat(line.quantity),
        ...(line.serialId ? { serialId: line.serialId } : {}),
        jobId: proposal.jobId,
        memo: `Proposal ${proposal.proposalNumber} invoice ${invoiceNumber}`,
      }));
      inventoryIssue = await inv.issueForInvoiceOrProject(
        invCtx,
        {
          companyId: scope.companyId,
          bookId: scope.bookId,
          movementDate: issueDate,
          invoiceId: invoice.id,
          jobId: proposal.jobId,
          proposalId: proposal.id,
          lines: invLines,
        },
        { wormSchema: issueWormSchema },
      );
    }
    const commissions: SalesCommissionRecord[] = [];
    if (options.accrueCommissions !== false && proposal.salesEmployeeId) {
      let equipmentBasis = ZERO;
      let serviceBasis = ZERO;
      for (const line of proposal.lines ?? []) {
        if (!line.commissionable) continue;
        if (line.lineType === "equipment") equipmentBasis = add(equipmentBasis, line.amount, "equipment commission basis");
        else serviceBasis = add(serviceBasis, line.amount, "service commission basis");
      }
      for (const [type, basis, rateBps] of [
        ["equipment", equipmentBasis, proposal.equipmentCommBps],
        ["service", serviceBasis, proposal.serviceCommBps],
      ] as const) {
        if (basis.num <= 0n || rateBps <= 0) continue;
        const amount = roundHalfEvenCents(
          mul(basis, div(parseRat(String(rateBps)), parseRat("10000"), "commission rate"), "commission amount"),
        );
        if (amount.num <= 0n) continue;
        const commissionId = newId();
        const now = ctx.now.toISOString();
        await insertRow(ctx.tx, "sales_commissions", {
          id: commissionId,
          company_id: scope.companyId,
          book_id: scope.bookId,
          employee_id: proposal.salesEmployeeId,
          proposal_id: proposal.id,
          invoice_id: invoice.id,
          job_id: proposal.jobId,
          commission_date: issueDate,
          commission_type: type,
          ...ratColumns("basis", basis),
          ...ratColumns("amount", amount),
          rate_bps: rateBps,
          status: "accrued",
          payroll_run_id: null,
          memo: `Commission on proposal ${proposal.proposalNumber}`,
          approved_by: null,
          version: 1,
          created_at: now,
          updated_at: now,
        });
        commissions.push(await this.loadCommission(ctx.tx, scope, commissionId));
      }
    }
    const now = ctx.now.toISOString();
    const proposalUpdate = await ctx.tx.execute(
      `UPDATE project_proposals SET status = 'billed', converted_invoice_id = ${ph(ctx.tx, 1)}, updated_at = ${ph(ctx.tx, 2)}, version = version + 1 ` +
        `WHERE id = ${ph(ctx.tx, 3)} AND company_id = ${ph(ctx.tx, 4)} AND book_id = ${ph(ctx.tx, 5)} AND status = 'won' ` +
        `AND converted_invoice_id IS NULL AND version = ${ph(ctx.tx, 6)}`,
      [invoice.id, now, proposal.id, scope.companyId, scope.bookId, proposal.version],
    );
    if (proposalUpdate.affectedRows !== 1) {
      const current = await loadProposalWithLines(ctx.tx, scope, proposal.id);
      if (current.status === "billed" || current.convertedInvoiceId) {
        throw new AccountingError("E_PROJECT_ALREADY_BILLED", `proposal "${proposal.proposalNumber}" is already billed`);
      }
      throw new AccountingError("E_CONFLICT", "project proposal changed concurrently while converting to invoice");
    }
    const timeEntriesBilled: string[] = [];
    for (const entry of built.timeEntries) {
      const updated = await ctx.tx.execute(
        `UPDATE project_time_entries SET status = 'billed', invoice_id = ${ph(ctx.tx, 1)}, updated_at = ${ph(ctx.tx, 2)}, version = version + 1 ` +
          `WHERE id = ${ph(ctx.tx, 3)} AND company_id = ${ph(ctx.tx, 4)} AND book_id = ${ph(ctx.tx, 5)} AND status = 'approved' AND invoice_id IS NULL AND version = ${ph(ctx.tx, 6)}`,
        [invoice.id, now, entry.id, scope.companyId, scope.bookId, entry.version],
      );
      if (updated.affectedRows !== 1) {
        throw new AccountingError("E_CONFLICT", `time entry "${entry.id}" changed concurrently while billing`);
      }
      timeEntriesBilled.push(entry.id);
    }
    const expensesBilled: string[] = [];
    for (const expense of built.expenses) {
      const updated = await ctx.tx.execute(
        `UPDATE project_expenses SET status = 'billed', invoice_id = ${ph(ctx.tx, 1)}, updated_at = ${ph(ctx.tx, 2)}, version = version + 1 ` +
          `WHERE id = ${ph(ctx.tx, 3)} AND company_id = ${ph(ctx.tx, 4)} AND book_id = ${ph(ctx.tx, 5)} AND status = 'approved' AND invoice_id IS NULL AND version = ${ph(ctx.tx, 6)}`,
        [invoice.id, now, expense.id, scope.companyId, scope.bookId, expense.version],
      );
      if (updated.affectedRows !== 1) {
        throw new AccountingError("E_CONFLICT", `expense "${expense.id}" changed concurrently while billing`);
      }
      expensesBilled.push(expense.id);
    }
    await upsertMetaJson(ctx.tx, scope, "project_proposal", proposal.id, "project.convert_request", {
      idempotencyKey: incomingIdempotencyKey,
      request,
    });
    return {
      proposal: await loadProposalWithLines(ctx.tx, scope, proposal.id),
      invoice: mapInvoiceLite(invoice),
      inventoryIssue,
      commissions,
      timeEntriesBilled,
      expensesBilled,
      replayed: false,
    };
  }

  async compensateConvertedInvoice(
    ctx: ProjectsExecutionContext,
    proposalIdInput: string,
    options: CompensateInvoiceOptions = {},
  ): Promise<ProjectCompensationResult> {
    assertContext(ctx);
    const scope = { companyId: ctx.companyId, bookId: ctx.bookId };
    const proposalId = requiredText(proposalIdInput, "proposalId", 128);
    const proposal = await loadProposalWithLines(ctx.tx, scope, proposalId);
    if (options.expectedVersion !== undefined && options.expectedVersion !== proposal.version) {
      throw new AccountingError("E_CONFLICT", "project proposal version mismatch");
    }
    if (proposal.status !== "billed" || !proposal.convertedInvoiceId) {
      throw new AccountingError("E_PROJECT_INVALID_STATE", "proposal is not currently billed to a converted invoice");
    }
    const invoice = await loadRowOrThrow(ctx.tx, "invoices", scope, proposal.convertedInvoiceId, "invoice");
    const invoiceStatus = rowString(invoice.status);
    if (invoiceStatus === "posted" || invoiceStatus === "paid") {
      throw new AccountingError("E_PROJECT_INVALID_STATE", `posted/paid invoice cannot be voided through draft conversion compensation`);
    }
    if (invoiceStatus !== "draft" && invoiceStatus !== "pending_approval" && invoiceStatus !== "approved" && invoiceStatus !== "voided") {
      throw new AccountingError("E_PROJECT_INVALID_STATE", `invoice status "${invoiceStatus}" cannot be compensated`);
    }
    const invoiceId = rowString(invoice.id);
    const invoiceRowsAll = await ctx.tx.query(
      `SELECT * FROM sales_commissions WHERE company_id = ${ph(ctx.tx, 1)} AND book_id = ${ph(ctx.tx, 2)} AND invoice_id = ${ph(ctx.tx, 3)} ORDER BY id`,
      [scope.companyId, scope.bookId, invoiceId],
    );
    const commissions = invoiceRowsAll.map(mapCommission);
    for (const commission of commissions) {
      if (commission.status === "paid" || commission.status === "recovery_pending") {
        throw new AccountingError(
          "E_COMMISSION_ALREADY_PAID",
          `commission "${commission.id}" is paid or recovery pending and cannot be voided`,
        );
      }
    }
    const movementRows = (await tableExists(
      ctx.tx,
      engineOf(ctx.tx),
      "inventory_movements",
      "inventory_movements",
    ))
      ? await ctx.tx.query(
          `SELECT * FROM inventory_movements WHERE company_id = ${ph(ctx.tx, 1)} AND book_id = ${ph(ctx.tx, 2)} ` +
            `AND source_type = 'invoice' AND source_id = ${ph(ctx.tx, 3)} AND movement_type = 'issue' ORDER BY id`,
          [scope.companyId, scope.bookId, invoiceId],
        )
      : [];
    let reversedInventoryCost = ZERO;
    let reversalGl: { id: string; status: string } | null = null;
    const restoredMovements: Array<Record<string, unknown>> = [];
    if (movementRows.length > 0) {
      if (!this.accountingStore) {
        throw new AccountingError("E_CLI_ARGS", "AccountingStore is required for inventory COGS compensation");
      }
      const now = ctx.now.toISOString();
      const postDate = options.postDate ? assertIsoDate(options.postDate, "postDate") : ctx.now.toISOString().slice(0, 10);
      const splitsByAccount = new Map<string, Rat>();
      const serialUpdates: Array<{ id: string; version: number; serialNumber: string }> = [];
      const stockUpdates: Array<{
        movementId: string;
        itemId: string;
        locationId: string;
        serialId: string | null;
        qtyDelta: Rat;
        unitCost: Rat;
        totalCost: Rat;
        costCenterId: string | null;
        memo: string | null;
      }> = [];
      for (const row of movementRows) {
        const movementId = rowString(row.id);
        const itemId = rowString(row.item_id);
        const locationId = rowString(row.location_id);
        const qtyDelta = rowRat(row, "qty_delta");
        const totalCostRaw = rowRat(row, "total_cost");
        const unitCost = rowRat(row, "unit_cost");
        const restoreQty = qtyDelta.num < 0n ? neg(qtyDelta) : qtyDelta;
        const restoreCost = totalCostRaw.num < 0n ? neg(totalCostRaw) : totalCostRaw;
        reversedInventoryCost = add(reversedInventoryCost, restoreCost, "reversed inventory cost");
        const itemRows = await ctx.tx.query(
          `SELECT id, asset_account_id, cogs_account_id FROM inventory_items WHERE id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)} AND book_id = ${ph(ctx.tx, 3)} LIMIT 1`,
          [itemId, scope.companyId, scope.bookId],
        );
        if (!itemRows[0]) throw new AccountingError("E_PROJECT_NOT_FOUND", `inventory item "${itemId}" not found for compensation`);
        const assetAccountId = rowString(itemRows[0].asset_account_id);
        const cogsAccountId = rowString(itemRows[0].cogs_account_id);
        splitsByAccount.set(assetAccountId, add(splitsByAccount.get(assetAccountId) ?? ZERO, restoreCost, "asset restoration"));
        splitsByAccount.set(cogsAccountId, add(splitsByAccount.get(cogsAccountId) ?? ZERO, neg(restoreCost), "cogs reversal"));
        const stockRows = await ctx.tx.query(
          `SELECT * FROM inventory_stock WHERE item_id = ${ph(ctx.tx, 1)} AND location_id = ${ph(ctx.tx, 2)} AND company_id = ${ph(ctx.tx, 3)} AND book_id = ${ph(ctx.tx, 4)} LIMIT 1`,
          [itemId, locationId, scope.companyId, scope.bookId],
        );
        if (!stockRows[0]) throw new AccountingError("E_PROJECT_NOT_FOUND", `inventory stock row missing for item "${itemId}"`);
        const stockRow = stockRows[0] as Record<string, unknown>;
        const newQty = add(rowRat(stockRow, "qty_on_hand"), restoreQty, "restore stock quantity");
        const newCost = add(rowRat(stockRow, "total_cost"), restoreCost, "restore stock cost");
        const stockUpdate = await ctx.tx.execute(
          `UPDATE inventory_stock SET qty_on_hand_num = ${ph(ctx.tx, 1)}, qty_on_hand_denom = ${ph(ctx.tx, 2)}, ` +
            `total_cost_num = ${ph(ctx.tx, 3)}, total_cost_denom = ${ph(ctx.tx, 4)}, updated_at = ${ph(ctx.tx, 5)}, version = version + 1 ` +
            `WHERE id = ${ph(ctx.tx, 6)} AND company_id = ${ph(ctx.tx, 7)} AND book_id = ${ph(ctx.tx, 8)} AND version = ${ph(ctx.tx, 9)}`,
          [
            newQty.num,
            newQty.denom,
            newCost.num,
            newCost.denom,
            now,
            rowString(stockRow.id),
            scope.companyId,
            scope.bookId,
            rowNumber(stockRow.version),
          ],
        );
        if (stockUpdate.affectedRows !== 1) throw new AccountingError("E_CONFLICT", "inventory stock changed concurrently during compensation");
        const serialId = rowNullable(row.serial_id);
        if (serialId) {
          const serialRows = await ctx.tx.query(
            `SELECT * FROM inventory_serials WHERE id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)} AND book_id = ${ph(ctx.tx, 3)} LIMIT 1`,
            [serialId, scope.companyId, scope.bookId],
          );
          if (!serialRows[0]) throw new AccountingError("E_PROJECT_NOT_FOUND", `inventory serial "${serialId}" not found for compensation`);
          const serialRow = serialRows[0] as Record<string, unknown>;
          const serialUpdate = await ctx.tx.execute(
            `UPDATE inventory_serials SET status = 'in_stock', reserved_proposal_id = NULL, job_id = NULL, issued_invoice_id = NULL, ` +
              `updated_at = ${ph(ctx.tx, 1)}, version = version + 1 WHERE id = ${ph(ctx.tx, 2)} AND company_id = ${ph(ctx.tx, 3)} AND book_id = ${ph(ctx.tx, 4)} ` +
              `AND status = 'issued' AND version = ${ph(ctx.tx, 5)}`,
            [now, serialId, scope.companyId, scope.bookId, rowNumber(serialRow.version)],
          );
          if (serialUpdate.affectedRows !== 1) {
            throw new AccountingError("E_INVENTORY_SERIAL_CONFLICT", `serial "${rowString(serialRow.serial_number)}" changed concurrently`);
          }
          serialUpdates.push({
            id: serialId,
            version: rowNumber(serialRow.version),
            serialNumber: rowString(serialRow.serial_number),
          });
        }
        stockUpdates.push({
          movementId,
          itemId,
          locationId,
          serialId,
          qtyDelta: restoreQty,
          unitCost,
          totalCost: restoreCost,
          costCenterId: rowNullable(row.cost_center_id),
          memo: rowNullable(row.memo),
        });
      }
      const nonzeroSplits = [...splitsByAccount.entries()]
        .map(([accountId, value]) => ({ accountId, value }))
        .filter((split) => split.value.num !== 0n);
      if (nonzeroSplits.length >= 2) {
        const currencyId = await defaultCurrencyId(ctx.tx, scope.companyId);
        const transaction = await this.accountingStore.createTransactionInTransaction(
          ctx.tx,
          {
            companyId: scope.companyId,
            bookId: scope.bookId,
            currencyId,
            postDate,
            description: `Reverse inventory COGS for voided invoice ${rowString(invoice.number)}`,
            num: rowString(invoice.number),
            status: "posted",
            idempotencyKey: deriveProjectsStepKey(contextBaseKey(ctx), "compensate:gl"),
            createdBy: ctx.actorId,
            approvedBy: ctx.actorId,
            postedBy: ctx.actorId,
            splits: nonzeroSplits.map((split) => ({
              accountId: split.accountId,
              valueNum: split.value.num,
              valueDenom: split.value.denom,
              memo: `Compensation ${rowString(invoice.number)}`,
            })),
          },
          { wormSchema: await this.wormSchema(options, ctx.tx) },
        );
        reversalGl = { id: transaction.id, status: transaction.status };
      }
      for (const update of stockUpdates) {
        await insertRow(ctx.tx, "inventory_movements", {
          id: newId(),
          company_id: scope.companyId,
          book_id: scope.bookId,
          movement_date: postDate,
          movement_type: "adjustment",
          item_id: update.itemId,
          location_id: update.locationId,
          serial_id: update.serialId,
          ...ratColumns("qty_delta", update.qtyDelta),
          ...ratColumns("unit_cost", update.unitCost),
          ...ratColumns("total_cost", update.totalCost),
          source_type: "invoice_compensation",
          source_id: invoiceId,
          job_id: proposal.jobId,
          cost_center_id: update.costCenterId,
          gl_tx_id: reversalGl?.id ?? null,
          idempotency_key: deriveProjectsStepKey(contextBaseKey(ctx), `compensation-movement:${update.movementId}`),
          created_by: ctx.actorId,
          memo: options.memo ?? `Compensation for voided invoice ${rowString(invoice.number)}`,
          created_at: now,
        });
        restoredMovements.push({ id: update.movementId, itemId: update.itemId, locationId: update.locationId });
      }
      if (serialUpdates.length > 0) {
        // serial updates have been applied in the same transaction above
      }
    }
    const now = ctx.now.toISOString();
    if (invoiceStatus !== "voided") {
      const invoiceUpdate = await ctx.tx.execute(
        `UPDATE invoices SET status = 'voided', updated_at = ${ph(ctx.tx, 1)}, version = version + 1 ` +
          `WHERE id = ${ph(ctx.tx, 2)} AND company_id = ${ph(ctx.tx, 3)} AND book_id = ${ph(ctx.tx, 4)} ` +
          `AND status IN ('draft', 'pending_approval', 'approved') AND version = ${ph(ctx.tx, 5)}`,
        [now, invoiceId, scope.companyId, scope.bookId, rowNumber(invoice.version)],
      );
      if (invoiceUpdate.affectedRows !== 1) throw new AccountingError("E_CONFLICT", "invoice changed concurrently during compensation");
    }
    const voidedCommissions: string[] = [];
    for (const commission of commissions) {
      const updated = await ctx.tx.execute(
        `UPDATE sales_commissions SET status = 'voided', updated_at = ${ph(ctx.tx, 1)}, version = version + 1 ` +
          `WHERE id = ${ph(ctx.tx, 2)} AND company_id = ${ph(ctx.tx, 3)} AND book_id = ${ph(ctx.tx, 4)} AND status IN ('accrued', 'approved') AND version = ${ph(ctx.tx, 5)}`,
        [now, commission.id, scope.companyId, scope.bookId, commission.version],
      );
      if (updated.affectedRows !== 1) throw new AccountingError("E_CONFLICT", "commission changed concurrently during compensation");
      voidedCommissions.push(commission.id);
    }
    const teRows = await ctx.tx.query(
      `SELECT * FROM project_time_entries WHERE company_id = ${ph(ctx.tx, 1)} AND book_id = ${ph(ctx.tx, 2)} AND invoice_id = ${ph(ctx.tx, 3)} AND status = 'billed' ORDER BY id`,
      [scope.companyId, scope.bookId, invoiceId],
    );
    const unlinkedTimeEntries: string[] = [];
    for (const row of teRows) {
      const updated = await ctx.tx.execute(
        `UPDATE project_time_entries SET status = 'approved', invoice_id = NULL, updated_at = ${ph(ctx.tx, 1)}, version = version + 1 ` +
          `WHERE id = ${ph(ctx.tx, 2)} AND company_id = ${ph(ctx.tx, 3)} AND book_id = ${ph(ctx.tx, 4)} AND status = 'billed' AND version = ${ph(ctx.tx, 5)}`,
        [now, rowString(row.id), scope.companyId, scope.bookId, rowNumber(row.version)],
      );
      if (updated.affectedRows !== 1) throw new AccountingError("E_CONFLICT", "time entry changed concurrently during compensation");
      unlinkedTimeEntries.push(rowString(row.id));
    }
    const expRows = await ctx.tx.query(
      `SELECT * FROM project_expenses WHERE company_id = ${ph(ctx.tx, 1)} AND book_id = ${ph(ctx.tx, 2)} AND invoice_id = ${ph(ctx.tx, 3)} AND status = 'billed' ORDER BY id`,
      [scope.companyId, scope.bookId, invoiceId],
    );
    const unlinkedExpenses: string[] = [];
    for (const row of expRows) {
      const updated = await ctx.tx.execute(
        `UPDATE project_expenses SET status = 'approved', invoice_id = NULL, updated_at = ${ph(ctx.tx, 1)}, version = version + 1 ` +
          `WHERE id = ${ph(ctx.tx, 2)} AND company_id = ${ph(ctx.tx, 3)} AND book_id = ${ph(ctx.tx, 4)} AND status = 'billed' AND version = ${ph(ctx.tx, 5)}`,
        [now, rowString(row.id), scope.companyId, scope.bookId, rowNumber(row.version)],
      );
      if (updated.affectedRows !== 1) throw new AccountingError("E_CONFLICT", "expense changed concurrently during compensation");
      unlinkedExpenses.push(rowString(row.id));
    }
    const proposalUpdate = await ctx.tx.execute(
      `UPDATE project_proposals SET status = 'won', converted_invoice_id = NULL, updated_at = ${ph(ctx.tx, 1)}, version = version + 1 ` +
        `WHERE id = ${ph(ctx.tx, 2)} AND company_id = ${ph(ctx.tx, 3)} AND book_id = ${ph(ctx.tx, 4)} AND status = 'billed' ` +
        `AND converted_invoice_id = ${ph(ctx.tx, 5)} AND version = ${ph(ctx.tx, 6)}`,
      [now, proposal.id, scope.companyId, scope.bookId, invoiceId, proposal.version],
    );
    if (proposalUpdate.affectedRows !== 1) {
      throw new AccountingError("E_CONFLICT", "project proposal changed concurrently during compensation");
    }
    await deleteMetaSlot(ctx.tx, scope, "project_proposal", proposal.id, "project.convert_request");
    return {
      proposal: await loadProposalWithLines(ctx.tx, scope, proposal.id),
      invoice: { ...mapInvoiceLite(invoice), status: "voided" },
      voidedCommissions,
      unlinkedTimeEntries,
      unlinkedExpenses,
      reversedInventoryCost,
      glTransaction: reversalGl,
      replayed: false,
    };
  }

  async voidConvertedInvoice(
    ctx: ProjectsExecutionContext,
    proposalId: string,
    options: CompensateInvoiceOptions = {},
  ): Promise<ProjectCompensationResult> {
    return this.compensateConvertedInvoice(ctx, proposalId, options);
  }

  async cancelConvertedInvoice(
    ctx: ProjectsExecutionContext,
    proposalId: string,
    options: CompensateInvoiceOptions = {},
  ): Promise<ProjectCompensationResult> {
    return this.compensateConvertedInvoice(ctx, proposalId, options);
  }

  async billProjectTimeAndExpenses(
    ctx: ProjectsExecutionContext,
    inputOrJobId: string | BillTimeAndExpensesInput,
    maybeInput?: BillTimeAndExpensesInput | null,
    options?: ProjectsMutationOptions,
  ): Promise<Record<string, unknown>> {
    assertContext(ctx);
    const input: BillTimeAndExpensesInput =
      typeof inputOrJobId === "string"
        ? { ...(maybeInput ?? { jobId: inputOrJobId }), jobId: inputOrJobId, companyId: ctx.companyId, bookId: ctx.bookId }
        : inputOrJobId;
    const scope = scopeFromInput(ctx, {
      ...(input.companyId !== undefined ? { companyId: input.companyId } : {}),
      ...(input.bookId !== undefined ? { bookId: input.bookId } : {}),
    });
    const job = await validateJob(ctx.tx, scope, requiredText(input.jobId, "jobId", 128));
    const jobId = rowString(job.id);
    const selectTime = async (): Promise<ProjectTimeEntryRecord[]> => {
      const params: unknown[] = [scope.companyId, scope.bookId, jobId, boolParam(ctx.tx, true)];
      let sql = `SELECT * FROM project_time_entries WHERE company_id = ${ph(ctx.tx, 1)} AND book_id = ${ph(ctx.tx, 2)} AND job_id = ${ph(ctx.tx, 3)} ` +
        `AND status = 'approved' AND billable = ${ph(ctx.tx, 4)} AND invoice_id IS NULL`;
      if (input.timeEntryIds && input.timeEntryIds.length > 0) {
        const marks = input.timeEntryIds.map((id) => {
          params.push(requiredText(id, "timeEntryIds[]", 128));
          return ph(ctx.tx, params.length);
        });
        sql += ` AND id IN (${marks.join(", ")})`;
      }
      sql += ` ORDER BY work_date, id`;
      return (await ctx.tx.query(sql, params as never[])).map(mapTimeEntry);
    };
    const selectExpenses = async (): Promise<ProjectExpenseRecord[]> => {
      const params: unknown[] = [scope.companyId, scope.bookId, jobId, boolParam(ctx.tx, true)];
      let sql = `SELECT * FROM project_expenses WHERE company_id = ${ph(ctx.tx, 1)} AND book_id = ${ph(ctx.tx, 2)} AND job_id = ${ph(ctx.tx, 3)} ` +
        `AND status = 'approved' AND billable = ${ph(ctx.tx, 4)} AND invoice_id IS NULL`;
      if (input.expenseIds && input.expenseIds.length > 0) {
        const marks = input.expenseIds.map((id) => {
          params.push(requiredText(id, "expenseIds[]", 128));
          return ph(ctx.tx, params.length);
        });
        sql += ` AND id IN (${marks.join(", ")})`;
      }
      sql += ` ORDER BY expense_date, id`;
      return (await ctx.tx.query(sql, params as never[])).map(mapExpense);
    };
    const timeEntries = await selectTime();
    const expenses = await selectExpenses();
    let invoiceId = input.invoiceId ? requiredText(input.invoiceId, "invoiceId", 128) : null;
    let invoiceRecord: Record<string, unknown> | null = null;
    if (invoiceId) {
      invoiceRecord = await loadRowOrThrow(ctx.tx, "invoices", scope, invoiceId, "invoice");
    } else {
      if (timeEntries.length === 0 && expenses.length === 0) {
        throw new AccountingError("E_PROJECT_INVALID_STATE", "no approved unbilled time or expenses to bill");
      }
      const customerId = rowNullable(job.customer_id);
      if (!customerId) throw new AccountingError("E_CLI_ARGS", "job has no customerId for billing");
      await validateCustomer(ctx.tx, scope, customerId);
      const issueDate = input.issueDate ? assertIsoDate(input.issueDate, "issueDate") : ctx.now.toISOString().slice(0, 10);
      const dueDate = input.dueDate ? assertIsoDate(input.dueDate, "dueDate") : issueDate;
      if (dueDate < issueDate) throw new AccountingError("E_CLI_ARGS", "dueDate must not precede issueDate");
      const revenueAccountId = await this.resolveRevenueAccount(ctx.tx, scope, input.revenueAccountId);
      const currencyId = input.currencyId ?? (await defaultCurrencyId(ctx.tx, scope.companyId));
      const lines: Array<Record<string, unknown>> = [];
      for (const entry of timeEntries) {
        const amount = roundHalfEvenCents(mul(entry.hours, entry.billRate, "time entry billing"));
        if (amount.num <= 0n) continue;
        lines.push({
          description: entry.description || `Labor ${entry.workDate}`,
          accountId: revenueAccountId,
          quantity: wireRat(entry.hours),
          unitPrice: wireRat(entry.billRate),
          amount: wireRat(amount),
          jobId,
        });
      }
      for (const expense of expenses) {
        if (expense.billAmount.num <= 0n) continue;
        lines.push({
          description: expense.description || `Expense ${expense.expenseDate}`,
          accountId: revenueAccountId,
          quantity: "1",
          unitPrice: wireRat(expense.billAmount),
          amount: wireRat(expense.billAmount),
          jobId,
        });
      }
      if (lines.length === 0) throw new AccountingError("E_PROJECT_INVALID_STATE", "no billable positive T&E amounts");
      const sub = await this.subledgerPort();
      if (!this.accountingStore && !this.explicitSubledgerPort) {
        throw new AccountingError("E_CLI_ARGS", "AccountingStore is required to bill project T&E");
      }
      const invoiceNumber = requiredText(
        input.invoiceNumber ?? `${rowString(job.code)}-TE-${issueDate}`,
        "invoiceNumber",
        120,
      );
      const created = await sub.createInvoiceInTransaction(
        ctx.tx,
        this.accountingStore,
        {
          companyId: scope.companyId,
          bookId: scope.bookId,
          docType: "invoice",
          number: invoiceNumber,
          contactId: customerId,
          issueDate,
          dueDate,
          currencyId,
          memo: optionalText(input.memo, "memo", 2000) ?? `Project T&E billing ${rowString(job.code)}`,
          lines,
          createdBy: ctx.actorId,
          idempotencyKey: deriveProjectsStepKey(contextBaseKey(ctx), "bill:invoice"),
        },
        { wormSchema: await this.wormSchema(options, ctx.tx), now: ctx.now },
      );
      invoiceRecord = created.invoice as Record<string, unknown>;
      invoiceId = rowString(invoiceRecord.id);
    }
    const now = ctx.now.toISOString();
    const billedTimeIds: string[] = [];
    for (const entry of timeEntries) {
      const updated = await ctx.tx.execute(
        `UPDATE project_time_entries SET status = 'billed', invoice_id = ${ph(ctx.tx, 1)}, updated_at = ${ph(ctx.tx, 2)}, version = version + 1 ` +
          `WHERE id = ${ph(ctx.tx, 3)} AND company_id = ${ph(ctx.tx, 4)} AND book_id = ${ph(ctx.tx, 5)} AND status = 'approved' AND invoice_id IS NULL AND version = ${ph(ctx.tx, 6)}`,
        [invoiceId, now, entry.id, scope.companyId, scope.bookId, entry.version],
      );
      if (updated.affectedRows !== 1) throw new AccountingError("E_CONFLICT", "time entry changed concurrently while billing");
      billedTimeIds.push(entry.id);
    }
    const billedExpenseIds: string[] = [];
    for (const expense of expenses) {
      const updated = await ctx.tx.execute(
        `UPDATE project_expenses SET status = 'billed', invoice_id = ${ph(ctx.tx, 1)}, updated_at = ${ph(ctx.tx, 2)}, version = version + 1 ` +
          `WHERE id = ${ph(ctx.tx, 3)} AND company_id = ${ph(ctx.tx, 4)} AND book_id = ${ph(ctx.tx, 5)} AND status = 'approved' AND invoice_id IS NULL AND version = ${ph(ctx.tx, 6)}`,
        [invoiceId, now, expense.id, scope.companyId, scope.bookId, expense.version],
      );
      if (updated.affectedRows !== 1) throw new AccountingError("E_CONFLICT", "expense changed concurrently while billing");
      billedExpenseIds.push(expense.id);
    }
    return {
      invoice: invoiceRecord ? mapInvoiceLite(invoiceRecord) : null,
      invoiceId,
      timeEntriesBilled: billedTimeIds,
      expensesBilled: billedExpenseIds,
      timeEntryIds: billedTimeIds,
      expenseIds: billedExpenseIds,
    };
  }

  async projectProfitability(
    input: ProjectsScope & { readonly jobId?: string },
  ): Promise<ProjectProfitabilitySummary> {
    return computeProjectProfitability(this.driver, input);
  }

  async commissionStatement(
    input: ProjectsScope & {
      readonly fromDate?: string;
      readonly toDate?: string;
      readonly employeeId?: string;
      readonly commissionType?: string;
      readonly status?: string;
    },
  ): Promise<CommissionStatementSummary> {
    return computeCommissionStatement(this.driver, input);
  }

  async pullApprovedForPayroll(
    ctx: ProjectsExecutionContext,
    runIdInput: string,
    options: {
      readonly commissionIds?: readonly string[];
      readonly employeeId?: string;
      readonly employeeIds?: readonly string[];
    } = {},
  ): Promise<Record<string, unknown>> {
    assertContext(ctx);
    const scope = { companyId: ctx.companyId, bookId: ctx.bookId };
    if (!(await tableExists(ctx.tx, engineOf(ctx.tx), "payroll_runs", "payroll_runs"))) {
      throw new AccountingError("E_MODULE_DISABLED", "payroll module tables are not installed");
    }
    const runId = requiredText(runIdInput, "runId", 128);
    const runRows = await ctx.tx.query(
      `SELECT * FROM payroll_runs WHERE id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)} AND book_id = ${ph(ctx.tx, 3)} LIMIT 1`,
      [runId, scope.companyId, scope.bookId],
    );
    if (!runRows[0]) throw new AccountingError("E_PROJECT_NOT_FOUND", `payroll run "${runId}" not found`);
    const runRow = runRows[0] as Record<string, unknown>;
    const runStatus = rowString(runRow.accounting_status);
    if (runStatus !== "draft" && runStatus !== "calculated") {
      throw new AccountingError(
        "E_PROJECT_INVALID_STATE",
        `payroll run in accounting_status "${runStatus}" cannot receive pulled commissions`,
      );
    }
    const selected: SalesCommissionRecord[] = [];
    if (options.commissionIds && options.commissionIds.length > 0) {
      for (const idInput of options.commissionIds) {
        const id = requiredText(idInput, "commissionIds[]", 128);
        const rows = await ctx.tx.query(
          `SELECT * FROM sales_commissions WHERE id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)} AND book_id = ${ph(ctx.tx, 3)} LIMIT 1`,
          [id, scope.companyId, scope.bookId],
        );
        if (!rows[0]) throw new AccountingError("E_PROJECT_NOT_FOUND", `sales commission "${id}" not found`);
        const commission = mapCommission(rows[0] as Record<string, unknown>);
        if (commission.status === "paid" || commission.status === "recovery_pending") {
          throw new AccountingError("E_COMMISSION_ALREADY_PAID", `commission "${id}" was already paid or is recovery pending`);
        }
        if (commission.status !== "approved" || commission.payrollRunId !== null) {
          throw new AccountingError(
            commission.payrollRunId !== null ? "E_CONFLICT" : "E_PROJECT_INVALID_STATE",
            `commission "${id}" is not an unlinked approved commission`,
          );
        }
        selected.push(commission);
      }
    } else {
      const params: unknown[] = [scope.companyId, scope.bookId];
      let sql = `SELECT * FROM sales_commissions WHERE company_id = ${ph(ctx.tx, 1)} AND book_id = ${ph(ctx.tx, 2)} ` +
        `AND status = 'approved' AND payroll_run_id IS NULL`;
      if (options.employeeId) {
        params.push(requiredText(options.employeeId, "employeeId", 128));
        sql += ` AND employee_id = ${ph(ctx.tx, params.length)}`;
      }
      if (options.employeeIds && options.employeeIds.length > 0) {
        const marks = options.employeeIds.map((id) => {
          params.push(requiredText(id, "employeeIds[]", 128));
          return ph(ctx.tx, params.length);
        });
        sql += ` AND employee_id IN (${marks.join(", ")})`;
      }
      sql += ` ORDER BY id`;
      const rows = await ctx.tx.query(sql, params as never[]);
      for (const row of rows) selected.push(mapCommission(row as Record<string, unknown>));
    }
    if (selected.length === 0) {
      return {
        runId,
        payrollRunId: runId,
        pulledCount: 0,
        pulled: 0,
        commissionIds: [],
        commissions: [],
        lineIds: [],
        accountingStatus: runStatus,
      };
    }
    const now = ctx.now.toISOString();
    const byEmployee = new Map<string, Rat>();
    const updatedCommissions: SalesCommissionRecord[] = [];
    for (const commission of selected) {
      const update = await ctx.tx.execute(
        `UPDATE sales_commissions SET payroll_run_id = ${ph(ctx.tx, 1)}, updated_at = ${ph(ctx.tx, 2)}, version = version + 1 ` +
          `WHERE id = ${ph(ctx.tx, 3)} AND company_id = ${ph(ctx.tx, 4)} AND book_id = ${ph(ctx.tx, 5)} AND version = ${ph(ctx.tx, 6)} ` +
          `AND status = 'approved' AND payroll_run_id IS NULL`,
        [runId, now, commission.id, scope.companyId, scope.bookId, commission.version],
      );
      if (update.affectedRows !== 1) {
        throw new AccountingError(
          "E_CONFLICT",
          `commission "${commission.id}" changed concurrently while pulling into payroll`,
          { commissionId: commission.id },
        );
      }
      byEmployee.set(
        commission.employeeId,
        add(byEmployee.get(commission.employeeId) ?? ZERO, commission.amount, "employee commission total"),
      );
      updatedCommissions.push(await this.loadCommission(ctx.tx, scope, commission.id));
    }
    const lineIds: string[] = [];
    for (const [employeeId, amount] of byEmployee) {
      const empRows = await ctx.tx.query(
        `SELECT id, location_id FROM payroll_employees WHERE id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)} AND book_id = ${ph(ctx.tx, 3)} LIMIT 1`,
        [employeeId, scope.companyId, scope.bookId],
      );
      if (!empRows[0]) {
        throw new AccountingError("E_PROJECT_NOT_FOUND", `payroll employee "${employeeId}" not found in the active book`);
      }
      const lineRows = await ctx.tx.query(
        `SELECT * FROM payroll_run_lines WHERE run_id = ${ph(ctx.tx, 1)} AND employee_id = ${ph(ctx.tx, 2)} AND company_id = ${ph(ctx.tx, 3)} LIMIT 1`,
        [runId, employeeId, scope.companyId],
      );
      if (lineRows[0]) {
        const line = lineRows[0] as Record<string, unknown>;
        const nextCommission = add(rowRat(line, "commission"), amount, "run line commission");
        const updated = await ctx.tx.execute(
          `UPDATE payroll_run_lines SET commission_num = ${ph(ctx.tx, 1)}, commission_denom = ${ph(ctx.tx, 2)} ` +
            `WHERE id = ${ph(ctx.tx, 3)} AND run_id = ${ph(ctx.tx, 4)} AND company_id = ${ph(ctx.tx, 5)}`,
          [nextCommission.num, nextCommission.denom, rowString(line.id), runId, scope.companyId],
        );
        if (updated.affectedRows !== 1) throw new AccountingError("E_CONFLICT", "payroll run line changed concurrently");
        lineIds.push(rowString(line.id));
      } else {
        const lineId = newId();
        await insertRow(ctx.tx, "payroll_run_lines", {
          id: lineId,
          company_id: scope.companyId,
          run_id: runId,
          employee_id: employeeId,
          location_id: rowString(empRows[0].location_id),
          ...ratColumns("regular_hours", ZERO),
          ...ratColumns("ot_hours", ZERO),
          ...ratColumns("dt_hours", ZERO),
          ...ratColumns("cash_tips", ZERO),
          ...ratColumns("charged_tips", ZERO),
          ...ratColumns("bonus", ZERO),
          ...ratColumns("commission", amount),
          ...ratColumns("reimbursement", ZERO),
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
        lineIds.push(lineId);
      }
    }
    const countRows = await ctx.tx.query(
      `SELECT COUNT(*) AS n FROM payroll_run_lines WHERE run_id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)}`,
      [runId, scope.companyId],
    );
    if (runStatus === "calculated") {
      await ctx.tx.execute(
        `DELETE FROM payroll_run_tax_lines WHERE run_id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)}`,
        [runId, scope.companyId],
      );
    }
    const runUpdate = await ctx.tx.execute(
      `UPDATE payroll_runs SET accounting_status = 'draft', tax_params_snapshot_json = NULL, employee_count = ${ph(ctx.tx, 1)}, ` +
        `gross_num = 0, gross_denom = 1, tips_num = 0, tips_denom = 1, ee_tax_num = 0, ee_tax_denom = 1, er_tax_num = 0, er_tax_denom = 1, ` +
        `deductions_num = 0, deductions_denom = 1, er_benefits_num = 0, er_benefits_denom = 1, reimbursements_num = 0, reimbursements_denom = 1, ` +
        `net_num = 0, net_denom = 1, updated_at = ${ph(ctx.tx, 2)}, version = version + 1 ` +
        `WHERE id = ${ph(ctx.tx, 3)} AND company_id = ${ph(ctx.tx, 4)} AND book_id = ${ph(ctx.tx, 5)} AND version = ${ph(ctx.tx, 6)} ` +
        `AND accounting_status IN ('draft', 'calculated')`,
      [Number(countRows[0]?.n ?? 0), now, runId, scope.companyId, scope.bookId, rowNumber(runRow.version)],
    );
    if (runUpdate.affectedRows !== 1) throw new AccountingError("E_CONFLICT", "payroll run changed concurrently while pulling commissions");
    return {
      runId,
      payrollRunId: runId,
      pulledCount: updatedCommissions.length,
      pulled: updatedCommissions.length,
      commissionIds: updatedCommissions.map((commission) => commission.id),
      commissions: updatedCommissions,
      lineIds,
      accountingStatus: "draft",
      runVersion: rowNumber(runRow.version) + 1,
    };
  }

  async markPaidByPayrollRun(
    ctx: ProjectsExecutionContext,
    runIdInput: string,
    options: { readonly commissionIds?: readonly string[] } = {},
  ): Promise<Record<string, unknown>> {
    assertContext(ctx);
    const scope = { companyId: ctx.companyId, bookId: ctx.bookId };
    if (!(await tableExists(ctx.tx, engineOf(ctx.tx), "payroll_runs", "payroll_runs"))) {
      throw new AccountingError("E_MODULE_DISABLED", "payroll module tables are not installed");
    }
    const runId = requiredText(runIdInput, "runId", 128);
    const runRows = await ctx.tx.query(
      `SELECT id FROM payroll_runs WHERE id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)} AND book_id = ${ph(ctx.tx, 3)} LIMIT 1`,
      [runId, scope.companyId, scope.bookId],
    );
    if (!runRows[0]) throw new AccountingError("E_PROJECT_NOT_FOUND", `payroll run "${runId}" not found`);
    const selected: SalesCommissionRecord[] = [];
    if (options.commissionIds && options.commissionIds.length > 0) {
      for (const idInput of options.commissionIds) {
        const id = requiredText(idInput, "commissionIds[]", 128);
        const rows = await ctx.tx.query(
          `SELECT * FROM sales_commissions WHERE id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)} AND book_id = ${ph(ctx.tx, 3)} LIMIT 1`,
          [id, scope.companyId, scope.bookId],
        );
        if (!rows[0]) throw new AccountingError("E_PROJECT_NOT_FOUND", `sales commission "${id}" not found`);
        selected.push(mapCommission(rows[0] as Record<string, unknown>));
      }
    } else {
      const rows = await ctx.tx.query(
        `SELECT * FROM sales_commissions WHERE company_id = ${ph(ctx.tx, 1)} AND book_id = ${ph(ctx.tx, 2)} ` +
          `AND payroll_run_id = ${ph(ctx.tx, 3)} AND status IN ('approved', 'accrued') ORDER BY id`,
        [scope.companyId, scope.bookId, runId],
      );
      for (const row of rows) selected.push(mapCommission(row as Record<string, unknown>));
    }
    if (selected.length === 0) {
      return { runId, paidCount: 0, updated: 0, commissionIds: [], commissions: [] };
    }
    const now = ctx.now.toISOString();
    const paid: SalesCommissionRecord[] = [];
    for (const commission of selected) {
      if (commission.status === "paid" || commission.status === "recovery_pending") {
        throw new AccountingError(
          "E_COMMISSION_ALREADY_PAID",
          `commission "${commission.id}" was already paid or is recovery pending`,
        );
      }
      if (commission.status !== "approved" && commission.status !== "accrued") {
        throw new AccountingError("E_PROJECT_INVALID_STATE", `commission "${commission.id}" in status "${commission.status}" cannot be paid`);
      }
      if (commission.payrollRunId !== null && commission.payrollRunId !== runId) {
        throw new AccountingError("E_CONFLICT", `commission "${commission.id}" is linked to another payroll run`);
      }
      const result = await ctx.tx.execute(
        `UPDATE sales_commissions SET status = 'paid', payroll_run_id = ${ph(ctx.tx, 1)}, updated_at = ${ph(ctx.tx, 2)}, version = version + 1 ` +
          `WHERE id = ${ph(ctx.tx, 3)} AND company_id = ${ph(ctx.tx, 4)} AND book_id = ${ph(ctx.tx, 5)} AND version = ${ph(ctx.tx, 6)} ` +
          `AND status IN ('approved', 'accrued') AND (payroll_run_id = ${ph(ctx.tx, 7)} OR payroll_run_id IS NULL)`,
        [runId, now, commission.id, scope.companyId, scope.bookId, commission.version, runId],
      );
      if (result.affectedRows !== 1) {
        const current = await this.loadCommission(ctx.tx, scope, commission.id);
        if (current.status === "paid" || current.status === "recovery_pending") {
          throw new AccountingError("E_COMMISSION_ALREADY_PAID", `commission "${commission.id}" was already paid`);
        }
        throw new AccountingError("E_CONFLICT", `commission "${commission.id}" changed concurrently while paying`);
      }
      paid.push(await this.loadCommission(ctx.tx, scope, commission.id));
    }
    return {
      runId,
      paidCount: paid.length,
      updated: paid.length,
      commissionIds: paid.map((commission) => commission.id),
      commissions: paid,
    };
  }
}

export interface CommissionStatementRow {
  readonly employeeId: string;
  readonly employeeName: string;
  readonly empNo: string | null;
  readonly commissionType: "equipment" | "service" | "retail" | "manual";
  readonly count: number;
  readonly basis: Rat;
  readonly amount: Rat;
}

export interface CommissionStatementSummary {
  readonly rows: readonly CommissionStatementRow[];
  readonly totals: {
    readonly count: number;
    readonly basis: Rat;
    readonly amount: Rat;
  };
}

export async function computeProjectProfitability(
  driver: StoreDriver,
  input: ProjectsScope & { readonly jobId?: string },
): Promise<ProjectProfitabilitySummary> {
  const scope = readScope(input);
  await requireBook(driver, scope);
  const jobFilter = input.jobId ? requiredText(input.jobId, "jobId", 128) : null;
  const jobMap = new Map<string, { id: string; code: string; name: string; customerId: string | null }>();
  if (await tableExists(driver, engineOf(driver), "jobs", "jobs")) {
    const params: unknown[] = [scope.companyId, scope.bookId];
    let sql = `SELECT id, code, name, customer_id FROM jobs WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)}`;
    if (jobFilter) {
      params.push(jobFilter);
      sql += ` AND id = ${ph(driver, params.length)}`;
    }
    for (const row of await driver.query(sql, params as never[])) {
      jobMap.set(rowString(row.id), {
        id: rowString(row.id),
        code: rowString(row.code),
        name: rowString(row.name),
        customerId: rowNullable(row.customer_id),
      });
    }
  }
  const bidByJob = new Map<string, Rat>();
  const proposalMeta = new Map<string, { id: string; number: string }>();
  if (await tableExists(driver, engineOf(driver), "project_proposals", "project_proposals")) {
    const params: unknown[] = [scope.companyId, scope.bookId];
    let sql = `SELECT id, proposal_number, job_id, total_num, total_denom FROM project_proposals ` +
      `WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND job_id IS NOT NULL AND status IN ('won', 'billed')`;
    if (jobFilter) {
      params.push(jobFilter);
      sql += ` AND job_id = ${ph(driver, params.length)}`;
    }
    for (const row of await driver.query(sql, params as never[])) {
      const jobId = rowString(row.job_id);
      bidByJob.set(jobId, add(bidByJob.get(jobId) ?? ZERO, rowRat(row, "total"), "bid amount"));
      if (!proposalMeta.has(jobId)) {
        proposalMeta.set(jobId, { id: rowString(row.id), number: rowString(row.proposal_number) });
      }
    }
  }
  const billedByJob = new Map<string, Rat>();
  if (
    (await tableExists(driver, engineOf(driver), "invoices", "invoices")) &&
    (await tableExists(driver, engineOf(driver), "invoice_entries", "invoice_entries"))
  ) {
    const params: unknown[] = [scope.companyId, scope.bookId];
    let sql = `SELECT e.job_id, e.amount_num, e.amount_denom FROM invoice_entries e ` +
      `JOIN invoices i ON i.id = e.invoice_id AND i.company_id = e.company_id ` +
      `WHERE i.company_id = ${ph(driver, 1)} AND i.book_id = ${ph(driver, 2)} AND i.status <> 'voided' AND e.job_id IS NOT NULL`;
    if (jobFilter) {
      params.push(jobFilter);
      sql += ` AND e.job_id = ${ph(driver, params.length)}`;
    }
    for (const row of await driver.query(sql, params as never[])) {
      const jobId = rowString(row.job_id);
      billedByJob.set(jobId, add(billedByJob.get(jobId) ?? ZERO, rowRat(row, "amount"), "billed amount"));
    }
  }
  const laborByJob = new Map<string, Rat>();
  {
    const params: unknown[] = [scope.companyId, scope.bookId];
    let sql = `SELECT job_id, hours_num, hours_denom, cost_rate_num, cost_rate_denom FROM project_time_entries ` +
      `WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND status IN ('approved', 'billed')`;
    if (jobFilter) {
      params.push(jobFilter);
      sql += ` AND job_id = ${ph(driver, params.length)}`;
    }
    for (const row of await driver.query(sql, params as never[])) {
      const jobId = rowString(row.job_id);
      const cost = mul(rowRat(row, "hours"), rowRat(row, "cost_rate"), "labor cost");
      laborByJob.set(jobId, add(laborByJob.get(jobId) ?? ZERO, cost, "labor cost total"));
    }
  }
  const expenseByJob = new Map<string, Rat>();
  {
    const params: unknown[] = [scope.companyId, scope.bookId];
    let sql = `SELECT job_id, cost_num, cost_denom FROM project_expenses ` +
      `WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND status IN ('approved', 'billed')`;
    if (jobFilter) {
      params.push(jobFilter);
      sql += ` AND job_id = ${ph(driver, params.length)}`;
    }
    for (const row of await driver.query(sql, params as never[])) {
      const jobId = rowString(row.job_id);
      expenseByJob.set(jobId, add(expenseByJob.get(jobId) ?? ZERO, rowRat(row, "cost"), "expense cost total"));
    }
  }
  const commissionByJob = new Map<string, Rat>();
  if (await tableExists(driver, engineOf(driver), "sales_commissions", "sales_commissions")) {
    const params: unknown[] = [scope.companyId, scope.bookId];
    let sql = `SELECT job_id, amount_num, amount_denom FROM sales_commissions ` +
      `WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND job_id IS NOT NULL AND status <> 'voided'`;
    if (jobFilter) {
      params.push(jobFilter);
      sql += ` AND job_id = ${ph(driver, params.length)}`;
    }
    for (const row of await driver.query(sql, params as never[])) {
      const jobId = rowString(row.job_id);
      commissionByJob.set(jobId, add(commissionByJob.get(jobId) ?? ZERO, rowRat(row, "amount"), "commission total"));
    }
  }
  const jobIds = new Set<string>();
  for (const map of [bidByJob, billedByJob, laborByJob, expenseByJob, commissionByJob]) {
    for (const key of map.keys()) jobIds.add(key);
  }
  if (jobFilter) jobIds.add(jobFilter);
  const rows: ProfitabilityRow[] = [];
  let totals = {
    bidAmount: ZERO,
    billedAmount: ZERO,
    laborCost: ZERO,
    expenseCost: ZERO,
    commissionCost: ZERO,
    totalCost: ZERO,
    grossMargin: ZERO,
  };
  for (const jobId of [...jobIds].sort()) {
    const meta = jobMap.get(jobId) ?? { id: jobId, code: jobId, name: jobId, customerId: null };
    const bidAmount = bidByJob.get(jobId) ?? ZERO;
    const billedAmount = billedByJob.get(jobId) ?? ZERO;
    const laborCost = laborByJob.get(jobId) ?? ZERO;
    const expenseCost = expenseByJob.get(jobId) ?? ZERO;
    const commissionCost = commissionByJob.get(jobId) ?? ZERO;
    const totalCost = add(add(laborCost, expenseCost, "job cost"), commissionCost, "job total cost");
    const grossMargin = sub(billedAmount, totalCost, "job gross margin");
    const proposal = proposalMeta.get(jobId) ?? null;
    rows.push({
      jobId,
      jobCode: meta.code,
      jobName: meta.name,
      customerId: meta.customerId,
      proposalId: proposal?.id ?? null,
      proposalNumber: proposal?.number ?? null,
      bidAmount,
      billedAmount,
      laborCost,
      expenseCost,
      commissionCost,
      totalCost,
      grossMargin,
    });
    totals = {
      bidAmount: add(totals.bidAmount, bidAmount, "total bid"),
      billedAmount: add(totals.billedAmount, billedAmount, "total billed"),
      laborCost: add(totals.laborCost, laborCost, "total labor"),
      expenseCost: add(totals.expenseCost, expenseCost, "total expense"),
      commissionCost: add(totals.commissionCost, commissionCost, "total commission"),
      totalCost: add(totals.totalCost, totalCost, "total cost"),
      grossMargin: add(totals.grossMargin, grossMargin, "total margin"),
    };
  }
  rows.sort((left, right) => `${left.jobCode}:${left.jobId}`.localeCompare(`${right.jobCode}:${right.jobId}`));
  return { rows, totals };
}

export async function computeCommissionStatement(
  driver: StoreDriver,
  input: ProjectsScope & {
    readonly fromDate?: string;
    readonly toDate?: string;
    readonly employeeId?: string;
    readonly commissionType?: string;
    readonly status?: string;
  },
): Promise<CommissionStatementSummary> {
  const scope = readScope(input);
  await requireBook(driver, scope);
  const nameMap = new Map<string, { name: string; empNo: string | null }>();
  if (await tableExists(driver, engineOf(driver), "payroll_employees", "payroll_employees")) {
    const rows = await driver.query(
      `SELECT id, full_name, emp_no FROM payroll_employees WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)}`,
      [scope.companyId, scope.bookId],
    );
    for (const row of rows) {
      nameMap.set(rowString(row.id), { name: rowString(row.full_name), empNo: rowNullable(row.emp_no) });
    }
  } else if (await tableExists(driver, engineOf(driver), "users", "users")) {
    const rows = await driver.query(`SELECT id, COALESCE(display_name, email) AS name, email FROM users`);
    for (const row of rows) {
      nameMap.set(rowString(row.id), { name: rowString(row.name), empNo: null });
    }
  }
  const params: unknown[] = [scope.companyId, scope.bookId];
  let sql = `SELECT * FROM sales_commissions WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)}`;
  if (input.status) {
    params.push(input.status);
    sql += ` AND status = ${ph(driver, params.length)}`;
  } else {
    sql += ` AND status <> 'voided'`;
  }
  if (input.employeeId) {
    params.push(requiredText(input.employeeId, "employeeId", 128));
    sql += ` AND employee_id = ${ph(driver, params.length)}`;
  }
  if (input.commissionType) {
    params.push(parseCommissionType(input.commissionType));
    sql += ` AND commission_type = ${ph(driver, params.length)}`;
  }
  if (input.fromDate) {
    params.push(assertIsoDate(input.fromDate, "fromDate"));
    sql += ` AND commission_date >= ${ph(driver, params.length)}`;
  }
  if (input.toDate) {
    params.push(assertIsoDate(input.toDate, "toDate"));
    sql += ` AND commission_date <= ${ph(driver, params.length)}`;
  }
  sql += ` ORDER BY employee_id, commission_type, id`;
  const rows = await driver.query(sql, params as never[]);
  const grouped = new Map<
    string,
    { employeeId: string; commissionType: SalesCommissionRecord["commissionType"]; count: number; basis: Rat; amount: Rat }
  >();
  for (const raw of rows) {
    const row = mapCommission(raw as Record<string, unknown>);
    const key = `${row.employeeId}|${row.commissionType}`;
    const current = grouped.get(key) ?? {
      employeeId: row.employeeId,
      commissionType: row.commissionType,
      count: 0,
      basis: ZERO,
      amount: ZERO,
    };
    current.count += 1;
    current.basis = add(current.basis, row.basis, "statement basis");
    current.amount = add(current.amount, row.amount, "statement amount");
    grouped.set(key, current);
  }
  const outRows: CommissionStatementRow[] = [...grouped.values()]
    .sort((a, b) => `${a.employeeId}:${a.commissionType}`.localeCompare(`${b.employeeId}:${b.commissionType}`))
    .map((group) => ({
      employeeId: group.employeeId,
      employeeName: nameMap.get(group.employeeId)?.name ?? group.employeeId,
      empNo: nameMap.get(group.employeeId)?.empNo ?? null,
      commissionType: group.commissionType,
      count: group.count,
      basis: group.basis,
      amount: group.amount,
    }));
  let basis = ZERO;
  let amount = ZERO;
  let count = 0;
  for (const row of outRows) {
    basis = add(basis, row.basis, "statement basis total");
    amount = add(amount, row.amount, "statement amount total");
    count += row.count;
  }
  return { rows: outRows, totals: { count, basis, amount } };
}

export async function getProjectsPortfolioSummary(input: {
  readonly driver: StoreDriver;
  readonly companyId: string;
  readonly bookId: string;
  readonly effective?: unknown;
}): Promise<Record<string, unknown> | null> {
  const { driver, companyId, bookId } = input;
  if (!driver || !companyId || !bookId) return null;
  const engine = engineOf(driver);
  if (!(await tableExists(driver, engine, "project_proposals", "project_proposals"))) return null;
  const proposalRows = await driver.query(
    `SELECT status, subtotal_num, subtotal_denom, total_num, total_denom FROM project_proposals WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)}`,
    [companyId, bookId],
  );
  const counts = { draft: 0, sent: 0, won: 0, billed: 0, lost: 0 };
  let pipelineValue = ZERO;
  let wonValue = ZERO;
  for (const row of proposalRows) {
    const status = rowString(row.status) as keyof typeof counts;
    if (status in counts) counts[status] += 1;
    if (status === "sent") pipelineValue = add(pipelineValue, rowRat(row, "total"), "pipeline value");
    if (status === "won" || status === "billed") wonValue = add(wonValue, rowRat(row, "total"), "won value");
  }
  const timeRows = await driver.query(
    `SELECT status, hours_num, hours_denom FROM project_time_entries WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)}`,
    [companyId, bookId],
  );
  let approvedHours = ZERO;
  let draftTimeCount = 0;
  let approvedTimeCount = 0;
  let billedTimeCount = 0;
  for (const row of timeRows) {
    const status = rowString(row.status);
    if (status === "draft") draftTimeCount += 1;
    else if (status === "approved") {
      approvedTimeCount += 1;
      approvedHours = add(approvedHours, rowRat(row, "hours"), "approved hours");
    } else if (status === "billed") {
      billedTimeCount += 1;
      approvedHours = add(approvedHours, rowRat(row, "hours"), "approved hours");
    }
  }
  const expenseRows = await driver.query(
    `SELECT status, cost_num, cost_denom FROM project_expenses WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)}`,
    [companyId, bookId],
  );
  let expenseCost = ZERO;
  let approvedExpenseCount = 0;
  let billedExpenseCount = 0;
  for (const row of expenseRows) {
    const status = rowString(row.status);
    if (status === "approved") approvedExpenseCount += 1;
    if (status === "billed") billedExpenseCount += 1;
    if (status !== "draft") expenseCost = add(expenseCost, rowRat(row, "cost"), "project expense cost");
  }
  const commissionRows = await driver.query(
    `SELECT status, amount_num, amount_denom FROM sales_commissions WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)}`,
    [companyId, bookId],
  );
  let accruedCommissionCount = 0;
  let approvedCommissionCount = 0;
  let paidCommissionCount = 0;
  let accruedCommissionTotal = ZERO;
  let approvedCommissionTotal = ZERO;
  let paidCommissionTotal = ZERO;
  for (const row of commissionRows) {
    const status = rowString(row.status);
    const amount = rowRat(row, "amount");
    if (status === "accrued") {
      accruedCommissionCount += 1;
      accruedCommissionTotal = add(accruedCommissionTotal, amount, "accrued commission total");
    } else if (status === "approved") {
      approvedCommissionCount += 1;
      approvedCommissionTotal = add(approvedCommissionTotal, amount, "approved commission total");
    } else if (status === "paid") {
      paidCommissionCount += 1;
      paidCommissionTotal = add(paidCommissionTotal, amount, "paid commission total");
    }
  }
  return {
    module: "projects",
    companyId,
    bookId,
    proposalCount: proposalRows.length,
    draftProposalCount: counts.draft,
    sentProposalCount: counts.sent,
    wonProposalCount: counts.won,
    billedProposalCount: counts.billed,
    lostProposalCount: counts.lost,
    pipelineValue: wireRat(pipelineValue),
    wonValue: wireRat(wonValue),
    timeEntryCount: timeRows.length,
    draftTimeEntryCount: draftTimeCount,
    approvedTimeEntryCount: approvedTimeCount,
    billedTimeEntryCount: billedTimeCount,
    approvedHours: wireRat(approvedHours),
    expenseCount: expenseRows.length,
    approvedExpenseCount,
    billedExpenseCount,
    projectExpenseCost: wireRat(expenseCost),
    commissionCount: commissionRows.length,
    accruedCommissionCount,
    approvedCommissionCount,
    paidCommissionCount,
    accruedCommissionTotal: wireRat(accruedCommissionTotal),
    approvedCommissionTotal: wireRat(approvedCommissionTotal),
    paidCommissionTotal: wireRat(paidCommissionTotal),
  };
}

export const getPortfolioSummary = getProjectsPortfolioSummary;
export const projectProfitability = computeProjectProfitability;
export const commissionStatement = computeCommissionStatement;

export function createProjectsStore(options: ProjectsStoreOptions): ProjectsStore {
  return new ProjectsStore(options);
}
