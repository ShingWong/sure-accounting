// SPDX-License-Identifier: MIT
// Payroll sure-document reports. SQL query builders are strictly separated
// from pure render functions so <10 ms render benchmarks measure no SQL.
// Payloads contain only masked PII last-4 values, never plaintext or
// encrypted PII envelopes.

import { createHash } from "node:crypto";
import { DocumentError, renderDocument } from "@shing.wong/sure-document";
import { attachReportStylesheet } from "@shing.wong/sure-accounting-reports";
import type { StoreDriver } from "@shing.wong/sure-store";
import { groupIntegerDigits } from "@shing.wong/sure-accounting-model/rational";
import { AccountingError } from "./errors.js";
import {
  ZERO,
  add,
  div,
  equal,
  formatMoney,
  formatQuantity,
  mul,
  neg,
  parseNonNegativeRat,
  parseRat,
  sub,
  wireRat,
  type Rat,
} from "./rational.js";
import {
  assertIsoDate,
  boolParam,
  engineOf,
  ph,
  readBool,
  tableExists,
  toBigInt,
} from "./sql.js";
import { getSelfEmployedSummary } from "./store.js";
import {
  defaultSupportedTaxYear,
  getTaxTablesForYear,
} from "./tax-tables.js";

export type PayrollReportType =
  | "payroll-stub"
  | "payroll-register"
  | "payroll-tax-summary"
  | "self-employed-tax";

export type PayrollReportFormat = "html" | "json" | "csv";

export interface PayrollReportCatalogEntry {
  readonly type: PayrollReportType;
  readonly title: string;
  readonly description: string;
  readonly requiresWorm: boolean;
  readonly formats: readonly PayrollReportFormat[];
}

export const PAYROLL_REPORT_CATALOG: readonly PayrollReportCatalogEntry[] = Object.freeze([
  Object.freeze({
    type: "payroll-stub",
    title: "Payroll Stub",
    description: "Branded pay stub with masked SSN/bank, current and YTD pay, itemized taxes/deductions and Controlled Preview watermark.",
    requiresWorm: false,
    formats: Object.freeze(["html", "json"] as const),
  }),
  Object.freeze({
    type: "payroll-register",
    title: "Payroll Register",
    description: "Payroll register grouped by location with separate informational IRC §45B FICA tip credit summary.",
    requiresWorm: false,
    formats: Object.freeze(["html", "json", "csv"] as const),
  }),
  Object.freeze({
    type: "payroll-tax-summary",
    title: "Payroll Tax Summary",
    description: "Quarterly Form 941 + LA LDR Form L-1 + LA LWC SUTA + FUTA preview worksheet.",
    requiresWorm: false,
    formats: Object.freeze(["html", "json", "csv"] as const),
  }),
  Object.freeze({
    type: "self-employed-tax",
    title: "Self-Employed Tax Estimate",
    description: "Schedule C net profit, owner draws, annual federal SE/federal income tax and Louisiana 3.00% flat Q1-Q4 estimates.",
    requiresWorm: false,
    formats: Object.freeze(["html", "json", "csv"] as const),
  }),
]);

export function getReportCatalog(effective?: {
  readonly payroll?: boolean;
  readonly selfEmployedTax?: boolean;
  readonly inventory?: boolean;
  readonly projects?: boolean;
}): readonly PayrollReportCatalogEntry[] {
  if (!effective) return PAYROLL_REPORT_CATALOG;
  const payrollEnabled = effective.payroll === true;
  const selfEmployedEnabled = effective.selfEmployedTax === true || payrollEnabled;
  return PAYROLL_REPORT_CATALOG.filter((entry) =>
    entry.type === "self-employed-tax" ? selfEmployedEnabled : payrollEnabled,
  );
}

export interface PayrollReportScope {
  readonly companyId: string;
  readonly bookId: string;
  readonly bookName?: string;
  readonly companyName?: string;
}

export interface WireRational {
  readonly num: string;
  readonly denom: string;
}

export interface PayrollStubPayload {
  readonly schema: "sure-accounting-payroll-report/1";
  readonly reportType: "payroll-stub";
  readonly title: string;
  readonly generatedAt: string;
  readonly scope: PayrollReportScope;
  readonly parameters: Record<string, unknown>;
  readonly banner: "CONTROLLED PREVIEW — NOT FOR OFFICIAL FILING";
  readonly watermark: "CONTROLLED PREVIEW";
  readonly run: Record<string, unknown>;
  readonly employee: Record<string, unknown>;
  readonly current: Record<string, WireRational>;
  readonly ytd: Record<string, WireRational>;
  readonly taxLines: readonly Record<string, unknown>[];
  readonly deductionLines: readonly Record<string, unknown>[];
  readonly totals: {
    readonly gross: WireRational;
    readonly pretaxDed: WireRational;
    readonly eeTax: WireRational;
    readonly posttaxDed: WireRational;
    readonly reimbursement: WireRational;
    readonly net: WireRational;
  };
  readonly guards: readonly string[];
  readonly guardStatus: "passed";
}

export interface PayrollRegisterRow {
  readonly employeeId: string;
  readonly empNo: string;
  readonly fullName: string;
  readonly roleTitle: string;
  readonly locationId: string;
  readonly locationCode: string;
  readonly locationName: string;
  readonly regularHours: WireRational;
  readonly otHours: WireRational;
  readonly dtHours: WireRational;
  readonly cashTips: WireRational;
  readonly chargedTips: WireRational;
  readonly bonus: WireRational;
  readonly commission: WireRational;
  readonly reimbursement: WireRational;
  readonly tipMakeup: WireRational;
  readonly ficaTipCredit: WireRational;
  readonly gross: WireRational;
  readonly pretaxDed: WireRational;
  readonly posttaxDed: WireRational;
  readonly erBenefit: WireRational;
  readonly eeTax: WireRational;
  readonly erTax: WireRational;
  readonly net: WireRational;
  readonly ytdGross: WireRational;
  readonly grossDisplay: string;
  readonly netDisplay: string;
}

export interface PayrollRegisterGroup {
  readonly locationId: string;
  readonly locationCode: string;
  readonly locationName: string;
  readonly rows: readonly PayrollRegisterRow[];
  readonly gross: WireRational;
  readonly net: WireRational;
  readonly eeTax: WireRational;
}

export interface PayrollRegisterPayload {
  readonly schema: "sure-accounting-payroll-report/1";
  readonly reportType: "payroll-register";
  readonly title: string;
  readonly generatedAt: string;
  readonly scope: PayrollReportScope;
  readonly parameters: Record<string, unknown>;
  readonly banner: "CONTROLLED PREVIEW — NOT FOR OFFICIAL FILING";
  readonly watermark: "CONTROLLED PREVIEW";
  readonly run: Record<string, unknown>;
  readonly rows: readonly PayrollRegisterRow[];
  readonly groups: readonly PayrollRegisterGroup[];
  readonly tipCreditSummary: {
    readonly ficaTipCredit: WireRational;
    readonly ficaTipCreditDisplay: string;
    readonly note: string;
  };
  readonly totals: {
    readonly gross: WireRational;
    readonly tips: WireRational;
    readonly pretaxDed: WireRational;
    readonly posttaxDed: WireRational;
    readonly eeTax: WireRational;
    readonly erTax: WireRational;
    readonly deductions: WireRational;
    readonly reimbursement: WireRational;
    readonly net: WireRational;
    readonly erBenefits: WireRational;
  };
  readonly guards: readonly string[];
  readonly guardStatus: "passed";
}

export interface PayrollTaxSummaryRow {
  readonly form: string;
  readonly line: string;
  readonly taxCode: string;
  readonly payer: string;
  readonly taxableWages: WireRational;
  readonly taxAmount: WireRational;
  readonly taxableWagesDisplay: string;
  readonly taxAmountDisplay: string;
}

export interface PayrollTaxSummaryPayload {
  readonly schema: "sure-accounting-payroll-report/1";
  readonly reportType: "payroll-tax-summary";
  readonly title: string;
  readonly generatedAt: string;
  readonly scope: PayrollReportScope;
  readonly parameters: Record<string, unknown>;
  readonly runId: string | null;
  readonly aggregationBasis: "current_posted_runs" | "single_run";
  readonly taxYear: number;
  readonly taxRuleVersion: string;
  readonly louisianaProvisional: boolean;
  readonly louisianaProvisionalReason?: string;
  readonly quarter: number | null;
  readonly banner: "PREVIEW WORKSHEET — NOT FOR OFFICIAL FILING";
  readonly watermark: "CONTROLLED PREVIEW";
  readonly rows: readonly PayrollTaxSummaryRow[];
  readonly forms: Record<string, readonly PayrollTaxSummaryRow[]>;
  readonly totals: {
    readonly employeeTax: WireRational;
    readonly employerTax: WireRational;
    readonly totalTax: WireRational;
    readonly employeeTaxDisplay: string;
    readonly employerTaxDisplay: string;
    readonly totalTaxDisplay: string;
  };
  readonly guards: readonly string[];
  readonly guardStatus: "passed";
}

