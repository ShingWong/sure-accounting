// SPDX-License-Identifier: MIT
// All 17 sure-factor FormSpecs for the optional enterprise modules.
// These are pure data contracts consumed by the generated sure-factor form
// renderer; all requests are submitted by the optional screens through the
// same host APIs used by the core workbenches.

import { field } from "../helpers.ts";

const BOOL_OPTIONS = ["false", "true"];
const ITEM_TYPES = ["equipment", "part", "retail", "consumable"];
const LOCATION_TYPES = ["warehouse", "store", "restaurant", "truck"];
const COUNT_REASONS = ["cycle_count", "waste", "shrinkage", "damage", "opening"];
const EXPENSE_CATEGORIES = ["material", "equipment", "travel", "subcontractor", "permit", "other"];
const COMMISSION_TYPES = ["equipment", "service", "retail", "manual"];
const FILING_STATUSES = ["single", "married_joint", "head_of_household", "none"];
const PAY_TYPES = ["salary", "hourly", "tipped"];
const PAYROLL_FREQUENCIES = ["weekly", "biweekly", "semimonthly", "monthly"];
const PAYMENT_METHODS = ["ach", "check"];
const ACCOUNT_TYPES = ["checking", "savings"];
const DEDUCTION_CATEGORIES = ["401k_trad", "401k_roth", "sec125_health", "hsa", "garnishment", "other"];
const DEDUCTION_MODES = ["percent", "fixed"];

export function invItemSpec(): Record<string, unknown> {
  return {
    id: "inv-item",
    title: "Inventory item",
    fields: [
      field("sku", "SKU", { required: true }),
      field("name", "Name", { required: true }),
      field("itemType", "Item type", { required: true, control: "select", options: ITEM_TYPES }),
      field("uom", "Unit of measure", { required: true, placeholder: "each" }),
      field("costingMethod", "Costing method", { required: true, control: "select", options: ["wac", "specific_id"] }),
      field("trackSerials", "Track serials", { control: "select", options: BOOL_OPTIONS }),
      field("defaultCost", "Default cost", { type: "decimal" }),
      field("unitPrice", "Unit price", { type: "decimal" }),
      field("reorderPoint", "Reorder point", { type: "decimal" }),
      field("reorderQty", "Reorder quantity", { type: "decimal" }),
      field("assetAccountId", "Asset account ID", { required: true }),
      field("cogsAccountId", "COGS account ID", { required: true }),
      field("revenueAccountId", "Revenue account ID"),
      field("preferredVendorId", "Preferred vendor ID"),
      field("description", "Description", { control: "textarea", span: 2 }),
    ],
  };
}

export function invLocationSpec(): Record<string, unknown> {
  return {
    id: "inv-location",
    title: "Inventory location",
    fields: [
      field("code", "Code", { required: true }),
      field("name", "Name", { required: true }),
      field("locationType", "Location type", { required: true, control: "select", options: LOCATION_TYPES }),
      field("costCenterId", "Cost center ID"),
    ],
  };
}

export function invReceiveSpec(): Record<string, unknown> {
  return {
    id: "inv-receive",
    title: "Receive inventory",
    fields: [
      field("itemId", "Item ID", { required: true }),
      field("locationId", "Location ID", { required: true }),
      field("movementDate", "Movement date", { required: true, inputType: "date", type: "date-iso" }),
      field("quantity", "Quantity", { required: true, type: "decimal" }),
      field("unitCost", "Unit cost", { required: true, type: "decimal" }),
      field("offsetAccountId", "Offset account ID", { required: true }),
      field("serialNumbers", "Serial numbers (one per line)", { control: "textarea", span: 2 }),
      field("memo", "Memo", { control: "textarea", span: 2 }),
    ],
  };
}

export function invTransferSpec(): Record<string, unknown> {
  return {
    id: "inv-transfer",
    title: "Transfer inventory",
    fields: [
      field("itemId", "Item ID", { required: true }),
      field("fromLocationId", "From location ID", { required: true }),
      field("toLocationId", "To location ID", { required: true }),
      field("movementDate", "Movement date", { required: true, inputType: "date", type: "date-iso" }),
      field("quantity", "Quantity", { required: true, type: "decimal" }),
      field("serialId", "Serial ID"),
      field("memo", "Memo", { control: "textarea", span: 2 }),
    ],
  };
}

