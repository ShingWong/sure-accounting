// SPDX-License-Identifier: MIT
// Stage 0 scaffold for the optional inventory package. Stage 1 adds the seven
// inventory tables, WAC/serialized stores, GL postings, reports and routes.

import type { TableSpec } from "@shing.wong/sure-accounting-model";

export const OPTIONAL_MODULE_NAME = "inventory" as const;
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