export interface SelfEmployedTaxBreakdownRow {
  readonly item: string;
  readonly amount: WireRational;
  readonly amountDisplay: string;
}

export interface SelfEmployedTaxSummaryPayload {
  readonly schema: "sure-accounting-payroll-report/1";
  readonly reportType: "self-employed-tax";
  readonly title: string;
  readonly generatedAt: string;
  readonly scope: PayrollReportScope;
  readonly parameters: Record<string, unknown>;
  readonly taxYear: number;
  readonly filingStatus: string;
  readonly banner: "ESTIMATE ONLY — CONSULT CPA";
  readonly watermark: "CONTROLLED PREVIEW";
  readonly disclaimer: "ESTIMATE ONLY — CONSULT CPA";
  readonly summary: PayrollSelfEmployedSummaryWire;
  readonly louisianaProvisional?: boolean;
  readonly louisianaProvisionalReason?: string;
  readonly breakdownRows: readonly SelfEmployedTaxBreakdownRow[];
  readonly quarterlyRows: readonly {
    readonly quarter: string;
    readonly dueDate: string;
    readonly dueDateLabel: string;
    readonly amount: WireRational;
    readonly amountDisplay: string;
  }[];
  readonly guards: readonly string[];
  readonly guardStatus: "passed";
}

export interface PayrollSelfEmployedSummaryWire {
  readonly taxRuleVersion: string;
  readonly taxYear: number;
  readonly filingStatus: string;
  readonly rate: WireRational;
  readonly standardDeduction: WireRational;
  readonly netSelfEmploymentIncome: WireRational;
  readonly taxableIncome: WireRational;
  readonly estimatedTax: WireRational;
  readonly louisianaIncomeTax: WireRational;
  readonly seBase: WireRational;
  readonly ssTax: WireRational;
  readonly medicareTax: WireRational;
  readonly additionalMedicareTax: WireRational;
  readonly seTaxTotal: WireRational;
  readonly halfSeDeduction: WireRational;
  readonly federalAgi: WireRational;
  readonly federalStandardDeduction: WireRational;
  readonly federalTaxableIncome: WireRational;
  readonly federalIncomeTax: WireRational;
  readonly totalEstimatedTax: WireRational;
  readonly quarterlyInstallments: readonly {
    readonly quarter: string;
    readonly dueDate: string;
    readonly dueDateLabel: string;
    readonly amount: WireRational;
  }[];
  readonly louisianaProvisional?: boolean;
  readonly louisianaProvisionalReason?: string;
  readonly disclaimer: "ESTIMATE ONLY — CONSULT CPA";
  readonly ownerDraws: WireRational;
  readonly scheduleCNetProfit: WireRational;
  readonly incomeTotal: WireRational;
  readonly expenseTotal: WireRational;
}

export type PayrollReportPayload =
  | PayrollStubPayload
  | PayrollRegisterPayload
  | PayrollTaxSummaryPayload
  | SelfEmployedTaxSummaryPayload;

export interface PayrollReportArtifact {
  readonly reportType: PayrollReportType;
  readonly format: PayrollReportFormat;
  readonly title: string;
  readonly generatedAt: string;
  readonly scope: PayrollReportScope;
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

function rowRat(row: Record<string, unknown>, prefix: string): Rat {
  return parseRat(
    {
      num: toBigInt(row[`${prefix}_num`] ?? 0, `${prefix}_num`),
      denom: toBigInt(row[`${prefix}_denom`] ?? 1, `${prefix}_denom`),
    },
    prefix,
  );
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

function toWireValue(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(toWireValue);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.num === "bigint" && typeof record.denom === "bigint") {
      return wireRat({ num: record.num, denom: record.denom });
    }
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(record)) out[key] = toWireValue(child);
    return out;
  }
  return value;
}

function parseWireRational(value: unknown, label: string): Rat {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as { readonly num?: unknown; readonly denom?: unknown };
    const denom = record.denom;
    if (denom === "1" || denom === 1 || denom === 1n) {
      const num = record.num;
      const text = typeof num === "bigint" ? num.toString() : typeof num === "string" ? num : "";
      if (/^\d+$/.test(text)) return { num: BigInt(text), denom: 1n };
    }
  }
  return parseNonNegativeRat(value, label);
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
  return {
    scale,
    scaled: (value: Rat) => Number((value.num * scale) / value.denom),
  };
}

async function loadBookName(
  driver: StoreDriver,
  scope: { companyId: string; bookId: string },
): Promise<string> {
  const rows = await driver.query(
    `SELECT id, name FROM books WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} LIMIT 1`,
    [scope.bookId, scope.companyId],
  );
  if (!rows[0]) throw new AccountingError("E_PAYROLL_NOT_FOUND", `book "${scope.bookId}" not found`);
  return rowString(rows[0].name ?? rows[0].id);
}

async function loadCompanyName(driver: StoreDriver, companyId: string): Promise<string | undefined> {
  if (!(await tableExists(driver, engineOf(driver), "companies", "companies"))) return undefined;
  const rows = await driver.query(
    `SELECT legal_name FROM companies WHERE id = ${ph(driver, 1)} LIMIT 1`,
    [companyId],
  );
  return rowNullable(rows[0]?.legal_name) ?? undefined;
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

async function loadRun(
  driver: StoreDriver,
  scope: { companyId: string; bookId: string },
  runId: string,
): Promise<Record<string, unknown>> {
  const rows = await driver.query(
    `SELECT * FROM payroll_runs WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} AND book_id = ${ph(driver, 3)} LIMIT 1`,
    [runId, scope.companyId, scope.bookId],
  );
  if (!rows[0]) throw new AccountingError("E_PAYROLL_NOT_FOUND", `payroll run "${runId}" not found`);
  return rows[0] as Record<string, unknown>;
}

function runSummary(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: rowString(row.id),
    scheduleId: rowString(row.schedule_id),
    runNumber: rowString(row.run_number),
    taxYear: Number(row.tax_year ?? 0),
    taxRuleVersion: rowString(row.tax_rule_version),
    periodStart: rowString(row.period_start),
    periodEnd: rowString(row.period_end),
    payDate: rowString(row.pay_date),
    accountingStatus: rowString(row.accounting_status),
    paymentStatus: rowString(row.payment_status),
    employeeCount: Number(row.employee_count ?? 0),
    gross: wireRat(rowRat(row, "gross")),
    tips: wireRat(rowRat(row, "tips")),
    eeTax: wireRat(rowRat(row, "ee_tax")),
    erTax: wireRat(rowRat(row, "er_tax")),
    deductions: wireRat(rowRat(row, "deductions")),
    erBenefits: wireRat(rowRat(row, "er_benefits")),
    reimbursements: wireRat(rowRat(row, "reimbursements")),
    net: wireRat(rowRat(row, "net")),
    nachaSha256: rowNullable(row.nacha_sha256),
    nachaExportedAt: rowNullable(row.nacha_exported_at),
  };
}

// -------------------------------------------------------------- query builders

