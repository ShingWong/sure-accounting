// SPDX-License-Identifier: MIT
// Tenant/company/book-scoped report queries. Every SQL statement filters by
// both company_id and book_id, aggregates with exact BigInt rationals and
// refuses mixed-currency aggregation without an explicit currency filter.

import type { StoreDriver } from "@shing.wong/sure-store";
import { ReportError } from "./errors.js";
import { currencyDecimals } from "./format.js";
import {
  add,
  isZero,
  neg,
  rat,
  ratToWire,
  sub,
  ZERO,
  type Rat,
} from "./rational.js";
import type {
  BalanceSheetLine,
  BalanceSheetPayload,
  CashFlowLine,
  CashFlowPayload,
  GlDetailAccount,
  GlDetailEntry,
  GlDetailPayload,
  IncomeStatementAccount,
  IncomeStatementPayload,
  JournalRegisterEntry,
  JournalRegisterPayload,
  ReportCurrencyInfo,
  ReportOptions,
  ReportPayload,
  ReportScope,
  ReportScopeInfo,
  ReportType,
  TrialBalanceAccount,
  TrialBalancePayload,
  WormCertificateEntry,
  WormCertificatePayload,
} from "./types.js";
import { REPORT_TYPES } from "./types.js";

const GENESIS_HASH = "0".repeat(64);
const ALL_TX_STATUSES = ["draft", "pending_approval", "posting_pending_worm", "posted", "reversed", "voided"];
const HASH_RE = /^[0-9a-f]{64}$/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

interface SqlHelper {
  mark(value: string | number): string;
  query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string): Promise<T[]>;
  readonly params: Array<string | number>;
}

function sqlHelper(driver: StoreDriver): SqlHelper {
  const params: Array<string | number> = [];
  return {
    params,
    mark(value: string | number): string {
      params.push(value);
      return driver.engineName === "postgres" ? `$${params.length}` : "?";
    },
    async query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string): Promise<T[]> {
      return driver.query<T>(sql, params as never);
    },
  };
}

function toBigInt(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new ReportError("E_REPORT_NUMERIC", "unsafe integer in ledger row");
    return BigInt(value);
  }
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) return BigInt(value.trim());
  throw new ReportError("E_REPORT_NUMERIC", `unexpected integer value "${String(value)}"`);
}

function toNumber(value: unknown, fallback = 0): number {
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return fallback;
}

function strOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function boolOf(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "bigint") return value !== 0n;
  if (typeof value === "number") return value !== 0;
  return value === "1" || (typeof value === "string" && value.toLowerCase() === "true");
}

export function assertIsoDate(value: string, label = "date"): string {
  const match = ISO_DATE_RE.exec(value);
  if (!match) throw new ReportError("E_CLI_ARGS", `${label} must be a real calendar date in YYYY-MM-DD form`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(0);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCFullYear(year, month - 1, day);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new ReportError("E_CLI_ARGS", `${label} "${value}" is not a valid Gregorian date`);
  }
  return value;
}

function shiftYears(date: string, years: number): string {
  assertIsoDate(date);
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  const targetYear = year + years;
  const maxDay = new Date(Date.UTC(targetYear, month, 0)).getUTCDate();
  const clamped = Math.min(day, maxDay);
  return `${String(targetYear).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(clamped).padStart(2, "0")}`;
}

function previousDay(date: string): string {
  assertIsoDate(date);
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  const value = new Date(Date.UTC(year, month - 1, day));
  value.setUTCDate(value.getUTCDate() - 1);
  return value.toISOString().slice(0, 10);
}

function fiscalYearStart(toDate: string, startMonth: number): string {
  assertIsoDate(toDate);
  const [year, month] = toDate.split("-").map(Number) as [number, number];
  const normalizedMonth = Number.isInteger(startMonth) && startMonth >= 1 && startMonth <= 12 ? startMonth : 1;
  const startYear = month >= normalizedMonth ? year : year - 1;
  return `${String(startYear).padStart(4, "0")}-${String(normalizedMonth).padStart(2, "0")}-01`;
}

function minDate(left: string, right: string): string {
  return left <= right ? left : right;
}

function maxDate(left: string, right: string): string {
  return left >= right ? left : right;
}

function validateStatuses(raw: readonly string[] | undefined, fallback: readonly string[]): string[] {
  if (raw === undefined) return [...fallback];
  if (!Array.isArray(raw)) throw new ReportError("E_CLI_ARGS", "statuses must be an array");
  const unique: string[] = [];
  for (const status of raw) {
    if (typeof status !== "string" || !ALL_TX_STATUSES.includes(status)) {
      throw new ReportError("E_CLI_ARGS", `unknown transaction status "${String(status)}"`);
    }
    if (!unique.includes(status)) unique.push(status);
  }
  return unique;
}

function validateGeneratedAt(value: string | undefined, fallback: string): string {
  if (value === undefined || value.trim() === "") return fallback;
  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return assertIsoDate(trimmed, "generatedAt");
  if (Number.isNaN(Date.parse(trimmed))) {
    throw new ReportError("E_CLI_ARGS", "generatedAt must be an ISO date or timestamp");
  }
  return trimmed;
}

interface BookInfo {
  id: string;
  companyId: string;
  name: string;
}

interface AccountRow {
  id: string;
  code: string | null;
  name: string;
  accountType: string;
  normalBalance: string;
  commodityId: string;
  placeholder: boolean;
  archived: boolean;
}

interface CommodityRow {
  id: string;
  mnemonic: string;
  namespace: string;
  fraction: bigint;
}

interface SplitRow {
  splitId: string;
  accountId: string;
  memo: string | null;
  reconcileState: string;
  value: Rat;
  quantity: Rat;
  lineOrder: number;
}

interface TransactionRow {
  txId: string;
  postDate: string;
  enterDate: string;
  description: string | null;
  num: string | null;
  status: string;
  currencyId: string;
  reversesTxId: string | null;
  createdBy: string | null;
  approvedBy: string | null;
  postedBy: string | null;
  postedAt: string | null;
  periodId: string | null;
  createdAt: string;
  version: number;
  splits: SplitRow[];
}

interface PeriodRow {
  id: string;
  name: string;
  startDate: string;
  endDate: string;
  status: string;
  closingTxId: string | null;
}

async function resolveBook(driver: StoreDriver, scope: ReportScope): Promise<BookInfo> {
  if (!scope || typeof scope.companyId !== "string" || scope.companyId.trim() === "") {
    throw new ReportError("E_CLI_ARGS", "report scope requires companyId");
  }
  const companyId = scope.companyId;
  const sql = sqlHelper(driver);
  let query: string;
  if (scope.bookId !== undefined && scope.bookId !== null && scope.bookId !== "") {
    query = `SELECT id, company_id, name FROM books WHERE company_id = ${sql.mark(companyId)} AND id = ${sql.mark(scope.bookId)} ORDER BY created_at, id LIMIT 1`;
  } else {
    query = `SELECT id, company_id, name FROM books WHERE company_id = ${sql.mark(companyId)} ORDER BY created_at, id LIMIT 1`;
  }
  const rows = await sql.query<{ id: string; company_id: string; name: string }>(query);
  const row = rows[0];
  if (!row) {
    throw new ReportError(
      "E_COMPANY_NOT_FOUND",
      `book${scope.bookId ? ` "${scope.bookId}"` : ""} does not exist in company "${companyId}"`,
    );
  }
  return { id: String(row.id), companyId: String(row.company_id), name: String(row.name) };
}

function scopeInfo(book: BookInfo): ReportScopeInfo {
  return { companyId: book.companyId, bookId: book.id, bookName: book.name };
}

async function loadAccounts(driver: StoreDriver, book: BookInfo): Promise<AccountRow[]> {
  const sql = sqlHelper(driver);
  const rows = await sql.query(
    `SELECT id, code, name, account_type, normal_balance, commodity_id, placeholder, archived FROM accounts WHERE company_id = ${sql.mark(book.companyId)} AND book_id = ${sql.mark(book.id)} ORDER BY COALESCE(code, ''), name, id`,
  );
  return rows.map((row) => ({
    id: String(row.id),
    code: strOrNull(row.code),
    name: String(row.name),
    accountType: String(row.account_type),
    normalBalance: String(row.normal_balance),
    commodityId: String(row.commodity_id),
    placeholder: boolOf(row.placeholder),
    archived: boolOf(row.archived),
  }));
}

async function loadCommodities(driver: StoreDriver, companyId: string): Promise<CommodityRow[]> {
  const sql = sqlHelper(driver);
  const rows = await sql.query(
    `SELECT id, mnemonic, namespace, fraction FROM commodities WHERE company_id = ${sql.mark(companyId)} ORDER BY mnemonic, id`,
  );
  return rows.map((row) => ({
    id: String(row.id),
    mnemonic: String(row.mnemonic),
    namespace: String(row.namespace ?? "CURRENCY"),
    fraction: toBigInt(row.fraction ?? 100),
  }));
}

function currencyInfo(commodity: CommodityRow | { id: string | null; mnemonic: string; fraction: bigint }): ReportCurrencyInfo {
  return {
    id: commodity.id,
    mnemonic: commodity.mnemonic,
    fraction: commodity.fraction.toString(),
    decimals: currencyDecimals(commodity.fraction),
  };
}

