// SPDX-License-Identifier: MIT
// Subledger report projections (AR/AP aging, vendor 1099/tax summary,
// budget-vs-actual). Queries are strictly company/book scoped, money is
// exact BigInt rational, credit notes net aging/tax totals, closing entries
// are excluded from budget actuals, and missing tables fail closed with a
// clear E_CLI_ARGS diagnostic.

import type { StoreDriver } from "@shing.wong/sure-store";
import { ReportError } from "./errors.js";
import { add, neg, rat, ratFromWire, ratToWire, sub, ZERO, type Rat, type RationalWire } from "./rational.js";
import { fiscalYearStartMonth, loadClosingTxIds } from "./query.js";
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

function isMissingTableError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /no such table|does not exist|undefined table|relation .* does not exist/i.test(text);
}

async function requireTable(driver: StoreDriver, table: string): Promise<void> {
  try {
    await driver.query(`SELECT 1 AS ok FROM "${table}" LIMIT 0`);
  } catch (error) {
    if (!isMissingTableError(error)) throw error;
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
    `SELECT id, mnemonic, fraction FROM commodities WHERE company_id = ${sql.mark(companyId)} AND namespace = 'CURRENCY' ORDER BY mnemonic, id`,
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
  const creditType = reportType === "ar-aging" ? "credit_note" : "bill_credit";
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
    let latest = `SELECT MAX(i.issue_date) AS max_date FROM invoices i JOIN transactions t ON t.id = i.gl_tx_id WHERE i.company_id = ${latestSql.mark(book.companyId)} AND i.book_id = ${latestSql.mark(book.id)} AND i.doc_type IN (${latestSql.mark(docType)}, ${latestSql.mark(creditType)}) AND i.status IN ('posted', 'paid') AND t.company_id = ${latestSql.mark(book.companyId)} AND t.book_id = ${latestSql.mark(book.id)} AND t.status = ${latestSql.mark("posted")}`;
    if (requestedCurrencyId) latest += ` AND i.currency_id = ${latestSql.mark(requestedCurrencyId)}`;
    const rows = await latestSql.query<{ max_date: string | null }>(latest);
    asOf = rows[0]?.max_date ? String(rows[0].max_date) : "1970-01-01";
  }
  const invoiceSql = sqlHelper(driver);
  let query = `SELECT i.id, i.number, i.doc_type, i.contact_id, i.issue_date, i.due_date, i.currency_id, i.total_num, i.total_denom
    FROM invoices i JOIN transactions t ON t.id = i.gl_tx_id
    WHERE i.company_id = ${invoiceSql.mark(book.companyId)} AND i.book_id = ${invoiceSql.mark(book.id)}
      AND i.doc_type IN (${invoiceSql.mark(docType)}, ${invoiceSql.mark(creditType)})
      AND i.status IN ('posted', 'paid') AND i.issue_date <= ${invoiceSql.mark(asOf)}
      AND t.company_id = ${invoiceSql.mark(book.companyId)} AND t.book_id = ${invoiceSql.mark(book.id)} AND t.status = ${invoiceSql.mark("posted")}`;
  if (requestedCurrencyId) query += ` AND i.currency_id = ${invoiceSql.mark(requestedCurrencyId)}`;
  query += " ORDER BY i.due_date, i.number, i.id";
  const invoiceRows = await invoiceSql.query<Record<string, unknown>>(query);
  const maxRows = reportRowCeiling();
  if (invoiceRows.length > maxRows) {
    throw new ReportError("E_CLI_ARGS", `aging row count exceeds limit ${maxRows}`);
  }
  const currencyIds = new Set(invoiceRows.map((row) => String(row.currency_id)));
  const { currency } = await resolveCurrencyForReport(
    driver,
    book,
    requestedCurrencyId ? requestedCurrencyId : options.currency,
    new Set(requestedCurrencyId ? [requestedCurrencyId] : currencyIds),
  );
  // Bulk-load posted payments and contacts (no per-row N+1 queries).
  const paymentsByInvoice = new Map<string, Rat>();
  if (invoiceRows.length > 0) {
    const paySql = sqlHelper(driver);
    const ids = invoiceRows.map((row) => String(row.id));
    const companyMark = paySql.mark(book.companyId);
    const bookMark = paySql.mark(book.id);
    const statusMark = paySql.mark("posted");
    const asOfMark = paySql.mark(asOf);
    const marks = ids.map((id) => paySql.mark(id)).join(", ");
    const paymentRows = await paySql.query<{ invoice_id: string; amount_num: unknown; amount_denom: unknown }>(
      `SELECT p.invoice_id, p.amount_num, p.amount_denom FROM invoice_payments p
       JOIN transactions t ON t.id = p.gl_tx_id AND t.company_id = p.company_id AND t.book_id = p.book_id
       WHERE p.company_id = ${companyMark} AND p.book_id = ${bookMark}
         AND t.status = ${statusMark} AND p.payment_date <= ${asOfMark}
         AND p.invoice_id IN (${marks})`,
    );
    for (const payment of paymentRows) {
      const key = String(payment.invoice_id);
      paymentsByInvoice.set(
        key,
        add(paymentsByInvoice.get(key) ?? ZERO, ledgerRat(payment.amount_num, payment.amount_denom)),
      );
    }
  }
  const contactNames = new Map<string, string>();
  if (invoiceRows.length > 0) {
    const contactSql = sqlHelper(driver);
    const ids = [...new Set(invoiceRows.map((row) => String(row.contact_id)))];
    const companyMark = contactSql.mark(book.companyId);
    const bookMark = contactSql.mark(book.id);
    const marks = ids.map((id) => contactSql.mark(id)).join(", ");
    const contactRows = await contactSql.query<{ id: string; name: string }>(
      `SELECT id, name FROM "${contactTable}" WHERE company_id = ${companyMark} AND book_id = ${bookMark} AND id IN (${marks})`,
    );
    for (const row of contactRows) contactNames.set(String(row.id), String(row.name));
  }
  const rows: AgingReportRow[] = [];
  let current = ZERO;
  let days1to30 = ZERO;
  let days31to60 = ZERO;
  let days61to90 = ZERO;
  let days90plus = ZERO;
  let outstandingTotal = ZERO;
  for (const row of invoiceRows) {
    const invoiceId = String(row.id);
    const rowDocType = String(row.doc_type);
    const isCredit = rowDocType === creditType;
    const total = ledgerRat(row.total_num, row.total_denom);
    const paid = paymentsByInvoice.get(invoiceId) ?? ZERO;
    const open = sub(total, paid);
    const outstanding = isCredit ? neg(open) : open;
    if (outstanding.num === 0n) continue;
    const dueDate = String(row.due_date);
    const ageDays = Math.max(0, daysBetween(dueDate, asOf));
    const bucket = agingBucket(ageDays);
    rows.push({
      invoiceId,
      number: String(row.number),
      contactName: contactNames.get(String(row.contact_id)) ?? "",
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
  if (rows.length > maxRows) {
    throw new ReportError("E_CLI_ARGS", `aging row count exceeds limit ${maxRows}`);
  }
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
  const maxRows = reportRowCeiling();
  const vendorsSql = sqlHelper(driver);
  const vendorRows = await vendorsSql.query<Record<string, unknown>>(
    `SELECT id, name, tax_id FROM vendors WHERE company_id = ${vendorsSql.mark(book.companyId)} AND book_id = ${vendorsSql.mark(book.id)} AND is_1099 = ${vendorsSql.mark(true)} ORDER BY name, id`,
  );
  const billSql = sqlHelper(driver);
  let billQuery = `SELECT i.id, i.contact_id, i.currency_id, i.doc_type, i.total_num, i.total_denom
    FROM invoices i JOIN transactions t ON t.id = i.gl_tx_id
    JOIN vendors v ON v.id = i.contact_id
    WHERE i.company_id = ${billSql.mark(book.companyId)} AND i.book_id = ${billSql.mark(book.id)}
      AND i.doc_type IN ('bill', 'bill_credit') AND i.status IN ('posted', 'paid')
      AND i.issue_date >= ${billSql.mark(startDate)} AND i.issue_date <= ${billSql.mark(endDate)}
      AND t.company_id = ${billSql.mark(book.companyId)} AND t.book_id = ${billSql.mark(book.id)} AND t.status = ${billSql.mark("posted")}
      AND v.company_id = ${billSql.mark(book.companyId)} AND v.book_id = ${billSql.mark(book.id)} AND v.is_1099 = ${billSql.mark(true)}`;
  if (requestedCurrencyId) billQuery += ` AND i.currency_id = ${billSql.mark(requestedCurrencyId)}`;
  const billRows = await billSql.query<Record<string, unknown>>(billQuery);
  const paySql = sqlHelper(driver);
  let payQuery = `SELECT p.amount_num, p.amount_denom, p.payment_date, i.contact_id, i.currency_id
    FROM invoice_payments p
    JOIN invoices i ON i.id = p.invoice_id
    JOIN transactions t ON t.id = p.gl_tx_id
    JOIN vendors v ON v.id = i.contact_id
    WHERE p.company_id = ${paySql.mark(book.companyId)} AND p.book_id = ${paySql.mark(book.id)}
      AND i.company_id = ${paySql.mark(book.companyId)} AND i.book_id = ${paySql.mark(book.id)}
      AND t.company_id = ${paySql.mark(book.companyId)} AND t.book_id = ${paySql.mark(book.id)} AND t.status = ${paySql.mark("posted")}
      AND v.company_id = ${paySql.mark(book.companyId)} AND v.book_id = ${paySql.mark(book.id)} AND v.is_1099 = ${paySql.mark(true)}
      AND i.doc_type = 'bill' AND p.gl_tx_id IS NOT NULL
      AND p.payment_date >= ${paySql.mark(startDate)} AND p.payment_date <= ${paySql.mark(endDate)}`;
  if (requestedCurrencyId) payQuery += ` AND i.currency_id = ${paySql.mark(requestedCurrencyId)}`;
  const paymentRows = await paySql.query<Record<string, unknown>>(payQuery);
  if (vendorRows.length > maxRows || billRows.length > maxRows || paymentRows.length > maxRows) {
    throw new ReportError("E_CLI_ARGS", `vendor-tax row count exceeds limit ${maxRows}`);
  }
  const currencyIds = new Set<string>();
  for (const row of billRows) currencyIds.add(String(row.currency_id));
  for (const row of paymentRows) currencyIds.add(String(row.currency_id));
  const { currency } = await resolveCurrencyForReport(
    driver,
    book,
    requestedCurrencyId ? requestedCurrencyId : options.currency,
    new Set(requestedCurrencyId ? [requestedCurrencyId] : currencyIds),
  );
  const billsByVendor = new Map<string, Record<string, unknown>[]>();
  for (const bill of billRows) {
    const key = String(bill.contact_id);
    const list = billsByVendor.get(key) ?? [];
    list.push(bill);
    billsByVendor.set(key, list);
  }
  const paymentsByVendor = new Map<string, Record<string, unknown>[]>();
  for (const payment of paymentRows) {
    const key = String(payment.contact_id);
    const list = paymentsByVendor.get(key) ?? [];
    list.push(payment);
    paymentsByVendor.set(key, list);
  }
  const rows: VendorTaxSummaryRow[] = [];
  let totalBilled = ZERO;
  let totalPaid = ZERO;
  for (const vendor of vendorRows) {
    const vendorId = String(vendor.id);
    const vendorBills = billsByVendor.get(vendorId) ?? [];
    const vendorPayments = paymentsByVendor.get(vendorId) ?? [];
    if (vendorBills.length === 0 && vendorPayments.length === 0) continue;
    let billed = ZERO;
    let paid = ZERO;
    for (const bill of vendorBills) {
      const total = ledgerRat(bill.total_num, bill.total_denom);
      billed = add(billed, String(bill.doc_type) === "bill_credit" ? neg(total) : total);
    }
    for (const payment of vendorPayments) {
      paid = add(paid, ledgerRat(payment.amount_num, payment.amount_denom));
    }
    const taxId = vendor.tax_id == null ? null : String(vendor.tax_id);
    rows.push({
      vendorId,
      name: String(vendor.name),
      taxIdLast4: taxId ? taxId.slice(-4) : null,
      billCount: vendorBills.length,
      paymentCount: vendorPayments.length,
      totalBilled: wire(billed),
      totalPaid: wire(paid),
    });
    totalBilled = add(totalBilled, billed);
    totalPaid = add(totalPaid, paid);
  }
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

function periodToRange(period: string, fiscalStartMonth = 1): { fromDate: string; toDate: string } {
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
  const maxRows = reportRowCeiling();
  if (amountRows.length > maxRows) {
    throw new ReportError("E_CLI_ARGS", `budget-variance row count exceeds limit ${maxRows}`);
  }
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
  const closingTxIds = await loadClosingTxIds(driver, book);
  const startMonth = await fiscalYearStartMonth(driver, book.companyId);
  const currencyIds = new Set<string>();
  const rows: BudgetVarianceRow[] = [];
  for (const amountRow of amountRows) {
    const account = accountMap.get(String(amountRow.account_id));
    if (!account) continue;
    const currencyId = String(account.commodity_id);
    if (requestedCurrencyId && currencyId !== requestedCurrencyId) continue;
    const period = String(amountRow.period);
    const bounds = periodToRange(period, startMonth);
    const rangeFrom = fromDate && fromDate > bounds.fromDate ? fromDate : bounds.fromDate;
    const rangeTo = toDate && toDate < bounds.toDate ? toDate : bounds.toDate;
    if (rangeFrom > rangeTo) continue;
    currencyIds.add(currencyId);
    const actualSql = sqlHelper(driver);
    let actualQuery = `SELECT s.value_num, s.value_denom FROM splits s JOIN transactions t ON t.id = s.tx_id
      WHERE t.company_id = ${actualSql.mark(book.companyId)} AND t.book_id = ${actualSql.mark(book.id)} AND t.status = ${actualSql.mark("posted")}
        AND s.company_id = ${actualSql.mark(book.companyId)} AND s.account_id = ${actualSql.mark(String(amountRow.account_id))}
        AND t.post_date >= ${actualSql.mark(rangeFrom)} AND t.post_date <= ${actualSql.mark(rangeTo)}
        AND t.currency_id = ${actualSql.mark(currencyId)}`;
    if (amountRow.cost_center_id) {
      const cc = String(amountRow.cost_center_id);
      actualQuery += ` AND EXISTS (SELECT 1 FROM metadata_slots m WHERE m.company_id = ${actualSql.mark(book.companyId)} AND m.obj_type = 'transaction' AND m.obj_id = t.id AND (m.slot_key = 'dim.cost_center' OR m.slot_key LIKE 'dim.cost_center:%') AND (m.guid_val = ${actualSql.mark(cc)} OR m.string_val = ${actualSql.mark(cc)}))`;
    }
    if (amountRow.job_id) {
      const job = String(amountRow.job_id);
      actualQuery += ` AND EXISTS (SELECT 1 FROM metadata_slots m WHERE m.company_id = ${actualSql.mark(book.companyId)} AND m.obj_type = 'transaction' AND m.obj_id = t.id AND (m.slot_key = 'dim.job' OR m.slot_key LIKE 'dim.job:%') AND (m.guid_val = ${actualSql.mark(job)} OR m.string_val = ${actualSql.mark(job)}))`;
    }
    if (closingTxIds.size > 0) {
      const marks = [...closingTxIds].map((id) => actualSql.mark(id)).join(", ");
      actualQuery += ` AND t.id NOT IN (${marks})`;
    }
    const splitRows = await actualSql.query<{ value_num: unknown; value_denom: unknown }>(actualQuery);
    let actual = ZERO;
    for (const split of splitRows) {
      const value = ledgerRat(split.value_num, split.value_denom);
      const signed = String(account.normal_balance) === "CREDIT" ? neg(value) : value;
      actual = add(actual, signed);
    }
    const budgetAmount = ledgerRat(amountRow.amount_num, amountRow.amount_denom);
    const accountType = String(account.account_type);
    const variance = accountType === "INCOME" ? sub(actual, budgetAmount) : sub(budgetAmount, actual);
    rows.push({
      accountId: String(amountRow.account_id),
      code: strOrNull(account.code),
      name: String(account.name),
      accountType,
      period,
      costCenterId: amountRow.cost_center_id == null ? null : String(amountRow.cost_center_id),
      jobId: amountRow.job_id == null ? null : String(amountRow.job_id),
      budget: wire(budgetAmount),
      actual: wire(actual),
      variance: wire(variance),
    });
  }
  if (rows.length > maxRows) throw new ReportError("E_CLI_ARGS", `budget-variance row count exceeds limit ${maxRows}`);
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