export async function buildPayrollStubPayload(
  driver: StoreDriver,
  input: {
    readonly companyId: string;
    readonly bookId: string;
    readonly runId: string;
    readonly employeeId: string;
    readonly generatedAt?: string;
    readonly title?: string;
  },
): Promise<PayrollStubPayload> {
  const scopeBase = { companyId: input.companyId, bookId: input.bookId };
  const bookName = await loadBookName(driver, scopeBase);
  const companyName = await loadCompanyName(driver, input.companyId);
  const run = await loadRun(driver, scopeBase, input.runId);
  const rows = await driver.query(
    `SELECT l.*, e.emp_no, e.full_name, e.role_title, e.pay_type, e.payment_method, e.ssn_last4, e.bank_last4, ` +
      `e.filing_status, e.la_filing_status, loc.name AS location_name ` +
      `FROM payroll_run_lines l JOIN payroll_employees e ON e.id = l.employee_id ` +
      `JOIN payroll_runs r ON r.id = l.run_id ` +
      `LEFT JOIN payroll_locations loc ON loc.id = l.location_id ` +
      `WHERE l.run_id = ${ph(driver, 1)} AND l.employee_id = ${ph(driver, 2)} ` +
      `AND r.company_id = ${ph(driver, 3)} AND r.book_id = ${ph(driver, 4)} LIMIT 1`,
    [input.runId, input.employeeId, input.companyId, input.bookId],
  );
  if (!rows[0]) {
    throw new AccountingError("E_PAYROLL_NOT_FOUND", "payroll stub line not found for employee/run");
  }
  const line = rows[0] as Record<string, unknown>;
  const taxRows: Array<Record<string, unknown>> = await driver.query(
    `SELECT tax_code, payer, taxable_wages_num, taxable_wages_denom, tax_amount_num, tax_amount_denom ` +
      `FROM payroll_run_tax_lines WHERE run_id = ${ph(driver, 1)} AND employee_id = ${ph(driver, 2)} ` +
      `AND company_id = ${ph(driver, 3)} ORDER BY tax_code, id`,
    [input.runId, input.employeeId, input.companyId],
  );
  const gross = rowRat(line, "gross");
  const pretax = rowRat(line, "pretax_ded");
  const eeTax = rowRat(line, "ee_tax");
  const posttax = rowRat(line, "posttax_ded");
  const reimbursement = rowRat(line, "reimbursement");
  const net = rowRat(line, "net");
  const ssnLast4 = rowNullable(line.ssn_last4);
  const bankLast4 = rowNullable(line.bank_last4);
  const deductionLines = parseStoredDeductions(line.deductions_json).map((entry) => ({
    ...entry,
    amount: entry.amount,
  }));
  return {
    schema: "sure-accounting-payroll-report/1",
    reportType: "payroll-stub",
    title: titleValue(input.title, `Payroll Stub ${rowString(line.emp_no)}`),
    generatedAt: generatedAtValue(input.generatedAt),
    scope: { ...scopeBase, bookName, ...(companyName ? { companyName } : {}) },
    parameters: { runId: input.runId, employeeId: input.employeeId },
    banner: "CONTROLLED PREVIEW — NOT FOR OFFICIAL FILING",
    watermark: "CONTROLLED PREVIEW",
    run: runSummary(run),
    employee: {
      id: rowString(line.employee_id),
      empNo: rowString(line.emp_no),
      fullName: rowString(line.full_name),
      roleTitle: rowString(line.role_title),
      locationName: rowNullable(line.location_name),
      payType: rowString(line.pay_type),
      paymentMethod: rowString(line.payment_method),
      filingStatus: rowString(line.filing_status),
      laFilingStatus: rowString(line.la_filing_status),
      maskedSsn: `***-**-${ssnLast4 ?? "----"}`,
      maskedBank: `****${bankLast4 ?? "----"}`,
    },
    current: {
      regularHours: wireRat(rowRat(line, "regular_hours")),
      otHours: wireRat(rowRat(line, "ot_hours")),
      dtHours: wireRat(rowRat(line, "dt_hours")),
      cashTips: wireRat(rowRat(line, "cash_tips")),
      chargedTips: wireRat(rowRat(line, "charged_tips")),
      bonus: wireRat(rowRat(line, "bonus")),
      commission: wireRat(rowRat(line, "commission")),
      reimbursement: wireRat(reimbursement),
      tipMakeup: wireRat(rowRat(line, "tip_makeup")),
      ficaTipCredit: wireRat(rowRat(line, "fica_tip_credit")),
      gross: wireRat(gross),
      pretaxDed: wireRat(pretax),
      eeTax: wireRat(eeTax),
      posttaxDed: wireRat(posttax),
      net: wireRat(net),
    },
    ytd: {
      gross: wireRat(rowRat(line, "ytd_gross")),
    },
    taxLines: taxRows.map((row) => ({
      taxCode: rowString(row.tax_code),
      payer: rowString(row.payer),
      taxableWages: wireRat(
        parseRat(
          { num: toBigInt(row.taxable_wages_num ?? 0), denom: toBigInt(row.taxable_wages_denom ?? 1) },
          "taxable wages",
        ),
      ),
      taxAmount: wireRat(
        parseRat(
          { num: toBigInt(row.tax_amount_num ?? 0), denom: toBigInt(row.tax_amount_denom ?? 1) },
          "tax amount",
        ),
      ),
    })),
    deductionLines,
    totals: {
      gross: wireRat(gross),
      pretaxDed: wireRat(pretax),
      eeTax: wireRat(eeTax),
      posttaxDed: wireRat(posttax),
      reimbursement: wireRat(reimbursement),
      net: wireRat(net),
    },
    guards: [
      "gross - pretax_ded - ee_tax - posttax_ded + reimbursement == net",
      "gross >= 0",
      "net >= 0",
    ],
    guardStatus: "passed",
  };
}

export async function buildPayrollRegisterPayload(
  driver: StoreDriver,
  input: {
    readonly companyId: string;
    readonly bookId: string;
    readonly runId: string;
    readonly generatedAt?: string;
    readonly title?: string;
  },
): Promise<PayrollRegisterPayload> {
  const scopeBase = { companyId: input.companyId, bookId: input.bookId };
  const bookName = await loadBookName(driver, scopeBase);
  const companyName = await loadCompanyName(driver, input.companyId);
  const run = await loadRun(driver, scopeBase, input.runId);
  const lineRows: Array<Record<string, unknown>> = await driver.query(
    `SELECT l.*, e.emp_no, e.full_name, e.role_title, loc.code AS location_code, loc.name AS location_name ` +
      `FROM payroll_run_lines l JOIN payroll_employees e ON e.id = l.employee_id ` +
      `JOIN payroll_runs r ON r.id = l.run_id LEFT JOIN payroll_locations loc ON loc.id = l.location_id ` +
      `WHERE l.run_id = ${ph(driver, 1)} AND r.company_id = ${ph(driver, 2)} AND r.book_id = ${ph(driver, 3)} ` +
      `ORDER BY COALESCE(loc.code, ''), COALESCE(loc.name, ''), e.emp_no, e.id`,
    [input.runId, input.companyId, input.bookId],
  );
  const rows: PayrollRegisterRow[] = lineRows.map((row) => {
    const gross = rowRat(row, "gross");
    const net = rowRat(row, "net");
    return {
      employeeId: rowString(row.employee_id),
      empNo: rowString(row.emp_no),
      fullName: rowString(row.full_name),
      roleTitle: rowString(row.role_title),
      locationId: rowString(row.location_id),
      locationCode: rowNullable(row.location_code) ?? "",
      locationName: rowNullable(row.location_name) ?? "",
      regularHours: wireRat(rowRat(row, "regular_hours")),
      otHours: wireRat(rowRat(row, "ot_hours")),
      dtHours: wireRat(rowRat(row, "dt_hours")),
      cashTips: wireRat(rowRat(row, "cash_tips")),
      chargedTips: wireRat(rowRat(row, "charged_tips")),
      bonus: wireRat(rowRat(row, "bonus")),
      commission: wireRat(rowRat(row, "commission")),
      reimbursement: wireRat(rowRat(row, "reimbursement")),
      tipMakeup: wireRat(rowRat(row, "tip_makeup")),
      ficaTipCredit: wireRat(rowRat(row, "fica_tip_credit")),
      gross: wireRat(gross),
      pretaxDed: wireRat(rowRat(row, "pretax_ded")),
      posttaxDed: wireRat(rowRat(row, "posttax_ded")),
      erBenefit: wireRat(rowRat(row, "er_benefit")),
      eeTax: wireRat(rowRat(row, "ee_tax")),
      erTax: wireRat(rowRat(row, "er_tax")),
      net: wireRat(net),
      ytdGross: wireRat(rowRat(row, "ytd_gross")),
      grossDisplay: formatMoney(gross),
      netDisplay: formatMoney(net),
    };
  });
  const groupsMap = new Map<string, { locationId: string; locationCode: string; locationName: string; rows: PayrollRegisterRow[]; gross: Rat; net: Rat; eeTax: Rat }>();
  let tipCredit = ZERO;
  for (const row of rows) {
    const key = `${row.locationId}`;
    const group = groupsMap.get(key) ?? {
      locationId: row.locationId,
      locationCode: row.locationCode,
      locationName: row.locationName,
      rows: [],
      gross: ZERO,
      net: ZERO,
      eeTax: ZERO,
    };
    group.rows.push(row);
    group.gross = add(group.gross, parseRat(row.gross, "gross"), "group gross");
    group.net = add(group.net, parseRat(row.net, "net"), "group net");
    group.eeTax = add(group.eeTax, parseRat(row.eeTax, "eeTax"), "group eeTax");
    groupsMap.set(key, group);
    tipCredit = add(tipCredit, parseRat(row.ficaTipCredit, "tipCredit"), "tip credit total");
  }
  const groups: PayrollRegisterGroup[] = [...groupsMap.values()].map((group) => ({
    ...group,
    rows: group.rows,
    gross: wireRat(group.gross),
    net: wireRat(group.net),
    eeTax: wireRat(group.eeTax),
  }));
  let pretaxDedTotal = ZERO;
  let posttaxDedTotal = ZERO;
  for (const row of rows) {
    pretaxDedTotal = add(pretaxDedTotal, parseRat(row.pretaxDed, "pretaxDed"), "register pretaxDed");
    posttaxDedTotal = add(posttaxDedTotal, parseRat(row.posttaxDed, "posttaxDed"), "register posttaxDed");
  }
  const runDeductions = rowRat(run, "deductions");
  if (!equal(add(pretaxDedTotal, posttaxDedTotal, "register total deductions"), runDeductions)) {
    throw new AccountingError(
      "E_REPORT_GUARD",
      "payroll register pretax + posttax deductions do not equal run deductions",
    );
  }
  return {
    schema: "sure-accounting-payroll-report/1",
    reportType: "payroll-register",
    title: titleValue(input.title, `Payroll Register ${rowString(run.run_number)}`),
    generatedAt: generatedAtValue(input.generatedAt),
    scope: { ...scopeBase, bookName, ...(companyName ? { companyName } : {}) },
    parameters: { runId: input.runId },
    banner: "CONTROLLED PREVIEW — NOT FOR OFFICIAL FILING",
    watermark: "CONTROLLED PREVIEW",
    run: runSummary(run),
    rows,
    groups,
    tipCreditSummary: {
      ficaTipCredit: wireRat(tipCredit),
      ficaTipCreditDisplay: formatMoney(tipCredit),
      note: "Informational IRC §45B employer FICA tip credit estimate only; subject to Form 8846 eligibility and limitations.",
    },
    totals: {
      gross: wireRat(rowRat(run, "gross")),
      tips: wireRat(rowRat(run, "tips")),
      pretaxDed: wireRat(pretaxDedTotal),
      posttaxDed: wireRat(posttaxDedTotal),
      eeTax: wireRat(rowRat(run, "ee_tax")),
      erTax: wireRat(rowRat(run, "er_tax")),
      deductions: wireRat(runDeductions),
      reimbursement: wireRat(rowRat(run, "reimbursements")),
      net: wireRat(rowRat(run, "net")),
      erBenefits: wireRat(rowRat(run, "er_benefits")),
    },
    guards: [
      "sum(rows.gross) == run.gross",
      "sum(rows.net) == run.net",
      "sum(rows.eeTax) == run.eeTax",
      "sum(pretaxDed) + sum(posttaxDed) == run.deductions",
    ],
    guardStatus: "passed",
  };
}

