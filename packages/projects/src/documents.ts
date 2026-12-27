// SPDX-License-Identifier: MIT
// Deterministic sure-document projects reports: proposal quote, project
// profitability and commission statement. SQL query builders are separated
// from pure render functions so render performance measures no SQL.

import { createHash } from "node:crypto";
import { DocumentError, renderDocument } from "@shing.wong/sure-document";
import { attachReportStylesheet } from "@shing.wong/sure-accounting-reports";
import type { StoreDriver } from "@shing.wong/sure-store";
import { AccountingError } from "./errors.js";
import {
  ZERO,
  add,
  div,
  equal,
  formatMoney,
  mul,
  parseNonNegativeRat,
  parseRat,
  sub,
  wireRat,
  type Rat,
} from "./rational.js";
import {
  assertIsoDate,
  engineOf,
  optionalText,
  ph,
  requiredText,
  tableExists,
  toBigInt,
} from "./sql.js";
import {
  computeCommissionStatement,
  computeProjectProfitability,
  type CommissionStatementSummary,
  type ProjectProfitabilitySummary,
} from "./store.js";

export type ProjectsReportType = "proposal-quote" | "project-profitability" | "commission-statement";
export type ProjectsReportFormat = "html" | "json" | "csv";

export interface ProjectsReportCatalogEntry {
  readonly type: ProjectsReportType;
  readonly title: string;
  readonly description: string;
  readonly requiresWorm: boolean;
  readonly formats: readonly ProjectsReportFormat[];
}

export const PROJECTS_REPORT_CATALOG: readonly ProjectsReportCatalogEntry[] = Object.freeze([
  Object.freeze({
    type: "proposal-quote",
    title: "Proposal / Quote",
    description: "Branded customer quote with line items, totals and signature block.",
    requiresWorm: false,
    formats: Object.freeze(["html", "json"] as const),
  }),
  Object.freeze({
    type: "project-profitability",
    title: "Project Profitability",
    description: "Bid vs billed vs labor, expense and commission margin by job.",
    requiresWorm: false,
    formats: Object.freeze(["html", "json", "csv"] as const),
  }),
  Object.freeze({
    type: "commission-statement",
    title: "Commission Statement",
    description: "Sales commissions summarized by rep and commission type.",
    requiresWorm: false,
    formats: Object.freeze(["html", "json", "csv"] as const),
  }),
]);

export const REPORT_CATALOG = PROJECTS_REPORT_CATALOG;

export function getReportCatalog(effective?: { readonly projects?: boolean }): readonly ProjectsReportCatalogEntry[] {
  if (effective && effective.projects !== true) return [];
  return PROJECTS_REPORT_CATALOG;
}

export interface WireRational {
  readonly num: string;
  readonly denom: string;
}

export interface ProjectsReportScope {
  readonly companyId: string;
  readonly bookId: string;
  readonly bookName?: string;
  readonly companyName?: string;
  readonly customerName?: string;
  readonly customerEmail?: string;
}

export interface ProposalQuotePayload {
  readonly schema: "sure-accounting-projects-report/1";
  readonly reportType: "proposal-quote";
  readonly title: string;
  readonly generatedAt: string;
  readonly scope: ProjectsReportScope;
  readonly parameters: Record<string, unknown>;
  readonly proposal: Record<string, unknown>;
  readonly lines: readonly {
    readonly lineNo: number;
    readonly lineType: string;
    readonly description: string;
    readonly quantity: WireRational;
    readonly unitPrice: WireRational;
    readonly amount: WireRational;
    readonly quantityDisplay: string;
    readonly unitPriceDisplay: string;
    readonly amountDisplay: string;
  }[];
  readonly totals: {
    readonly subtotal: WireRational;
    readonly tax: WireRational;
    readonly total: WireRational;
    readonly subtotalDisplay: string;
    readonly taxDisplay: string;
    readonly totalDisplay: string;
  };
  readonly signatureBlock: readonly string[];
  readonly guards: readonly string[];
  readonly guardStatus: "passed";
  readonly watermark?: undefined;
}

export interface ProjectProfitabilityRowPayload {
  readonly jobId: string;
  readonly jobCode: string;
  readonly jobName: string;
  readonly customerId: string | null;
  readonly proposalId: string | null;
  readonly proposalNumber: string | null;
  readonly bidAmount: WireRational;
  readonly billedAmount: WireRational;
  readonly laborCost: WireRational;
  readonly expenseCost: WireRational;
  readonly commissionCost: WireRational;
  readonly totalCost: WireRational;
  readonly grossMargin: WireRational;
  readonly bidDisplay: string;
  readonly billedDisplay: string;
  readonly laborDisplay: string;
  readonly expenseDisplay: string;
  readonly commissionDisplay: string;
  readonly totalCostDisplay: string;
  readonly marginDisplay: string;
}

export interface ProjectProfitabilityPayload {
  readonly schema: "sure-accounting-projects-report/1";
  readonly reportType: "project-profitability";
  readonly title: string;
  readonly generatedAt: string;
  readonly scope: ProjectsReportScope;
  readonly parameters: Record<string, unknown>;
  readonly rows: readonly ProjectProfitabilityRowPayload[];
  readonly totals: {
    readonly bidAmount: WireRational;
    readonly billedAmount: WireRational;
    readonly laborCost: WireRational;
    readonly expenseCost: WireRational;
    readonly commissionCost: WireRational;
    readonly totalCost: WireRational;
    readonly grossMargin: WireRational;
    readonly bidDisplay: string;
    readonly billedDisplay: string;
    readonly laborDisplay: string;
    readonly expenseDisplay: string;
    readonly commissionDisplay: string;
    readonly totalCostDisplay: string;
    readonly marginDisplay: string;
  };
  readonly watermark: "CONTROLLED PREVIEW";
  readonly guards: readonly string[];
  readonly guardStatus: "passed";
}