async function queryTxCurrencies(
  driver: StoreDriver,
  book: BookInfo,
  statuses: readonly string[],
  range: { fromDate?: string | null; toDate?: string | null } = {},
): Promise<Array<{ id: string; mnemonic: string; fraction: bigint }>> {
  if (statuses.length === 0) return [];
  const sql = sqlHelper(driver);
  let query = `SELECT DISTINCT currency_id FROM transactions WHERE company_id = ${sql.mark(book.companyId)} AND book_id = ${sql.mark(book.id)} AND status IN (${statuses.map((status) => sql.mark(status)).join(", ")})`;
  if (range.fromDate) query += ` AND post_date >= ${sql.mark(range.fromDate)}`;
  if (range.toDate) query += ` AND post_date <= ${sql.mark(range.toDate)}`;
  query += " ORDER BY currency_id";
  const rows = await sql.query<{ currency_id: string }>(query);
  const commodities = await loadCommodities(driver, book.companyId);
  const byId = new Map(commodities.map((item) => [item.id, item]));
  return rows.map((row) => {
    const id = String(row.currency_id);
    const found = byId.get(id);
    return found
      ? { id, mnemonic: found.mnemonic, fraction: found.fraction }
      : { id, mnemonic: id, fraction: 100n };
  });
}

async function resolveCurrency(
  driver: StoreDriver,
  book: BookInfo,
  requested: string | undefined,
  transactionCurrencies: readonly { id: string; mnemonic: string; fraction: bigint }[],
): Promise<ReportCurrencyInfo> {
  const commodities = await loadCommodities(driver, book.companyId);
  if (requested !== undefined && requested.trim() !== "") {
    const needle = requested.trim();
    const found = commodities.find(
      (commodity) => commodity.id === needle || commodity.mnemonic.toUpperCase() === needle.toUpperCase(),
    );
    if (!found) {
      throw new ReportError(
        "E_COMPANY_NOT_FOUND",
        `commodity "${needle}" does not exist in company "${book.companyId}"`,
      );
    }
    return currencyInfo(found);
  }
  if (transactionCurrencies.length > 1) {
    const mnemonics = transactionCurrencies.map((item) => item.mnemonic).sort();
    throw new ReportError(
      "E_CLI_ARGS",
      `report spans multiple transaction currencies (${mnemonics.join(", ")}); pass currency to filter explicitly (never aggregate across currencies)`,
      { currencies: mnemonics },
    );
  }
  if (transactionCurrencies.length === 1) {
    const only = transactionCurrencies[0]!;
    return currencyInfo({ id: only.id, mnemonic: only.mnemonic, fraction: only.fraction });
  }
  // No transactions: honour the company base currency when present, then the
  // first declared currency commodity deterministically.
  let baseCode: string | undefined;
  try {
    const sql = sqlHelper(driver);
    const rows = await sql.query<{ base_currency_code: string }>(
      `SELECT base_currency_code FROM companies WHERE id = ${sql.mark(book.companyId)} LIMIT 1`,
    );
    if (rows[0]?.base_currency_code) baseCode = String(rows[0].base_currency_code).toUpperCase();
  } catch {
    // multi-company module may be absent
  }
  if (baseCode) {
    const found = commodities.find((commodity) => commodity.mnemonic.toUpperCase() === baseCode);
    if (found) return currencyInfo(found);
  }
  const currency = commodities
    .filter((commodity) => commodity.namespace === "CURRENCY")
    .sort((left, right) => left.mnemonic.localeCompare(right.mnemonic) || left.id.localeCompare(right.id))[0];
  if (!currency) {
    throw new ReportError("E_COMPANY_NOT_FOUND", `no currency commodity exists for company "${book.companyId}"`);
  }
  return currencyInfo(currency);
}

async function loadPeriods(driver: StoreDriver, book: BookInfo): Promise<PeriodRow[]> {
  const sql = sqlHelper(driver);
  const rows = await sql.query(
    `SELECT id, name, start_date, end_date, status, closing_tx_id FROM accounting_periods WHERE company_id = ${sql.mark(book.companyId)} AND book_id = ${sql.mark(book.id)} ORDER BY start_date, id`,
  );
  return rows.map((row) => ({
    id: String(row.id),
    name: String(row.name),
    startDate: String(row.start_date),
    endDate: String(row.end_date),
    status: String(row.status),
    closingTxId: strOrNull(row.closing_tx_id),
  }));
}

async function loadClosingTxIds(driver: StoreDriver, book: BookInfo): Promise<Set<string>> {
  const periods = await loadPeriods(driver, book);
  const ids = new Set<string>();
  for (const period of periods) {
    if (period.closingTxId) ids.add(period.closingTxId);
  }
  return ids;
}

async function loadAdjustmentTxIds(driver: StoreDriver, book: BookInfo): Promise<Set<string>> {
  const sql = sqlHelper(driver);
  const rows = await sql.query(
    `SELECT obj_id, string_val, int_val FROM metadata_slots WHERE company_id = ${sql.mark(book.companyId)} AND obj_type = 'transaction' AND slot_key IN ('report.adjustment', 'reporting.adjustment', 'adjustment')`,
  );
  const ids = new Set<string>();
  for (const row of rows) {
    const text = row.string_val === null || row.string_val === undefined ? "" : String(row.string_val).toLowerCase();
    const numeric = row.int_val === null || row.int_val === undefined ? 0n : toBigInt(row.int_val);
    if (["1", "true", "yes", "on"].includes(text) || numeric !== 0n) ids.add(String(row.obj_id));
  }
  return ids;
}

async function maxPostDate(
  driver: StoreDriver,
  book: BookInfo,
  statuses: readonly string[],
  toDate?: string | null,
): Promise<string | null> {
  if (statuses.length === 0) return null;
  const sql = sqlHelper(driver);
  let query = `SELECT MAX(post_date) AS max_date FROM transactions WHERE company_id = ${sql.mark(book.companyId)} AND book_id = ${sql.mark(book.id)} AND status IN (${statuses.map((status) => sql.mark(status)).join(", ")})`;
  if (toDate) query += ` AND post_date <= ${sql.mark(toDate)}`;
  const rows = await sql.query<{ max_date: string | null }>(query);
  const value = rows[0]?.max_date;
  return value === null || value === undefined || value === "" ? null : String(value);
}

async function fiscalYearStartMonth(driver: StoreDriver, companyId: string): Promise<number> {
  try {
    const sql = sqlHelper(driver);
    const rows = await sql.query<{ fiscal_year_start_month: number }>(
      `SELECT fiscal_year_start_month FROM companies WHERE id = ${sql.mark(companyId)} LIMIT 1`,
    );
    const month = toNumber(rows[0]?.fiscal_year_start_month, 1);
    return month >= 1 && month <= 12 ? month : 1;
  } catch {
    return 1;
  }
}

interface TransactionQueryOptions {
  statuses: readonly string[];
  fromDate?: string | null;
  toDate?: string | null;
  currencyId?: string | null;
}

async function queryTransactions(
  driver: StoreDriver,
  book: BookInfo,
  options: TransactionQueryOptions,
): Promise<TransactionRow[]> {
  if (options.statuses.length === 0) return [];
  const sql = sqlHelper(driver);
  let query = `SELECT t.id AS tx_id, t.post_date, t.enter_date, t.description, t.num, t.status, t.currency_id, t.reverses_tx_id, t.created_by, t.approved_by, t.posted_by, t.posted_at, t.period_id, t.created_at, t.version, s.id AS split_id, s.account_id, s.memo, s.reconcile_state, s.value_num, s.value_denom, s.quantity_num, s.quantity_denom, s.line_order FROM transactions t JOIN splits s ON s.tx_id = t.id AND s.company_id = t.company_id WHERE t.company_id = ${sql.mark(book.companyId)} AND t.book_id = ${sql.mark(book.id)} AND t.status IN (${options.statuses.map((status) => sql.mark(status)).join(", ")})`;
  if (options.fromDate) query += ` AND t.post_date >= ${sql.mark(options.fromDate)}`;
  if (options.toDate) query += ` AND t.post_date <= ${sql.mark(options.toDate)}`;
  if (options.currencyId) query += ` AND t.currency_id = ${sql.mark(options.currencyId)}`;
  query += " ORDER BY t.post_date, t.created_at, t.id, s.line_order";
  const rows = await sql.query(query);
  const byTx = new Map<string, TransactionRow>();
  for (const row of rows) {
    const txId = String(row.tx_id);
    let tx = byTx.get(txId);
    if (!tx) {
      tx = {
        txId,
        postDate: String(row.post_date),
        enterDate: String(row.enter_date),
        description: strOrNull(row.description),
        num: strOrNull(row.num),
        status: String(row.status),
        currencyId: String(row.currency_id),
        reversesTxId: strOrNull(row.reverses_tx_id),
        createdBy: strOrNull(row.created_by),
        approvedBy: strOrNull(row.approved_by),
        postedBy: strOrNull(row.posted_by),
        postedAt: strOrNull(row.posted_at),
        periodId: strOrNull(row.period_id),
        createdAt: String(row.created_at),
        version: toNumber(row.version, 1),
        splits: [],
      };
      byTx.set(txId, tx);
    }
    tx.splits.push({
      splitId: String(row.split_id),
      accountId: String(row.account_id),
      memo: strOrNull(row.memo),
      reconcileState: String(row.reconcile_state ?? "n"),
      value: rat(toBigInt(row.value_num), toBigInt(row.value_denom)),
      quantity: rat(toBigInt(row.quantity_num), toBigInt(row.quantity_denom)),
      lineOrder: toNumber(row.line_order, 0),
    });
  }
  return [...byTx.values()];
}