const TAX_SUMMARY_ROWS: ReadonlyArray<{ taxCode: string; form: string; line: string; payer: string }> = [
  { taxCode: "FED_FIT", form: "FORM_941", line: "Federal income tax withheld", payer: "employee" },
  { taxCode: "FED_SS_EE", form: "FORM_941", line: "Social security tax withheld", payer: "employee" },
  { taxCode: "FED_SS_ER", form: "FORM_941", line: "Social security tax employer", payer: "employer" },
  { taxCode: "FED_MED_EE", form: "FORM_941", line: "Medicare tax withheld", payer: "employee" },
  { taxCode: "FED_MED_ADDL", form: "FORM_941", line: "Additional Medicare tax withheld", payer: "employee" },
  { taxCode: "FED_MED_ER", form: "FORM_941", line: "Medicare tax employer", payer: "employer" },
  { taxCode: "LA_SIT", form: "LDR_L1", line: "Louisiana income tax withheld", payer: "employee" },
  { taxCode: "LA_SUTA", form: "LWC_SUTA", line: "Louisiana SUTA employer", payer: "employer" },
  { taxCode: "FED_FUTA", form: "FUTA", line: "Federal unemployment tax employer", payer: "employer" },
];

export async function buildPayrollTaxSummaryPayload(
  driver: StoreDriver,
  input: {
    readonly companyId: string;
    readonly bookId: string;
    readonly runId?: string | null;
    readonly taxYear?: number;
    readonly quarter?: number | null;
    readonly generatedAt?: string;
    readonly title?: string;
  },
): Promise<PayrollTaxSummaryPayload> {
  const scopeBase = { companyId: input.companyId, bookId: input.bookId };
  const bookName = await loadBookName(driver, scopeBase);
  const companyName = await loadCompanyName(driver, input.companyId);
  const scopedRun: Record<string, unknown> | null = input.runId
    ? await loadRun(driver, scopeBase, input.runId)
    : null;
  const taxYear =
    input.taxYear !== undefined
      ? Number(input.taxYear)
      : scopedRun
        ? Number(scopedRun.tax_year ?? 0)
        : defaultSupportedTaxYear();
  if (!Number.isInteger(taxYear) || taxYear < 2000 || taxYear > 2100) {
    throw new AccountingError("E_CLI_ARGS", "taxYear must be a four-digit year");
  }
  const taxTables = getTaxTablesForYear(taxYear);
  const louisianaProvisional =
    "provisional" in taxTables.louisiana && taxTables.louisiana.provisional === true;
  const louisianaProvisionalReason =
    louisianaProvisional && "provisionalReason" in taxTables.louisiana
      ? String(taxTables.louisiana.provisionalReason)
      : undefined;
  const quarter =
    input.quarter !== undefined && input.quarter !== null ? Number(input.quarter) : null;
  if (quarter !== null && (!Number.isInteger(quarter) || quarter < 1 || quarter > 4)) {
    throw new AccountingError("E_CLI_ARGS", "quarter must be 1..4");
  }
  const params: unknown[] = [input.companyId, input.bookId, taxYear];
  let sql =
    `SELECT tl.tax_code, tl.payer, tl.taxable_wages_num, tl.taxable_wages_denom, tl.tax_amount_num, tl.tax_amount_denom ` +
    `FROM payroll_run_tax_lines tl JOIN payroll_runs r ON r.id = tl.run_id ` +
    `WHERE r.company_id = ${ph(driver, 1)} AND r.book_id = ${ph(driver, 2)} AND r.tax_year = ${ph(driver, 3)}`;
  if (input.runId) {
    params.push(input.runId);
    sql += ` AND r.id = ${ph(driver, params.length)}`;
  } else {
    sql += ` AND r.accounting_status = 'posted'`;
    if (quarter !== null) {
      const startMonth = (quarter - 1) * 3 + 1;
      const endMonth = quarter * 3;
      const startDate = `${taxYear}-${String(startMonth).padStart(2, "0")}-01`;
      const endDate = new Date(Date.UTC(taxYear, endMonth, 0)).toISOString().slice(0, 10);
      params.push(startDate, endDate);
      sql += ` AND r.pay_date >= ${ph(driver, params.length - 1)} AND r.pay_date <= ${ph(driver, params.length)}`;
    }
  }
  const taxRows = await driver.query(sql, params as never[]);
  const totalsByCode = new Map<string, { taxable: Rat; tax: Rat }>();
  for (const spec of TAX_SUMMARY_ROWS) {
    totalsByCode.set(spec.taxCode, { taxable: ZERO, tax: ZERO });
  }
  for (const row of taxRows) {
    const code = rowString(row.tax_code);
    const current = totalsByCode.get(code) ?? { taxable: ZERO, tax: ZERO };
    current.taxable = add(
      current.taxable,
      parseRat(
        { num: toBigInt(row.taxable_wages_num ?? 0), denom: toBigInt(row.taxable_wages_denom ?? 1) },
        "taxable wages",
      ),
      "taxable total",
    );
    current.tax = add(
      current.tax,
      parseRat(
        { num: toBigInt(row.tax_amount_num ?? 0), denom: toBigInt(row.tax_amount_denom ?? 1) },
        "tax amount",
      ),
      "tax total",
    );
    totalsByCode.set(code, current);
  }
  let employeeTax = ZERO;
  let employerTax = ZERO;
  const rows: PayrollTaxSummaryRow[] = TAX_SUMMARY_ROWS.map((spec) => {
    const totals = totalsByCode.get(spec.taxCode) ?? { taxable: ZERO, tax: ZERO };
    if (spec.payer === "employee") employeeTax = add(employeeTax, totals.tax, "employee tax");
    else employerTax = add(employerTax, totals.tax, "employer tax");
    return {
      form: spec.form,
      line: spec.line,
      taxCode: spec.taxCode,
      payer: spec.payer,
      taxableWages: wireRat(totals.taxable),
      taxAmount: wireRat(totals.tax),
      taxableWagesDisplay: formatMoney(totals.taxable),
      taxAmountDisplay: formatMoney(totals.tax),
    };
  });
  if (scopedRun) {
    const expectedEe = rowRat(scopedRun, "ee_tax");
    const expectedEr = rowRat(scopedRun, "er_tax");
    if (!equal(employeeTax, expectedEe)) {
      throw new AccountingError("E_REPORT_GUARD", "payroll tax summary employee tax does not match run ee_tax");
    }
    if (!equal(employerTax, expectedEr)) {
      throw new AccountingError("E_REPORT_GUARD", "payroll tax summary employer tax does not match run er_tax");
    }
  }
  const totalTax = add(employeeTax, employerTax, "total tax");
  const forms: Record<string, PayrollTaxSummaryRow[]> = {};
  for (const row of rows) {
    (forms[row.form] ??= []).push(row);
  }
  return {
    schema: "sure-accounting-payroll-report/1",
    reportType: "payroll-tax-summary",
    title: titleValue(input.title, "Payroll Tax Summary — Preview Worksheet"),
    generatedAt: generatedAtValue(input.generatedAt),
    scope: { ...scopeBase, bookName, ...(companyName ? { companyName } : {}) },
    parameters: {
      ...(input.runId ? { runId: input.runId } : {}),
      taxYear,
      ...(quarter !== null ? { quarter } : {}),
      aggregationBasis: input.runId ? "single_run" : "current_posted_runs",
    },
    runId: input.runId ?? null,
    aggregationBasis: input.runId ? "single_run" : "current_posted_runs",
    taxYear,
    taxRuleVersion: taxTables.taxRuleVersion,
    louisianaProvisional,
    ...(louisianaProvisional && louisianaProvisionalReason !== undefined
      ? { louisianaProvisionalReason }
      : {}),
    quarter,
    banner: "PREVIEW WORKSHEET — NOT FOR OFFICIAL FILING",
    watermark: "CONTROLLED PREVIEW",
    rows,
    forms,
    totals: {
      employeeTax: wireRat(employeeTax),
      employerTax: wireRat(employerTax),
      totalTax: wireRat(totalTax),
      employeeTaxDisplay: formatMoney(employeeTax),
      employerTaxDisplay: formatMoney(employerTax),
      totalTaxDisplay: formatMoney(totalTax),
    },
    guards: [
      "sum(rows.employeeTax) == totals.employeeTax",
      "sum(rows.employerTax) == totals.employerTax",
      "totals.employeeTax + totals.employerTax == totals.totalTax",
    ],
    guardStatus: "passed",
  };
}