export interface CommissionStatementRowPayload {
  readonly employeeId: string;
  readonly employeeName: string;
  readonly empNo: string | null;
  readonly commissionType: string;
  readonly count: number;
  readonly basis: WireRational;
  readonly amount: WireRational;
  readonly basisDisplay: string;
  readonly amountDisplay: string;
}

export interface CommissionStatementPayload {
  readonly schema: "sure-accounting-projects-report/1";
  readonly reportType: "commission-statement";
  readonly title: string;
  readonly generatedAt: string;
  readonly scope: ProjectsReportScope;
  readonly parameters: Record<string, unknown>;
  readonly rows: readonly CommissionStatementRowPayload[];
  readonly totals: {
    readonly count: number;
    readonly basis: WireRational;
    readonly amount: WireRational;
    readonly basisDisplay: string;
    readonly amountDisplay: string;
  };
  readonly watermark: "CONTROLLED PREVIEW";
  readonly guards: readonly string[];
  readonly guardStatus: "passed";
}

export type ProjectsReportPayload =
  | ProposalQuotePayload
  | ProjectProfitabilityPayload
  | CommissionStatementPayload;

export interface ProjectsReportArtifact {
  readonly reportType: ProjectsReportType;
  readonly format: ProjectsReportFormat;
  readonly title: string;
  readonly generatedAt: string;
  readonly scope: ProjectsReportScope;
  readonly parameters: Record<string, unknown>;
  readonly columns: readonly { readonly key: string; readonly label: string; readonly align?: "left" | "right" }[];
  readonly rows: readonly Record<string, unknown>[];
  readonly totals: Record<string, unknown>;
  readonly guards: readonly string[];
  readonly guardStatus: "passed";
  readonly html: string;
  readonly json: string;
  readonly csv: string;
  readonly jsonData: Record<string, unknown>;
  readonly content: string;
  readonly sheetCount: number;
  readonly htmlSha256: string;
  readonly contentSha256: string;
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
    {
      num: toBigInt(row[`${prefix}_num`] ?? 0, `${prefix}_num`),
      denom: toBigInt(row[`${prefix}_denom`] ?? 1, `${prefix}_denom`),
    },
    prefix,
  );
}
function parseWire(value: unknown, label: string): Rat {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const denom = record.denom;
    if (denom === "1" || denom === 1 || denom === 1n) {
      const num = record.num;
      if (typeof num === "string" && /^-?\d+$/.test(num)) return { num: BigInt(num), denom: 1n };
      if (typeof num === "bigint") return { num, denom: 1n };
    }
  }
  return parseRat(value, label);
}
function wire(v: Rat): WireRational {
  return wireRat(v);
}
function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function generatedAtValue(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) return new Date().toISOString();
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) throw new AccountingError("E_CLI_ARGS", "generatedAt is invalid");
  return parsed.toISOString();
}
function titleValue(value: unknown, fallback: string): string {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value !== "string" || value.trim().length === 0 || value.length > 200) {
    throw new AccountingError("E_CLI_ARGS", "title must be 1..200 characters");
  }
  return value.trim();
}

async function loadBookName(driver: StoreDriver, companyId: string, bookId: string): Promise<string> {
  const rows = await driver.query(
    `SELECT name FROM books WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} LIMIT 1`,
    [bookId, companyId],
  );
  if (!rows[0]) throw new AccountingError("E_PROJECT_NOT_FOUND", `book "${bookId}" not found`);
  return rowString(rows[0].name ?? bookId);
}
async function loadCompanyName(driver: StoreDriver, companyId: string): Promise<string | undefined> {
  if (!(await tableExists(driver, engineOf(driver), "companies", "companies"))) return undefined;
  const rows = await driver.query(`SELECT legal_name FROM companies WHERE id = ${ph(driver, 1)} LIMIT 1`, [companyId]);
  return rowNullable(rows[0]?.legal_name) ?? undefined;
}

