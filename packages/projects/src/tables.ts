// SPDX-License-Identifier: MIT
// Five optional projects tables: proposals/lines, project time and expenses,
// and sales commissions. Rendered through the same sure-store contracts as
// the core model (canonical types, inline enum CHECK constraints, explicit
// indexes and partial idempotency uniqueness).

import type { ColumnSpec, IndexSpec, TableSpec } from "@shing.wong/sure-accounting-model";

const PROJECTS_MODULE = "projects" as unknown as TableSpec["module"];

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
      check: `${prefix}_denom > 0`,
    }),
  ];
}

const proposals: TableSpec = {
  name: "project_proposals",
  module: PROJECTS_MODULE,
  description: "Project proposals/quotes with workflow status, commission rates and conversion links.",
  columns: [
    PK(),
    COMPANY(),
    BOOK(),
    T("proposal_number"),
    T("customer_id", { references: { table: "customers", column: "id" } }),
    T("job_id", { nullable: true, references: { table: "jobs", column: "id" } }),
    T("title"),
    T("status", {
      enumValues: ["draft", "sent", "won", "lost", "billed"],
      default: "draft",
    }),
    T("sales_employee_id", { nullable: true }),
    INT("equipment_comm_bps", {
      default: 400,
      check: "equipment_comm_bps >= 0 AND equipment_comm_bps <= 10000",
    }),
    INT("service_comm_bps", {
      default: 800,
      check: "service_comm_bps >= 0 AND service_comm_bps <= 10000",
    }),
    T("issue_date"),
    T("valid_until"),
    ...rationalPair("subtotal", { numDefault: 0, denomDefault: 1, numCheck: "subtotal_num >= 0" }),
    ...rationalPair("tax", { numDefault: 0, denomDefault: 1, numCheck: "tax_num >= 0" }),
    ...rationalPair("total", { numDefault: 0, denomDefault: 1, numCheck: "total_num >= 0" }),
    ...rationalPair("est_cost", { numDefault: 0, denomDefault: 1, numCheck: "est_cost_num >= 0" }),
    T("converted_invoice_id", { nullable: true, references: { table: "invoices", column: "id" } }),
    T("idempotency_key", { nullable: true }),
    T("notes", { nullable: true }),
    T("created_by", { nullable: true }),
    VERSION(),
    ...TIMESTAMPS(),
  ],
  indexes: [
    { columns: ["book_id", "proposal_number"], unique: true },
    { columns: ["book_id", "status"] },
    { columns: ["customer_id"] },
    { columns: ["job_id"] },
    {
      columns: ["book_id", "idempotency_key"],
      unique: true,
      where: "idempotency_key IS NOT NULL",
      kind: "partial",
    } satisfies IndexSpec,
  ],
};

const proposalLines: TableSpec = {
  name: "project_proposal_lines",
  module: PROJECTS_MODULE,
  description: "Line items for a project proposal/quote.",
  columns: [
    PK(),
    COMPANY(),
    T("proposal_id", { references: { table: "project_proposals", column: "id" } }),
    INT("line_no", { default: 0 }),
    T("line_type", { enumValues: ["equipment", "service", "labor", "expense"] }),
    T("item_id", { nullable: true }),
    T("location_id", { nullable: true }),
    T("serial_id", { nullable: true }),
    T("description"),
    T("account_id", { references: { table: "accounts", column: "id" } }),
    ...rationalPair("quantity", { numDefault: 0, denomDefault: 1, numCheck: "quantity_num >= 0" }),
    ...rationalPair("unit_price", { numDefault: 0, denomDefault: 1, numCheck: "unit_price_num >= 0" }),
    ...rationalPair("unit_cost", { numDefault: 0, denomDefault: 1, numCheck: "unit_cost_num >= 0" }),
    ...rationalPair("amount", { numDefault: 0, denomDefault: 1, numCheck: "amount_num >= 0" }),
    BOOL("commissionable", { default: true }),
  ],
  indexes: [{ columns: ["proposal_id", "line_no"] }],
};