function toSelfEmployedWire(
  summary: Awaited<ReturnType<typeof getSelfEmployedSummary>>,
): PayrollSelfEmployedSummaryWire {
  const wire = (value: unknown) => toWireValue(value) as WireRational;
  const quarterly = summary.quarterlyInstallments.map((item) => ({
    quarter: item.quarter,
    dueDate: item.dueDate,
    dueDateLabel: item.dueDateLabel,
    amount: wire(item.amount),
  }));
  return {
    taxRuleVersion: summary.taxRuleVersion,
    taxYear: summary.taxYear,
    filingStatus: summary.filingStatus,
    rate: wire(summary.rate),
    standardDeduction: wire(summary.standardDeduction),
    netSelfEmploymentIncome: wire(summary.netSelfEmploymentIncome),
    taxableIncome: wire(summary.taxableIncome),
    estimatedTax: wire(summary.estimatedTax),
    louisianaIncomeTax: wire(summary.louisianaIncomeTax),
    seBase: wire(summary.seBase),
    ssTax: wire(summary.ssTax),
    medicareTax: wire(summary.medicareTax),
    additionalMedicareTax: wire(summary.additionalMedicareTax),
    seTaxTotal: wire(summary.seTaxTotal),
    halfSeDeduction: wire(summary.halfSeDeduction),
    federalAgi: wire(summary.federalAgi),
    federalStandardDeduction: wire(summary.federalStandardDeduction),
    federalTaxableIncome: wire(summary.federalTaxableIncome),
    federalIncomeTax: wire(summary.federalIncomeTax),
    totalEstimatedTax: wire(summary.totalEstimatedTax),
    quarterlyInstallments: quarterly,
    ...(summary.louisianaProvisional === true
      ? {
          louisianaProvisional: true,
          ...(summary.louisianaProvisionalReason !== undefined
            ? { louisianaProvisionalReason: summary.louisianaProvisionalReason }
            : {}),
        }
      : {}),
    disclaimer: "ESTIMATE ONLY — CONSULT CPA",
    ownerDraws: wire(summary.ownerDraws),
    scheduleCNetProfit: wire(summary.scheduleCNetProfit),
    incomeTotal: wire(summary.incomeTotal),
    expenseTotal: wire(summary.expenseTotal),
  };
}

export async function buildSelfEmployedTaxPayload(
  driver: StoreDriver,
  input: {
    readonly companyId: string;
    readonly bookId: string;
    readonly taxYear: number;
    readonly filingStatus?: string;
    readonly generatedAt?: string;
    readonly title?: string;
  },
): Promise<SelfEmployedTaxSummaryPayload> {
  const scopeBase = { companyId: input.companyId, bookId: input.bookId };
  const bookName = await loadBookName(driver, scopeBase);
  const companyName = await loadCompanyName(driver, input.companyId);
  const taxTables = getTaxTablesForYear(input.taxYear);
  const summaryRaw = await getSelfEmployedSummary(driver, {
    companyId: input.companyId,
    bookId: input.bookId,
    taxYear: input.taxYear,
    ...(input.filingStatus ? { filingStatus: input.filingStatus } : {}),
  });
  const summary = toSelfEmployedWire(summaryRaw);
  const louisianaProvisional =
    summary.louisianaProvisional === true ||
    ("provisional" in taxTables.louisiana && taxTables.louisiana.provisional === true);
  const louisianaProvisionalReason =
    summary.louisianaProvisionalReason ??
    (louisianaProvisional && "provisionalReason" in taxTables.louisiana
      ? String(taxTables.louisiana.provisionalReason)
      : undefined);
  const breakdownRows: SelfEmployedTaxBreakdownRow[] = [
    ["Schedule C Net Profit", summary.scheduleCNetProfit],
    ["Owner Draws", summary.ownerDraws],
    ["Self-Employment Earnings Base (92.35%)", summary.seBase],
    [`Social Security Tax (12.4% up to $${groupIntegerDigits(taxTables.fica.socialSecurityWageCap)})`, summary.ssTax],
    ["Medicare Tax (2.9%)", summary.medicareTax],
    ["Additional Medicare Tax (0.9% over threshold)", summary.additionalMedicareTax],
    ["Total Self-Employment Tax", summary.seTaxTotal],
    ["Half SE Tax Deduction", summary.halfSeDeduction],
    ["Federal AGI", summary.federalAgi],
    ["Federal Standard Deduction", summary.federalStandardDeduction],
    ["Federal Taxable Income", summary.federalTaxableIncome],
    [`${summary.taxYear} Federal Income Tax`, summary.federalIncomeTax],
    ["Louisiana Income Tax (3.00% flat)", summary.louisianaIncomeTax],
    ["Total Estimated Tax", summary.totalEstimatedTax],
  ].map(([item, amount]) => ({
    item: item as string,
    amount: amount as WireRational,
    amountDisplay: formatMoney(parseRat(amount, String(item))),
  }));
  const quarterlyRows = summary.quarterlyInstallments.map((item) => ({
    quarter: item.quarter,
    dueDate: item.dueDate,
    dueDateLabel: item.dueDateLabel,
    amount: item.amount,
    amountDisplay: formatMoney(parseWireRational(item.amount, "quarterly installment")),
  }));
  return {
    schema: "sure-accounting-payroll-report/1",
    reportType: "self-employed-tax",
    title: titleValue(input.title, "Self-Employed Tax Estimate"),
    generatedAt: generatedAtValue(input.generatedAt),
    scope: { ...scopeBase, bookName, ...(companyName ? { companyName } : {}) },
    parameters: {
      taxYear: input.taxYear,
      ...(input.filingStatus ? { filingStatus: input.filingStatus } : {}),
    },
    taxYear: input.taxYear,
    filingStatus: String(summary.filingStatus),
    banner: "ESTIMATE ONLY — CONSULT CPA",
    watermark: "CONTROLLED PREVIEW",
    disclaimer: "ESTIMATE ONLY — CONSULT CPA",
    summary,
    ...(louisianaProvisional
      ? {
          louisianaProvisional: true,
          ...(louisianaProvisionalReason !== undefined
            ? { louisianaProvisionalReason }
            : {}),
        }
      : { louisianaProvisional: false }),
    breakdownRows,
    quarterlyRows,
    guards: [
      "sum(quarterlyInstallments.amount) == totalEstimatedTax",
      "seTaxTotal + federalIncomeTax + louisianaIncomeTax == totalEstimatedTax",
    ],
    guardStatus: "passed",
  };
}

// --------------------------------------------------------------- pure render

type ColumnDef = { readonly key: string; readonly label: string; readonly align?: "left" | "right" };

function reportColumns(reportType: PayrollReportType): ColumnDef[] {
  if (reportType === "payroll-stub") {
    return [
      { key: "section", label: "Section" },
      { key: "item", label: "Item" },
      { key: "value", label: "Amount", align: "right" },
      { key: "ytd", label: "YTD", align: "right" },
    ];
  }
  if (reportType === "payroll-register") {
    return [
      { key: "locationCode", label: "Location" },
      { key: "empNo", label: "Emp #" },
      { key: "fullName", label: "Employee" },
      { key: "grossDisplay", label: "Gross", align: "right" },
      { key: "eeTaxDisplay", label: "EE Tax", align: "right" },
      { key: "netDisplay", label: "Net", align: "right" },
      { key: "ytdGrossDisplay", label: "YTD Gross", align: "right" },
    ];
  }
  if (reportType === "payroll-tax-summary") {
    return [
      { key: "form", label: "Form" },
      { key: "line", label: "Line" },
      { key: "taxCode", label: "Tax Code" },
      { key: "payer", label: "Payer" },
      { key: "taxableWagesDisplay", label: "Taxable Wages", align: "right" },
      { key: "taxAmountDisplay", label: "Tax Amount", align: "right" },
    ];
  }
  return [
    { key: "rowType", label: "Section" },
    { key: "item", label: "Item" },
    { key: "value", label: "Amount", align: "right" },
  ];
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
      id: "payroll-report-header",
      repeat: "all",
      zones: { left: title, center: bookName, right: "" },
    },
    {
      kind: "footer",
      id: "payroll-report-footer",
      repeat: "all",
      zones: { left: "", center: `Generated ${generatedAt}`, right: "" },
    },
    ...(watermark
      ? [
          {
            kind: "watermark",
            id: "payroll-report-watermark",
            zones: { center: watermark },
            opacity: 0.08,
            angle: -35,
            mode: "screen",
          },
        ]
      : []),
    {
      kind: "text",
      id: "payroll-report-title",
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
      id: "payroll-report-subtitle",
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
      id: `payroll-report-summary-${index + 1}`,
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
    id: "payroll-report-table",
    x: metrics.x,
    y: y + 4,
    w: metrics.width,
    h: 100,
    columns: columns.map((column) => ({
      label: column.label,
      field: column.key,
      align: column.align,
    })),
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
    bands: [{ id: "payroll-report-body", elements }],
    params,
  };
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

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function validateFormat(reportType: PayrollReportType, format: string | undefined): PayrollReportFormat {
  const value = (format ?? "html").toLowerCase();
  const allowed: readonly string[] =
    reportType === "payroll-stub" ? ["html", "json"] : ["html", "json", "csv"];
  if (!allowed.includes(value)) {
    throw new AccountingError(
      "E_CLI_ARGS",
      `format for ${reportType} must be one of: ${allowed.join(", ")}`,
    );
  }
  return value as PayrollReportFormat;
}