export async function buildProposalQuotePayload(
  driver: StoreDriver,
  input: {
    readonly companyId: string;
    readonly bookId: string;
    readonly proposalId: string;
    readonly generatedAt?: string;
    readonly title?: string;
  },
): Promise<ProposalQuotePayload> {
  const proposalId = requiredText(input.proposalId, "proposalId", 128);
  const bookName = await loadBookName(driver, input.companyId, input.bookId);
  const companyName = await loadCompanyName(driver, input.companyId);
  const rows = await driver.query(
    `SELECT * FROM project_proposals WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} AND book_id = ${ph(driver, 3)} LIMIT 1`,
    [proposalId, input.companyId, input.bookId],
  );
  if (!rows[0]) throw new AccountingError("E_PROJECT_NOT_FOUND", `proposal "${proposalId}" not found`);
  const proposal = rows[0] as Record<string, unknown>;
  const lineRows = await driver.query(
    `SELECT * FROM project_proposal_lines WHERE proposal_id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} ORDER BY line_no, id`,
    [proposalId, input.companyId],
  );
  const customerRows = (await tableExists(driver, engineOf(driver), "customers", "customers"))
    ? await driver.query(
        `SELECT name, email FROM customers WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} AND book_id = ${ph(driver, 3)} LIMIT 1`,
        [rowString(proposal.customer_id), input.companyId, input.bookId],
      )
    : [];
  const customerName = rowNullable(customerRows[0]?.name) ?? rowString(proposal.customer_id);
  const customerEmail = rowNullable(customerRows[0]?.email) ?? undefined;
  const subtotal = rowRat(proposal, "subtotal");
  const tax = rowRat(proposal, "tax");
  const total = rowRat(proposal, "total");
  if (!equal(add(subtotal, tax, "quote total guard"), total)) {
    throw new AccountingError("E_REPORT_GUARD", "proposal quote subtotal + tax does not equal total");
  }
  const lines = lineRows.map((row) => {
    const quantity = rowRat(row, "quantity");
    const unitPrice = rowRat(row, "unit_price");
    const amount = rowRat(row, "amount");
    return {
      lineNo: rowNumber(row.line_no),
      lineType: rowString(row.line_type),
      description: rowString(row.description),
      quantity: wire(quantity),
      unitPrice: wire(unitPrice),
      amount: wire(amount),
      quantityDisplay: formatMoney(quantity),
      unitPriceDisplay: formatMoney(unitPrice),
      amountDisplay: formatMoney(amount),
    };
  });
  return {
    schema: "sure-accounting-projects-report/1",
    reportType: "proposal-quote",
    title: titleValue(input.title, `Proposal Quote ${rowString(proposal.proposal_number)}`),
    generatedAt: generatedAtValue(input.generatedAt),
    scope: {
      companyId: input.companyId,
      bookId: input.bookId,
      bookName,
      ...(companyName ? { companyName } : {}),
      customerName,
      ...(customerEmail ? { customerEmail } : {}),
    },
    parameters: { proposalId },
    proposal: {
      id: proposalId,
      proposalNumber: rowString(proposal.proposal_number),
      customerId: rowString(proposal.customer_id),
      customerName,
      title: rowString(proposal.title),
      status: rowString(proposal.status),
      issueDate: rowString(proposal.issue_date),
      validUntil: rowString(proposal.valid_until),
      salesEmployeeId: rowNullable(proposal.sales_employee_id),
      notes: rowNullable(proposal.notes),
      equipmentCommBps: rowNumber(proposal.equipment_comm_bps),
      serviceCommBps: rowNumber(proposal.service_comm_bps),
    },
    lines,
    totals: {
      subtotal: wire(subtotal),
      tax: wire(tax),
      total: wire(total),
      subtotalDisplay: formatMoney(subtotal),
      taxDisplay: formatMoney(tax),
      totalDisplay: formatMoney(total),
    },
    signatureBlock: ["Authorized signature", "Date"],
    guards: ["subtotal + tax == total"],
    guardStatus: "passed",
  };
}

function mapProfitabilityPayload(
  input: {
    readonly companyId: string;
    readonly bookId: string;
    readonly generatedAt?: string;
    readonly title?: string;
    readonly jobId?: string;
  },
  bookName: string,
  companyName: string | undefined,
  summary: ProjectProfitabilitySummary,
): ProjectProfitabilityPayload {
  const rows: ProjectProfitabilityRowPayload[] = summary.rows.map((row) => ({
    jobId: row.jobId,
    jobCode: row.jobCode,
    jobName: row.jobName,
    customerId: row.customerId,
    proposalId: row.proposalId,
    proposalNumber: row.proposalNumber,
    bidAmount: wire(row.bidAmount),
    billedAmount: wire(row.billedAmount),
    laborCost: wire(row.laborCost),
    expenseCost: wire(row.expenseCost),
    commissionCost: wire(row.commissionCost),
    totalCost: wire(row.totalCost),
    grossMargin: wire(row.grossMargin),
    bidDisplay: formatMoney(row.bidAmount),
    billedDisplay: formatMoney(row.billedAmount),
    laborDisplay: formatMoney(row.laborCost),
    expenseDisplay: formatMoney(row.expenseCost),
    commissionDisplay: formatMoney(row.commissionCost),
    totalCostDisplay: formatMoney(row.totalCost),
    marginDisplay: formatMoney(row.grossMargin),
  }));
  const t = summary.totals;
  return {
    schema: "sure-accounting-projects-report/1",
    reportType: "project-profitability",
    title: titleValue(input.title, "Project Profitability"),
    generatedAt: generatedAtValue(input.generatedAt),
    scope: {
      companyId: input.companyId,
      bookId: input.bookId,
      bookName,
      ...(companyName ? { companyName } : {}),
    },
    parameters: { ...(input.jobId ? { jobId: input.jobId } : {}) },
    rows,
    totals: {
      bidAmount: wire(t.bidAmount),
      billedAmount: wire(t.billedAmount),
      laborCost: wire(t.laborCost),
      expenseCost: wire(t.expenseCost),
      commissionCost: wire(t.commissionCost),
      totalCost: wire(t.totalCost),
      grossMargin: wire(t.grossMargin),
      bidDisplay: formatMoney(t.bidAmount),
      billedDisplay: formatMoney(t.billedAmount),
      laborDisplay: formatMoney(t.laborCost),
      expenseDisplay: formatMoney(t.expenseCost),
      commissionDisplay: formatMoney(t.commissionCost),
      totalCostDisplay: formatMoney(t.totalCost),
      marginDisplay: formatMoney(t.grossMargin),
    },
    watermark: "CONTROLLED PREVIEW",
    guards: [
      "grossMargin == billedAmount - laborCost - expenseCost - commissionCost",
      "sum(rows.billedAmount) == totals.billedAmount",
      "sum(rows.totalCost) == totals.totalCost",
      "sum(rows.grossMargin) == totals.grossMargin",
    ],
    guardStatus: "passed",
  };
}

