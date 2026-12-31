// SPDX-License-Identifier: MIT
// Branded invoice / credit-note / bill sure-document projection. Reads the
// legal document, line items, applied payments and company_branding from the
// store, verifies exact rational totals, and renders deterministic HTML/JSON
// using the generated invoice document part, inline SVG logo (wordmark
// fallback, no src/network) and closed-grammar E_GUARD checks.

import { createHash } from "node:crypto";
import { DocumentError, SVG_LIMITS, evaluateGuard, renderDocument, sanitizeInlineSvg } from "@shing.wong/sure-document";
import type { StoreDriver } from "@shing.wong/sure-store";
import { ReportError, reportGuardError } from "./errors.js";
import { attachReportStylesheet, createGuardScaler, currencyDecimals, moneyDisplay } from "./format.js";
import { REPORT_PARTS } from "./generated/index.js";
import { add, compare, formatAmount, neg, ratFromWire, sub, ZERO, type Rat, type RationalWire } from "./rational.js";
import type { ReportCurrencyInfo, ReportScope, ReportScopeInfo } from "./types.js";

export interface InvoiceDocumentBranding {
  displayName: string;
  legalName: string;
  addressLines: string[];
  email: string | null;
  phone: string | null;
  website: string | null;
  taxId: string | null;
  invoiceFooter: string | null;
  invoiceTerms: string | null;
  paymentInstructions: string | null;
  invoicePrefix: string;
  invoiceNumberPattern: string;
  accentColor: string;
  logoSvg: string | null;
  logoSha256: string | null;
  logoAlt: string | null;
  logoMaxHeightPt: number;
  logoMonochrome: boolean;
}

export interface InvoiceDocumentLine {
  lineNo: number;
  description: string;
  quantity: RationalWire;
  unitPrice: RationalWire;
  amount: RationalWire;
  taxCode: string | null;
  taxAmount: RationalWire;
}

export interface InvoicePaymentLink {
  readonly url: string;
  readonly label?: string;
  readonly qrPayload?: string;
  readonly qrText?: string;
  readonly qrSvg?: string;
  readonly expiresAt?: string;
}

export interface InvoiceDocumentPayload {
  reportType: "invoice";
  title: string;
  generatedAt: string;
  scope: ReportScopeInfo;
  documentType: "invoice" | "credit_note" | "bill" | "bill_credit";
  documentTitle: string;
  status: string;
  number: string;
  issueDate: string;
  dueDate: string;
  currency: ReportCurrencyInfo;
  memo: string | null;
  branding: InvoiceDocumentBranding;
  billTo: {
    id: string;
    kind: "customer" | "vendor";
    name: string;
    email: string | null;
    address: string | null;
  };
  lines: InvoiceDocumentLine[];
  totals: {
    subtotal: RationalWire;
    tax: RationalWire;
    total: RationalWire;
    paid: RationalWire;
    balanceDue: RationalWire;
  };
  paymentLink?: InvoicePaymentLink;
}

export interface InvoiceDocumentArtifact {
  reportType: "invoice";
  format: "html" | "json";
  title: string;
  generatedAt: string;
  scope: ReportScopeInfo;
  currency: ReportCurrencyInfo;
  parameters: Record<string, unknown>;
  guards: string[];
  guardStatus: "passed";
  sheetCount: number;
  html: string;
  json: string;
  content: string;
  htmlSha256: string;
  contentSha256: string;
  payload: InvoiceDocumentPayload;
}

function ph(driver: StoreDriver, index: number): string {
  return driver.engineName === "postgres" ? `$${index}` : "?";
}

async function tableExists(driver: StoreDriver, table: string): Promise<boolean> {
  try {
    await driver.query(`SELECT 1 AS ok FROM ${table} LIMIT 0`);
    return true;
  } catch {
    return false;
  }
}

function wireRat(value: unknown, denomValue: unknown, label: string): RationalWire {
  const num = typeof value === "bigint" ? value : BigInt(String(value ?? 0));
  const denom = typeof denomValue === "bigint" ? denomValue : BigInt(String(denomValue ?? 1));
  if (denom <= 0n) throw new ReportError("E_REPORT_NUMERIC", `${label} has a non-positive denominator`);
  return { num: num.toString(), denom: denom.toString() };
}

function ratFromPair(num: unknown, denom: unknown, label: string): Rat {
  return ratFromWire(wireRat(num, denom, label));
}

function parseStringArray(raw: unknown): string[] {
  if (raw === null || raw === undefined) return [];
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
}