export function invCountMetaSpec(): Record<string, unknown> {
  return {
    id: "inv-count-meta",
    title: "Inventory count",
    fields: [
      field("locationId", "Location ID", { required: true }),
      field("countDate", "Count date", { required: true, inputType: "date", type: "date-iso" }),
      field("reason", "Reason", { required: true, control: "select", options: COUNT_REASONS }),
      field("expenseAccountId", "Expense account ID", { required: true }),
      field("memo", "Memo", { control: "textarea", span: 2 }),
    ],
  };
}

export function proposalMetaSpec(): Record<string, unknown> {
  return {
    id: "proposal-meta",
    title: "Proposal",
    fields: [
      field("proposalNumber", "Proposal number", { required: true }),
      field("customerId", "Customer ID", { required: true }),
      field("title", "Title", { required: true, span: 2 }),
      field("salesEmployeeId", "Sales employee ID"),
      field("equipmentCommPct", "Equipment commission %", { type: "decimal" }),
      field("serviceCommPct", "Service commission %", { type: "decimal" }),
      field("issueDate", "Issue date", { required: true, inputType: "date", type: "date-iso" }),
      field("validUntil", "Valid until", { required: true, inputType: "date", type: "date-iso" }),
      field("notes", "Notes", { control: "textarea", span: 2 }),
    ],
  };
}

export function proposalWinSpec(): Record<string, unknown> {
  return {
    id: "proposal-win",
    title: "Win proposal",
    fields: [
      field("createJob", "Create job", { required: true, control: "select", options: BOOL_OPTIONS }),
      field("jobCode", "Job code"),
      field("reserveInventory", "Reserve inventory", { control: "select", options: BOOL_OPTIONS }),
      field("notes", "Notes", { control: "textarea", span: 2 }),
    ],
  };
}

export function proposalConvertSpec(): Record<string, unknown> {
  return {
    id: "proposal-convert",
    title: "Convert proposal to invoice",
    fields: [
      field("issueDate", "Issue date", { required: true, inputType: "date", type: "date-iso" }),
      field("dueDate", "Due date", { required: true, inputType: "date", type: "date-iso" }),
      field("includeProposalLines", "Include proposal lines", { control: "select", options: BOOL_OPTIONS }),
      field("includeUnbilledTime", "Include unbilled time", { control: "select", options: BOOL_OPTIONS }),
      field("includeUnbilledExpenses", "Include unbilled expenses", { control: "select", options: BOOL_OPTIONS }),
      field("issueInventory", "Issue inventory", { control: "select", options: BOOL_OPTIONS }),
      field("accrueCommissions", "Accrue commissions", { control: "select", options: BOOL_OPTIONS }),
    ],
  };
}

export function projectTimeSpec(): Record<string, unknown> {
  return {
    id: "project-time",
    title: "Project time entry",
    fields: [
      field("jobId", "Job ID", { required: true }),
      field("employeeId", "Employee ID", { required: true }),
      field("workDate", "Work date", { required: true, inputType: "date", type: "date-iso" }),
      field("hours", "Hours", { required: true, type: "decimal" }),
      field("billable", "Billable", { required: true, control: "select", options: BOOL_OPTIONS }),
      field("billRate", "Bill rate", { type: "decimal" }),
      field("description", "Description", { required: true, control: "textarea", span: 2 }),
    ],
  };
}

export function projectExpenseSpec(): Record<string, unknown> {
  return {
    id: "project-expense",
    title: "Project expense",
    fields: [
      field("jobId", "Job ID", { required: true }),
      field("expenseDate", "Expense date", { required: true, inputType: "date", type: "date-iso" }),
      field("category", "Category", { required: true, control: "select", options: EXPENSE_CATEGORIES }),
      field("itemId", "Item ID"),
      field("locationId", "Location ID"),
      field("employeeId", "Employee ID"),
      field("vendorId", "Vendor ID"),
      field("costAmount", "Cost amount", { required: true, type: "decimal" }),
      field("markupPct", "Markup %", { type: "decimal" }),
      field("billable", "Billable", { required: true, control: "select", options: BOOL_OPTIONS }),
      field("reimbursable", "Reimbursable", { required: true, control: "select", options: BOOL_OPTIONS }),
      field("description", "Description", { required: true, control: "textarea", span: 2 }),
    ],
  };
}

