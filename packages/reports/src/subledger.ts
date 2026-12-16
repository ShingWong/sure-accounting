// SPDX-License-Identifier: MIT
// Subledger report projections (AR/AP aging, vendor 1099/tax summary,
// budget-vs-actual). Queries are strictly company/book scoped, money is
// exact BigInt rational, and missing subledger tables fail closed with a
// clear E_CLI_ARGS diagnostic.

import type { StoreDriver } from "@shing.wong/sure-store";
import { ReportError } from "./errors.js";
import { add, neg, rat, ratFromWire, ratToWire, sub, ZERO, type Rat, type RationalWire } from "./rational.js";
import type {
  AgingReportPayload,
  AgingReportRow,
  BudgetVariancePayload,
  BudgetVarianceRow,
  ReportCurrencyInfo,
  ReportOptions,
  ReportScope,
  ReportScopeInfo,
  VendorTaxPayload,
  VendorTaxSummaryRow,
} from "./types.js";

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_TS_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const MAX_REPORT_ROWS_DEFAULT = 200_000;

interface Sql {
  mark(value: string | number | boolean): string;
  query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string): Promise<T[]>;
  params: Array<string | number | boolean>;
}

function sqlHelper(driver: StoreDriver): Sql {
  const params: Array<string | number | boolean> = [];
  return {
    params,
    mark(value: string | number | boolean): string {
      const bound = typeof value === "boolean" ? (driver.engineName === "postgres" ? value : value ? 1 : 0) : value;
      params.push(bound);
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
    if (!Number.isSafeInteger(value)) throw new ReportError("E_REPORT_NUMERIC", "unsafe integer in subledger report row");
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

function assertIsoDate(value: string, label: string): string {
  const match = ISO_DATE_RE.exec(value);
  if (!match) throw new ReportError("E_CLI_ARGS", `${label} must be a real calendar date in YYYY-MM-DD form`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(0);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCFullYear(year, month - 1, day);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw new ReportError("E_CLI_ARGS", `${label} "${value}" is not a valid Gregorian date`);
  }
  return value;
}

function validateGeneratedAt(value: string | undefined, fallback: string): string {
  if (value === undefined || value === "") {
    return assertIsoDate(fallback.slice(0, 10), "generatedAt fallback");
  }
  const trimmed = value.trim();
  if (ISO_DATE_RE.test(trimmed) && trimmed.length === 10) return assertIsoDate(trimmed, "generatedAt");
  const match = ISO_TS_RE.exec(trimmed);
  if (!match) throw new ReportError("E_CLI_ARGS", "generatedAt must be a strict ISO-8601 date or timestamp");
  assertIsoDate(`${match[1]}-${match[2]}-${match[3]}`, "generatedAt");
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (hour > 23 || minute > 59 || second > 59 || Number.isNaN(Date.parse(trimmed))) {
    throw new ReportError("E_CLI_ARGS", "generatedAt is not a valid ISO-8601 timestamp");
  }
  return trimmed;
}

function titleOr(base: string, override: string | undefined): string {
  if (override === undefined || override.trim() === "") return base;
  const title = override.trim();
  if ([...title].length > 200 || /[\u0000-\u001f\u007f]/.test(title)) {
    throw new ReportError("E_CLI_ARGS", "report title must be at most 200 characters with no control characters");
  }
  return title;
}

function reportRowCeiling(): number {
  const raw = Number(process.env.SURE_ACCOUNTING_REPORT_MAX_ROWS ?? MAX_REPORT_ROWS_DEFAULT);
  return Number.isInteger(raw) && raw > 0 ? raw : MAX_REPORT_ROWS_DEFAULT;
}

async function requireTable(driver: StoreDriver, table: string): Promise<void> {
  try {
    await driver.query(`SELECT 1 AS ok FROM "${table}" LIMIT 0`);
  } catch {
    throw new ReportError(
      "E_CLI_ARGS",
      `report requires the subledgers schema module (missing table "${table}"); run db migrate --modules subledgers`,
    );
  }
}

interface BookInfo {
  id: string;
  companyId: string;
  name: string;
}

async function resolveBook(driver: StoreDriver, scope: ReportScope): Promise<BookInfo> {
  if (!scope || typeof scope.companyId !== "string" || scope.companyId.trim() === "") {
    throw new ReportError("E_CLI_ARGS", "report scope requires companyId");
  }
  const sql = sqlHelper(driver);
  const query =
    scope.bookId !== undefined && scope.bookId !== null && scope.bookId !== ""
      ? `SELECT id, company_id, name FROM books WHERE company_id = ${sql.mark(scope.companyId)} AND id = ${sql.mark(scope.bookId)} LIMIT 1`
      : `SELECT id, company_id, name FROM books WHERE company_id = ${sql.mark(scope.companyId)} ORDER BY created_at, id LIMIT 1`;
  const rows = await sql.query<{ id: string; company_id: string; name: string }>(query);
  const row = rows[0];
  if (!row) {
    throw new ReportError("E_COMPANY_NOT_FOUND", `book${scope.bookId ? ` "${scope.bookId}"` : ""} does not exist in company "${scope.companyId}"`);
  }
  return { id: String(row.id), companyId: String(row.company_id), name: String(row.name) };
}

function scopeInfo(book: BookInfo): ReportScopeInfo {
  return { companyId: book.companyId, bookId: book.id, bookName: book.name };
}

interface Commodity {
  id: string;
  mnemonic: string;
  fraction: bigint;
}

async function loadCommodities(driver: StoreDriver, companyId: string): Promise<Commodity[]> {
  const sql = sqlHelper(driver);
  const rows = await sql.query<Record<string, unknown>>(
    `SELECT id, mnemonic, fraction FROM commodities WHERE company_id = ${sql.mark(companyId)} ORDER BY mnemonic, id`,
  );
  return rows.map((row) => ({
    id: String(row.id),
    mnemonic: String(row.mnemonic),
    fraction: toBigInt(row.fraction ?? 100),
  }));
}

function decimalsFor(fraction: bigint): number {
  let f = fraction > 0n ? fraction : 100n;
  let decimals = 0;
  while (f > 1n && f % 10n === 0n && decimals < 18) {
    f /= 10n;
    decimals += 1;
  }
  return decimals;
}

function currencyInfo(commodity: Commodity): ReportCurrencyInfo {
  return {
    id: commodity.id,
    mnemonic: commodity.mnemonic,
    fraction: commodity.fraction.toString(),
    decimals: decimalsFor(commodity.fraction),
  };
}

async function resolveCurrencyForReport(
  driver: StoreDriver,
  book: BookInfo,
  requested: string | undefined,
  usedIds: ReadonlySet<string>,
): Promise<{ currency: ReportCurrencyInfo; currencyId: string }> {
  const commodities = await loadCommodities(driver, book.companyId);
  if (requested && requested.trim() !== "") {
    const needle = requested.trim();
    const found = commodities.find(
      (item) => item.id === needle || item.mnemonic.toUpperCase() === needle.toUpperCase(),
    );
    if (!found) throw new ReportError("E_COMPANY_NOT_FOUND", `currency "${needle}" does not exist in company "${book.companyId}"`);
    return { currency: currencyInfo(found), currencyId: found.id };
  }
  if (usedIds.size > 1) {
    const names = [...usedIds].map((id) => commodities.find((item) => item.id === id)?.mnemonic ?? id).sort();
    throw new ReportError(
      "E_CLI_ARGS",
      `subledger report spans multiple currencies (${names.join(", ")}); pass currency explicitly`,
    );
  }
  if (usedIds.size === 1) {
    const id = [...usedIds][0]!;
    const found = commodities.find((item) => item.id === id);
    if (found) return { currency: currencyInfo(found), currencyId: found.id };
    return {
      currency: { id, mnemonic: id, fraction: "100", decimals: 2 },
      currencyId: id,
    };
  }
  // Fall back to company base currency / first currency commodity.
  let baseCode: string | undefined;
  try {
    const sql = sqlHelper(driver);
    const rows = await sql.query<{ base_currency_code: string }>(
      `SELECT base_currency_code FROM companies WHERE id = ${sql.mark(book.companyId)} LIMIT 1`,
    );
    if (rows[0]?.base_currency_code) baseCode = String(rows[0].base_currency_code).toUpperCase();
  } catch {
    // multi-company schema absent
  }
  if (baseCode) {
    const found = commodities.find((item) => item.mnemonic.toUpperCase() === baseCode);
    if (found) return { currency: currencyInfo(found), currencyId: found.id };
  }
  const first = commodities.find((item) => item.mnemonic.length === 3) ?? commodities[0];
  if (!first) {
    return {
      currency: { id: "USD", mnemonic: "USD", fraction: "100", decimals: 2 },
      currencyId: "USD",
    };
  }
  return { currency: currencyInfo(first), currencyId: first.id };
}

function wire(value: Rat): RationalWire {
  return ratToWire(value);
}

function ledgerRat(num: unknown, denom: unknown): Rat {
  const d = toBigInt(denom);
  if (d <= 0n) throw new ReportError("E_REPORT_NUMERIC", "subledger monetary denominator must be positive");
  return rat(toBigInt(num), d);
}

function daysBetween(from: string, to: string): number {
  const start = Date.parse(`${from}T00:00:00.000Z`);
  const end = Date.parse(`${to}T00:00:00.000Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    throw new ReportError("E_CLI_ARGS", "invalid date range in aging report");
  }
  return Math.round((end - start) / 86_400_000);
}

function agingBucket(ageDays: number): AgingReportRow["bucket"] {
  if (ageDays <= 0) return "current";
  if (ageDays <= 30) return "1_30";
  if (ageDays <= 60) return "31_60";
  if (ageDays <= 90) return "61_90";
  return "90_plus";
}

function agingBaseTitle(reportType: "ar-aging" | "ap-aging"): string {
  return reportType === "ar-aging" ? "Accounts Receivable Aging" : "Accounts Payable Aging";
}

export async function buildAgingReportPayload(
  driver: StoreDriver,
  scope: ReportScope,
  options: ReportOptions = {},
  reportType: "ar-aging" | "ap-aging" = "ar-aging",
): Promise<AgingReportPayload> {
  const book = await resolveBook(driver, scope);
  await requireTable(driver, "invoices");
  await requireTable(driver, "invoice_payments");
  const docType = reportType === "ar-aging" ? "invoice" : "bill";
  const contactTable = reportType === "ar-aging" ? "customers" : "vendors";
  await requireTable(driver, contactTable);
  const commodities = await loadCommodities(driver, book.companyId);
  let requestedCurrencyId: string | null = null;
  if (options.currency && options.currency.trim() !== "") {
    const needle = options.currency.trim();
    const found = commodities.find(
      (item) => item.id === needle || item.mnemonic.toUpperCase() === needle.toUpperCase(),
    );
    if (!found) throw new ReportError("E_COMPANY_NOT_FOUND", `currency "${needle}" does not exist in company "${book.companyId}"`);
    requestedCurrencyId = found.id;
  }
  let asOf = options.asOf ? assertIsoDate(options.asOf, "asOf") : null;
  if (!asOf) {
    const latestSql = sqlHelper(driver);
    const rows = await latestSql.query<{ max_date: string | null }>(
      `SELECT MAX(issue_date) AS max_date FROM invoices WHERE company_id = ${latestSql.mark(book.companyId)} AND book_id = ${latestSql.mark(book.id)} AND doc_type = ${latestSql.mark(docType)}`,
    );
    asOf = rows[0]?.max_date ? String(rows[0].max_date) : "1970-01-01";
  }
  const invoiceSql = sqlHelper(driver);
  let query = `SELECT id, number, contact_id, issue_date, due_date, currency_id, total_num, total_denom FROM invoices WHERE company_id = ${invoiceSql.mark(book.companyId)} AND book_id = ${invoiceSql.mark(book.id)} AND doc_type = ${invoiceSql.mark(docType)} AND status IN ('posted', 'paid') AND issue_date <= ${invoiceSql.mark(asOf)}`;
  if (requestedCurrencyId) query += ` AND currency_id = ${invoiceSql.mark(requestedCurrencyId)}`;
  query += " ORDER BY due_date, number, id";
  const invoiceRows = await invoiceSql.query<Record<string, unknown>>(query);
  const currencyIds = new Set(invoiceRows.map((row) => String(row.currency_id)));
  const { currency, currencyId } = await resolveCurrencyForReport(
    driver,
    book,
    requestedCurrencyId ? requestedCurrencyId : options.currency,
    new Set(requestedCurrencyId ? [requestedCurrencyId] : currencyIds),
  );
  const rows: AgingReportRow[] = [];
  let current = ZERO;
  let days1to30 = ZERO;
  let days31to60 = ZERO;
  let days61to90 = ZERO;
  let days90plus = ZERO;
  let outstandingTotal = ZERO;
  for (const row of invoiceRows) {
    const invoiceId = String(row.id);
    const total = ledgerRat(row.total_num, row.total_denom);
    const paySql = sqlHelper(driver);
    const paymentRows = await paySql.query<{ amount_num: unknown; amount_denom: unknown }>(
      `SELECT amount_num, amount_denom FROM invoice_payments WHERE invoice_id = ${paySql.mark(invoiceId)} AND company_id = ${paySql.mark(book.companyId)} AND gl_tx_id IS NOT NULL AND payment_date <= ${paySql.mark(asOf)}`,
    );
    let paid = ZERO;
    for (const payment of paymentRows) paid = add(paid, ledgerRat(payment.amount_num, payment.amount_denom));
    const outstanding = sub(total, paid);
    if (outstanding.num <= 0n) continue;
    const dueDate = String(row.due_date);
    const ageDays = Math.max(0, daysBetween(dueDate, asOf));
    const bucket = agingBucket(ageDays);
    const contactSql = sqlHelper(driver);
    const contactRows = await contactSql.query<{ name: string }>(
      `SELECT name FROM "${contactTable}" WHERE id = ${contactSql.mark(String(row.contact_id))} AND company_id = ${contactSql.mark(book.companyId)}`,
    );
    rows.push({
      invoiceId,
      number: String(row.number),
      contactName: String(contactRows[0]?.name ?? ""),
      issueDate: String(row.issue_date),
      dueDate,
      outstanding: wire(outstanding),
      ageDays,
      bucket,
    });
    outstandingTotal = add(outstandingTotal, outstanding);
    if (bucket === "current") current = add(current, outstanding);
    else if (bucket === "1_30") days1to30 = add(days1to30, outstanding);
    else if (bucket === "31_60") days31to60 = add(days31to60, outstanding);
    else if (bucket === "61_90") days61to90 = add(days61to90, outstanding);
    else days90plus = add(days90plus, outstanding);
  }
  const maxRows = reportRowCeiling();
  if (rows.length > maxRows) throw new ReportError("E_CLI_ARGS", `aging row count exceeds limit ${maxRows}`);
  return {
    reportType,
    title: titleOr(agingBaseTitle(reportType), options.title),
    generatedAt: validateGeneratedAt(options.generatedAt, asOf),
    scope: scopeInfo(book),
    currency,
    asOf,
    rows,
    totals: {
      current: wire(current),
      days1to30: wire(days1to30),
      days31to60: wire(days31to60),
      days61to90: wire(days61to90),
      days90plus: wire(days90plus),
      outstanding: wire(outstandingTotal),
    },
  };
}

export async function buildVendorTaxPayload(
  driver: StoreDriver,
  scope: ReportScope,
  options: ReportOptions = {},
): Promise<VendorTaxPayload> {
  const book = await resolveBook(driver, scope);
  await requireTable(driver, "vendors");
  await requireTable(driver, "invoices");
  await requireTable(driver, "invoice_payments");
  const year = options.year === undefined ? Number(new Date().toISOString().slice(0, 4)) : Number(options.year);
  if (!Number.isInteger(year) || year < 1900 || year > 9999) {
    throw new ReportError("E_CLI_ARGS", "vendor-tax year must be an integer between 1900 and 9999");
  }
  const startDate = `${String(year).padStart(4, "0")}-01-01`;
  const endDate = `${String(year).padStart(4, "0")}-12-31`;
  const commodities = await loadCommodities(driver, book.companyId);
  let requestedCurrencyId: string | null = null;
  if (options.currency && options.currency.trim() !== "") {
    const needle = options.currency.trim();
    const found = commodities.find(
      (item) => item.id === needle || item.mnemonic.toUpperCase() === needle.toUpperCase(),
    );
    if (!found) throw new ReportError("E_COMPANY_NOT_FOUND", `currency "${needle}" does not exist in company "${book.companyId}"`);
    requestedCurrencyId = found.id;
  }
  const vendorsSql = sqlHelper(driver);
  const vendorRows = await vendorsSql.query<Record<string, unknown>>(
    `SELECT id, name, tax_id FROM vendors WHERE company_id = ${vendorsSql.mark(book.companyId)} AND book_id = ${vendorsSql.mark(book.id)} AND is_1099 = ${vendorsSql.mark(true)} ORDER BY name, id`,
  );
  const billSql = sqlHelper(driver);
  let billQuery = `SELECT id, contact_id, currency_id, total_num, total_denom FROM invoices WHERE company_id = ${billSql.mark(book.companyId)} AND book_id = ${billSql.mark(book.id)} AND doc_type = 'bill' AND status IN ('posted', 'paid') AND issue_date >= ${billSql.mark(startDate)} AND issue_date <= ${billSql.mark(endDate)}`;
  if (requestedCurrencyId) billQuery += ` AND currency_id = ${billSql.mark(requestedCurrencyId)}`;
  const billRows = await billSql.query<Record<string, unknown>>(billQuery);
  const currencyIds = new Set(billRows.map((row) => String(row.currency_id)));
  const { currency } = await resolveCurrencyForReport(
    driver,
    book,
    requestedCurrencyId ? requestedCurrencyId : options.currency,
    new Set(requestedCurrencyId ? [requestedCurrencyId] : currencyIds),
  );
  const rows: VendorTaxSummaryRow[] = [];
  let totalBilled = ZERO;
  let totalPaid = ZERO;
  for (const vendor of vendorRows) {
    const vendorId = String(vendor.id);
    const vendorBills = billRows.filter((bill) => String(bill.contact_id) === vendorId);
    if (vendorBills.length === 0) continue;
    let billed = ZERO;
    let paid = ZERO;
    let paymentCount = 0;
    for (const bill of vendorBills) {
      billed = add(billed, ledgerRat(bill.total_num, bill.total_denom));
      const paySql = sqlHelper(driver);
      const payments = await paySql.query<{ amount_num: unknown; amount_denom: unknown }>(
        `SELECT amount_num, amount_denom FROM invoice_payments WHERE invoice_id = ${paySql.mark(String(bill.id))} AND company_id = ${paySql.mark(book.companyId)} AND gl_tx_id IS NOT NULL AND payment_date >= ${paySql.mark(startDate)} AND payment_date <= ${paySql.mark(endDate)}`,
      );
      paymentCount += payments.length;
      for (const payment of payments) paid = add(paid, ledgerRat(payment.amount_num, payment.amount_denom));
    }
    const taxId = vendor.tax_id == null ? null : String(vendor.tax_id);
    rows.push({
      vendorId,
      name: String(vendor.name),
      taxIdLast4: taxId ? taxId.slice(-4) : null,
      billCount: vendorBills.length,
      paymentCount,
      totalBilled: wire(billed),
      totalPaid: wire(paid),
    });
    totalBilled = add(totalBilled, billed);
    totalPaid = add(totalPaid, paid);
  }
  const maxRows = reportRowCeiling();
  if (rows.length > maxRows) throw new ReportError("E_CLI_ARGS", `vendor-tax row count exceeds limit ${maxRows}`);
  return {
    reportType: "vendor-tax",
    title: titleOr("Vendor 1099 / Tax Summary", options.title),
    generatedAt: validateGeneratedAt(options.generatedAt, endDate),
    scope: scopeInfo(book),
    currency,
    year,
    rows,
    totals: { totalBilled: wire(totalBilled), totalPaid: wire(totalPaid) },
  };
}

function periodToRange(period: string): { fromDate: string; toDate: string } {
  if (/^\d{4}$/.test(period)) return { fromDate: `${period}-01-01`, toDate: `${period}-12-31` };
  const year = Number(period.slice(0, 4));
  const month = Number(period.slice(5, 7));
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return { fromDate: `${period}-01`, toDate: `${period}-${String(lastDay).padStart(2, "0")}` };
}

export async function buildBudgetVariancePayload(
  driver: StoreDriver,
  scope: ReportScope,
  options: ReportOptions = {},
): Promise<BudgetVariancePayload> {
  const book = await resolveBook(driver, scope);
  await requireTable(driver, "budgets");
  await requireTable(driver, "budget_amounts");
  const budgetId = options.budgetId?.trim();
  if (!budgetId) throw new ReportError("E_CLI_ARGS", "budget-variance report requires budgetId (--budget-id)");
  const budgetSql = sqlHelper(driver);
  const budgetRows = await budgetSql.query<Record<string, unknown>>(
    `SELECT id, name, fiscal_year FROM budgets WHERE id = ${budgetSql.mark(budgetId)} AND company_id = ${budgetSql.mark(book.companyId)} AND book_id = ${budgetSql.mark(book.id)}`,
  );
  if (!budgetRows[0]) throw new ReportError("E_COMPANY_NOT_FOUND", `budget "${budgetId}" does not exist in the active book`);
  const budget = budgetRows[0];
  const fiscalYear = toNumber(budget.fiscal_year, 1970);
  const amountSql = sqlHelper(driver);
  const amountRows = await amountSql.query<Record<string, unknown>>(
    `SELECT * FROM budget_amounts WHERE budget_id = ${amountSql.mark(budgetId)} AND company_id = ${amountSql.mark(book.companyId)} ORDER BY period, account_id, id`,
  );
  const accountSql = sqlHelper(driver);
  const accountRows = await accountSql.query<Record<string, unknown>>(
    `SELECT id, code, name, account_type, normal_balance, commodity_id FROM accounts WHERE company_id = ${accountSql.mark(book.companyId)} AND book_id = ${accountSql.mark(book.id)}`,
  );
  const accountMap = new Map(accountRows.map((row) => [String(row.id), row]));
  const commodities = await loadCommodities(driver, book.companyId);
  let requestedCurrencyId: string | null = null;
  if (options.currency && options.currency.trim() !== "") {
    const needle = options.currency.trim();
    const found = commodities.find(
      (item) => item.id === needle || item.mnemonic.toUpperCase() === needle.toUpperCase(),
    );
    if (!found) throw new ReportError("E_COMPANY_NOT_FOUND", `currency "${needle}" does not exist in company "${book.companyId}"`);
    requestedCurrencyId = found.id;
  }
  const fromDate = options.fromDate ? assertIsoDate(options.fromDate, "fromDate") : null;
  const toDate = options.toDate ? assertIsoDate(options.toDate, "toDate") : null;
  if (fromDate && toDate && fromDate > toDate) throw new ReportError("E_CLI_ARGS", "fromDate must not be after toDate");
  const currencyIds = new Set<string>();
  const rows: BudgetVarianceRow[] = [];
  for (const amountRow of amountRows) {
    const account = accountMap.get(String(amountRow.account_id));
    if (!account) continue;
    const currencyId = String(account.commodity_id);
    if (requestedCurrencyId && currencyId !== requestedCurrencyId) continue;
    currencyIds.add(currencyId);
    const period = String(amountRow.period);
    const range = periodToRange(period);
    const rangeFrom = fromDate ?? range.fromDate;
    const rangeTo = toDate ?? range.toDate;
    const actualSql = sqlHelper(driver);
    let actualQuery = `SELECT s.value_num, s.value_denom FROM splits s JOIN transactions t ON t.id = s.tx_id WHERE t.company_id = ${actualSql.mark(book.companyId)} AND t.book_id = ${actualSql.mark(book.id)} AND t.status = ${actualSql.mark("posted")} AND s.account_id = ${actualSql.mark(String(amountRow.account_id))} AND t.post_date >= ${actualSql.mark(rangeFrom)} AND t.post_date <= ${actualSql.mark(rangeTo)}`;
    if (amountRow.cost_center_id) {
      actualQuery += ` AND EXISTS (SELECT 1 FROM metadata_slots m WHERE m.obj_type = 'transaction' AND m.obj_id = t.id AND m.slot_key = 'dim.cost_center' AND (m.guid_val = ${actualSql.mark(String(amountRow.cost_center_id))} OR m.string_val = ${actualSql.mark(String(amountRow.cost_center_id))}))`;
    }
    if (amountRow.job_id) {
      actualQuery += ` AND EXISTS (SELECT 1 FROM metadata_slots m WHERE m.obj_type = 'transaction' AND m.obj_id = t.id AND m.slot_key = 'dim.job' AND (m.guid_val = ${actualSql.mark(String(amountRow.job_id))} OR m.string_val = ${actualSql.mark(String(amountRow.job_id))}))`;
    }
    const splitRows = await actualSql.query<{ value_num: unknown; value_denom: unknown }>(actualQuery);
    let actual = ZERO;
    for (const split of splitRows) {
      const value = ledgerRat(split.value_num, split.value_denom);
      const signed = String(account.normal_balance) === "CREDIT" ? neg(value) : value;
      actual = add(actual, signed);
    }
    const budgetAmount = ledgerRat(amountRow.amount_num, amountRow.amount_denom);
    rows.push({
      accountId: String(amountRow.account_id),
      code: strOrNull(account.code),
      name: String(account.name),
      accountType: String(account.account_type),
      period,
      costCenterId: amountRow.cost_center_id == null ? null : String(amountRow.cost_center_id),
      jobId: amountRow.job_id == null ? null : String(amountRow.job_id),
      budget: wire(budgetAmount),
      actual: wire(actual),
      variance: wire(sub(budgetAmount, actual)),
    });
  }
  const { currency } = await resolveCurrencyForReport(
    driver,
    book,
    requestedCurrencyId ? requestedCurrencyId : options.currency,
    new Set(requestedCurrencyId ? [requestedCurrencyId] : currencyIds),
  );
  let totalBudget = ZERO;
  let totalActual = ZERO;
  let totalVariance = ZERO;
  for (const row of rows) {
    totalBudget = add(totalBudget, ratFromWire(row.budget));
    totalActual = add(totalActual, ratFromWire(row.actual));
    totalVariance = add(totalVariance, ratFromWire(row.variance));
  }
  const maxRows = reportRowCeiling();
  if (rows.length > maxRows) throw new ReportError("E_CLI_ARGS", `budget-variance row count exceeds limit ${maxRows}`);
  return {
    reportType: "budget-variance",
    title: titleOr("Budget vs Actual", options.title),
    generatedAt: validateGeneratedAt(options.generatedAt, `${String(fiscalYear).padStart(4, "0")}-12-31`),
    scope: scopeInfo(book),
    currency,
    budgetId,
    budgetName: String(budget.name),
    fiscalYear,
    rows,
    totals: { budget: wire(totalBudget), actual: wire(totalActual), variance: wire(totalVariance) },
  };
}
