// SPDX-License-Identifier: MIT
// Public surface for the optional payroll package. Stage 2A delivers the eight
// tables, 2026 tax tables/snapshot, calculation engine, PII vault and NACHA PPD.

import type { TableSpec } from "@shing.wong/sure-accounting-model";

export const OPTIONAL_MODULE_NAME = "payroll" as const;
export const OPTIONAL_SCHEMA_VERSION = 1;

export * from "./errors.js";
export * from "./rational.js";
export * from "./tables.js";
export * from "./tax-tables-2026.js";
export * from "./calc.js";
export * from "./pii.js";
export * from "./nacha.js";

export { getTableSpecs } from "./tables.js";

export function getReportCatalog(): readonly [] {
  return [];
}

export async function renderOptionalReport(): Promise<null> {
  return null;
}

export async function handleOptionalApiRoute(): Promise<boolean> {
  return false;
}

export type PayrollTableSpec = TableSpec;