export function commissionManualSpec(): Record<string, unknown> {
  return {
    id: "commission-manual",
    title: "Manual / retail commission",
    fields: [
      field("employeeId", "Employee ID", { required: true }),
      field("commissionDate", "Commission date", { required: true, inputType: "date", type: "date-iso" }),
      field("commissionType", "Commission type", { required: true, control: "select", options: COMMISSION_TYPES }),
      field("basisAmount", "Basis amount", { required: true, type: "decimal" }),
      field("ratePct", "Rate %", { required: true, type: "decimal" }),
      field("jobId", "Job ID"),
      field("memo", "Memo", { control: "textarea", span: 2 }),
    ],
  };
}

export function payrollEmployeeSpec(): Record<string, unknown> {
  return {
    id: "payroll-employee",
    title: "Payroll employee",
    fields: [
      field("empNo", "Employee number", { required: true }),
      field("fullName", "Full name", { required: true, type: "full-name" }),
      field("email", "Email", { inputType: "email", type: "email" }),
      field("roleTitle", "Role / title", { required: true }),
      field("locationId", "Location ID", { required: true }),
      field("hireDate", "Hire date", { required: true, inputType: "date", type: "date-iso" }),
      field("workState", "Work state", { required: true, placeholder: "LA" }),
      field("payType", "Pay type", { required: true, control: "select", options: PAY_TYPES }),
      field("flsaExempt", "FLSA exempt", { control: "select", options: BOOL_OPTIONS }),
      field("rate", "Rate", { required: true, type: "decimal" }),
      field("filingStatus", "Federal filing status", { required: true, control: "select", options: FILING_STATUSES }),
      field("w4Step2Higher", "W-4 Step 2(c) higher withholding", { control: "select", options: BOOL_OPTIONS }),
      field("w4Step3Dependents", "W-4 Step 3 dependents", { type: "decimal" }),
      field("w4Step4aOtherIncome", "W-4 Step 4(a) other income", { type: "decimal" }),
      field("w4Step4bDeductions", "W-4 Step 4(b) deductions", { type: "decimal" }),
      field("extraWithholding", "Extra withholding", { type: "decimal" }),
      field("laFilingStatus", "Louisiana filing status", { required: true, control: "select", options: FILING_STATUSES }),
      field("commissionPlanPct", "Commission plan %", { type: "decimal" }),
      field("paymentMethod", "Payment method", { required: true, control: "select", options: PAYMENT_METHODS }),
      field("ssn", "SSN", { type: "ssn", control: "password", inputType: "password" }),
      field("bankRouting", "Bank routing", { type: "text", inputMode: "numeric" }),
      field("bankAccount", "Bank account", { type: "text", inputMode: "numeric" }),
      field("bankAccountType", "Bank account type", { control: "select", options: ACCOUNT_TYPES }),
    ],
  };
}

export function payrollEmpDeductionSpec(): Record<string, unknown> {
  return {
    id: "payroll-emp-deduction",
    title: "Employee deduction enrollment",
    fields: [
      field("planId", "Plan ID", { required: true }),
      field("mode", "Mode", { required: true, control: "select", options: DEDUCTION_MODES }),
      field("value", "Value", { required: true, type: "decimal" }),
      field("active", "Active", { control: "select", options: BOOL_OPTIONS }),
    ],
  };
}

