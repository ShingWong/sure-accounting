// SPDX-License-Identifier: MIT
// Stage 0 scaffold for the optional projects package. Stage 3 adds the five
// proposals/T&E/commission tables and cross-module billing orchestration.

import type { TableSpec } from "@shing.wong/sure-accounting-model";

export const OPTIONAL_MODULE_NAME = "projects" as const;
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