function addToMap(map: Map<string, Rat>, key: string, value: Rat): void {
  map.set(key, add(map.get(key) ?? ZERO, value));
}

function sumAccountValues(transactions: readonly TransactionRow[]): Map<string, Rat> {
  const result = new Map<string, Rat>();
  for (const tx of transactions) {
    for (const split of tx.splits) addToMap(result, split.accountId, split.value);
  }
  return result;
}

function naturalAmount(account: AccountRow, signedBalance: Rat): Rat {
  if (account.accountType === "INCOME" || account.accountType === "EQUITY" || account.accountType === "LIABILITY" || account.accountType === "CREDIT" || account.accountType === "PAYABLE") {
    return neg(signedBalance);
  }
  return signedBalance;
}

function titleOr(base: string, override: string | undefined): string {
  return override && override.trim() !== "" ? override.trim() : base;
}

function defaultTitle(type: ReportType): string {
  switch (type) {
    case "trial-balance":
      return "Trial Balance";
    case "gl-detail":
      return "General Ledger Detail";
    case "income-statement":
      return "Income Statement";
    case "balance-sheet":
      return "Balance Sheet";
    case "cash-flow":
      return "Statement of Cash Flows";
    case "journal-register":
      return "Journal Entry Register & Audit Trail";
    case "worm-certificate":
      return "WORM Provenance Verification Certificate";
  }
}

function validateBasis(value: ReportOptions["basis"]): "unadjusted" | "adjusted" | "post-closing" {
  if (value === undefined) return "adjusted";
  if (value !== "unadjusted" && value !== "adjusted" && value !== "post-closing") {
    throw new ReportError("E_CLI_ARGS", "basis must be unadjusted, adjusted or post-closing");
  }
  return value;
}

function wire(value: Rat): { num: string; denom: string } {
  return ratToWire(value);
}

/** 1. Trial Balance — unadjusted / adjusted / post-closing, comparative. */
export async function buildTrialBalancePayload(
  driver: StoreDriver,
  scope: ReportScope,
  options: ReportOptions = {},
): Promise<TrialBalancePayload> {
  const book = await resolveBook(driver, scope);
  const basis = validateBasis(options.basis);
  const statuses = validateStatuses(
    options.statuses,
    options.includePending ? ["posted", "posting_pending_worm"] : ["posted"],
  );
  if (statuses.length === 0) throw new ReportError("E_CLI_ARGS", "trial balance requires at least one status");
  const asOf = options.asOf ? assertIsoDate(options.asOf, "asOf") : null;
  const txCurrencies = await queryTxCurrencies(driver, book, statuses, { toDate: asOf });
  const currency = await resolveCurrency(driver, book, options.currency, txCurrencies);

  const closingIds = await loadClosingTxIds(driver, book);
  const adjustmentIds = await loadAdjustmentTxIds(driver, book);
  const transactions = await queryTransactions(driver, book, {
    statuses,
    ...(asOf ? { toDate: asOf } : {}),
    currencyId: currency.id,
  });
  const includeTx = (tx: TransactionRow): boolean => {
    if (closingIds.has(tx.txId)) return basis === "post-closing";
    if (basis === "unadjusted") {
      if (adjustmentIds.has(tx.txId) || tx.reversesTxId !== null) return false;
    }
    return true;
  };
  const currentTx = transactions.filter(includeTx);
  const currentBalances = sumAccountValues(currentTx);

  let comparativeAsOf: string | null = null;
  let priorBalances = new Map<string, Rat>();
  if (options.comparative) {
    const anchor = options.comparativeAsOf
      ? assertIsoDate(options.comparativeAsOf, "comparativeAsOf")
      : asOf
        ? shiftYears(asOf, -1)
        : await maxPostDate(driver, book, statuses).then((max) => (max ? shiftYears(max, -1) : null));
    comparativeAsOf = anchor;
    if (anchor) {
      const priorTx = await queryTransactions(driver, book, {
        statuses,
        toDate: anchor,
        currencyId: currency.id,
      });
      priorBalances = sumAccountValues(priorTx.filter(includeTx));
    }
  }

  const accounts = await loadAccounts(driver, book);
  const rows: TrialBalanceAccount[] = [];
  let totalDebit = ZERO;
  let totalCredit = ZERO;
  let totalBalance = ZERO;
  let priorTotalDebit = ZERO;
  let priorTotalCredit = ZERO;
  let priorTotalBalance = ZERO;

  for (const account of accounts) {
    const balance = currentBalances.get(account.id) ?? ZERO;
    const priorBalance = priorBalances.get(account.id) ?? ZERO;
    const showCurrent = options.includeZero === true || !isZero(balance);
    const showPrior = options.comparative === true && !isZero(priorBalance);
    if (!showCurrent && !showPrior) continue;
    const debit = balance.num > 0n ? balance : ZERO;
    const credit = balance.num < 0n ? neg(balance) : ZERO;
    const priorDebit = priorBalance.num > 0n ? priorBalance : ZERO;
    const priorCredit = priorBalance.num < 0n ? neg(priorBalance) : ZERO;
    totalDebit = add(totalDebit, debit);
    totalCredit = add(totalCredit, credit);
    totalBalance = add(totalBalance, balance);
    priorTotalDebit = add(priorTotalDebit, priorDebit);
    priorTotalCredit = add(priorTotalCredit, priorCredit);
    priorTotalBalance = add(priorTotalBalance, priorBalance);
    rows.push({
      accountId: account.id,
      code: account.code,
      name: account.name,
      accountType: account.accountType,
      normalBalance: account.normalBalance,
      balance: wire(balance),
      debit: wire(debit),
      credit: wire(credit),
      ...(options.comparative
        ? {
            priorBalance: wire(priorBalance),
            priorDebit: wire(priorDebit),
            priorCredit: wire(priorCredit),
          }
        : {}),
    });
  }
  const fallbackDate = asOf ?? (await maxPostDate(driver, book, statuses)) ?? "1970-01-01";
  return {
    reportType: "trial-balance",
    title: titleOr(defaultTitle("trial-balance"), options.title),
    generatedAt: validateGeneratedAt(options.generatedAt, fallbackDate),
    scope: scopeInfo(book),
    currency,
    basis,
    asOf,
    comparative: Boolean(options.comparative),
    comparativeAsOf,
    statuses,
    accounts: rows,
    totals: {
      balance: wire(totalBalance),
      debit: wire(totalDebit),
      credit: wire(totalCredit),
      priorBalance: wire(priorTotalBalance),
      priorDebit: wire(priorTotalDebit),
      priorCredit: wire(priorTotalCredit),
    },
  };
}

function periodRange(
  options: ReportOptions,
  fallbackEnd: string,
  fiscalStartMonth: number,
): { period: { fromDate: string; toDate: string }; ytd: { fromDate: string; toDate: string }; periods: PeriodRow[] } {
  const toDate = options.toDate
    ? assertIsoDate(options.toDate, "toDate")
    : options.asOf
      ? assertIsoDate(options.asOf, "asOf")
      : fallbackEnd;
  const fyStart = options.fiscalYearStart
    ? assertIsoDate(options.fiscalYearStart, "fiscalYearStart")
    : fiscalYearStart(toDate, fiscalStartMonth);
  const fromDate = options.fromDate ? assertIsoDate(options.fromDate, "fromDate") : fyStart;
  if (fromDate > toDate) throw new ReportError("E_CLI_ARGS", "fromDate must not be after toDate");
  if (fyStart > toDate) throw new ReportError("E_CLI_ARGS", "fiscalYearStart must not be after toDate");
  return {
    period: { fromDate, toDate },
    ytd: { fromDate: fyStart, toDate },
    periods: [],
  };
}

async function resolveReportDates(
  driver: StoreDriver,
  book: BookInfo,
  options: ReportOptions,
  statuses: readonly string[],
): Promise<{ period: { fromDate: string; toDate: string }; ytd: { fromDate: string; toDate: string } }> {
  if (options.period) {
    const periods = await loadPeriods(driver, book);
    const found = periods.find((period) => period.id === options.period || period.name === options.period);
    if (!found) {
      throw new ReportError("E_PERIOD_NOT_FOUND", `accounting period "${options.period}" does not exist in the active book`);
    }
    const startMonth = await fiscalYearStartMonth(driver, book.companyId);
    const fyStart = options.fiscalYearStart
      ? assertIsoDate(options.fiscalYearStart, "fiscalYearStart")
      : fiscalYearStart(found.endDate, startMonth);
    if (found.startDate > found.endDate) throw new ReportError("E_CLI_ARGS", "accounting period start is after end");
    return {
      period: { fromDate: found.startDate, toDate: found.endDate },
      ytd: { fromDate: fyStart, toDate: found.endDate },
    };
  }
  const maxDate = await maxPostDate(driver, book, statuses);
  const fallback = maxDate ?? "1970-01-01";
  const startMonth = await fiscalYearStartMonth(driver, book.companyId);
  const range = periodRange(options, fallback, startMonth);
  return { period: range.period, ytd: range.ytd };
}