export async function buildProjectProfitabilityPayload(
  driver: StoreDriver,
  input: {
    readonly companyId: string;
    readonly bookId: string;
    readonly jobId?: string;
    readonly generatedAt?: string;
    readonly title?: string;
  },
): Promise<ProjectProfitabilityPayload> {
  const bookName = await loadBookName(driver, input.companyId, input.bookId);
  const companyName = await loadCompanyName(driver, input.companyId);
  const jobId = input.jobId ? requiredText(input.jobId, "jobId", 128) : undefined;
  const summary = await computeProjectProfitability(driver, {
    companyId: input.companyId,
    bookId: input.bookId,
    ...(jobId ? { jobId } : {}),
  });
  return mapProfitabilityPayload(
    {
      companyId: input.companyId,
      bookId: input.bookId,
      ...(input.generatedAt ? { generatedAt: input.generatedAt } : {}),
      ...(input.title ? { title: input.title } : {}),
      ...(jobId ? { jobId } : {}),
    },
    bookName,
    companyName,
    summary,
  );
}

export async function buildCommissionStatementPayload(
  driver: StoreDriver,
  input: {
    readonly companyId: string;
    readonly bookId: string;
    readonly fromDate?: string;
    readonly toDate?: string;
    readonly employeeId?: string;
    readonly commissionType?: string;
    readonly status?: string;
    readonly generatedAt?: string;
    readonly title?: string;
  },
): Promise<CommissionStatementPayload> {
  const bookName = await loadBookName(driver, input.companyId, input.bookId);
  const companyName = await loadCompanyName(driver, input.companyId);
  const fromDate = input.fromDate ? assertIsoDate(input.fromDate, "fromDate") : undefined;
  const toDate = input.toDate ? assertIsoDate(input.toDate, "toDate") : undefined;
  if (fromDate && toDate && toDate < fromDate) throw new AccountingError("E_CLI_ARGS", "toDate must not precede fromDate");
  const summary: CommissionStatementSummary = await computeCommissionStatement(driver, {
    companyId: input.companyId,
    bookId: input.bookId,
    ...(fromDate ? { fromDate } : {}),
    ...(toDate ? { toDate } : {}),
    ...(input.employeeId ? { employeeId: input.employeeId } : {}),
    ...(input.commissionType ? { commissionType: input.commissionType } : {}),
    ...(input.status ? { status: input.status } : {}),
  });
  const rows: CommissionStatementRowPayload[] = summary.rows.map((row) => ({
    employeeId: row.employeeId,
    employeeName: row.employeeName,
    empNo: row.empNo,
    commissionType: row.commissionType,
    count: row.count,
    basis: wire(row.basis),
    amount: wire(row.amount),
    basisDisplay: formatMoney(row.basis),
    amountDisplay: formatMoney(row.amount),
  }));
  return {
    schema: "sure-accounting-projects-report/1",
    reportType: "commission-statement",
    title: titleValue(input.title, "Commission Statement"),
    generatedAt: generatedAtValue(input.generatedAt),
    scope: {
      companyId: input.companyId,
      bookId: input.bookId,
      bookName,
      ...(companyName ? { companyName } : {}),
    },
    parameters: {
      ...(fromDate ? { fromDate } : {}),
      ...(toDate ? { toDate } : {}),
      ...(input.employeeId ? { employeeId: input.employeeId } : {}),
      ...(input.commissionType ? { commissionType: input.commissionType } : {}),
      ...(input.status ? { status: input.status } : {}),
    },
    rows,
    totals: {
      count: summary.totals.count,
      basis: wire(summary.totals.basis),
      amount: wire(summary.totals.amount),
      basisDisplay: formatMoney(summary.totals.basis),
      amountDisplay: formatMoney(summary.totals.amount),
    },
    watermark: "CONTROLLED PREVIEW",
    guards: [
      "sum(rows.amount) == totals.amount",
      "sum(rows.basis) == totals.basis",
      "sum(rows.count) == totals.count",
    ],
    guardStatus: "passed",
  };
}

const REPORT_ALIASES: Record<string, ProjectsReportType> = {
  "proposal-quote": "proposal-quote",
  quote: "proposal-quote",
  proposal: "proposal-quote",
  "project-profitability": "project-profitability",
  profitability: "project-profitability",
  "commission-statement": "commission-statement",
  "commission-summary": "commission-statement",
};

export function resolveProjectsReportType(type: string): ProjectsReportType | null {
  return REPORT_ALIASES[String(type ?? "").trim()] ?? null;
}

export async function buildProjectsReportPayload(
  driver: StoreDriver,
  reportTypeInput: string,
  scope: { readonly companyId: string; readonly bookId: string },
  params: Record<string, unknown> = {},
): Promise<ProjectsReportPayload> {
  const reportType = resolveProjectsReportType(reportTypeInput);
  if (!reportType) throw new AccountingError("E_CLI_ARGS", `unknown projects report type "${reportTypeInput}"`);
  const generatedAtRaw = params.generatedAt ?? params.generated_at;
  const titleRaw = params.title;
  const shared = {
    companyId: scope.companyId,
    bookId: scope.bookId,
    ...(typeof generatedAtRaw === "string" ? { generatedAt: generatedAtRaw } : {}),
    ...(typeof titleRaw === "string" ? { title: titleRaw } : {}),
  };
  if (reportType === "proposal-quote") {
    const proposalId = params.proposalId ?? params.proposal_id ?? params.id;
    if (typeof proposalId !== "string" || !proposalId) {
      throw new AccountingError("E_CLI_ARGS", "proposalId is required for proposal-quote");
    }
    return buildProposalQuotePayload(driver, { ...shared, proposalId });
  }
  if (reportType === "project-profitability") {
    const jobId = params.jobId ?? params.job_id;
    return buildProjectProfitabilityPayload(driver, {
      ...shared,
      ...(typeof jobId === "string" && jobId ? { jobId } : {}),
    });
  }
  const fromDate = params.fromDate ?? params.from_date;
  const toDate = params.toDate ?? params.to_date;
  const employeeId = params.employeeId ?? params.employee_id;
  const commissionType = params.commissionType ?? params.commission_type;
  const status = params.status;
  return buildCommissionStatementPayload(driver, {
    ...shared,
    ...(typeof fromDate === "string" && fromDate ? { fromDate } : {}),
    ...(typeof toDate === "string" && toDate ? { toDate } : {}),
    ...(typeof employeeId === "string" && employeeId ? { employeeId } : {}),
    ...(typeof commissionType === "string" && commissionType ? { commissionType } : {}),
    ...(typeof status === "string" && status ? { status } : {}),
  });
}