export function payrollScheduleSpec(): Record<string, unknown> {
  return {
    id: "payroll-schedule",
    title: "Payroll schedule",
    fields: [
      field("name", "Name", { required: true }),
      field("frequency", "Frequency", { required: true, control: "select", options: PAYROLL_FREQUENCIES }),
      field("sutaRatePct", "SUTA rate %", { required: true, type: "decimal" }),
      field("sutaEffectiveDate", "SUTA effective date", { required: true, inputType: "date", type: "date-iso" }),
      field("wagesExpenseAccountId", "Wages expense account ID", { required: true }),
      field("employerTaxExpenseAccountId", "Employer tax expense account ID", { required: true }),
      field("benefitsExpenseAccountId", "Benefits expense account ID", { required: true }),
      field("taxLiabilityAccountId", "Tax liability account ID", { required: true }),
      field("deductionsLiabilityAccountId", "Deductions liability account ID", { required: true }),
      field("payrollClearingAccountId", "Payroll clearing account ID", { required: true }),
      field("cashAccountId", "Cash account ID", { required: true }),
    ],
  };
}

export function payrollPlanSpec(): Record<string, unknown> {
  return {
    id: "payroll-plan",
    title: "Deduction plan",
    fields: [
      field("code", "Code", { required: true }),
      field("name", "Name", { required: true }),
      field("category", "Category", { required: true, control: "select", options: DEDUCTION_CATEGORIES }),
      field("priorityOrder", "Priority order", { required: true, type: "integer" }),
      field("exemptFit", "Exempt from FIT", { control: "select", options: BOOL_OPTIONS }),
      field("exemptFica", "Exempt from FICA", { control: "select", options: BOOL_OPTIONS }),
      field("exemptLa", "Exempt from LA withholding", { control: "select", options: BOOL_OPTIONS }),
      field("employerMatchPct", "Employer match %", { type: "decimal" }),
      field("employerMatchCapPct", "Employer match cap %", { type: "decimal" }),
      field("annualLimit", "Annual limit", { type: "decimal" }),
      field("liabilityAccountId", "Liability account ID", { required: true }),
      field("expenseAccountId", "Expense account ID"),
    ],
  };
}

export function payrollRunNewSpec(): Record<string, unknown> {
  return {
    id: "payroll-run-new",
    title: "New payroll run",
    fields: [
      field("scheduleId", "Schedule ID", { required: true }),
      field("periodStart", "Period start", { required: true, inputType: "date", type: "date-iso" }),
      field("periodEnd", "Period end", { required: true, inputType: "date", type: "date-iso" }),
      field("payDate", "Pay date", { required: true, inputType: "date", type: "date-iso" }),
      field("memo", "Memo", { control: "textarea", span: 2 }),
    ],
  };
}

export function seTaxQuerySpec(): Record<string, unknown> {
  return {
    id: "se-tax-query",
    title: "Self-employed tax estimate",
    layout: "inline",
    fields: [
      field("taxYear", "Tax year", { required: true, placeholder: "2026" }),
      field("filingStatus", "Filing status", { required: true, control: "select", options: FILING_STATUSES }),
    ],
  };
}

export const OPTIONAL_FORM_SPECS: Readonly<Record<string, () => Record<string, unknown>>> = Object.freeze({
  "inv-item": invItemSpec,
  "inv-location": invLocationSpec,
  "inv-receive": invReceiveSpec,
  "inv-transfer": invTransferSpec,
  "inv-count-meta": invCountMetaSpec,
  "proposal-meta": proposalMetaSpec,
  "proposal-win": proposalWinSpec,
  "proposal-convert": proposalConvertSpec,
  "project-time": projectTimeSpec,
  "project-expense": projectExpenseSpec,
  "commission-manual": commissionManualSpec,
  "payroll-employee": payrollEmployeeSpec,
  "payroll-emp-deduction": payrollEmpDeductionSpec,
  "payroll-schedule": payrollScheduleSpec,
  "payroll-plan": payrollPlanSpec,
  "payroll-run-new": payrollRunNewSpec,
  "se-tax-query": seTaxQuerySpec,
});

export const OPTIONAL_FORM_IDS = Object.freeze(Object.keys(OPTIONAL_FORM_SPECS));

export function getOptionalFormSpec(id: string): Record<string, unknown> | null {
  const factory = OPTIONAL_FORM_SPECS[id];
  return typeof factory === "function" ? factory() : null;
}
