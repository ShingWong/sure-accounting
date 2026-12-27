// SPDX-License-Identifier: MIT
// Eight optional payroll tables. Rendered through the same sure-store
// contracts as the core model (canonical types, inline enum CHECK
// constraints, explicit indexes) and registered via optional-module flags.

import type { ColumnSpec, IndexSpec, TableSpec } from "@shing.wong/sure-accounting-model";

const PAYROLL_MODULE = "payroll" as unknown as TableSpec["module"];

const PK = (): ColumnSpec => ({ name: "id", type: "text", primaryKey: true });
const T = (name: string, extra: Partial<ColumnSpec> = {}): ColumnSpec => ({
  name,
  type: "text",
  ...extra,
});
const BIG = (name: string, extra: Partial<ColumnSpec> = {}): ColumnSpec => ({
  name,
  type: "bigint",
  ...extra,
});
const INT = (name: string, extra: Partial<ColumnSpec> = {}): ColumnSpec => ({
  name,
  type: "integer",
  ...extra,
});
const BOOL = (name: string, extra: Partial<ColumnSpec> = {}): ColumnSpec => ({
  name,
  type: "boolean",
  ...extra,
});
const JSONT = (name: string, extra: Partial<ColumnSpec> = {}): ColumnSpec => ({
  name,
  type: "json",
  ...extra,
});
const VERSION = (): ColumnSpec => INT("version", { default: 1 });
const TIMESTAMPS = (): ColumnSpec[] => [T("created_at"), T("updated_at")];
const COMPANY = (): ColumnSpec => T("company_id", { default: "default" });
const BOOK = (): ColumnSpec => T("book_id", { references: { table: "books", column: "id" } });

function rationalPair(
  prefix: string,
  options: {
    numDefault?: number;
    denomDefault?: number;
    numCheck?: string;
    nullable?: boolean;
  } = {},
): ColumnSpec[] {
  const nullable = options.nullable === true;
  return [
    BIG(`${prefix}_num`, {
      ...(nullable ? { nullable: true } : {}),
      ...(options.numDefault !== undefined ? { default: options.numDefault } : {}),
      ...(options.numCheck ? { check: options.numCheck } : {}),
    }),
    BIG(`${prefix}_denom`, {
      ...(nullable ? { nullable: true } : {}),
      ...(options.denomDefault !== undefined
        ? { default: options.denomDefault }
        : nullable
          ? {}
          : { default: 1 }),
      ...(options.denomDefault === undefined && nullable ? {} : {}),
      check: `${prefix}_denom > 0`,
    }),
  ];
}

const FILING_STATUSES = ["single", "married_joint", "head_of_household", "none"] as const;

const locations: TableSpec = {
  name: "payroll_locations",
  module: PAYROLL_MODULE,
  description: "Optional payroll work locations, defaulting to Louisiana.",
  columns: [
    PK(),
    COMPANY(),
    BOOK(),
    T("code"),
    T("name"),
    T("city"),
    T("state", { default: "LA" }),
    T("cost_center_id", { nullable: true, references: { table: "cost_centers", column: "id" } }),
    BOOL("active", { default: true }),
    VERSION(),
    ...TIMESTAMPS(),
  ],
  indexes: [{ columns: ["book_id", "code"], unique: true }],
};