function priorRange(
  period: { fromDate: string; toDate: string },
  options: ReportOptions,
): { fromDate: string; toDate: string } {
  const fromDate = options.comparativeFromDate
    ? assertIsoDate(options.comparativeFromDate, "comparativeFromDate")
    : shiftYears(period.fromDate, -1);
  const toDate = options.comparativeToDate
    ? assertIsoDate(options.comparativeToDate, "comparativeToDate")
    : shiftYears(period.toDate, -1);
  if (fromDate > toDate) {
    throw new ReportError("E_CLI_ARGS", "comparativeFromDate must not be after comparativeToDate");
  }
  return { fromDate, toDate };
}

/** 3. Income Statement — period, YTD, comparative. */
export async function buildIncomeStatementPayload(
  driver: StoreDriver,
  scope: ReportScope,
  options: ReportOptions = {},
): Promise<IncomeStatementPayload> {
  const book = await resolveBook(driver, scope);
  const statuses = validateStatuses(
    options.statuses,
    options.includePending ? ["posted", "posting_pending_worm"] : ["posted"],
  );
  if (statuses.length === 0) throw new ReportError("E_CLI_ARGS", "income statement requires at least one status");
  const dates = await resolveReportDates(driver, book, options, statuses);
  const prior = options.comparative ? priorRange(dates.period, options) : null;
  const detectionStart = minDate(dates.ytd.fromDate, prior?.fromDate ?? dates.period.fromDate);
  const detectionEnd = maxDate(dates.ytd.toDate, prior?.toDate ?? dates.period.toDate);
  const txCurrencies = await queryTxCurrencies(driver, book, statuses, {
    fromDate: detectionStart,
    toDate: detectionEnd,
  });
  const currency = await resolveCurrency(driver, book, options.currency, txCurrencies);
  const closingIds = await loadClosingTxIds(driver, book);
  const excludeClosing = (tx: TransactionRow): boolean => !closingIds.has(tx.txId);

  const periodTx = (
    await queryTransactions(driver, book, {
      statuses,
      fromDate: dates.period.fromDate,
      toDate: dates.period.toDate,
      currencyId: currency.id,
    })
  ).filter(excludeClosing);
  const ytdTx = (
    await queryTransactions(driver, book, {
      statuses,
      fromDate: dates.ytd.fromDate,
      toDate: dates.ytd.toDate,
      currencyId: currency.id,
    })
  ).filter(excludeClosing);
  const priorTx = prior
    ? (
        await queryTransactions(driver, book, {
          statuses,
          fromDate: prior.fromDate,
          toDate: prior.toDate,
          currencyId: currency.id,
        })
      ).filter(excludeClosing)
    : [];
  const periodBalances = sumAccountValues(periodTx);
  const ytdBalances = sumAccountValues(ytdTx);
  const priorBalances = sumAccountValues(priorTx);
  const accounts = (await loadAccounts(driver, book)).filter(
    (account) => account.accountType === "INCOME" || account.accountType === "EXPENSE",
  );
  const rows: IncomeStatementAccount[] = [];
  let periodIncome = ZERO;
  let periodExpense = ZERO;
  let ytdIncome = ZERO;
  let ytdExpense = ZERO;
  let priorIncome = ZERO;
  let priorExpense = ZERO;

  for (const account of accounts) {
    const periodAmount = naturalAmount(account, periodBalances.get(account.id) ?? ZERO);
    const ytdAmount = naturalAmount(account, ytdBalances.get(account.id) ?? ZERO);
    const priorAmount = naturalAmount(account, priorBalances.get(account.id) ?? ZERO);
    if (
      options.includeZero !== true &&
      isZero(periodAmount) &&
      isZero(ytdAmount) &&
      (prior === null || isZero(priorAmount))
    ) {
      continue;
    }
    if (account.accountType === "INCOME") {
      periodIncome = add(periodIncome, periodAmount);
      ytdIncome = add(ytdIncome, ytdAmount);
      priorIncome = add(priorIncome, priorAmount);
    } else {
      periodExpense = add(periodExpense, periodAmount);
      ytdExpense = add(ytdExpense, ytdAmount);
      priorExpense = add(priorExpense, priorAmount);
    }
    rows.push({
      accountId: account.id,
      code: account.code,
      name: account.name,
      accountType: account.accountType as "INCOME" | "EXPENSE",
      periodAmount: wire(periodAmount),
      ytdAmount: wire(ytdAmount),
      priorPeriodAmount: wire(priorAmount),
    });
  }
  const periodNetIncome = sub(periodIncome, periodExpense);
  const ytdNetIncome = sub(ytdIncome, ytdExpense);
  const priorNetIncome = sub(priorIncome, priorExpense);
  const fallbackDate = dates.period.toDate;
  return {
    reportType: "income-statement",
    title: titleOr(defaultTitle("income-statement"), options.title),
    generatedAt: validateGeneratedAt(options.generatedAt, fallbackDate),
    scope: scopeInfo(book),
    currency,
    period: dates.period,
    ytd: dates.ytd,
    comparative: Boolean(options.comparative),
    comparativePeriod: prior,
    accounts: rows,
    totals: {
      periodIncome: wire(periodIncome),
      periodExpense: wire(periodExpense),
      periodNetIncome: wire(periodNetIncome),
      ytdIncome: wire(ytdIncome),
      ytdExpense: wire(ytdExpense),
      ytdNetIncome: wire(ytdNetIncome),
      priorIncome: wire(priorIncome),
      priorExpense: wire(priorExpense),
      priorNetIncome: wire(priorNetIncome),
    },
  };
}

function balanceSheetAmounts(
  account: AccountRow,
  balances: Map<string, Rat>,
): { section: "assets" | "liabilities" | "equity" | null; amount: Rat } {
  const signed = balances.get(account.id) ?? ZERO;
  switch (account.accountType) {
    case "ASSET":
    case "BANK":
    case "CASH":
    case "RECEIVABLE":
    case "TRADING":
      return { section: "assets", amount: signed };
    case "LIABILITY":
    case "CREDIT":
    case "PAYABLE":
      return { section: "liabilities", amount: neg(signed) };
    case "EQUITY":
      return { section: "equity", amount: neg(signed) };
    default:
      return { section: null, amount: ZERO };
  }
}