function str(value: unknown): string | null {
  return value === null || value === undefined || value === "" ? null : String(value);
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function validateGeneratedAt(value: string | undefined): string {
  if (value === undefined || value === "") return new Date().toISOString().slice(0, 10);
  const trimmed = value.trim();
  if (!ISO_DATE_RE.test(trimmed) || Number.isNaN(Date.parse(`${trimmed}T00:00:00Z`))) {
    throw new ReportError("E_CLI_ARGS", "generatedAt must be an ISO date (YYYY-MM-DD)");
  }
  return trimmed;
}

const DOC_TITLES: Record<InvoiceDocumentPayload["documentType"], string> = {
  invoice: "Invoice",
  credit_note: "Credit Note",
  bill: "Bill",
  bill_credit: "Bill Credit",
};

export async function buildInvoiceDocumentPayload(
  driver: StoreDriver,
  scope: ReportScope,
  options: { invoiceId: string; generatedAt?: string; title?: string; paymentLink?: InvoicePaymentLink | null },
): Promise<InvoiceDocumentPayload> {
  if (!scope || !scope.companyId || !scope.bookId) {
    throw new ReportError("E_CLI_ARGS", "invoice document requires explicit companyId and bookId scope");
  }
  const invoiceId = String(options.invoiceId ?? "").trim();
  if (!invoiceId || invoiceId.length > 128 || /[\u0000-\u001f\u007f]/.test(invoiceId)) {
    throw new ReportError("E_CLI_ARGS", "invoiceId is required");
  }
  if (!(await tableExists(driver, "invoices")) || !(await tableExists(driver, "invoice_entries"))) {
    throw new ReportError("E_CLI_ARGS", "invoice documents require the subledgers schema module");
  }
  const bookRows = await driver.query(
    `SELECT id, name FROM books WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)}`,
    [scope.bookId, scope.companyId],
  );
  if (!bookRows[0]) throw new ReportError("E_COMPANY_NOT_FOUND", "book not found for invoice scope");
  const invoiceRows = await driver.query(
    `SELECT * FROM invoices WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} AND book_id = ${ph(driver, 3)}`,
    [invoiceId, scope.companyId, scope.bookId],
  );
  if (!invoiceRows[0]) throw new ReportError("E_SUBLEDGER_NOT_FOUND", `invoice "${invoiceId}" not found`);
  const row = invoiceRows[0];
  const documentType = String(row.doc_type) as InvoiceDocumentPayload["documentType"];
  if (!["invoice", "credit_note", "bill", "bill_credit"].includes(documentType)) {
    throw new ReportError("E_CLI_ARGS", `unsupported document type "${String(row.doc_type)}"`);
  }
  const docTitle = DOC_TITLES[documentType];
  const generatedAt = validateGeneratedAt(options.generatedAt);
  const titleRaw = options.title?.trim();
  if (titleRaw !== undefined && ([...titleRaw].length > 200 || /[\u0000-\u001f\u007f]/.test(titleRaw))) {
    throw new ReportError("E_CLI_ARGS", "title must be at most 200 printable characters");
  }
  const title = titleRaw && titleRaw.length > 0 ? titleRaw : `${docTitle} ${String(row.number)}`;

  let companyLegalName = String(row.company_id);
  let baseCurrency = "USD";
  if (await tableExists(driver, "companies")) {
    const companyRows = await driver.query(
      `SELECT legal_name, base_currency_code FROM companies WHERE id = ${ph(driver, 1)} LIMIT 1`,
      [scope.companyId],
    );
    if (companyRows[0]) {
      if (companyRows[0].legal_name) companyLegalName = String(companyRows[0].legal_name);
      if (companyRows[0].base_currency_code) baseCurrency = String(companyRows[0].base_currency_code).toUpperCase();
    }
  } else if (scope.companyId === "default") {
    companyLegalName = String(bookRows[0].name ?? "Default Company");
  }

  let brandingRow: Record<string, unknown> | undefined;
  if (await tableExists(driver, "company_branding")) {
    const rows = await driver.query(
      `SELECT * FROM company_branding WHERE company_id = ${ph(driver, 1)} LIMIT 1`,
      [scope.companyId],
    );
    brandingRow = rows[0];
  }
  const displayName = str(brandingRow?.display_name) ?? companyLegalName;
  const legalName = str(brandingRow?.legal_name) ?? companyLegalName;
  const branding: InvoiceDocumentBranding = {
    displayName,
    legalName,
    addressLines: parseStringArray(brandingRow?.address_lines),
    email: str(brandingRow?.email),
    phone: str(brandingRow?.phone),
    website: str(brandingRow?.website),
    taxId: str(brandingRow?.tax_id),
    invoiceFooter: str(brandingRow?.invoice_footer),
    invoiceTerms: str(brandingRow?.invoice_terms),
    paymentInstructions: str(brandingRow?.payment_instructions),
    invoicePrefix: str(brandingRow?.invoice_prefix) ?? "INV-",
    invoiceNumberPattern: str(brandingRow?.invoice_number_pattern) ?? "{prefix}{year}-{seq}",
    accentColor: str(brandingRow?.accent_color) ?? "#1f5f8b",
    logoSvg: str(brandingRow?.logo_svg),
    logoSha256: str(brandingRow?.logo_sha256),
    logoAlt: str(brandingRow?.logo_alt),
    logoMaxHeightPt: brandingRow?.logo_max_height_pt == null ? 48 : Number(brandingRow.logo_max_height_pt),
    logoMonochrome:
      typeof brandingRow?.logo_monochrome === "boolean"
        ? brandingRow.logo_monochrome
        : Number(brandingRow?.logo_monochrome ?? 0) !== 0,
  };

  const currencyRows = await driver.query(
    `SELECT id, mnemonic, fraction FROM commodities WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} LIMIT 1`,
    [String(row.currency_id), scope.companyId],
  );
  const currency: ReportCurrencyInfo = currencyRows[0]
    ? {
        id: String(currencyRows[0].id),
        mnemonic: String(currencyRows[0].mnemonic),
        fraction: String(currencyRows[0].fraction ?? 100),
        decimals: currencyDecimals((currencyRows[0].fraction ?? 100) as bigint | string),
      }
    : {
        id: String(row.currency_id),
        mnemonic: baseCurrency,
        fraction: "100",
        decimals: 2,
      };

  const contactTable = row.contact_type === "vendor" ? "vendors" : "customers";
  const contactRows = await driver.query(
    `SELECT ${row.contact_type === "vendor" ? "address" : "billing_address"} AS address, name, email FROM ${contactTable} WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} AND book_id = ${ph(driver, 3)} LIMIT 1`,
    [String(row.contact_id), scope.companyId, scope.bookId],
  );
  const billTo = {
    id: String(row.contact_id),
    kind: (row.contact_type === "vendor" ? "vendor" : "customer") as "vendor" | "customer",
    name: contactRows[0]?.name ? String(contactRows[0].name) : String(row.contact_id),
    email: str(contactRows[0]?.email),
    address: str(contactRows[0]?.address),
  };

  const entryRows = await driver.query(
    `SELECT * FROM invoice_entries WHERE invoice_id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} ORDER BY line_no, id`,
    [invoiceId, scope.companyId],
  );
  if (entryRows.length === 0) throw new ReportError("E_CLI_ARGS", "invoice has no line items");
  const lines: InvoiceDocumentLine[] = entryRows.map((entry) => ({
    lineNo: Number(entry.line_no ?? 0),
    description: String(entry.description ?? ""),
    quantity: wireRat(entry.quantity_num, entry.quantity_denom, "quantity"),
    unitPrice: wireRat(entry.unit_price_num, entry.unit_price_denom, "unitPrice"),
    amount: wireRat(entry.amount_num, entry.amount_denom, "amount"),
    taxCode: str(entry.tax_code),
    taxAmount: wireRat(entry.tax_amount_num, entry.tax_amount_denom, "taxAmount"),
  }));
  let paid = ZERO;
  if (await tableExists(driver, "invoice_payments")) {
    const paymentRows = await driver.query(
      `SELECT p.amount_num, p.amount_denom FROM invoice_payments p
       JOIN transactions t ON t.id = p.gl_tx_id AND t.company_id = p.company_id AND t.book_id = p.book_id AND t.status = 'posted'
       WHERE p.invoice_id = ${ph(driver, 1)} AND p.company_id = ${ph(driver, 2)} AND p.book_id = ${ph(driver, 3)}`,
      [invoiceId, scope.companyId, scope.bookId],
    );
    for (const payment of paymentRows) {
      paid = add(paid, ratFromPair(payment.amount_num, payment.amount_denom, "payment amount"));
    }
  }
  const subtotal = ratFromPair(row.subtotal_num, row.subtotal_denom, "subtotal");
  const tax = ratFromPair(row.tax_num, row.tax_denom, "tax");
  const total = ratFromPair(row.total_num, row.total_denom, "total");
  const lineSum = lines.reduce((sum, line) => add(sum, ratFromWire(line.amount)), ZERO);
  const lineTax = lines.reduce((sum, line) => add(sum, ratFromWire(line.taxAmount)), ZERO);
  if (compare(lineSum, subtotal) !== 0) {
    throw reportGuardError("totals.subtotal == sum(rows.amount)", "invoice line amounts do not sum to subtotal", {
      subtotal,
      lineSum,
    });
  }
  if (compare(lineTax, tax) !== 0) {
    throw reportGuardError("totals.tax == sum(rows.taxAmount)", "invoice line taxes do not sum to tax total", {
      tax,
      lineTax,
    });
  }
  if (compare(add(subtotal, tax), total) !== 0) {
    throw reportGuardError("totals.total == totals.subtotal + totals.tax", "invoice subtotal + tax does not equal total", {
      subtotal,
      tax,
      total,
    });
  }
  if (compare(paid, total) > 0) {
    throw reportGuardError("totals.paid <= totals.total", "invoice payments exceed total", { paid, total });
  }
  const balanceDue = sub(total, paid);
  if (compare(balanceDue, sub(total, paid)) !== 0) {
    throw reportGuardError("totals.balance_due == totals.total - totals.paid", "balance due mismatch");
  }
  return {
    reportType: "invoice",
    title,
    generatedAt,
    scope: { companyId: scope.companyId, bookId: scope.bookId, bookName: String(bookRows[0].name) },
    documentType,
    documentTitle: docTitle,
    status: String(row.status),
    number: String(row.number),
    issueDate: String(row.issue_date),
    dueDate: String(row.due_date),
    currency,
    memo: str(row.memo),
    branding,
    billTo,
    lines,
    totals: {
      subtotal: { num: subtotal.num.toString(), denom: subtotal.denom.toString() },
      tax: { num: tax.num.toString(), denom: tax.denom.toString() },
      total: { num: total.num.toString(), denom: total.denom.toString() },
      paid: { num: paid.num.toString(), denom: paid.denom.toString() },
      balanceDue: { num: balanceDue.num.toString(), denom: balanceDue.denom.toString() },
    },
    ...(options.paymentLink ? { paymentLink: validateInvoicePaymentLink(options.paymentLink) } : {}),
  };
}

function assertInvoicePayloadExact(payload: InvoiceDocumentPayload): {
  subtotal: Rat;
  tax: Rat;
  total: Rat;
  paid: Rat;
  balanceDue: Rat;
} {
  const money = (value: RationalWire): Rat => ratFromWire(value);
  const subtotal = money(payload.totals.subtotal);
  const tax = money(payload.totals.tax);
  const total = money(payload.totals.total);
  const paid = money(payload.totals.paid);
  const balanceDue = money(payload.totals.balanceDue);
  let lineSum = ZERO;
  let lineTax = ZERO;
  for (let index = 0; index < payload.lines.length; index += 1) {
    const line = payload.lines[index]!;
    const amount = money(line.amount);
    const lineTaxAmount = money(line.taxAmount);
    money(line.quantity);
    money(line.unitPrice);
    if (compare(amount, ZERO) < 0) {
      throw reportGuardError(`rows[${index}].amount >= 0`, "invoice line amount must not be negative");
    }
    if (compare(lineTaxAmount, ZERO) < 0) {
      throw reportGuardError(`rows[${index}].taxAmount >= 0`, "invoice line tax must not be negative");
    }
    lineSum = add(lineSum, amount);
    lineTax = add(lineTax, lineTaxAmount);
  }
  if (compare(lineSum, subtotal) !== 0) {
    throw reportGuardError("totals.subtotal == sum(rows.amount)", "invoice line amounts do not sum to subtotal", {
      subtotal,
      lineSum,
    });
  }
  if (compare(lineTax, tax) !== 0) {
    throw reportGuardError("totals.tax == sum(rows.taxAmount)", "invoice line taxes do not sum to tax total", {
      tax,
      lineTax,
    });
  }
  if (compare(add(subtotal, tax), total) !== 0) {
    throw reportGuardError("totals.total == totals.subtotal + totals.tax", "invoice subtotal + tax does not equal total", {
      subtotal,
      tax,
      total,
    });
  }
  if (compare(paid, ZERO) < 0) {
    throw reportGuardError("totals.paid >= 0", "invoice paid total must not be negative", { paid });
  }
  if (compare(paid, total) > 0) {
    throw reportGuardError("totals.paid <= totals.total", "invoice payments exceed total", { paid, total });
  }
  if (compare(balanceDue, ZERO) < 0) {
    throw reportGuardError("totals.balance_due >= 0", "invoice balance due must not be negative", { balanceDue });
  }
  if (compare(balanceDue, sub(total, paid)) !== 0) {
    throw reportGuardError("totals.balance_due == totals.total - totals.paid", "balance due mismatch", {
      balanceDue,
      expected: sub(total, paid),
    });
  }
  return { subtotal, tax, total, paid, balanceDue };
}

function formatQuantityExact(value: Rat): string {
  const normalized = { num: value.num, denom: value.denom };
  let denominator = normalized.denom;
  let twos = 0;
  let fives = 0;
  while (denominator % 2n === 0n) {
    denominator /= 2n;
    twos += 1;
  }
  while (denominator % 5n === 0n) {
    denominator /= 5n;
    fives += 1;
  }
  if (denominator !== 1n) return `${normalized.num}/${normalized.denom}`;
  const decimals = Math.max(2, Math.max(twos, fives));
  if (decimals > 18) return `${normalized.num}/${normalized.denom}`;
  return formatAmount(normalized, decimals, { grouping: false });
}

function estimateTextHeight(text: string, width: number, fontSize: number, minHeight: number): number {
  const maxChars = Math.max(1, Math.floor(width / (fontSize * 0.6)));
  let lines = 0;
  for (const paragraph of String(text ?? "").split(/\r?\n/)) {
    lines += Math.max(1, Math.ceil(paragraph.length / maxChars));
  }
  return Math.max(minHeight, Math.ceil(lines * fontSize * 1.1 + 1));
}

function fitWordmarkSize(text: string, width: number, maxHeight: number): number {
  const maxCharsFor = (size: number): number => Math.max(1, Math.floor(width / (size * 0.6)));
  const heightFor = (size: number): number =>
    Math.max(1, Math.ceil(String(text ?? "").length / maxCharsFor(size))) * size * 1.6;
  let size = 14;
  while (size > 6 && heightFor(size) > maxHeight) size -= 0.5;
  return size;
}

function buildInvoiceLayoutAndData(payload: InvoiceDocumentPayload): {
  layout: Record<string, unknown>;
  data: { params: Record<string, unknown>; rows: Array<Record<string, unknown>> };
  guards: string[];
  displayRows: Array<Record<string, string>>;
} {
  const exact = assertInvoicePayloadExact(payload);
  const { subtotal, tax, total, paid, balanceDue } = exact;
  const decimals = payload.currency.decimals;
  const isCredit = payload.documentType === "credit_note" || payload.documentType === "bill_credit";
  const isVoided = payload.status === "voided";
  const displaySign = isCredit ? -1n : 1n;
  const signed = (value: Rat): Rat => (displaySign < 0n ? neg(value) : value);
  const displayMoney = (value: Rat, accounting = !isCredit): string =>
    formatAmount(signed(value), decimals, { grouping: true, accounting });
  const money = (value: RationalWire): Rat => ratFromWire(value);
  const scaler = createGuardScaler([
    ...payload.lines.flatMap((line) => [money(line.amount), money(line.taxAmount)]),
    subtotal,
    tax,
    total,
    paid,
    balanceDue,
  ]);
  const displayRows = payload.lines.map((line) => ({
    lineNo: String(line.lineNo + 1),
    description: line.description,
    quantity: formatQuantityExact(money(line.quantity)),
    unitPrice: displayMoney(money(line.unitPrice)),
    tax: displayMoney(money(line.taxAmount)),
    amount: displayMoney(money(line.amount)),
  }));
  const renderRows = payload.lines.map((line, index) => ({
    ...displayRows[index],
    amountGuard: scaler.scaleOf(money(line.amount)),
    taxGuard: scaler.scaleOf(money(line.taxAmount)),
  }));
  const guards = [...REPORT_PARTS.invoice.GUARDS];
  const totalsParams = {
    subtotal_guard: scaler.scaleOf(subtotal),
    tax_guard: scaler.scaleOf(tax),
    total_guard: scaler.scaleOf(total),
    paid_guard: scaler.scaleOf(paid),
    balance_due_guard: scaler.scaleOf(balanceDue),
  };
  const x = 36;
  const sheetWidth = 612;
  const sheetHeight = 792;
  const margin = 36;
  const headerHeight = 36;
  const footerHeight = 34;
  const width = sheetWidth - x * 2;
  const bodyTop = margin + headerHeight;
  const bodyBottom = sheetHeight - margin - footerHeight;

  const furnitureElements: Array<Record<string, unknown>> = [
    {
      kind: "header",
      id: "invoice-header",
      // Every sheet carries the compact running header in the reserved top
      // band; page-1 brand content starts at the body origin below it.
      repeat: "all",
      zones: { left: payload.documentTitle, center: payload.branding.displayName, right: payload.number },
    },
    {
      kind: "footer",
      id: "invoice-footer",
      repeat: "all",
      // Notes (payment instructions, terms, footer) live once in the
      // last-page note blocks; the footer carries only the page number so it
      // stays a single line inside the 34pt reserved band.
      zones: { left: "", center: "", right: "" },
    },
    {
      kind: "pageNumber",
      id: "invoice-page-number",
      repeat: "all",
      origin: "first",
      total: true,
    },
  ];

  const companyLineWidth = width - 204;
  const wordmarkSize = fitWordmarkSize(
    payload.branding.displayName,
    190,
    Math.min(payload.branding.logoMaxHeightPt, 44),
  );
  const companyNameHeight = estimateTextHeight(payload.branding.legalName, companyLineWidth, 11, 16);
  const brandTop = bodyTop;
  const firstElements: Array<Record<string, unknown>> = [
    {
      kind: "image",
      id: "invoice-logo",
      x,
      y: brandTop,
      w: 190,
      h: 48,
      ...(payload.branding.logoSvg ? { svg: payload.branding.logoSvg } : {}),
      alt: payload.branding.logoAlt ?? payload.branding.displayName,
      maxHeight: payload.branding.logoMaxHeightPt,
      monochrome: payload.branding.logoMonochrome,
      fallback: "wordmark",
      wordmark: { text: payload.branding.displayName, size: wordmarkSize, bold: true },
    },
    {
      kind: "text",
      id: "invoice-company-name",
      x: 240,
      y: brandTop,
      w: companyLineWidth,
      h: companyNameHeight,
      text: payload.branding.legalName,
      bold: true,
      size: 11,
      align: "right",
    },
  ];
  let rightY = brandTop + companyNameHeight;
  const rightLines = [
    ...payload.branding.addressLines,
    ...(payload.branding.email ? [payload.branding.email] : []),
    ...(payload.branding.phone ? [payload.branding.phone] : []),
    ...(payload.branding.website ? [payload.branding.website] : []),
    ...(payload.branding.taxId ? [`Tax ID: ${payload.branding.taxId}`] : []),
  ];
  for (let index = 0; index < Math.min(rightLines.length, 12); index += 1) {
    const line = rightLines[index]!;
    const lineHeight = estimateTextHeight(line, companyLineWidth, 7.5, 10);
    firstElements.push({
      kind: "text",
      id: `invoice-company-line-${index + 1}`,
      x: 240,
      y: rightY,
      w: companyLineWidth,
      h: lineHeight,
      text: line,
      size: 7.5,
      align: "right",
    });
    rightY += lineHeight;
  }
  const headerBottom = Math.max(brandTop + 52, rightY + 6);
  const titleY = headerBottom;
  const numberText = `${payload.documentTitle} ${payload.number}`;
  const numberHeight = estimateTextHeight(numberText, width - 294, 10, 12);
  const metaText = `Issued ${payload.issueDate} · Due ${payload.dueDate} · ${payload.currency.mnemonic} · ${payload.status}`;
  const metaHeight = estimateTextHeight(metaText, width - 294, 8, 10);
  const metaY = titleY + Math.max(22, numberHeight + 4);
  const titleHeight = estimateTextHeight(payload.documentTitle, 280, 18, 22);
  const billtoLabelText = payload.billTo.kind === "vendor" ? "Bill From" : "Bill To";
  const billtoLabelHeight = estimateTextHeight(billtoLabelText, 260, 8, 10);
  const billtoLabelY = Math.max(
    metaY + metaHeight + 4,
    titleY + titleHeight + 4,
    titleY + numberHeight + 4,
  );
  const billtoNameY = billtoLabelY + billtoLabelHeight;
  firstElements.push(
    {
      kind: "text",
      id: "invoice-title",
      x,
      y: titleY,
      w: 280,
      h: titleHeight,
      text: payload.documentTitle,
      bold: true,
      size: 18,
    },
    {
      kind: "text",
      id: "invoice-number",
      x: 330,
      y: titleY,
      w: width - 294,
      h: numberHeight,
      text: numberText,
      bold: true,
      size: 10,
      align: "right",
    },
    {
      kind: "text",
      id: "invoice-meta",
      x: 330,
      y: metaY,
      w: width - 294,
      h: metaHeight,
      text: metaText,
      size: 8,
      align: "right",
    },
    {
      kind: "text",
      id: "invoice-billto-label",
      x,
      y: billtoLabelY,
      w: 260,
      h: billtoLabelHeight,
      text: billtoLabelText,
      bold: true,
      size: 8,
    },
  );
  const billtoNameHeight = estimateTextHeight(payload.billTo.name, 260, 9, 11);
  firstElements.push({
    kind: "text",
    id: "invoice-billto-name",
    x,
    y: billtoNameY,
    w: 260,
    h: billtoNameHeight,
    text: payload.billTo.name,
    size: 9,
  });
  let billY = billtoNameY + billtoNameHeight;
  if (payload.billTo.address) {
    const addressText = payload.billTo.address.replace(/\s+/g, " ").slice(0, 160);
    const addressHeight = estimateTextHeight(addressText, 260, 7.5, 10);
    firstElements.push({
      kind: "text",
      id: "invoice-billto-address",
      x,
      y: billY,
      w: 260,
      h: addressHeight,
      text: addressText,
      size: 7.5,
    });
    billY += addressHeight;
  }
  if (payload.billTo.email) {
    const emailHeight = estimateTextHeight(payload.billTo.email, 260, 7.5, 10);
    firstElements.push({
      kind: "text",
      id: "invoice-billto-email",
      x,
      y: billY,
      w: 260,
      h: emailHeight,
      text: payload.billTo.email,
      size: 7.5,
    });
    billY += emailHeight;
  }
  let memoBottom = 0;
  if (payload.memo) {
    const memoText = `Memo: ${payload.memo}`;
    const memoHeight = estimateTextHeight(memoText, width - 284, 7.5, 20);
    firstElements.push({
      kind: "text",
      id: "invoice-memo",
      x: 320,
      y: billtoNameY,
      w: width - 284,
      h: memoHeight,
      text: memoText,
      size: 7.5,
    });
    memoBottom = billtoNameY + memoHeight;
  }
  const tableY = Math.max(billY + 8, billtoNameY + 22, memoBottom > 0 ? memoBottom + 4 : 0);

  const totalLines: Array<[string, string]> = [
    ["Subtotal", displayMoney(subtotal)],
    ["Tax", displayMoney(tax)],
    [isCredit ? "Credit Total" : "Total", displayMoney(total)],
    [isCredit ? "Credit Applied" : "Paid", displayMoney(paid)],
    [
      isCredit ? "Credit Remaining" : "Balance Due",
      displayMoney(isVoided ? ZERO : balanceDue),
    ],
  ];
  const paymentLinkLabel = payload.paymentLink?.label ?? "Pay Online";
  const paymentQrText = payload.paymentLink ? (payload.paymentLink.qrText ?? payload.paymentLink.qrPayload ?? null) : null;
  const paymentQrSvg = payload.paymentLink?.qrSvg ?? null;
  const rawNoteBlocks: Array<[string, string]> = (
    [
      ["invoice-payment-link", payload.paymentLink ? `${paymentLinkLabel}: ${payload.paymentLink.url}` : null],
      ["invoice-payment-qr", paymentQrText ? `Payment QR: ${paymentQrText}` : null],
      ["invoice-payment-instructions", payload.branding.paymentInstructions],
      ["invoice-terms", payload.branding.invoiceTerms],
      ["invoice-footer-note", payload.branding.invoiceFooter],
    ] as Array<[string, string | null]>
  ).filter((entry): entry is [string, string] => Boolean(entry[1]));
  if (isVoided) rawNoteBlocks.unshift(["invoice-void-notice", "VOIDED — this document is void and no amount is due."]);
  const noteBlocks = rawNoteBlocks.map(([id, text]) => {
    const normalized = text.replace(/\s+/g, " ").slice(0, 300);
    return { id, text: normalized, height: estimateTextHeight(normalized, width, 7.5, 22) };
  });
  const notesHeight = noteBlocks.reduce((sum, note) => sum + note.height, 0);
  const qrSvgHeight = paymentQrSvg ? 80 : 0;
  const summaryBlockHeight = totalLines.length * 12 + 8 + notesHeight + qrSvgHeight;
  const summaryReserve = 10 + summaryBlockHeight;
  const tableHeaderHeight = 12;
  const tableRowHeight = 12;

  interface PageChunk {
    startY: number;
    rows: Array<Record<string, unknown>>;
  }
  const pageChunks: PageChunk[] = [];
  let rowIndex = 0;
  let firstPage = true;
  while (rowIndex < renderRows.length) {
    const startY = firstPage ? tableY : bodyTop;
    const capacity = Math.floor(
      (bodyBottom - (startY + tableHeaderHeight) - summaryReserve) / tableRowHeight,
    );
    if (capacity <= 0) {
      throw new ReportError("E_REPORT_GUARD", "invoice layout cannot fit line items and totals on a page");
    }
    const take = Math.min(capacity, renderRows.length - rowIndex);
    pageChunks.push({ startY, rows: renderRows.slice(rowIndex, rowIndex + take) });
    rowIndex += take;
    firstPage = false;
  }
  if (pageChunks.length === 0) pageChunks.push({ startY: tableY, rows: [] });

  const tableColumns = [
    { label: "Description", field: "description", align: "left" },
    { label: "Qty", field: "quantity", align: "right" },
    { label: "Unit Price", field: "unitPrice", align: "right" },
    { label: "Tax", field: "tax", align: "right" },
    { label: "Amount", field: "amount", align: "right" },
  ];
  const panels = pageChunks.map((chunk, pageIndex) => {
    const isFirst = pageIndex === 0;
    const isLast = pageIndex === pageChunks.length - 1;
    const elements: Array<Record<string, unknown>> = isFirst ? [...firstElements] : [];
    const tableHeight = tableHeaderHeight + chunk.rows.length * tableRowHeight;
    elements.push({
      kind: "table",
      id: isFirst ? "invoice-lines" : `invoice-lines-continued-${pageIndex}`,
      x,
      y: chunk.startY,
      w: width,
      h: tableHeight,
      columns: tableColumns,
      rows: chunk.rows,
      repeatHeader: true,
      rowHeight: tableRowHeight,
    });
    if (isLast) {
      const totalsY = chunk.startY + tableHeight + 10;
      for (let index = 0; index < totalLines.length; index += 1) {
        elements.push({
          kind: "text",
          id: `invoice-total-label-${index + 1}`,
          x: 350,
          y: totalsY + index * 12,
          w: 110,
          h: 11,
          text: totalLines[index]![0],
          bold: index >= 2,
          size: 8.5,
          align: "right",
        });
        elements.push({
          kind: "text",
          id: `invoice-total-value-${index + 1}`,
          x: 462,
          y: totalsY + index * 12,
          w: width - 426,
          h: 11,
          text: totalLines[index]![1],
          bold: index >= 2,
          size: 8.5,
          align: "right",
        });
      }
      let notesY = totalsY + totalLines.length * 12 + 8;
      for (const note of noteBlocks) {
        elements.push({
          kind: "text",
          id: note.id,
          x,
          y: notesY,
          w: width,
          h: note.height,
          text: note.text,
          size: 7.5,
        });
        notesY += note.height;
      }
      if (paymentQrSvg) {
        elements.push({
          kind: "image",
          id: "invoice-payment-qr-svg",
          x,
          y: notesY,
          w: 72,
          h: 72,
          svg: paymentQrSvg,
          alt: "Payment QR",
        });
      }
    }
    return [{ id: `invoice-sheet-${pageIndex + 1}`, elements }];
  });

  const layout: Record<string, unknown> = {
    mode: "fixed",
    sheet: {
      size: "letter",
      orientation: "portrait",
      margins: { top: 36, right: 36, bottom: 36, left: 36 },
      header: { height: 36 },
      footer: { height: 34 },
    },
    guards: [],
    bands: [{ id: "invoice-furniture", elements: furnitureElements }],
    panels,
  };
  return {
    layout,
    data: {
      params: { generated_at: payload.generatedAt, totals: totalsParams },
      rows: renderRows,
    },
    guards,
    displayRows,
  };
}

export function renderInvoiceDocumentPayload(
  payloadInput: InvoiceDocumentPayload,
  options: { format?: "html" | "json" | string } = {},
): InvoiceDocumentArtifact {
  const format = options.format ?? "html";
  if (format !== "html" && format !== "json") {
    throw new ReportError("E_CLI_ARGS", `invoice document format must be html or json (got "${String(format)}")`);
  }
  const payload = payloadInput.paymentLink
    ? { ...payloadInput, paymentLink: validateInvoicePaymentLink(payloadInput.paymentLink) }
    : payloadInput;
  const { layout, data, guards, displayRows } = buildInvoiceLayoutAndData(payload);
  for (const guard of guards) {
    let passed = false;
    try {
      passed = evaluateGuard(guard, { rows: data.rows, params: data.params });
    } catch (error) {
      if (error instanceof DocumentError) {
        throw reportGuardError(
          guard,
          `invoice document guard evaluation failed (${error.code}): ${error.message}`,
          { documentCode: error.code, ...(error.details ?? {}) },
        );
      }
      throw new ReportError(
        "E_REPORT_GUARD",
        `invoice document guard evaluation failed: ${error instanceof Error ? error.message : String(error)}`,
        { rule: guard },
      );
    }
    if (!passed) {
      throw reportGuardError(guard, `invoice document guard failed: ${guard}`);
    }
  }
  const sha = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");
  if (format === "html") {
    let rendered: ReturnType<typeof renderDocument>;
    try {
      // Fixed panels carry their own pre-sliced rows; guards were evaluated
      // above against the full exact rows, so renderDocument receives no rows
      // that would override the per-panel slices.
      rendered = renderDocument({ layout, data: { params: data.params, rows: [] } });
    } catch (error) {
      if (error instanceof DocumentError) {
        if (error.code === "E_GUARD") {
          const rule = typeof error.details?.rule === "string" ? error.details.rule : undefined;
          throw reportGuardError(rule ?? "unknown guard", error.message, {
            ...(error.details ?? {}),
            ...(rule ? { rule } : {}),
          });
        }
        throw new ReportError("E_REPORT_GUARD", `sure-document ${error.code}: ${error.message}`, {
          documentCode: error.code,
          ...(error.details ?? {}),
        });
      }
      throw error;
    }
    const html = attachReportStylesheet(rendered.html, payload.title);
    return {
      reportType: "invoice",
      format: "html",
      title: payload.title,
      generatedAt: payload.generatedAt,
      scope: payload.scope,
      currency: payload.currency,
      parameters: { invoiceId: payload.number, documentType: payload.documentType },
      guards,
      guardStatus: "passed",
      sheetCount: rendered.sheetCount,
      html,
      json: "",
      content: html,
      htmlSha256: sha(html),
      contentSha256: sha(html),
      payload,
    };
  }
  const jsonObject = {
    schema: "sure-accounting-invoice-document/1",
    reportType: "invoice",
    title: payload.title,
    generatedAt: payload.generatedAt,
    scope: payload.scope,
    documentType: payload.documentType,
    documentTitle: payload.documentTitle,
    status: payload.status,
    number: payload.number,
    issueDate: payload.issueDate,
    dueDate: payload.dueDate,
    currency: payload.currency,
    memo: payload.memo,
    branding: payload.branding,
    billTo: payload.billTo,
    lines: payload.lines,
    displayRows,
    totals: payload.totals,
    exactTotals: payload.totals,
    ...(payload.paymentLink ? { paymentLink: payload.paymentLink } : {}),
    guards,
    guardStatus: "passed",
  };
  const json = `${JSON.stringify(jsonObject, null, 2)}\n`;
  return {
    reportType: "invoice",
    format: "json",
    title: payload.title,
    generatedAt: payload.generatedAt,
    scope: payload.scope,
    currency: payload.currency,
    parameters: { invoiceId: payload.number, documentType: payload.documentType },
    guards,
    guardStatus: "passed",
    sheetCount: 0,
    html: "",
    json,
    content: json,
    htmlSha256: "",
    contentSha256: sha(json),
    payload,
  };
}

function validateInvoicePaymentLink(value: unknown): InvoicePaymentLink {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ReportError("E_REPORT_GUARD", "invoice payment link provider must return an object or null");
  }
  const record = value as Record<string, unknown>;
  if (typeof record.url !== "string" || record.url.length === 0 || record.url.length > 2048) {
    throw new ReportError("E_REPORT_GUARD", "invoice payment link URL is required");
  }
  const url = record.url.trim();
  if (url !== record.url || /[\u0000-\u001f\u007f\\]/.test(url) || /^\/\//.test(url)) {
    throw new ReportError("E_REPORT_GUARD", "invoice payment link URL contains forbidden characters");
  }
  let valid = false;
  if (url.startsWith("/public/")) {
    const pathPart = url.split(/[?#]/)[0] ?? "";
    valid = pathPart.length > "/public/".length && !pathPart.split("/").some((segment) => segment === ".." || segment === ".");
  } else {
    try {
      const parsed = new URL(url);
      valid =
        parsed.protocol === "https:" &&
        Boolean(parsed.hostname) &&
        !parsed.username &&
        !parsed.password &&
        !parsed.pathname.split("/").some((segment) => segment === "..");
    } catch {
      valid = false;
    }
  }
  if (!valid) {
    throw new ReportError("E_REPORT_GUARD", "invoice payment link URL must be https:// or /public/...");
  }
  const label = record.label === undefined ? undefined : String(record.label);
  if (label !== undefined && (label.length > 120 || /[\u0000-\u001f\u007f]/.test(label))) {
    throw new ReportError("E_REPORT_GUARD", "invoice payment link label is invalid");
  }
  const qrPayload = record.qrPayload === undefined ? undefined : String(record.qrPayload);
  if (qrPayload !== undefined && (qrPayload.length > 2048 || /[\u0000-\u001f\u007f]/.test(qrPayload))) {
    throw new ReportError("E_REPORT_GUARD", "invoice payment QR payload is invalid");
  }
  const qrText = record.qrText === undefined ? undefined : String(record.qrText);
  if (qrText !== undefined && (qrText.length > 2048 || /[\u0000-\u001f\u007f]/.test(qrText))) {
    throw new ReportError("E_REPORT_GUARD", "invoice payment QR text is invalid");
  }
  let qrSvg: string | undefined;
  if (record.qrSvg !== undefined) {
    if (typeof record.qrSvg !== "string") throw new ReportError("E_REPORT_GUARD", "invoice payment QR SVG must be a string");
    const raw = record.qrSvg.trim();
    if (!raw.startsWith("<svg") || !raw.endsWith("</svg>")) {
      throw new ReportError("E_REPORT_GUARD", "invoice payment QR SVG must be inline <svg> markup");
    }
    if (Buffer.byteLength(raw, "utf8") > SVG_LIMITS.maxBytes) {
      throw new ReportError("E_REPORT_GUARD", `invoice payment QR SVG exceeds the ${SVG_LIMITS.maxBytes}-byte limit`);
    }
    if (/<script\b|\bon[a-z]+\s*=|javascript:/i.test(raw)) {
      throw new ReportError("E_REPORT_GUARD", "invoice payment QR SVG contains forbidden active content");
    }
    try {
      qrSvg = sanitizeInlineSvg(raw, {});
    } catch (error) {
      throw new ReportError("E_REPORT_GUARD", `invoice payment QR SVG rejected: ${error instanceof Error ? error.message : "SVG rejected"}`);
    }
  }
  let expiresAt: string | undefined;
  if (record.expiresAt !== undefined) {
    if (typeof record.expiresAt !== "string" || Number.isNaN(Date.parse(record.expiresAt))) {
      throw new ReportError("E_REPORT_GUARD", "invoice payment link expiresAt is invalid");
    }
    expiresAt = record.expiresAt;
  }
  return Object.freeze({
    url,
    ...(label !== undefined && label.length > 0 ? { label } : {}),
    ...(qrPayload !== undefined && qrPayload.length > 0 ? { qrPayload } : {}),
    ...(qrText !== undefined && qrText.length > 0 ? { qrText } : {}),
    ...(qrSvg !== undefined && qrSvg.length > 0 ? { qrSvg } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  });
}

export interface InvoicePaymentLinkRequest {
  readonly companyId: string;
  readonly bookId: string;
  readonly invoiceId: string;
  readonly invoiceNumber: string;
  readonly customerId: string;
  readonly amountDue: { readonly num: bigint; readonly denom: bigint };
  readonly currency: string;
}

export interface InvoicePaymentLinkResolver {
  resolveInvoicePaymentLink(input: InvoicePaymentLinkRequest): Promise<InvoicePaymentLink | null> | InvoicePaymentLink | null;
}

export async function generateInvoiceDocument(request: {
  driver: StoreDriver;
  scope: ReportScope;
  invoiceId: string;
  generatedAt?: string;
  title?: string;
  format?: "html" | "json" | string;
  paymentLink?: InvoicePaymentLink | null;
  paymentLinkProvider?: InvoicePaymentLinkResolver | null;
  includePaymentLink?: boolean;
}): Promise<InvoiceDocumentArtifact> {
  let payload = await buildInvoiceDocumentPayload(request.driver, request.scope, {
    invoiceId: request.invoiceId,
    ...(request.generatedAt ? { generatedAt: request.generatedAt } : {}),
    ...(request.title ? { title: request.title } : {}),
    ...(request.paymentLink ? { paymentLink: request.paymentLink } : {}),
  });
  if (
    !payload.paymentLink &&
    request.paymentLinkProvider &&
    request.includePaymentLink !== false &&
    payload.documentType === "invoice" &&
    !["draft", "voided", "paid", "pending_approval"].includes(payload.status)
  ) {
    const amountDue = payload.totals.balanceDue;
    const result = await request.paymentLinkProvider.resolveInvoicePaymentLink({
      companyId: payload.scope.companyId,
      bookId: payload.scope.bookId,
      invoiceId: request.invoiceId,
      invoiceNumber: payload.number,
      customerId: payload.billTo.id,
      amountDue: { num: BigInt(amountDue.num), denom: BigInt(amountDue.denom) },
      currency: payload.currency.mnemonic,
    });
    if (result !== null && result !== undefined) {
      const link = validateInvoicePaymentLink(result);
      payload = { ...payload, paymentLink: link };
    }
  }
  return renderInvoiceDocumentPayload(payload, { format: request.format ?? "html" });
}