export function renderPayrollReport(
  payload: PayrollReportPayload,
  options: { readonly format?: string } = {},
): PayrollReportArtifact {
  const format = validateFormat(payload.reportType, options.format);
  const columns = reportColumns(payload.reportType);
  let displayRows: Array<Record<string, unknown>> = [];
  let summaryLines: string[] = [];
  let totalsDisplay: Record<string, unknown> = {};
  let params: Record<string, unknown> = { generated_at: payload.generatedAt };
  let guards: readonly string[] = payload.guards;
  let layoutGuards: readonly string[] = [];
  if (payload.reportType === "payroll-stub") {
    const gross = parseWireRational(payload.totals.gross, "gross");
    const pretax = parseWireRational(payload.totals.pretaxDed, "pretaxDed");
    const eeTax = parseWireRational(payload.totals.eeTax, "eeTax");
    const posttax = parseWireRational(payload.totals.posttaxDed, "posttaxDed");
    const reimbursement = parseWireRational(payload.totals.reimbursement, "reimbursement");
    const net = parseWireRational(payload.totals.net, "net");
    const checkNet = add(sub(sub(sub(gross, pretax, "stub pretax"), eeTax, "stub ee tax"), posttax, "stub posttax"), reimbursement, "stub reimbursement");
    if (!equal(checkNet, net) || gross.num < 0n || net.num < 0n) {
      throw new AccountingError("E_REPORT_GUARD", "payroll stub gross - pretax - eeTax - posttax + reimbursement != net");
    }
    const values = [gross, pretax, eeTax, posttax, reimbursement, net];
    const scaler = guardScale(values);
    const grossGuard = scaler.scaled(gross);
    const pretaxGuard = scaler.scaled(pretax);
    const eeGuard = scaler.scaled(eeTax);
    const postGuard = scaler.scaled(posttax);
    const reimbGuard = scaler.scaled(reimbursement);
    const netGuard = scaler.scaled(net);
    if (grossGuard - pretaxGuard - eeGuard - postGuard + reimbGuard !== netGuard) {
      throw new AccountingError("E_REPORT_GUARD", "payroll stub closed-grammar guard failed");
    }
    params = {
      generated_at: payload.generatedAt,
      totals: { grossGuard, pretaxGuard, eeTaxGuard: eeGuard, postTaxDedGuard: postGuard, reimbursementGuard: reimbGuard, netGuard },
    };
    layoutGuards = [
      "totals.netGuard == totals.grossGuard - totals.pretaxGuard - totals.eeTaxGuard - totals.postTaxDedGuard + totals.reimbursementGuard",
      "totals.grossGuard >= 0",
      "totals.netGuard >= 0",
    ];
    summaryLines = [
      payload.banner,
      `Employee ${rowString(payload.employee.empNo)} · ${rowString(payload.employee.fullName)} · ${rowString(payload.employee.roleTitle)}`,
      `SSN ${rowString(payload.employee.maskedSsn)} · Bank ${rowString(payload.employee.maskedBank)} · ${rowString(payload.run.runNumber)} · Pay date ${rowString(payload.run.payDate)}`,
      `Gross ${formatMoney(gross)} · EE Tax ${formatMoney(eeTax)} · Post-tax deductions ${formatMoney(posttax)} · Net ${formatMoney(net)}`,
    ];
    displayRows = [
      { section: "Earnings", item: "Regular hours", value: formatQuantity(parseWireRational(payload.current.regularHours, "regularHours")), ytd: "" },
      { section: "Earnings", item: "OT hours", value: formatQuantity(parseWireRational(payload.current.otHours, "otHours")), ytd: "" },
      { section: "Earnings", item: "Cash tips", value: formatMoney(parseWireRational(payload.current.cashTips, "cashTips")), ytd: "" },
      { section: "Earnings", item: "Charged tips", value: formatMoney(parseWireRational(payload.current.chargedTips, "chargedTips")), ytd: "" },
      { section: "Earnings", item: "Tip make-up", value: formatMoney(parseWireRational(payload.current.tipMakeup, "tipMakeup")), ytd: "" },
      { section: "Earnings", item: "Gross pay", value: formatMoney(gross), ytd: formatMoney(parseWireRational(payload.ytd.gross, "ytdGross")) },
      { section: "Pretax", item: "Pretax deductions", value: formatMoney(pretax), ytd: "" },
      { section: "Taxes", item: "Employee taxes", value: formatMoney(eeTax), ytd: "" },
      { section: "Post-tax", item: "Post-tax deductions", value: formatMoney(posttax), ytd: "" },
      { section: "Net", item: "Net pay", value: formatMoney(net), ytd: "" },
      ...payload.taxLines.map((line) => ({
        section: "Tax detail",
        item: `${rowString(line.taxCode)} (${rowString(line.payer)})`,
        value: formatMoney(parseWireRational(line.taxAmount, "taxAmount")),
        ytd: "",
      })),
    ];
    totalsDisplay = {
      gross: formatMoney(gross),
      pretaxDed: formatMoney(pretax),
      eeTax: formatMoney(eeTax),
      posttaxDed: formatMoney(posttax),
      net: formatMoney(net),
      ytdGross: formatMoney(parseWireRational(payload.ytd.gross, "ytdGross")),
    };
  } else if (payload.reportType === "payroll-register") {
    let sumGross = ZERO;
    let sumNet = ZERO;
    let sumEe = ZERO;
    let sumPretax = ZERO;
    let sumPosttax = ZERO;
    const parsedRows = payload.rows.map((row) => {
      const gross = parseWireRational(row.gross, "gross");
      const net = parseWireRational(row.net, "net");
      const eeTax = parseWireRational(row.eeTax, "eeTax");
      const pretaxDed = parseWireRational(row.pretaxDed, "pretaxDed");
      const posttaxDed = parseWireRational(row.posttaxDed, "posttaxDed");
      return { row, gross, net, eeTax, pretaxDed, posttaxDed };
    });
    for (const row of parsedRows) {
      sumGross = add(sumGross, row.gross, "register gross");
      sumNet = add(sumNet, row.net, "register net");
      sumEe = add(sumEe, row.eeTax, "register eeTax");
      sumPretax = add(sumPretax, row.pretaxDed, "register pretaxDed");
      sumPosttax = add(sumPosttax, row.posttaxDed, "register posttaxDed");
    }
    const totalGross = parseWireRational(payload.totals.gross, "run gross");
    const totalNet = parseWireRational(payload.totals.net, "run net");
    const totalEe = parseWireRational(payload.totals.eeTax, "run eeTax");
    const totalPretax = parseWireRational(payload.totals.pretaxDed, "run pretaxDed");
    const totalPosttax = parseWireRational(payload.totals.posttaxDed, "run posttaxDed");
    const totalDeductions = parseWireRational(payload.totals.deductions, "run deductions");
    if (
      !equal(sumGross, totalGross) ||
      !equal(sumNet, totalNet) ||
      !equal(sumEe, totalEe) ||
      !equal(sumPretax, totalPretax) ||
      !equal(sumPosttax, totalPosttax) ||
      !equal(add(totalPretax, totalPosttax, "run deductions split"), totalDeductions)
    ) {
      throw new AccountingError("E_REPORT_GUARD", "payroll register line sums do not equal run totals");
    }
    const values: Rat[] = [totalGross, totalNet, totalEe, totalPretax, totalPosttax, totalDeductions];
    for (const row of parsedRows) {
      values.push(row.gross, row.net, row.eeTax, row.pretaxDed, row.posttaxDed);
    }
    const scaler = guardScale(values);
    const grossGuard = scaler.scaled(totalGross);
    const netGuard = scaler.scaled(totalNet);
    const eeGuard = scaler.scaled(totalEe);
    const pretaxGuard = scaler.scaled(totalPretax);
    const posttaxGuard = scaler.scaled(totalPosttax);
    const deductionsGuard = scaler.scaled(totalDeductions);
    params = {
      generated_at: payload.generatedAt,
      totals: {
        grossGuard,
        netGuard,
        eeTaxGuard: eeGuard,
        pretaxDedGuard: pretaxGuard,
        posttaxDedGuard: posttaxGuard,
        deductionsGuard,
      },
    };
    layoutGuards = [
      "sum(rows.grossGuard) == totals.grossGuard",
      "sum(rows.netGuard) == totals.netGuard",
      "sum(rows.eeTaxGuard) == totals.eeTaxGuard",
      "sum(rows.pretaxDedGuard) == totals.pretaxDedGuard",
      "sum(rows.posttaxDedGuard) == totals.posttaxDedGuard",
      "sum(rows.pretaxDedGuard) + sum(rows.posttaxDedGuard) == totals.deductionsGuard",
    ];
    summaryLines = [
      payload.banner,
      `Run ${rowString(payload.run.runNumber)} · ${rowString(payload.run.periodStart)} to ${rowString(payload.run.periodEnd)} · Pay date ${rowString(payload.run.payDate)}`,
      `Employees ${payload.rows.length} · Gross ${formatMoney(totalGross)} · EE Tax ${formatMoney(totalEe)} · Net ${formatMoney(totalNet)}`,
      `Informational IRC §45B FICA tip credit: ${payload.tipCreditSummary.ficaTipCreditDisplay}`,
      ...payload.groups.map(
        (group) =>
          `Location ${rowString(group.locationCode) || "-"} — ${rowString(group.locationName) || "-"} · Employees ${group.rows.length} · Gross ${formatMoney(parseWireRational(group.gross, "group gross"))} · EE Tax ${formatMoney(parseWireRational(group.eeTax, "group eeTax"))} · Net ${formatMoney(parseWireRational(group.net, "group net"))}`,
      ),
    ];
    displayRows = parsedRows.map(({ row, gross, net, eeTax, pretaxDed, posttaxDed }) => ({
      locationCode: row.locationCode,
      empNo: row.empNo,
      fullName: row.fullName,
      grossDisplay: row.grossDisplay,
      eeTaxDisplay: formatMoney(eeTax),
      netDisplay: row.netDisplay,
      ytdGrossDisplay: formatMoney(parseWireRational(row.ytdGross, "ytdGross")),
      grossGuard: scaler.scaled(gross),
      netGuard: scaler.scaled(net),
      eeTaxGuard: scaler.scaled(eeTax),
      pretaxDedGuard: scaler.scaled(pretaxDed),
      posttaxDedGuard: scaler.scaled(posttaxDed),
    }));
    totalsDisplay = {
      gross: formatMoney(totalGross),
      tips: formatMoney(parseWireRational(payload.totals.tips, "tips")),
      pretaxDed: formatMoney(totalPretax),
      posttaxDed: formatMoney(totalPosttax),
      eeTax: formatMoney(totalEe),
      net: formatMoney(totalNet),
      ficaTipCredit: payload.tipCreditSummary.ficaTipCreditDisplay,
    };
  } else if (payload.reportType === "payroll-tax-summary") {
    let sumEmployee = ZERO;
    let sumEmployer = ZERO;
    const rowAmounts: Rat[] = [];
    for (const row of payload.rows) {
      const amount = parseWireRational(row.taxAmount, "taxAmount");
      rowAmounts.push(amount);
      if (row.payer === "employee") sumEmployee = add(sumEmployee, amount, "employee tax");
      else sumEmployer = add(sumEmployer, amount, "employer tax");
    }
    const employeeTax = parseWireRational(payload.totals.employeeTax, "employeeTax");
    const employerTax = parseWireRational(payload.totals.employerTax, "employerTax");
    const totalTax = parseWireRational(payload.totals.totalTax, "totalTax");
    if (!equal(sumEmployee, employeeTax) || !equal(sumEmployer, employerTax) || !equal(add(employeeTax, employerTax, "total tax"), totalTax)) {
      throw new AccountingError("E_REPORT_GUARD", "payroll tax summary payroll tax totals do not reconcile");
    }
    const scaler = guardScale([employeeTax, employerTax, totalTax, ...rowAmounts]);
    params = {
      generated_at: payload.generatedAt,
      totals: {
        employeeTaxGuard: scaler.scaled(employeeTax),
        employerTaxGuard: scaler.scaled(employerTax),
        totalTaxGuard: scaler.scaled(totalTax),
      },
    };
    layoutGuards = [
      "sum(rows.employeeTaxGuard) == totals.employeeTaxGuard",
      "sum(rows.employerTaxGuard) == totals.employerTaxGuard",
      "totals.employeeTaxGuard + totals.employerTaxGuard == totals.totalTaxGuard",
    ];
    summaryLines = [
      payload.banner,
      "Forms: Form 941 · LDR Form L-1 · LWC SUTA · FUTA",
      payload.aggregationBasis === "current_posted_runs"
        ? "Basis: currently posted runs only (excludes non-posted runs; not a historical reversal cutoff)"
        : `Basis: single-run inspection${payload.runId ? ` (${payload.runId})` : ""}`,
      `Tax year ${payload.taxYear}${payload.quarter ? ` · Q${payload.quarter}` : ""}${payload.runId ? ` · Run ${payload.runId}` : ""}`,
      ...(payload.louisianaProvisional
        ? [
            `Louisiana withholding provisional: ${payload.louisianaProvisionalReason ?? "pending LDR Form R-1306 publication"}`,
          ]
        : []),
      `Employee withholding ${payload.totals.employeeTaxDisplay} · Employer tax ${payload.totals.employerTaxDisplay} · Total ${payload.totals.totalTaxDisplay}`,
    ];
    displayRows = payload.rows.map((row) => {
      const amount = parseWireRational(row.taxAmount, "taxAmount");
      const scaledAmount = scaler.scaled(amount);
      return {
        form: row.form,
        line: row.line,
        taxCode: row.taxCode,
        payer: row.payer,
        taxableWagesDisplay: row.taxableWagesDisplay,
        taxAmountDisplay: row.taxAmountDisplay,
        employeeTaxGuard: row.payer === "employee" ? scaledAmount : 0,
        employerTaxGuard: row.payer === "employer" ? scaledAmount : 0,
      };
    });
    totalsDisplay = {
      employeeTax: payload.totals.employeeTaxDisplay,
      employerTax: payload.totals.employerTaxDisplay,
      totalTax: payload.totals.totalTaxDisplay,
    };
  } else {
    const total = parseWireRational(payload.summary.totalEstimatedTax, "totalEstimatedTax");
    const componentSum = add(
      add(
        parseWireRational(payload.summary.seTaxTotal, "seTaxTotal"),
        parseWireRational(payload.summary.federalIncomeTax, "federalIncomeTax"),
        "se + federal",
      ),
      parseWireRational(payload.summary.louisianaIncomeTax, "louisianaIncomeTax"),
      "total components",
    );
    let quarterSum = ZERO;
    for (const item of payload.quarterlyRows) {
      quarterSum = add(quarterSum, parseWireRational(item.amount, "installment"), "quarter sum");
    }
    if (!equal(componentSum, total) || !equal(quarterSum, total)) {
      throw new AccountingError("E_REPORT_GUARD", "self-employed estimated tax components or installments do not sum to total");
    }
    const scaler = guardScale([
      total,
      componentSum,
      quarterSum,
      ...payload.quarterlyRows.map((row) => parseWireRational(row.amount, "installment amount")),
    ]);
    params = {
      generated_at: payload.generatedAt,
      totals: { totalEstimatedTaxGuard: scaler.scaled(total), quarterSumGuard: scaler.scaled(quarterSum) },
    };
    layoutGuards = [
      "sum(rows.quarterGuard) == totals.quarterSumGuard",
      "totals.totalEstimatedTaxGuard == totals.quarterSumGuard",
    ];
    summaryLines = [
      payload.banner,
      `Tax year ${payload.taxYear} · Filing status ${payload.filingStatus} · Schedule C Net Profit ${formatMoney(parseRat(payload.summary.scheduleCNetProfit, "netProfit"))} · Owner Draws ${formatMoney(parseRat(payload.summary.ownerDraws, "ownerDraws"))}`,
      `SE Tax ${formatMoney(parseWireRational(payload.summary.seTaxTotal, "seTaxTotal"))} · Federal Income Tax ${formatMoney(parseWireRational(payload.summary.federalIncomeTax, "federalIncomeTax"))} · Louisiana 3.00% ${formatMoney(parseWireRational(payload.summary.louisianaIncomeTax, "louisianaIncomeTax"))}`,
      ...(payload.louisianaProvisional === true || payload.summary.louisianaProvisional === true
        ? [
            `Louisiana withholding provisional: ${payload.louisianaProvisionalReason ?? payload.summary.louisianaProvisionalReason ?? "pending LDR Form R-1306 publication"}`,
          ]
        : []),
      `Total estimated tax ${formatMoney(total)} · ESTIMATE ONLY — CONSULT CPA`,
    ];
    displayRows = [
      ...payload.breakdownRows.map((row) => ({
        rowType: "Breakdown",
        item: row.item,
        value: row.amountDisplay,
        quarterGuard: 0,
      })),
      ...payload.quarterlyRows.map((row) => ({
        rowType: row.quarter,
        item: `Due ${row.dueDate} (${row.dueDateLabel})`,
        value: row.amountDisplay,
        quarterGuard: scaler.scaled(parseWireRational(row.amount, "installment amount")),
      })),
    ];
    totalsDisplay = {
      totalEstimatedTax: formatMoney(total),
      seTaxTotal: formatMoney(parseWireRational(payload.summary.seTaxTotal, "seTaxTotal")),
      federalIncomeTax: formatMoney(parseWireRational(payload.summary.federalIncomeTax, "federalIncomeTax")),
      louisianaIncomeTax: formatMoney(parseWireRational(payload.summary.louisianaIncomeTax, "louisianaIncomeTax")),
    };
  }
  const columnsForRender = columns.map((column) => ({ ...column }));
  const layout = buildLayout(
    payload.title,
    payload.generatedAt,
    payload.scope.bookName ?? payload.scope.bookId,
    payload.reportType.replace(/^payroll-/, "Payroll ").replace("self-employed-tax", "Self-Employed Tax").replace(/-/g, " "),
    summaryLines,
    columnsForRender,
    layoutGuards,
    params,
    payload.watermark ?? ("CONTROLLED PREVIEW" as const),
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
    banner: "banner" in payload ? payload.banner : undefined,
    ...(payload.reportType === "payroll-stub"
      ? {
          run: payload.run,
          employee: payload.employee,
          current: payload.current,
          ytd: payload.ytd,
          taxLines: payload.taxLines,
          deductionLines: payload.deductionLines,
          totals: payload.totals,
        }
      : payload.reportType === "payroll-register"
        ? {
            run: payload.run,
            groups: payload.groups,
            rows: payload.rows,
            tipCreditSummary: payload.tipCreditSummary,
            totals: payload.totals,
          }
        : payload.reportType === "payroll-tax-summary"
          ? {
              runId: payload.runId,
              aggregationBasis: payload.aggregationBasis,
              taxYear: payload.taxYear,
              quarter: payload.quarter,
              forms: payload.forms,
              rows: payload.rows,
              totals: payload.totals,
            }
          : {
              taxYear: payload.taxYear,
              filingStatus: payload.filingStatus,
              disclaimer: payload.disclaimer,
              summary: payload.summary,
              breakdownRows: payload.breakdownRows,
              quarterlyRows: payload.quarterlyRows,
            }),
    columns: columns.map((column) => ({ key: column.key, label: column.label })),
    displayRows,
    totalsDisplay,
    guards: payload.guards,
    guardStatus: "passed",
  };
  let jsonCache: string | undefined;
  const getJson = (): string =>
    (jsonCache ??= `${JSON.stringify(jsonData, null, 2)}\n`);
  let csvCache: string | undefined;
  const getCsv = (): string =>
    (csvCache ??= toCsv(columns, displayRows));
  const content = format === "html" ? html : format === "json" ? getJson() : getCsv();
  const artifact: PayrollReportArtifact = {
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
  return artifact;
}

export function renderPayrollStub(payload: PayrollStubPayload, options: { format?: string } = {}): PayrollReportArtifact {
  return renderPayrollReport(payload, options);
}
export function renderPayrollRegister(payload: PayrollRegisterPayload, options: { format?: string } = {}): PayrollReportArtifact {
  return renderPayrollReport(payload, options);
}
export function renderPayrollTaxSummary(payload: PayrollTaxSummaryPayload, options: { format?: string } = {}): PayrollReportArtifact {
  return renderPayrollReport(payload, options);
}
export function renderSelfEmployedTax(payload: SelfEmployedTaxSummaryPayload, options: { format?: string } = {}): PayrollReportArtifact {
  return renderPayrollReport(payload, options);
}

const REPORT_ALIASES: Record<string, PayrollReportType> = {
  "payroll-stub": "payroll-stub",
  stub: "payroll-stub",
  "payroll-register": "payroll-register",
  register: "payroll-register",
  "payroll-tax-summary": "payroll-tax-summary",
  "tax-summary": "payroll-tax-summary",
  "self-employed-tax": "self-employed-tax",
  "self-employed-summary": "self-employed-tax",
};

export function resolvePayrollReportType(type: string): PayrollReportType | null {
  return REPORT_ALIASES[type.trim()] ?? null;
}

export async function buildPayrollReportPayload(
  driver: StoreDriver,
  reportType: PayrollReportType,
  scope: { companyId: string; bookId: string },
  params: Record<string, unknown> = {},
): Promise<PayrollReportPayload> {
  const runId =
    typeof params.runId === "string" && params.runId
      ? params.runId
      : typeof params.run_id === "string" && params.run_id
        ? params.run_id
        : undefined;
  const employeeId =
    typeof params.employeeId === "string" && params.employeeId
      ? params.employeeId
      : typeof params.employee_id === "string" && params.employee_id
        ? params.employee_id
        : undefined;
  const generatedAt =
    typeof params.generatedAt === "string"
      ? params.generatedAt
      : typeof params.generated_at === "string"
        ? params.generated_at
        : undefined;
  const title = typeof params.title === "string" ? params.title : undefined;
  if (reportType === "payroll-stub") {
    if (!runId || !employeeId) throw new AccountingError("E_CLI_ARGS", "runId and employeeId are required for payroll-stub");
    return buildPayrollStubPayload(driver, {
      companyId: scope.companyId,
      bookId: scope.bookId,
      runId,
      employeeId,
      ...(generatedAt ? { generatedAt } : {}),
      ...(title ? { title } : {}),
    });
  }
  if (reportType === "payroll-register") {
    if (!runId) throw new AccountingError("E_CLI_ARGS", "runId is required for payroll-register");
    return buildPayrollRegisterPayload(driver, {
      companyId: scope.companyId,
      bookId: scope.bookId,
      runId,
      ...(generatedAt ? { generatedAt } : {}),
      ...(title ? { title } : {}),
    });
  }
  if (reportType === "payroll-tax-summary") {
    const taxYearRaw = params.taxYear ?? params.tax_year;
    const quarterRaw = params.quarter;
    return buildPayrollTaxSummaryPayload(driver, {
      companyId: scope.companyId,
      bookId: scope.bookId,
      ...(runId ? { runId } : {}),
      ...(taxYearRaw !== undefined && taxYearRaw !== null && taxYearRaw !== ""
        ? { taxYear: Number(taxYearRaw) }
        : {}),
      ...(quarterRaw !== undefined && quarterRaw !== null && quarterRaw !== ""
        ? { quarter: Number(quarterRaw) }
        : {}),
      ...(generatedAt ? { generatedAt } : {}),
      ...(title ? { title } : {}),
    });
  }
  const taxYearRaw = params.taxYear ?? params.tax_year ?? String(defaultSupportedTaxYear());
  const taxYear = Number(taxYearRaw);
  if (!Number.isInteger(taxYear)) throw new AccountingError("E_CLI_ARGS", "taxYear must be numeric");
  const filingStatus =
    typeof params.filingStatus === "string"
      ? params.filingStatus
      : typeof params.filing_status === "string"
        ? params.filing_status
        : "single";
  return buildSelfEmployedTaxPayload(driver, {
    companyId: scope.companyId,
    bookId: scope.bookId,
    taxYear,
    filingStatus,
    ...(generatedAt ? { generatedAt } : {}),
    ...(title ? { title } : {}),
  });
}

export interface PayrollOptionalReportContext {
  readonly companyId: string;
  readonly bookId: string;
  readonly effective?: unknown;
  readonly reportType?: string;
  readonly params?: Record<string, unknown>;
  readonly format?: string;
  readonly actorRoles?: readonly string[];
  readonly driver?: unknown;
  readonly store?: unknown;
}

export async function renderOptionalPayrollReport(
  reportType: string,
  params: Record<string, unknown>,
  context: PayrollOptionalReportContext,
): Promise<{
  readonly format: PayrollReportFormat;
  readonly title: string;
  readonly generatedAt: string;
  readonly contentType: string;
  readonly content: string;
  readonly filename: string;
  readonly sha256: string;
  readonly sheetCount: number;
  readonly guards: readonly string[];
  readonly jsonData?: unknown;
} | null> {
  if (typeof reportType !== "string") return null;
  const resolved = resolvePayrollReportType(reportType);
  if (!resolved) return null;
  const driver = context.driver as StoreDriver | undefined;
  if (!driver) throw new AccountingError("E_CLI_ARGS", "payroll report requires a store driver");
  const requestedFormat = String(
    context.format ??
      (typeof (context.params ?? params).format === "string"
        ? (context.params ?? params).format
        : "json"),
  ).toLowerCase();
  const payload = await buildPayrollReportPayload(
    driver,
    resolved,
    { companyId: context.companyId, bookId: context.bookId },
    context.params ?? params,
  );
  const artifact = renderPayrollReport(payload, { format: requestedFormat });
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
    filename: `${resolved}-${artifact.generatedAt.slice(0, 10)}.${artifact.format}`,
    sha256: artifact.contentSha256,
    sheetCount: artifact.sheetCount,
    guards: artifact.guards,
    jsonData: artifact.jsonData,
  };
}