const employees: TableSpec = {
  name: "payroll_employees",
  module: PAYROLL_MODULE,
  description: "Employee master with 2020+ W-4 / LA-4 fields and encrypted PII columns.",
  columns: [
    PK(),
    COMPANY(),
    BOOK(),
    T("emp_no"),
    T("full_name"),
    T("email", { nullable: true }),
    T("role_title"),
    T("location_id", { references: { table: "payroll_locations", column: "id" } }),
    T("hire_date"),
    T("termination_date", { nullable: true }),
    T("status", {
      enumValues: ["active", "inactive", "terminated"],
      default: "active",
    }),
    T("pay_type", { enumValues: ["salary", "hourly", "tipped"] }),
    BOOL("flsa_exempt", { default: false }),
    ...rationalPair("rate", { numCheck: "rate_num >= 0" }),
    T("filing_status", { enumValues: [...FILING_STATUSES], default: "single" }),
    BOOL("w4_step2_higher", { default: false }),
    ...rationalPair("w4_step3_dependents", { numDefault: 0, denomDefault: 1 }),
    ...rationalPair("w4_step4a_other_income", { numDefault: 0, denomDefault: 1 }),
    ...rationalPair("w4_step4b_deductions", { numDefault: 0, denomDefault: 1 }),
    ...rationalPair("extra_withholding", { numDefault: 0, denomDefault: 1 }),
    T("la_filing_status", { enumValues: [...FILING_STATUSES], default: "single" }),
    T("work_state", { default: "LA" }),
    T("payment_method", { enumValues: ["ach", "check"], default: "ach" }),
    T("ssn_enc", { nullable: true }),
    T("ssn_last4", { nullable: true }),
    T("bank_routing_enc", { nullable: true }),
    T("bank_account_enc", { nullable: true }),
    T("bank_last4", { nullable: true }),
    T("bank_account_type", { enumValues: ["checking", "savings"], default: "checking" }),
    INT("commission_plan_bps", {
      default: 0,
      check: "commission_plan_bps >= 0 AND commission_plan_bps <= 10000",
    }),
    VERSION(),
    ...TIMESTAMPS(),
  ],
  indexes: [
    { columns: ["book_id", "emp_no"], unique: true },
    { columns: ["company_id", "status"] },
    { columns: ["location_id"] },
  ],
};

const deductionPlans: TableSpec = {
  name: "payroll_deduction_plans",
  module: PAYROLL_MODULE,
  description: "Pre-tax, post-tax, benefit and garnishment deduction rules.",
  columns: [
    PK(),
    COMPANY(),
    BOOK(),
    T("code"),
    T("name"),
    T("category", {
      enumValues: ["401k_trad", "401k_roth", "sec125_health", "hsa", "garnishment", "other"],
    }),
    INT("priority_order", { default: 10 }),
    BOOL("exempt_fit", { default: false }),
    BOOL("exempt_fica", { default: false }),
    BOOL("exempt_la", { default: false }),
    INT("employer_match_bps", { default: 0 }),
    INT("employer_match_cap_bps", { default: 0 }),
    BIG("annual_limit_num", { nullable: true }),
    BIG("annual_limit_denom", { default: 1, check: "annual_limit_denom > 0" }),
    T("liability_account_id", { references: { table: "accounts", column: "id" } }),
    T("expense_account_id", {
      nullable: true,
      references: { table: "accounts", column: "id" },
    }),
    BOOL("active", { default: true }),
    VERSION(),
    ...TIMESTAMPS(),
  ],
  indexes: [{ columns: ["book_id", "code"], unique: true }],
};

const employeeDeductions: TableSpec = {
  name: "payroll_employee_deductions",
  module: PAYROLL_MODULE,
  description: "Per-employee enrollment in a payroll deduction plan.",
  columns: [
    PK(),
    COMPANY(),
    T("employee_id", { references: { table: "payroll_employees", column: "id" } }),
    T("plan_id", { references: { table: "payroll_deduction_plans", column: "id" } }),
    T("mode", { enumValues: ["percent", "fixed"] }),
    ...rationalPair("value", { numCheck: "value_num >= 0" }),
    BOOL("active", { default: true }),
    VERSION(),
    ...TIMESTAMPS(),
  ],
  indexes: [{ columns: ["employee_id", "plan_id"], unique: true }],
};