// --------------------------------------------------------------- pure render

type ColumnDef = { readonly key: string; readonly label: string; readonly align?: "left" | "right" };

function reportColumns(reportType: ProjectsReportType): ColumnDef[] {
  if (reportType === "proposal-quote") {
    return [
      { key: "lineNo", label: "#" },
      { key: "lineType", label: "Type" },
      { key: "description", label: "Description" },
      { key: "quantityDisplay", label: "Qty", align: "right" },
      { key: "unitPriceDisplay", label: "Unit Price", align: "right" },
      { key: "amountDisplay", label: "Amount", align: "right" },
    ];
  }
  if (reportType === "project-profitability") {
    return [
      { key: "jobCode", label: "Job" },
      { key: "jobName", label: "Name" },
      { key: "bidDisplay", label: "Bid", align: "right" },
      { key: "billedDisplay", label: "Billed", align: "right" },
      { key: "laborDisplay", label: "Labor", align: "right" },
      { key: "expenseDisplay", label: "Expense", align: "right" },
      { key: "commissionDisplay", label: "Commission", align: "right" },
      { key: "marginDisplay", label: "Margin", align: "right" },
    ];
  }
  return [
    { key: "employeeName", label: "Rep" },
    { key: "commissionType", label: "Type" },
    { key: "count", label: "Count", align: "right" },
    { key: "basisDisplay", label: "Basis", align: "right" },
    { key: "amountDisplay", label: "Amount", align: "right" },
  ];
}

const REPORT_CSS = `.sure-document { font-family: Inter, system-ui, -apple-system, "Segoe UI", sans-serif; font-size: 10pt; color: #111; }
.sure-table { width: 100%; border-collapse: collapse; }
.sure-table th, .sure-table td { padding: 2pt 4pt; border-bottom: 0.5pt solid #ccc; vertical-align: top; }
.sure-table th { text-align: left; }
.sure-table td[align="right"], .sure-table th[align="right"] { text-align: right; }`;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
function wrapHtml(title: string, bodyHtml: string): string {
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    `<title>${escapeHtml(title)}</title>`,
    `<style>\n${REPORT_CSS}\n</style>`,
    "</head>",
    "<body>",
    bodyHtml,
    "</body>",
    "</html>",
    "",
  ].join("\n");
}
function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(text) && !/^-\d+(?:\.\d+)?$/.test(text)) text = `'${text}`;
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}
function toCsv(columns: readonly ColumnDef[], rows: ReadonlyArray<Record<string, unknown>>): string {
  const lines = [columns.map((column) => csvCell(column.label)).join(",")];
  for (const row of rows) lines.push(columns.map((column) => csvCell(row[column.key])).join(","));
  return `${lines.join("\n")}\n`;
}

function pageMetrics() {
  const sheetWidth = 612;
  const sheetHeight = 792;
  const margin = 36;
  const header = 36;
  const footer = 34;
  return {
    x: margin,
    y: margin + header,
    width: sheetWidth - margin * 2,
    height: sheetHeight - margin * 2 - header - footer,
  };
}

function buildLayout(
  title: string,
  generatedAt: string,
  bookName: string,
  subtitle: string,
  summaryLines: readonly string[],
  columns: readonly ColumnDef[],
  guards: readonly string[],
  params: Record<string, unknown>,
  watermark?: string,
): Record<string, unknown> {
  const metrics = pageMetrics();
  const elements: Array<Record<string, unknown>> = [
    {
      kind: "header",
      id: "projects-report-header",
      repeat: "all",
      zones: { left: title, center: bookName, right: "" },
    },
    {
      kind: "footer",
      id: "projects-report-footer",
      repeat: "all",
      zones: { left: "", center: `Generated ${generatedAt}`, right: "" },
    },
    ...(watermark
      ? [
          {
            kind: "watermark",
            id: "projects-report-watermark",
            zones: { center: watermark },
            opacity: 0.08,
            angle: -35,
            mode: "screen",
          },
        ]
      : []),
    {
      kind: "text",
      id: "projects-report-title",
      x: metrics.x,
      y: metrics.y,
      w: metrics.width,
      h: 18,
      text: title,
      bold: true,
      size: 14,
    },
    {
      kind: "text",
      id: "projects-report-subtitle",
      x: metrics.x,
      y: metrics.y + 18,
      w: metrics.width,
      h: 12,
      text: subtitle,
      size: 8,
    },
  ];
  let y = metrics.y + 32;
  summaryLines.forEach((line, index) => {
    elements.push({
      kind: "text",
      id: `projects-report-summary-${index + 1}`,
      x: metrics.x,
      y,
      w: metrics.width,
      h: 11,
      text: line,
      size: 8,
    });
    y += 11;
  });
  elements.push({
    kind: "table",
    id: "projects-report-table",
    x: metrics.x,
    y: y + 4,
    w: metrics.width,
    h: 100,
    columns: columns.map((column) => ({ label: column.label, field: column.key, align: column.align })),
    rows: [],
    repeatHeader: true,
    rowHeight: 12,
  });
  return {
    mode: "flow",
    sheet: {
      size: "letter",
      orientation: "portrait",
      margins: { top: 36, right: 36, bottom: 36, left: 36 },
      header: { height: 36 },
      footer: { height: 34 },
    },
    guards: [...guards],
    bands: [{ id: "projects-report-body", elements }],
    params,
  };
}