const timeEntries: TableSpec = {
  name: "project_time_entries",
  module: PROJECTS_MODULE,
  description: "Billable project labor time entries by employee and job.",
  columns: [
    PK(),
    COMPANY(),
    BOOK(),
    T("job_id", { references: { table: "jobs", column: "id" } }),
    T("employee_id"),
    T("work_date"),
    ...rationalPair("hours", { numDefault: 0, denomDefault: 1, numCheck: "hours_num > 0" }),
    ...rationalPair("cost_rate", { numDefault: 0, denomDefault: 1, numCheck: "cost_rate_num >= 0" }),
    ...rationalPair("bill_rate", { numDefault: 0, denomDefault: 1, numCheck: "bill_rate_num >= 0" }),
    BOOL("billable", { default: true }),
    T("status", { enumValues: ["draft", "approved", "billed"], default: "draft" }),
    T("invoice_id", { nullable: true, references: { table: "invoices", column: "id" } }),
    T("payroll_run_id", { nullable: true }),
    T("description"),
    T("created_by", { nullable: true }),
    T("approved_by", { nullable: true }),
    VERSION(),
    ...TIMESTAMPS(),
  ],
  indexes: [
    { columns: ["book_id", "job_id", "status"] },
    { columns: ["employee_id", "work_date"] },
    { columns: ["invoice_id"] },
  ],
};

const expenses: TableSpec = {
  name: "project_expenses",
  module: PROJECTS_MODULE,
  description: "Project job costs and billable/reimbursable expenses.",
  columns: [
    PK(),
    COMPANY(),
    BOOK(),
    T("job_id", { references: { table: "jobs", column: "id" } }),
    T("employee_id", { nullable: true }),
    T("vendor_id", { nullable: true, references: { table: "vendors", column: "id" } }),
    T("item_id", { nullable: true }),
    T("location_id", { nullable: true }),
    T("expense_date"),
    T("category", { enumValues: ["material", "equipment", "travel", "subcontractor", "permit", "other"] }),
    ...rationalPair("cost", { numDefault: 0, denomDefault: 1, numCheck: "cost_num >= 0" }),
    ...rationalPair("bill_amount", { numDefault: 0, denomDefault: 1, numCheck: "bill_amount_num >= 0" }),
    INT("markup_bps", {
      default: 0,
      check: "markup_bps >= 0 AND markup_bps <= 100000",
    }),
    BOOL("billable", { default: true }),
    BOOL("reimbursable", { default: false }),
    T("status", { enumValues: ["draft", "approved", "billed"], default: "draft" }),
    T("invoice_id", { nullable: true, references: { table: "invoices", column: "id" } }),
    T("payroll_run_id", { nullable: true }),
    T("description"),
    T("created_by", { nullable: true }),
    T("approved_by", { nullable: true }),
    VERSION(),
    ...TIMESTAMPS(),
  ],
  indexes: [
    { columns: ["book_id", "job_id", "status"] },
    { columns: ["employee_id", "reimbursable"] },
    { columns: ["invoice_id"] },
  ],
};

const commissions: TableSpec = {
  name: "sales_commissions",
  module: PROJECTS_MODULE,
  description: "Sales commissions payable to employees/reps, linked to proposals, invoices and payroll runs.",
  columns: [
    PK(),
    COMPANY(),
    BOOK(),
    T("employee_id"),
    T("proposal_id", { nullable: true, references: { table: "project_proposals", column: "id" } }),
    T("invoice_id", { nullable: true, references: { table: "invoices", column: "id" } }),
    T("job_id", { nullable: true, references: { table: "jobs", column: "id" } }),
    T("commission_date"),
    T("commission_type", { enumValues: ["equipment", "service", "retail", "manual"] }),
    ...rationalPair("basis", { numDefault: 0, denomDefault: 1, numCheck: "basis_num >= 0" }),
    ...rationalPair("amount", { numDefault: 0, denomDefault: 1, numCheck: "amount_num >= 0" }),
    INT("rate_bps", {
      default: 0,
      check: "rate_bps >= 0 AND rate_bps <= 10000",
    }),
    T("status", {
      enumValues: ["accrued", "approved", "paid", "recovery_pending", "voided"],
      default: "accrued",
    }),
    T("payroll_run_id", { nullable: true }),
    T("memo", { nullable: true }),
    T("approved_by", { nullable: true }),
    VERSION(),
    ...TIMESTAMPS(),
  ],
  indexes: [
    { columns: ["book_id", "status"] },
    { columns: ["employee_id", "status"] },
    { columns: ["invoice_id"] },
    { columns: ["payroll_run_id"] },
  ],
};

export const PROJECT_TABLES: readonly TableSpec[] = Object.freeze([
  proposals,
  proposalLines,
  timeEntries,
  expenses,
  commissions,
]);

export function getTableSpecs(): readonly TableSpec[] {
  return PROJECT_TABLES;
}
