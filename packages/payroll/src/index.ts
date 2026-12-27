// SPDX-License-Identifier: MIT
// Stage 0 scaffold for the optional payroll package. Stage 2 adds the eight
// payroll tables, 2026 tax engine, PII vault, NACHA PPD and reports.

import type { TableSpec } from "@shing.wong/sure-accounting-model";

export const OPTIONAL_MODULE_NAME = "payroll" as const;
export const OPTIONAL_SCHEMA_VERSION = 1;

export function getTableSpecs(): readonly TableSpec[] {
  return [];
}

export function getReportCatalog(): readonly [] {
  return [];
}

export async function renderOptionalReport(): Promise<null> {
  return null;
}

export async function handleOptionalApiRoute(): Promise<boolean> {
  return false;
}