/** 4. Balance Sheet — as-of, comparative. */
export async function buildBalanceSheetPayload(
  driver: StoreDriver,
  scope: ReportScope,
  options: ReportOptions = {},
): Promise<BalanceSheetPayload> {
  const book = await resolveBook(driver, scope);
  const statuses = validateStatuses(
    options.statuses,
    options.includePending ? ["posted", "posting_pending_worm"] : ["posted"],
  );
  if (statuses.length === 0) throw new ReportError("E_CLI_ARGS", "balance sheet requires at least one status");
  const maxDate = await maxPostDate(driver, book, statuses);
  const asOf = options.asOf
    ? assertIsoDate(options.asOf, "asOf")
    : options.toDate
      ? assertIsoDate(options.toDate, "toDate")
      : (maxDate ?? "1970-01-01");
  const comparativeAsOf = options.comparative
    ? options.comparativeAsOf
      ? assertIsoDate(options.comparativeAsOf, "comparativeAsOf")
      : shiftYears(asOf, -1)
    : null;
  const txCurrencies = await queryTxCurrencies(driver, book, statuses, {
    toDate: comparativeAsOf ? maxDateOf(asOf, comparativeAsOf) : asOf,
  });
  const currency = await resolveCurrency(driver, book, options.currency, txCurrencies);
  const currentTx = await queryTransactions(driver, book, {
    statuses,
    toDate: asOf,
    currencyId: currency.id,
  });
  const currentBalances = sumAccountValues(currentTx);
  let priorBalances = new Map<string, Rat>();
  if (comparativeAsOf) {
    const priorTx = await queryTransactions(driver, book, {
      statuses,
      toDate: comparativeAsOf,
      currencyId: currency.id,
    });
    priorBalances = sumAccountValues(priorTx);
  }
  const accounts = await loadAccounts(driver, book);
  const sections = {
    assets: [] as BalanceSheetLine[],
    liabilities: [] as BalanceSheetLine[],
    equity: [] as BalanceSheetLine[],
  };
  let currentPnlSigned = ZERO;
  let priorPnlSigned = ZERO;
  for (const account of accounts) {
    if (account.accountType === "INCOME" || account.accountType === "EXPENSE") {
      currentPnlSigned = add(currentPnlSigned, currentBalances.get(account.id) ?? ZERO);
      priorPnlSigned = add(priorPnlSigned, priorBalances.get(account.id) ?? ZERO);
      continue;
    }
    const current = balanceSheetAmounts(account, currentBalances);
    if (current.section === null) continue;
    const prior = balanceSheetAmounts(account, priorBalances);
    const showCurrent = options.includeZero === true || !isZero(current.amount);
    const showPrior = Boolean(options.comparative) && !isZero(prior.amount);
    if (!showCurrent && !showPrior) continue;
    sections[current.section].push({
      accountId: account.id,
      code: account.code,
      name: account.name,
      amount: wire(current.amount),
      priorAmount: wire(prior.amount),
    });
  }
  const currentEarnings = neg(currentPnlSigned);
  const priorEarnings = neg(priorPnlSigned);
  if (options.includeZero === true || !isZero(currentEarnings) || (options.comparative && !isZero(priorEarnings))) {
    sections.equity.push({
      accountId: null,
      code: null,
      name: "Current earnings",
      amount: wire(currentEarnings),
      priorAmount: wire(priorEarnings),
      synthetic: true,
    });
  }
  let totalAssets = ZERO;
  let totalLiabilities = ZERO;
  let totalEquity = ZERO;
  let priorTotalAssets = ZERO;
  let priorTotalLiabilities = ZERO;
  let priorTotalEquity = ZERO;
  for (const line of sections.assets) {
    totalAssets = add(totalAssets, ratFromWireLocal(line.amount));
    priorTotalAssets = add(priorTotalAssets, ratFromWireLocal(line.priorAmount));
  }
  for (const line of sections.liabilities) {
    totalLiabilities = add(totalLiabilities, ratFromWireLocal(line.amount));
    priorTotalLiabilities = add(priorTotalLiabilities, ratFromWireLocal(line.priorAmount));
  }
  for (const line of sections.equity) {
    totalEquity = add(totalEquity, ratFromWireLocal(line.amount));
    priorTotalEquity = add(priorTotalEquity, ratFromWireLocal(line.priorAmount));
  }
  const totalLiabilitiesAndEquity = add(totalLiabilities, totalEquity);
  const priorTotalLiabilitiesAndEquity = add(priorTotalLiabilities, priorTotalEquity);
  return {
    reportType: "balance-sheet",
    title: titleOr(defaultTitle("balance-sheet"), options.title),
    generatedAt: validateGeneratedAt(options.generatedAt, asOf),
    scope: scopeInfo(book),
    currency,
    asOf,
    comparative: Boolean(options.comparative),
    comparativeAsOf,
    sections,
    totals: {
      totalAssets: wire(totalAssets),
      totalLiabilities: wire(totalLiabilities),
      totalEquity: wire(totalEquity),
      totalLiabilitiesAndEquity: wire(totalLiabilitiesAndEquity),
      priorTotalAssets: wire(priorTotalAssets),
      priorTotalLiabilities: wire(priorTotalLiabilities),
      priorTotalEquity: wire(priorTotalEquity),
      priorTotalLiabilitiesAndEquity: wire(priorTotalLiabilitiesAndEquity),
    },
  };
}

function maxDateOf(left: string, right: string): string {
  return maxDate(left, right);
}

function ratFromWireLocal(value: { num: string; denom: string }): Rat {
  return rat(value.num, value.denom);
}

function isCashAccount(account: AccountRow): boolean {
  return account.accountType === "CASH" || account.accountType === "BANK";
}

interface CashFlowPeriodResult {
  netIncome: Rat;
  operatingAdjustments: Array<{ id: string; label: string; amount: Rat }>;
  investing: Array<{ id: string; label: string; amount: Rat }>;
  financing: Array<{ id: string; label: string; amount: Rat }>;
  operatingCash: Rat;
  investingCash: Rat;
  financingCash: Rat;
  netChange: Rat;
  beginningCash: Rat;
  endingCash: Rat;
}

async function computeCashFlowPeriod(
  driver: StoreDriver,
  book: BookInfo,
  accounts: readonly AccountRow[],
  statuses: readonly string[],
  currencyId: string,
  period: { fromDate: string; toDate: string },
): Promise<CashFlowPeriodResult> {
  const closingIds = await loadClosingTxIds(driver, book);
  const beforeTx = await queryTransactions(driver, book, {
    statuses,
    toDate: previousDay(period.fromDate),
    currencyId,
  });
  const periodTx = (await queryTransactions(driver, book, {
    statuses,
    fromDate: period.fromDate,
    toDate: period.toDate,
    currencyId,
  })).filter((tx) => !closingIds.has(tx.txId));
  const byAccount = new Map(accounts.map((account) => [account.id, account]));
  let beginningCash = ZERO;
  for (const tx of beforeTx) {
    for (const split of tx.splits) {
      const account = byAccount.get(split.accountId);
      if (account && isCashAccount(account)) beginningCash = add(beginningCash, split.value);
    }
  }
  const deltas = sumAccountValues(periodTx);
  let pnlSigned = ZERO;
  let cashPeriod = ZERO;
  const operatingAdjustments: Array<{ id: string; label: string; amount: Rat }> = [];
  const investing: Array<{ id: string; label: string; amount: Rat }> = [];
  const financing: Array<{ id: string; label: string; amount: Rat }> = [];
  for (const account of accounts) {
    const delta = deltas.get(account.id) ?? ZERO;
    if (isZero(delta)) continue;
    if (isCashAccount(account)) {
      cashPeriod = add(cashPeriod, delta);
      continue;
    }
    if (account.accountType === "INCOME" || account.accountType === "EXPENSE") {
      pnlSigned = add(pnlSigned, delta);
      continue;
    }
    const cashImpact = neg(delta);
    const id = account.id;
    const label = `Change in ${account.code ? `${account.code} ` : ""}${account.name}`;
    if (account.accountType === "EQUITY") {
      financing.push({ id, label, amount: cashImpact });
    } else if (account.accountType === "ASSET" || account.accountType === "TRADING") {
      investing.push({ id, label, amount: cashImpact });
    } else {
      operatingAdjustments.push({ id, label, amount: cashImpact });
    }
  }
  const sortLines = (
    lines: Array<{ id: string; label: string; amount: Rat }>,
  ): Array<{ id: string; label: string; amount: Rat }> =>
    lines.sort((left, right) => {
      const leftAccount = byAccount.get(left.id);
      const rightAccount = byAccount.get(right.id);
      return (
        (leftAccount?.code ?? "").localeCompare(rightAccount?.code ?? "") ||
        (leftAccount?.name ?? "").localeCompare(rightAccount?.name ?? "") ||
        left.id.localeCompare(right.id)
      );
    });
  sortLines(operatingAdjustments);
  sortLines(investing);
  sortLines(financing);
  const netIncome = neg(pnlSigned);
  const operatingAdjustmentsTotal = operatingAdjustments.reduce((total, line) => add(total, line.amount), ZERO);
  const investingCash = investing.reduce((total, line) => add(total, line.amount), ZERO);
  const financingCash = financing.reduce((total, line) => add(total, line.amount), ZERO);
  const operatingCash = add(netIncome, operatingAdjustmentsTotal);
  const netChange = add(add(operatingCash, investingCash), financingCash);
  const endingCash = add(beginningCash, cashPeriod);
  return {
    netIncome,
    operatingAdjustments,
    investing,
    financing,
    operatingCash,
    investingCash,
    financingCash,
    netChange,
    beginningCash,
    endingCash,
  };
}