const schedules: TableSpec = {
  name: "payroll_schedules",
  module: PAYROLL_MODULE,
  description: "Payroll frequency, Louisiana SUTA settings and GL account mapping.",
  columns: [
    PK(),
    COMPANY(),
    BOOK(),
    T("name"),
    T("frequency", { enumValues: ["weekly", "biweekly", "semimonthly", "monthly"] }),
    INT("periods_per_year", { check: "periods_per_year IN (52, 26, 24, 12)" }),
    T("suta_state", { default: "LA" }),
    INT("suta_rate_bps", {
      default: 240,
      check: "suta_rate_bps >= 0 AND suta_rate_bps <= 10000",
    }),
    T("suta_effective_date", { default: "2026-01-01" }),
    T("wages_expense_account_id", { references: { table: "accounts", column: "id" } }),
    T("employer_tax_expense_account_id", { references: { table: "accounts", column: "id" } }),
    T("benefits_expense_account_id", { references: { table: "accounts", column: "id" } }),
    T("tax_liability_account_id", { references: { table: "accounts", column: "id" } }),
    T("deductions_liability_account_id", { references: { table: "accounts", column: "id" } }),
    T("payroll_clearing_account_id", { references: { table: "accounts", column: "id" } }),
    T("cash_account_id", { references: { table: "accounts", column: "id" } }),
    BOOL("active", { default: true }),
    VERSION(),
    ...TIMESTAMPS(),
  ],
  indexes: [{ columns: ["book_id", "name"], unique: true }],
};

const runs: TableSpec = {
  name: "payroll_runs",
  module: PAYROLL_MODULE,
  description: "Payroll run header with separate accounting and ACH payment statuses.",
  columns: [
    PK(),
    COMPANY(),
    BOOK(),
    T("schedule_id", { references: { table: "payroll_schedules", column: "id" } }),
    T("run_number"),
    INT("tax_year"),
    T("tax_rule_version", { default: "2026-us-la-v1" }),
    JSONT("tax_params_snapshot_json", { nullable: true }),
    T("period_start"),
    T("period_end"),
    T("pay_date"),
    T("accounting_status", {
      enumValues: ["draft", "calculated", "approved", "posted", "reversed", "cancelled"],
      default: "draft",
    }),
    T("payment_status", {
      enumValues: [
        "not_generated",
        "generated",
        "exported",
        "submitted",
        "settled",
        "rejected",
        "voided",
      ],
      default: "not_generated",
    }),
    T("nacha_sha256", { nullable: true }),
    T("nacha_exported_at", { nullable: true }),
    INT("employee_count", { default: 0 }),
    ...rationalPair("gross", { numDefault: 0, denomDefault: 1 }),
    ...rationalPair("tips", { numDefault: 0, denomDefault: 1 }),
    ...rationalPair("ee_tax", { numDefault: 0, denomDefault: 1 }),
    ...rationalPair("er_tax", { numDefault: 0, denomDefault: 1 }),
    ...rationalPair("deductions", { numDefault: 0, denomDefault: 1 }),
    ...rationalPair("er_benefits", { numDefault: 0, denomDefault: 1 }),
    ...rationalPair("reimbursements", { numDefault: 0, denomDefault: 1 }),
    ...rationalPair("net", { numDefault: 0, denomDefault: 1 }),
    T("gl_tx_id", { nullable: true }),
    T("reversal_gl_tx_id", { nullable: true }),
    T("worm_receipt_id", { nullable: true }),
    T("created_by", { nullable: true }),
    T("approved_by", { nullable: true }),
    T("posted_by", { nullable: true }),
    T("posted_at", { nullable: true }),
    T("reversed_by", { nullable: true }),
    T("reversed_at", { nullable: true }),
    T("idempotency_key", { nullable: true }),
    T("memo", { nullable: true }),
    VERSION(),
    ...TIMESTAMPS(),
  ],
  indexes: [
    { columns: ["book_id", "run_number"], unique: true },
    { columns: ["book_id", "tax_year", "accounting_status"] },
    {
      columns: ["book_id", "idempotency_key"],
      unique: true,
      where: "idempotency_key IS NOT NULL",
      kind: "partial",
    } satisfies IndexSpec,
  ],
};

