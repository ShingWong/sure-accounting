// SPDX-License-Identifier: MIT
// Public surface for the optional payroll package: tables, multi-year tax engine,
// PII vault, NACHA PPD, store/lifecycles, sure-document reports and routes.

import type { TableSpec } from "@shing.wong/sure-accounting-model";
import { renderOptionalPayrollReport, type PayrollOptionalReportContext } from "./documents.js";
import { handleOptionalApiRoute } from "./routes.js";

export const OPTIONAL_MODULE_NAME = "payroll" as const;
export const OPTIONAL_SCHEMA_VERSION = 1;

export * from "./errors.js";
export * from "./rational.js";
export * from "./tables.js";
export * from "./tax-tables-2026.js";
export {
  SUPPORTED_TAX_YEARS,
  buildTaxParamsSnapshot,
  createTaxParamsSnapshot,
  defaultSupportedTaxYear,
  getTaxTablesForYear,
} from "./tax-tables.js";
export type {
  SupportedTaxYear,
  TaxParamsSnapshot,
  TaxYearTables,
} from "./tax-tables.js";
export * from "./tax-tables-2027.js";
export * from "./calc.js";
export * from "./pii.js";
export * from "./nacha.js";
export * from "./store.js";
export * from "./documents.js";
export * from "./routes.js";

export { handleOptionalApiRoute };
export { getPayrollPortfolioSummary as getPortfolioSummary } from "./store.js";

export async function renderOptionalReport(
  type: string,
  params: Record<string, unknown>,
  context: PayrollOptionalReportContext,
): Promise<Record<string, unknown> | null> {
  return renderOptionalPayrollReport(type, params, context);
}

export type PayrollTableSpec = TableSpec;