function guardScale(values: readonly Rat[]): { scale: bigint; scaled: (value: Rat) => number } {
  let scale = 1n;
  for (const value of values) {
    const denom = value.denom;
    if (scale % denom === 0n) continue;
    let a = scale;
    let b = denom;
    while (b !== 0n) {
      const t = a % b;
      a = b;
      b = t;
    }
    const gcd = a < 0n ? -a : a;
    const factor = denom / gcd;
    scale *= factor;
    if (scale > 900719925474000n) {
      scale = 1n;
      break;
    }
  }
  return { scale, scaled: (value: Rat) => Number((value.num * scale) / value.denom) };
}

function validateFormat(reportType: ProjectsReportType, format: string | undefined): ProjectsReportFormat {
  const value = (format ?? "html").toLowerCase();
  const allowed: readonly string[] =
    reportType === "proposal-quote" ? ["html", "json"] : ["html", "json", "csv"];
  if (!allowed.includes(value)) {
    throw new AccountingError(
      "E_CLI_ARGS",
      `format for ${reportType} must be one of: ${allowed.join(", ")}`,
    );
  }
  return value as ProjectsReportFormat;
}

export function renderProjectsReport(
  payload: ProjectsReportPayload,
  options: { readonly format?: string } = {},
): ProjectsReportArtifact {
  const format = validateFormat(payload.reportType, options.format);
  const columns = reportColumns(payload.reportType);
  let displayRows: Array<Record<string, unknown>> = [];
  let summaryLines: string[] = [];
  let totalsDisplay: Record<string, unknown> = {};
  let params: Record<string, unknown> = { generated_at: payload.generatedAt };
  let layoutGuards: readonly string[] = [];
  if (payload.reportType === "proposal-quote") {
    const subtotal = parseWire(payload.totals.subtotal, "subtotal");
    const tax = parseWire(payload.totals.tax, "tax");
    const total = parseWire(payload.totals.total, "total");
    if (subtotal.num < 0n || tax.num < 0n || total.num < 0n || !equal(add(subtotal, tax, "quote total"), total)) {
      throw new AccountingError("E_REPORT_GUARD", "proposal quote subtotal + tax must equal total");
    }
    let lineSubtotal = ZERO;
    for (const line of payload.lines) {
      lineSubtotal = add(lineSubtotal, parseWire(line.amount, "line amount"), "quote line subtotal");
    }
    if (!equal(lineSubtotal, subtotal)) {
      throw new AccountingError("E_REPORT_GUARD", "proposal quote line amounts do not equal subtotal");
    }
    const scaler = guardScale([subtotal, tax, total]);
    params = {
      generated_at: payload.generatedAt,
      totals: {
        subtotalGuard: scaler.scaled(subtotal),
        taxGuard: scaler.scaled(tax),
        totalGuard: scaler.scaled(total),
      },
    };
    layoutGuards = ["totals.subtotalGuard + totals.taxGuard == totals.totalGuard"];
    summaryLines = [
      `Customer ${payload.scope.customerName ?? rowString(payload.proposal.customerName)} · Proposal ${rowString(payload.proposal.proposalNumber)} · Status ${rowString(payload.proposal.status)}`,
      `Issue date ${rowString(payload.proposal.issueDate)} · Valid until ${rowString(payload.proposal.validUntil)}`,
      `Subtotal ${payload.totals.subtotalDisplay} · Tax ${payload.totals.taxDisplay} · Total ${payload.totals.totalDisplay}`,
      ...(payload.signatureBlock.length > 0 ? [`Signature: ${payload.signatureBlock.join(" / ")}`] : []),
      ...(payload.proposal.notes ? [`Notes: ${rowString(payload.proposal.notes)}`] : []),
    ];
    displayRows = payload.lines.map((line) => ({
      lineNo: line.lineNo,
      lineType: line.lineType,
      description: line.description,
      quantityDisplay: line.quantityDisplay,
      unitPriceDisplay: line.unitPriceDisplay,
      amountDisplay: line.amountDisplay,
    }));
    totalsDisplay = {
      subtotal: payload.totals.subtotalDisplay,
      tax: payload.totals.taxDisplay,
      total: payload.totals.totalDisplay,
    };
  } else if (payload.reportType === "project-profitability") {
    let sumBilled = ZERO;
    let sumTotalCost = ZERO;
    let sumMargin = ZERO;
    const parsedRows: Array<{
      row: ProjectProfitabilityRowPayload;
      bid: Rat;
      billed: Rat;
      labor: Rat;
      expense: Rat;
      commission: Rat;
      totalCost: Rat;
      margin: Rat;
    }> = [];
    for (const row of payload.rows) {
      const bid = parseWire(row.bidAmount, "bidAmount");
      const billed = parseWire(row.billedAmount, "billedAmount");
      const labor = parseWire(row.laborCost, "laborCost");
      const expense = parseWire(row.expenseCost, "expenseCost");
      const commission = parseWire(row.commissionCost, "commissionCost");
      const totalCost = parseWire(row.totalCost, "totalCost");
      const margin = parseWire(row.grossMargin, "grossMargin");
      if (
        !equal(add(add(labor, expense, "row cost 1"), commission, "row cost 2"), totalCost) ||
        !equal(sub(billed, totalCost, "row margin"), margin)
      ) {
        throw new AccountingError("E_REPORT_GUARD", "project profitability row margin formula failed");
      }
      parsedRows.push({ row, bid, billed, labor, expense, commission, totalCost, margin });
      sumBilled = add(sumBilled, billed, "profitability billed total");
      sumTotalCost = add(sumTotalCost, totalCost, "profitability cost total");
      sumMargin = add(sumMargin, margin, "profitability margin total");
    }
    const totalsBid = parseWire(payload.totals.bidAmount, "totals.bidAmount");
    const totalsBilled = parseWire(payload.totals.billedAmount, "totals.billedAmount");
    const totalsLabor = parseWire(payload.totals.laborCost, "totals.laborCost");
    const totalsExpense = parseWire(payload.totals.expenseCost, "totals.expenseCost");
    const totalsCommission = parseWire(payload.totals.commissionCost, "totals.commissionCost");
    const totalsCost = parseWire(payload.totals.totalCost, "totals.totalCost");
    const totalsMargin = parseWire(payload.totals.grossMargin, "totals.grossMargin");
    const totalsCostCalc = add(add(totalsLabor, totalsExpense, "totals cost 1"), totalsCommission, "totals cost 2");
    const totalsMarginCalc = sub(totalsBilled, totalsCostCalc, "totals margin");
    if (
      !equal(totalsBilled, sumBilled) ||
      !equal(totalsCost, sumTotalCost) ||
      !equal(totalsMargin, sumMargin) ||
      !equal(totalsCostCalc, totalsCost) ||
      !equal(totalsMarginCalc, totalsMargin)
    ) {
      throw new AccountingError("E_REPORT_GUARD", "project profitability totals do not reconcile");
    }
    const allValues: Rat[] = [
      totalsBid,
      totalsBilled,
      totalsCost,
      totalsMargin,
      ...parsedRows.flatMap((entry) => [entry.bid, entry.billed, entry.totalCost, entry.margin]),
    ];
    const scaler = guardScale(allValues);
    params = {
      generated_at: payload.generatedAt,
      totals: {
        bidGuard: scaler.scaled(totalsBid),
        billedGuard: scaler.scaled(totalsBilled),
        costGuard: scaler.scaled(totalsCost),
        marginGuard: scaler.scaled(totalsMargin),
      },
    };
    layoutGuards = [
      "sum(rows.billedGuard) == totals.billedGuard",
      "sum(rows.costGuard) == totals.costGuard",
      "sum(rows.marginGuard) == totals.marginGuard",
    ];
    summaryLines = [
      payload.watermark,
      `Jobs ${payload.rows.length} · Bid ${payload.totals.bidDisplay} · Billed ${payload.totals.billedDisplay} · Cost ${payload.totals.totalCostDisplay} · Margin ${payload.totals.marginDisplay}`,
      `Labor ${payload.totals.laborDisplay} · Expense ${payload.totals.expenseDisplay} · Commission ${payload.totals.commissionDisplay}`,
    ];
    displayRows = parsedRows.map(({ row, billed, totalCost, margin }) => ({
      jobCode: row.jobCode,
      jobName: row.jobName,
      bidDisplay: row.bidDisplay,
      billedDisplay: row.billedDisplay,
      laborDisplay: row.laborDisplay,
      expenseDisplay: row.expenseDisplay,
      commissionDisplay: row.commissionDisplay,
      totalCostDisplay: row.totalCostDisplay,
      marginDisplay: row.marginDisplay,
      billedGuard: scaler.scaled(billed),
      costGuard: scaler.scaled(totalCost),
      marginGuard: scaler.scaled(margin),
    }));
    totalsDisplay = {
      bid: payload.totals.bidDisplay,
      billed: payload.totals.billedDisplay,
      labor: payload.totals.laborDisplay,
      expense: payload.totals.expenseDisplay,
      commission: payload.totals.commissionDisplay,
      totalCost: payload.totals.totalCostDisplay,
      grossMargin: payload.totals.marginDisplay,
    };
  } else {
    let sumBasis = ZERO;
    let sumAmount = ZERO;
    let sumCount = 0;
    const parsedRows: Array<{
      row: CommissionStatementRowPayload;
      basis: Rat;
      amount: Rat;
      count: number;
    }> = [];
    for (const row of payload.rows) {
      const basis = parseWire(row.basis, "basis");
      const amount = parseWire(row.amount, "amount");
      parsedRows.push({ row, basis, amount, count: row.count });
      sumBasis = add(sumBasis, basis, "statement basis total");
      sumAmount = add(sumAmount, amount, "statement amount total");
      sumCount += row.count;
    }
    const totalsBasis = parseWire(payload.totals.basis, "totals.basis");
    const totalsAmount = parseWire(payload.totals.amount, "totals.amount");
    if (!equal(totalsBasis, sumBasis) || !equal(totalsAmount, sumAmount) || payload.totals.count !== sumCount) {
      throw new AccountingError("E_REPORT_GUARD", "commission statement totals do not reconcile");
    }
    const scaler = guardScale([
      totalsBasis,
      totalsAmount,
      ...parsedRows.flatMap((entry) => [entry.basis, entry.amount]),
    ]);
    params = {
      generated_at: payload.generatedAt,
      totals: {
        basisGuard: scaler.scaled(totalsBasis),
        amountGuard: scaler.scaled(totalsAmount),
        countGuard: sumCount,
      },
    };
    layoutGuards = [
      "sum(rows.basisGuard) == totals.basisGuard",
      "sum(rows.amountGuard) == totals.amountGuard",
      "sum(rows.count) == totals.countGuard",
    ];
    summaryLines = [
      payload.watermark,
      `Rows ${payload.rows.length} · Commissions ${payload.totals.count} · Basis ${payload.totals.basisDisplay} · Amount ${payload.totals.amountDisplay}`,
    ];
    displayRows = parsedRows.map(({ row, basis, amount }) => ({
      employeeId: row.employeeId,
      employeeName: row.employeeName,
      empNo: row.empNo,
      commissionType: row.commissionType,
      count: row.count,
      basisDisplay: row.basisDisplay,
      amountDisplay: row.amountDisplay,
      basisGuard: scaler.scaled(basis),
      amountGuard: scaler.scaled(amount),
    }));
    totalsDisplay = {
      count: payload.totals.count,
      basis: payload.totals.basisDisplay,
      amount: payload.totals.amountDisplay,
    };
  }
  const watermark =
    payload.reportType === "proposal-quote" ? undefined : payload.watermark;
  const layout = buildLayout(
    payload.title,
    payload.generatedAt,
    payload.scope.bookName ?? payload.scope.bookId,
    payload.reportType.replace(/-/g, " "),
    summaryLines,
    columns,
    layoutGuards,
    params,
    watermark,
  );
  let html = "";
  let sheetCount = 0;
  if (format === "html") {
    try {
      const rendered = renderDocument({ layout, data: { params, rows: displayRows } });
      html = attachReportStylesheet(rendered.html, payload.title);
      sheetCount = rendered.sheetCount;
    } catch (error) {
      if (error instanceof DocumentError) {
        throw new AccountingError("E_REPORT_GUARD", `sure-document ${error.code}: ${error.message}`);
      }
      throw error;
    }
  }
  const jsonData: Record<string, unknown> = {
    schema: payload.schema,
    reportType: payload.reportType,
    title: payload.title,
    generatedAt: payload.generatedAt,
    scope: payload.scope,
    parameters: payload.parameters,
    ...(payload.reportType === "proposal-quote"
      ? {
          proposal: payload.proposal,
          lines: payload.lines,
          totals: payload.totals,
          signatureBlock: payload.signatureBlock,
        }
      : payload.reportType === "project-profitability"
        ? { rows: payload.rows, totals: payload.totals }
        : { rows: payload.rows, totals: payload.totals }),
    columns: columns.map((column) => ({ key: column.key, label: column.label })),
    displayRows,
    totalsDisplay,
    guards: payload.guards,
    guardStatus: "passed",
  };
  let jsonCache: string | undefined;
  const getJson = (): string => (jsonCache ??= `${JSON.stringify(jsonData, null, 2)}\n`);
  let csvCache: string | undefined;
  const getCsv = (): string => (csvCache ??= toCsv(columns, displayRows));
  const content = format === "html" ? html : format === "json" ? getJson() : getCsv();
  return {
    reportType: payload.reportType,
    format,
    title: payload.title,
    generatedAt: payload.generatedAt,
    scope: payload.scope,
    parameters: payload.parameters,
    columns,
    rows: displayRows,
    totals: totalsDisplay,
    guards: payload.guards,
    guardStatus: "passed",
    html,
    get json() {
      return getJson();
    },
    get csv() {
      return getCsv();
    },
    jsonData,
    content,
    sheetCount,
    htmlSha256: format === "html" ? sha256(html) : "",
    contentSha256: sha256(content),
  };
}