const runLines: TableSpec = {
  name: "payroll_run_lines",
  module: PAYROLL_MODULE,
  description: "Per-employee payroll run inputs, taxed outputs and deduction detail.",
  columns: [
    PK(),
    COMPANY(),
    T("run_id", { references: { table: "payroll_runs", column: "id" } }),
    T("employee_id", { references: { table: "payroll_employees", column: "id" } }),
    T("location_id", { references: { table: "payroll_locations", column: "id" } }),
    ...rationalPair("regular_hours", { numDefault: 0, denomDefault: 1 }),
    ...rationalPair("ot_hours", { numDefault: 0, denomDefault: 1 }),
    ...rationalPair("dt_hours", { numDefault: 0, denomDefault: 1 }),
    ...rationalPair("cash_tips", { numDefault: 0, denomDefault: 1 }),
    ...rationalPair("charged_tips", { numDefault: 0, denomDefault: 1 }),
    ...rationalPair("bonus", { numDefault: 0, denomDefault: 1 }),
    ...rationalPair("commission", { numDefault: 0, denomDefault: 1 }),
    ...rationalPair("reimbursement", { numDefault: 0, denomDefault: 1 }),
    ...rationalPair("tip_makeup", { numDefault: 0, denomDefault: 1 }),
    ...rationalPair("fica_tip_credit", { numDefault: 0, denomDefault: 1 }),
    ...rationalPair("gross", { numDefault: 0, denomDefault: 1 }),
    ...rationalPair("pretax_ded", { numDefault: 0, denomDefault: 1 }),
    ...rationalPair("posttax_ded", { numDefault: 0, denomDefault: 1 }),
    ...rationalPair("er_benefit", { numDefault: 0, denomDefault: 1 }),
    ...rationalPair("ee_tax", { numDefault: 0, denomDefault: 1 }),
    ...rationalPair("er_tax", { numDefault: 0, denomDefault: 1 }),
    ...rationalPair("net", { numDefault: 0, denomDefault: 1 }),
    ...rationalPair("ytd_gross", { numDefault: 0, denomDefault: 1 }),
    JSONT("deductions_json", { nullable: true }),
  ],
  indexes: [
    { columns: ["run_id", "employee_id"], unique: true },
    { columns: ["employee_id"] },
  ],
};

const runTaxLines: TableSpec = {
  name: "payroll_run_tax_lines",
  module: PAYROLL_MODULE,
  description: "Per-run employee and employer tax wage base and amount detail.",
  columns: [
    PK(),
    COMPANY(),
    T("run_id", { references: { table: "payroll_runs", column: "id" } }),
    T("run_line_id", { references: { table: "payroll_run_lines", column: "id" } }),
    T("employee_id", { references: { table: "payroll_employees", column: "id" } }),
    T("tax_code", {
      enumValues: [
        "FED_FIT",
        "FED_SS_EE",
        "FED_SS_ER",
        "FED_MED_EE",
        "FED_MED_ADDL",
        "FED_MED_ER",
        "FED_FUTA",
        "LA_SIT",
        "LA_SUTA",
      ],
    }),
    T("payer", { enumValues: ["employee", "employer"] }),
    ...rationalPair("taxable_wages", { numDefault: 0, denomDefault: 1 }),
    ...rationalPair("prior_ytd_wages", { numDefault: 0, denomDefault: 1 }),
    ...rationalPair("tax_amount", { numDefault: 0, denomDefault: 1 }),
  ],
  indexes: [
    { columns: ["run_id", "tax_code"] },
    { columns: ["run_line_id"] },
    { columns: ["employee_id", "tax_code"] },
  ],
};

export const PAYROLL_TABLES: readonly TableSpec[] = Object.freeze([
  locations,
  employees,
  deductionPlans,
  employeeDeductions,
  schedules,
  runs,
  runLines,
  runTaxLines,
]);

export function getTableSpecs(): readonly TableSpec[] {
  return PAYROLL_TABLES;
}