/** 5. Statement of Cash Flows — indirect method MVP. */
export async function buildCashFlowPayload(
  driver: StoreDriver,
  scope: ReportScope,
  options: ReportOptions = {},
): Promise<CashFlowPayload> {
  const book = await resolveBook(driver, scope);
  const statuses = validateStatuses(
    options.statuses,
    options.includePending ? ["posted", "posting_pending_worm"] : ["posted"],
  );
  if (statuses.length === 0) throw new ReportError("E_CLI_ARGS", "cash flow statement requires at least one status");
  const dates = await resolveReportDates(driver, book, options, statuses);
  const prior = options.comparative ? priorRange(dates.period, options) : null;
  const detectionStart = minDate(dates.period.fromDate, prior?.fromDate ?? dates.period.fromDate);
  const detectionEnd = maxDate(dates.period.toDate, prior?.toDate ?? dates.period.toDate);
  const txCurrencies = await queryTxCurrencies(driver, book, statuses, {
    fromDate: detectionStart,
    toDate: detectionEnd,
  });
  const currency = await resolveCurrency(driver, book, options.currency, txCurrencies);
  const accounts = await loadAccounts(driver, book);
  const currencyId = currency.id;
  if (!currencyId) throw new ReportError("E_COMPANY_NOT_FOUND", "resolved currency has no commodity id");
  const current = await computeCashFlowPeriod(driver, book, accounts, statuses, currencyId, dates.period);
  const priorResult = prior
    ? await computeCashFlowPeriod(driver, book, accounts, statuses, currencyId, prior)
    : null;

  const opById = new Map<string, Rat>();
  const priorOpById = new Map<string, Rat>();
  for (const line of current.operatingAdjustments) opById.set(line.id, line.amount);
  for (const line of priorResult?.operatingAdjustments ?? []) {
    priorOpById.set(line.id, line.amount);
    if (!opById.has(line.id)) opById.set(line.id, ZERO);
  }
  const invById = new Map<string, Rat>();
  const priorInvById = new Map<string, Rat>();
  for (const line of current.investing) invById.set(line.id, line.amount);
  for (const line of priorResult?.investing ?? []) {
    priorInvById.set(line.id, line.amount);
    if (!invById.has(line.id)) invById.set(line.id, ZERO);
  }
  const finById = new Map<string, Rat>();
  const priorFinById = new Map<string, Rat>();
  for (const line of current.financing) finById.set(line.id, line.amount);
  for (const line of priorResult?.financing ?? []) {
    priorFinById.set(line.id, line.amount);
    if (!finById.has(line.id)) finById.set(line.id, ZERO);
  }

  const accountById = new Map(accounts.map((account) => [account.id, account]));
  const labelFor = (id: string): string => {
    const account = accountById.get(id);
    return account ? `Change in ${account.code ? `${account.code} ` : ""}${account.name}` : id;
  };
  const lines: CashFlowLine[] = [];
  const pushLine = (
    id: string,
    section: CashFlowLine["section"],
    label: string,
    currentAmount: Rat,
    priorAmount: Rat,
    subtotal = false,
  ): void => {
    lines.push({
      id,
      section,
      label,
      amount: wire(currentAmount),
      priorAmount: wire(priorAmount),
      ...(subtotal ? { subtotal: true } : {}),
    });
  };
  pushLine("net-income", "operating", "Net income", current.netIncome, priorResult?.netIncome ?? ZERO);
  for (const id of [...opById.keys()].sort((left, right) => {
    const a = accountById.get(left);
    const b = accountById.get(right);
    return (a?.code ?? "").localeCompare(b?.code ?? "") || (a?.name ?? "").localeCompare(b?.name ?? "") || left.localeCompare(right);
  })) {
    pushLine(`operating:${id}`, "operating", labelFor(id), opById.get(id) ?? ZERO, priorOpById.get(id) ?? ZERO);
  }
  pushLine("net-cash-operating", "operating", "Net cash from operating activities", current.operatingCash, priorResult?.operatingCash ?? ZERO, true);
  const investingIds = new Set([...invById.keys(), ...priorInvById.keys()]);
  for (const id of [...investingIds].sort((left, right) => {
    const a = accountById.get(left);
    const b = accountById.get(right);
    return (a?.code ?? "").localeCompare(b?.code ?? "") || (a?.name ?? "").localeCompare(b?.name ?? "") || left.localeCompare(right);
  })) {
    pushLine(`investing:${id}`, "investing", labelFor(id), invById.get(id) ?? ZERO, priorInvById.get(id) ?? ZERO);
  }
  pushLine("net-cash-investing", "investing", "Net cash from investing activities", current.investingCash, priorResult?.investingCash ?? ZERO, true);
  const financingIds = new Set([...finById.keys(), ...priorFinById.keys()]);
  for (const id of [...financingIds].sort((left, right) => {
    const a = accountById.get(left);
    const b = accountById.get(right);
    return (a?.code ?? "").localeCompare(b?.code ?? "") || (a?.name ?? "").localeCompare(b?.name ?? "") || left.localeCompare(right);
  })) {
    pushLine(`financing:${id}`, "financing", labelFor(id), finById.get(id) ?? ZERO, priorFinById.get(id) ?? ZERO);
  }
  pushLine("net-cash-financing", "financing", "Net cash from financing activities", current.financingCash, priorResult?.financingCash ?? ZERO, true);
  pushLine("net-change-cash", "summary", "Net change in cash", current.netChange, priorResult?.netChange ?? ZERO, true);
  pushLine("beginning-cash", "summary", "Beginning cash", current.beginningCash, priorResult?.beginningCash ?? ZERO, true);
  pushLine("ending-cash", "summary", "Ending cash", current.endingCash, priorResult?.endingCash ?? ZERO, true);

  const adjustmentsTotal = current.operatingAdjustments.reduce((total, line) => add(total, line.amount), ZERO);
  return {
    reportType: "cash-flow",
    title: titleOr(defaultTitle("cash-flow"), options.title),
    generatedAt: validateGeneratedAt(options.generatedAt, dates.period.toDate),
    scope: scopeInfo(book),
    currency,
    method: "indirect",
    period: dates.period,
    comparative: Boolean(options.comparative),
    comparativePeriod: prior,
    lines,
    totals: {
      netIncome: wire(current.netIncome),
      operatingAdjustments: wire(adjustmentsTotal),
      operatingCash: wire(current.operatingCash),
      investingCash: wire(current.investingCash),
      financingCash: wire(current.financingCash),
      netChange: wire(current.netChange),
      beginningCash: wire(current.beginningCash),
      endingCash: wire(current.endingCash),
      priorNetIncome: wire(priorResult?.netIncome ?? ZERO),
      priorOperatingCash: wire(priorResult?.operatingCash ?? ZERO),
      priorInvestingCash: wire(priorResult?.investingCash ?? ZERO),
      priorFinancingCash: wire(priorResult?.financingCash ?? ZERO),
      priorNetChange: wire(priorResult?.netChange ?? ZERO),
      priorBeginningCash: wire(priorResult?.beginningCash ?? ZERO),
      priorEndingCash: wire(priorResult?.endingCash ?? ZERO),
    },
  };
}

/** 2. General Ledger Detail — multi-page per-account running balances. */
export async function buildGlDetailPayload(
  driver: StoreDriver,
  scope: ReportScope,
  options: ReportOptions = {},
): Promise<GlDetailPayload> {
  const book = await resolveBook(driver, scope);
  const statuses = validateStatuses(
    options.statuses,
    options.includePending ? ["posted", "posting_pending_worm"] : ["posted"],
  );
  if (statuses.length === 0) throw new ReportError("E_CLI_ARGS", "general ledger detail requires at least one status");
  const fromDate = options.fromDate ? assertIsoDate(options.fromDate, "fromDate") : null;
  const toDate = options.toDate ? assertIsoDate(options.toDate, "toDate") : null;
  if (fromDate && toDate && fromDate > toDate) {
    throw new ReportError("E_CLI_ARGS", "fromDate must not be after toDate");
  }
  const txCurrencies = await queryTxCurrencies(driver, book, statuses, {
    ...(toDate ? { toDate } : {}),
  });
  const currency = await resolveCurrency(driver, book, options.currency, txCurrencies);
  const accounts = await loadAccounts(driver, book);
  const requestedRefs = [
    ...(options.accounts ?? []),
    ...(options.account ? [options.account] : []),
  ];
  let selected: AccountRow[];
  if (requestedRefs.length > 0) {
    selected = [];
    for (const ref of requestedRefs) {
      const found = accounts.find(
        (account) => account.id === ref || (account.code !== null && account.code === ref),
      );
      if (!found) {
        throw new ReportError("E_ACCOUNT_NOT_FOUND", `account "${ref}" does not exist in the active book`);
      }
      if (!selected.includes(found)) selected.push(found);
    }
  } else {
    selected = accounts;
  }
  const beforeTx = fromDate
    ? await queryTransactions(driver, book, {
        statuses,
        toDate: previousDay(fromDate),
        currencyId: currency.id,
      })
    : [];
  const periodTx = await queryTransactions(driver, book, {
    statuses,
    ...(fromDate ? { fromDate } : {}),
    ...(toDate ? { toDate } : {}),
    currencyId: currency.id,
  });
  const openingMap = sumAccountValues(beforeTx);
  const selectedIds = new Set(selected.map((account) => account.id));
  const entriesByAccount = new Map<string, GlDetailEntry[]>();
  const runningByAccount = new Map<string, Rat>();
  for (const account of selected) {
    const opening = openingMap.get(account.id) ?? ZERO;
    runningByAccount.set(account.id, opening);
    entriesByAccount.set(account.id, []);
  }
  for (const tx of periodTx) {
    for (const split of tx.splits) {
      if (!selectedIds.has(split.accountId)) continue;
      const account = selected.find((item) => item.id === split.accountId)!;
      const opening = openingMap.get(account.id) ?? ZERO;
      const running = add(runningByAccount.get(account.id) ?? opening, split.value);
      runningByAccount.set(account.id, running);
      const debit = split.value.num > 0n ? split.value : ZERO;
      const credit = split.value.num < 0n ? neg(split.value) : ZERO;
      entriesByAccount.get(account.id)!.push({
        splitId: split.splitId,
        txId: tx.txId,
        postDate: tx.postDate,
        num: tx.num,
        description: tx.description,
        memo: split.memo,
        reconcileState: split.reconcileState,
        txStatus: tx.status,
        debit: wire(debit),
        credit: wire(credit),
        amount: wire(split.value),
        runningBalance: wire(running),
      });
    }
  }
  const resultAccounts: GlDetailAccount[] = [];
  let totalOpening = ZERO;
  let totalClosing = ZERO;
  let totalDebit = ZERO;
  let totalCredit = ZERO;
  for (const account of selected) {
    const entries = entriesByAccount.get(account.id) ?? [];
    const opening = openingMap.get(account.id) ?? ZERO;
    const closing = runningByAccount.get(account.id) ?? opening;
    const explicit = requestedRefs.length > 0;
    if (!explicit && options.includeZero !== true && entries.length === 0 && isZero(opening) && isZero(closing)) {
      continue;
    }
    let accountDebit = ZERO;
    let accountCredit = ZERO;
    for (const entry of entries) {
      accountDebit = add(accountDebit, ratFromWireLocal(entry.debit));
      accountCredit = add(accountCredit, ratFromWireLocal(entry.credit));
    }
    totalOpening = add(totalOpening, opening);
    totalClosing = add(totalClosing, closing);
    totalDebit = add(totalDebit, accountDebit);
    totalCredit = add(totalCredit, accountCredit);
    resultAccounts.push({
      accountId: account.id,
      code: account.code,
      name: account.name,
      accountType: account.accountType,
      normalBalance: account.normalBalance,
      openingBalance: wire(opening),
      closingBalance: wire(closing),
      debitTotal: wire(accountDebit),
      creditTotal: wire(accountCredit),
      entries,
    });
  }
  const fallbackDate = toDate ?? fromDate ?? (await maxPostDate(driver, book, statuses)) ?? "1970-01-01";
  return {
    reportType: "gl-detail",
    title: titleOr(defaultTitle("gl-detail"), options.title),
    generatedAt: validateGeneratedAt(options.generatedAt, fallbackDate),
    scope: scopeInfo(book),
    currency,
    fromDate,
    toDate,
    statuses,
    accounts: resultAccounts,
    totals: {
      openingBalance: wire(totalOpening),
      closingBalance: wire(totalClosing),
      debitTotal: wire(totalDebit),
      creditTotal: wire(totalCredit),
    },
  };
}