export const renderProjectReport = renderProjectsReport;
export const renderProjectProfitability = (
  payload: ProjectProfitabilityPayload,
  options: { readonly format?: string } = {},
) => renderProjectsReport(payload, options);
export const renderCommissionStatement = (
  payload: CommissionStatementPayload,
  options: { readonly format?: string } = {},
) => renderProjectsReport(payload, options);
export const renderProposalQuote = (
  payload: ProposalQuotePayload,
  options: { readonly format?: string } = {},
) => renderProjectsReport(payload, options);

export interface ProjectsOptionalReportContext {
  readonly companyId: string;
  readonly bookId: string;
  readonly driver?: unknown;
  readonly effective?: unknown;
  readonly reportType?: string;
  readonly params?: Record<string, unknown>;
  readonly format?: string;
  readonly actorRoles?: readonly string[];
  readonly store?: unknown;
}

export async function renderOptionalProjectsReport(
  reportTypeInput: string,
  params: Record<string, unknown>,
  context: ProjectsOptionalReportContext,
): Promise<Record<string, unknown> | null> {
  const reportType = resolveProjectsReportType(reportTypeInput);
  if (!reportType) return null;
  const driver = context.driver as StoreDriver | undefined;
  if (!driver) throw new AccountingError("E_CLI_ARGS", "projects report requires a store driver");
  const formatRaw = String(
    context.format ??
      (typeof (context.params ?? params).format === "string"
        ? (context.params ?? params).format
        : "html"),
  ).toLowerCase();
  const payload = await buildProjectsReportPayload(
    driver,
    reportType,
    { companyId: context.companyId, bookId: context.bookId },
    context.params ?? params,
  );
  const artifact = renderProjectsReport(payload, { format: formatRaw });
  return {
    format: artifact.format,
    title: artifact.title,
    generatedAt: artifact.generatedAt,
    contentType:
      artifact.format === "html"
        ? "text/html; charset=utf-8"
        : artifact.format === "csv"
          ? "text/csv; charset=utf-8"
          : "application/json; charset=utf-8",
    content: artifact.content,
    filename: `${reportType}-${artifact.generatedAt.slice(0, 10)}.${artifact.format}`,
    sha256: artifact.contentSha256,
    sheetCount: artifact.sheetCount,
    guards: artifact.guards,
    jsonData: artifact.jsonData,
    data: artifact.jsonData,
  };
}