/** 6. Journal Entry Register & Audit Trail. */
export async function buildJournalRegisterPayload(
  driver: StoreDriver,
  scope: ReportScope,
  options: ReportOptions = {},
): Promise<JournalRegisterPayload> {
  const book = await resolveBook(driver, scope);
  const statuses = validateStatuses(options.statuses, ALL_TX_STATUSES);
  const fromDate = options.fromDate ? assertIsoDate(options.fromDate, "fromDate") : null;
  const toDateOption = options.toDate ? assertIsoDate(options.toDate, "toDate") : null;
  const asOf = options.asOf ? assertIsoDate(options.asOf, "asOf") : null;
  if (fromDate && toDateOption && fromDate > toDateOption) {
    throw new ReportError("E_CLI_ARGS", "fromDate must not be after toDate");
  }
  const effectiveTo = toDateOption && asOf ? minDate(toDateOption, asOf) : (toDateOption ?? asOf);
  const txCurrencies = await queryTxCurrencies(driver, book, statuses, {
    ...(fromDate ? { fromDate } : {}),
    ...(effectiveTo ? { toDate: effectiveTo } : {}),
  });
  const currency = await resolveCurrency(driver, book, options.currency, txCurrencies);
  const transactions = await queryTransactions(driver, book, {
    statuses,
    ...(fromDate ? { fromDate } : {}),
    ...(effectiveTo ? { toDate: effectiveTo } : {}),
    currencyId: currency.id,
  });
  const commodities = await loadCommodities(driver, book.companyId);
  const commodityName = new Map(commodities.map((item) => [item.id, item.mnemonic]));
  let wormLinks = new Map<string, { seqNo: number; entryHash: string; status: string }>();
  try {
    const sql = sqlHelper(driver);
    const rows = await sql.query(
      `SELECT obj_id, seq_no, entry_hash, status FROM worm_archives WHERE company_id = ${sql.mark(book.companyId)} AND book_id = ${sql.mark(book.id)} AND event_type = 'tx.posted' ORDER BY seq_no`,
    );
    for (const row of rows) {
      const id = strOrNull(row.obj_id);
      if (!id) continue;
      const existing = wormLinks.get(id);
      const next = {
        seqNo: toNumber(row.seq_no, 0),
        entryHash: String(row.entry_hash),
        status: String(row.status),
      };
      if (!existing || next.seqNo >= existing.seqNo) wormLinks.set(id, next);
    }
  } catch {
    wormLinks = new Map();
  }
  const entries: JournalRegisterEntry[] = [];
  let totalDebit = ZERO;
  let totalCredit = ZERO;
  for (const tx of transactions) {
    let debit = ZERO;
    let credit = ZERO;
    for (const split of tx.splits) {
      if (split.value.num > 0n) debit = add(debit, split.value);
      else if (split.value.num < 0n) credit = add(credit, neg(split.value));
    }
    totalDebit = add(totalDebit, debit);
    totalCredit = add(totalCredit, credit);
    entries.push({
      txId: tx.txId,
      postDate: tx.postDate,
      enterDate: tx.enterDate,
      num: tx.num,
      description: tx.description,
      status: tx.status,
      currencyId: tx.currencyId,
      currencyMnemonic: commodityName.get(tx.currencyId) ?? null,
      debitTotal: wire(debit),
      creditTotal: wire(credit),
      createdBy: tx.createdBy,
      approvedBy: tx.approvedBy,
      postedBy: tx.postedBy,
      postedAt: tx.postedAt,
      reversesTxId: tx.reversesTxId,
      periodId: tx.periodId,
      attachments: [],
      version: tx.version,
      worm: wormLinks.get(tx.txId) ?? null,
    });
  }
  // Attachments are metadata slots keyed attachment.sha256.<digest>.
  try {
    const sql = sqlHelper(driver);
    const rows = await sql.query(
      `SELECT obj_id, slot_key FROM metadata_slots WHERE company_id = ${sql.mark(book.companyId)} AND obj_type = 'transaction' AND slot_key LIKE 'attachment.sha256.%' ORDER BY obj_id, slot_key`,
    );
    const byTx = new Map(entries.map((entry) => [entry.txId, entry]));
    for (const row of rows) {
      const entry = byTx.get(String(row.obj_id));
      const key = String(row.slot_key);
      if (!entry) continue;
      const digest = key.slice("attachment.sha256.".length);
      if (!entry.attachments.includes(digest)) entry.attachments.push(digest);
    }
  } catch {
    // metadata slots are core, but keep the report resilient
  }
  const fallbackDate = effectiveTo ?? fromDate ?? (await maxPostDate(driver, book, statuses)) ?? "1970-01-01";
  return {
    reportType: "journal-register",
    title: titleOr(defaultTitle("journal-register"), options.title),
    generatedAt: validateGeneratedAt(options.generatedAt, fallbackDate),
    scope: scopeInfo(book),
    currency,
    fromDate,
    toDate: effectiveTo,
    asOf,
    statuses,
    entries,
    totals: {
      count: entries.length,
      debitTotal: wire(totalDebit),
      creditTotal: wire(totalCredit),
    },
  };
}

function parseJsonValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/** 7. WORM Provenance Verification Certificate. */
export async function buildWormCertificatePayload(
  driver: StoreDriver,
  scope: ReportScope,
  options: ReportOptions = {},
): Promise<WormCertificatePayload> {
  const book = await resolveBook(driver, scope);
  const errors: Array<{ code: string; seqNo?: number; message: string }> = [];
  const addError = (code: string, message: string, seqNo?: number): void => {
    errors.push({ code, message, ...(seqNo !== undefined ? { seqNo } : {}) });
  };
  const bookSql = sqlHelper(driver);
  const bookRows = await bookSql.query<{ worm_seq_no: unknown; worm_head_hash: unknown }>(
    `SELECT worm_seq_no, worm_head_hash FROM books WHERE id = ${bookSql.mark(book.id)} AND company_id = ${bookSql.mark(book.companyId)} LIMIT 1`,
  );
  const headSeqNo = toNumber(bookRows[0]?.worm_seq_no, 0);
  const headHash = String(bookRows[0]?.worm_head_hash ?? GENESIS_HASH);
  let mode: string | null = null;
  let enabled: boolean | null = null;
  let bucket: string | null = null;
  let prefix: string | null = null;
  let lockMode: string | null = null;
  let retentionDays: number | null = null;
  try {
    const sql = sqlHelper(driver);
    const rows = await sql.query(
      `SELECT worm_enabled, worm_mode, worm_bucket, worm_prefix, worm_lock_mode, worm_retention_days FROM companies WHERE id = ${sql.mark(book.companyId)} LIMIT 1`,
    );
    if (rows[0]) {
      const row = rows[0];
      enabled = boolOf(row.worm_enabled);
      mode = strOrNull(row.worm_mode);
      bucket = strOrNull(row.worm_bucket);
      prefix = strOrNull(row.worm_prefix);
      lockMode = strOrNull(row.worm_lock_mode);
      retentionDays = row.worm_retention_days === null || row.worm_retention_days === undefined ? null : toNumber(row.worm_retention_days);
    }
  } catch {
    // multi-company module may be absent
  }
  let tablePresent = true;
  let rawRows: Array<Record<string, unknown>> = [];
  try {
    const sql = sqlHelper(driver);
    rawRows = await sql.query(
      `SELECT seq_no, event_type, obj_id, payload_sha256, prev_entry_hash, entry_hash, occurred_at, entry_json, signatures_json, s3_bucket, s3_key, s3_version_id, s3_etag, s3_last_modified, retention_mode, retain_until, status, archived_at, verified_at FROM worm_archives WHERE company_id = ${sql.mark(book.companyId)} AND book_id = ${sql.mark(book.id)} ORDER BY seq_no, id`,
    );
  } catch {
    tablePresent = false;
  }
  const parsedEntries: Array<{ entry: WormCertificateEntry; canonical: Record<string, unknown> | null }> = [];
  const entriesWithErrors = new Set<number>();
  for (let index = 0; index < rawRows.length; index += 1) {
    const row = rawRows[index]!;
    const canonicalRaw = parseJsonValue(row.entry_json);
    const canonical =
      canonicalRaw && typeof canonicalRaw === "object" && !Array.isArray(canonicalRaw)
        ? (canonicalRaw as Record<string, unknown>)
        : null;
    const seqNo = toNumber(canonical?.seqNo ?? row.seq_no, index + 1);
    const eventType = String(canonical?.eventType ?? row.event_type ?? "");
    const entryHash = String(canonical?.entryHash ?? row.entry_hash ?? "");
    const prevEntryHash = strOrNull(canonical?.prevEntryHash ?? row.prev_entry_hash);
    const payloadSha256 = String(canonical?.payloadSha256 ?? row.payload_sha256 ?? "");
    const signaturesRaw = parseJsonValue(canonical?.signatures ?? row.signatures_json);
    const signatures = Array.isArray(signaturesRaw)
      ? signaturesRaw
          .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item))
          .map((item) => ({ alg: String(item.alg ?? ""), keyId: String(item.keyId ?? "") }))
      : [];
    const entry: WormCertificateEntry = {
      seqNo,
      eventType,
      objId: strOrNull(canonical?.objId ?? row.obj_id),
      occurredAt: strOrNull(canonical?.occurredAt ?? row.occurred_at),
      entryHash,
      prevEntryHash,
      payloadSha256,
      signatures,
      s3Bucket: strOrNull(row.s3_bucket),
      s3Key: strOrNull(row.s3_key),
      s3VersionId: strOrNull(row.s3_version_id),
      s3Etag: strOrNull(row.s3_etag),
      s3LastModified: strOrNull(row.s3_last_modified),
      retentionMode: strOrNull(row.retention_mode),
      retainUntil: strOrNull(row.retain_until),
      status: String(row.status ?? "pending"),
      archivedAt: strOrNull(row.archived_at),
      verifiedAt: strOrNull(row.verified_at),
    };
    parsedEntries.push({ entry, canonical });
    const expectedSeq = index + 1;
    const entryHasError = (() => {
      let bad = false;
      if (canonical) {
        if (canonical.seqNo !== undefined && toNumber(canonical.seqNo) !== toNumber(row.seq_no)) {
          addError("E_DB_MISMATCH", "worm_archives row seq_no differs from signed canonical entry", seqNo);
          bad = true;
        }
        if (canonical.eventType !== undefined && String(canonical.eventType) !== String(row.event_type)) {
          addError("E_DB_MISMATCH", "worm_archives row event_type differs from signed canonical entry", seqNo);
          bad = true;
        }
        if (canonical.payloadSha256 !== undefined && String(canonical.payloadSha256) !== String(row.payload_sha256)) {
          addError("E_DB_MISMATCH", "worm_archives row payload_sha256 differs from signed canonical entry", seqNo);
          bad = true;
        }
        if (canonical.entryHash !== undefined && String(canonical.entryHash) !== String(row.entry_hash)) {
          addError("E_DB_MISMATCH", "worm_archives row entry_hash differs from signed canonical entry", seqNo);
          bad = true;
        }
        if (
          canonical.prevEntryHash !== undefined &&
          strOrNull(canonical.prevEntryHash) !== strOrNull(row.prev_entry_hash)
        ) {
          addError("E_DB_MISMATCH", "worm_archives row prev_entry_hash differs from signed canonical entry", seqNo);
          bad = true;
        }
      }
      if (seqNo !== expectedSeq) {
        addError("E_CHAIN_SEQUENCE", `expected seqNo ${expectedSeq}, found ${seqNo}`, seqNo);
        bad = true;
      }
      const previousHash = index === 0 ? GENESIS_HASH : parsedEntries[index - 1]!.entry.entryHash;
      if ((prevEntryHash ?? GENESIS_HASH) !== previousHash) {
        addError("E_CHAIN_LINK", `prevEntryHash does not link to entry ${expectedSeq - 1}`, seqNo);
        bad = true;
      }
      if (!HASH_RE.test(entryHash)) {
        addError("E_CHAIN_HASH", `entryHash is not a 64-hex SHA-256 digest`, seqNo);
        bad = true;
      }
      if (!HASH_RE.test(payloadSha256)) {
        addError("E_CHAIN_HASH", `payloadSha256 is not a 64-hex SHA-256 digest`, seqNo);
        bad = true;
      }
      const hasEd = signatures.some((signature) => signature.alg.toLowerCase() === "ed25519");
      const hasMl = signatures.some((signature) => signature.alg.toLowerCase() === "ml-dsa-65");
      if (!hasEd || !hasMl) {
        addError("E_SIG_MISSING", `entry is missing hybrid signatures (ed25519=${hasEd}, ml-dsa-65=${hasMl})`, seqNo);
        bad = true;
      }
      if (entry.status !== "archived" && entry.status !== "verified") {
        addError("E_WORM_STATUS", `archive status "${entry.status}" is not archived/verified`, seqNo);
        bad = true;
      }
      if (!entry.retainUntil || !entry.retentionMode) {
        addError("E_RETENTION_MISSING", "S3 Object Lock retention receipt is incomplete", seqNo);
        bad = true;
      }
      return bad;
    })();
    if (entryHasError) entriesWithErrors.add(seqNo);
  }
  const lastEntry = parsedEntries.length > 0 ? parsedEntries[parsedEntries.length - 1]!.entry : null;
  const lastSeq = lastEntry?.seqNo ?? 0;
  const lastHash = lastEntry?.entryHash ?? GENESIS_HASH;
  if (headSeqNo !== lastSeq || headHash !== lastHash) {
    addError(
      "E_BOOK_HEAD",
      `books worm head (seq ${headSeqNo}, ${headHash}) differs from verified chain (seq ${lastSeq}, ${lastHash})`,
    );
  }
  let verification: Record<string, unknown> | null = null;
  if (options.wormVerify && (rawRows.length > 0 || headSeqNo > 0)) {
    try {
      const result = await options.wormVerify({ companyId: book.companyId, bookId: book.id });
      verification = result;
      if (result && result.ok === false) {
        addError("E_WORM_VERIFY", "WORM verification reported failure");
      }
    } catch (error) {
      const record = error as { code?: unknown; message?: unknown };
      const code = typeof record?.code === "string" ? record.code : "E_WORM_VERIFY_FAILED";
      const message = typeof record?.message === "string" ? record.message : String(error);
      addError("E_WORM_VERIFY", `${code}: ${message}`);
      verification = { ok: false, code, error: message };
    }
  }
  const entryCount = parsedEntries.length;
  const verifiedEntries = Math.max(0, entryCount - entriesWithErrors.size);
  const status: WormCertificatePayload["status"] =
    errors.length > 0 ? "failed" : entryCount > 0 ? "enabled" : "not-enabled";
  if (!tablePresent && (headSeqNo > 0 || headHash !== GENESIS_HASH)) {
    addError("E_WORM_TABLE_MISSING", "WORM archive table is absent but the book declares a chain head");
  }
  return {
    reportType: "worm-certificate",
    title: titleOr(defaultTitle("worm-certificate"), options.title),
    generatedAt: validateGeneratedAt(options.generatedAt, options.asOf ?? "1970-01-01"),
    scope: scopeInfo(book),
    status: errors.length > 0 ? "failed" : status,
    mode,
    bucket,
    prefix,
    lockMode,
    retentionDays,
    chain: {
      genesisHash: GENESIS_HASH,
      rootHash: lastHash,
      headSeqNo,
      headHash,
      entryCount,
      verifiedEntries,
      errors,
    },
    entries: parsedEntries.map((item) => item.entry),
    verification,
  };
}

export async function buildReportPayload(
  driver: StoreDriver,
  type: ReportType,
  scope: ReportScope,
  options: ReportOptions = {},
): Promise<ReportPayload> {
  if (!REPORT_TYPES.includes(type)) {
    throw new ReportError(
      "E_CLI_ARGS",
      `unknown report type "${String(type)}" (expected: ${REPORT_TYPES.join(", ")})`,
    );
  }
  switch (type) {
    case "trial-balance":
      return buildTrialBalancePayload(driver, scope, options);
    case "gl-detail":
      return buildGlDetailPayload(driver, scope, options);
    case "income-statement":
      return buildIncomeStatementPayload(driver, scope, options);
    case "balance-sheet":
      return buildBalanceSheetPayload(driver, scope, options);
    case "cash-flow":
      return buildCashFlowPayload(driver, scope, options);
    case "journal-register":
      return buildJournalRegisterPayload(driver, scope, options);
    case "worm-certificate":
      return buildWormCertificatePayload(driver, scope, options);
  }
}
