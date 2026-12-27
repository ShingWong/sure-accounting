// SPDX-License-Identifier: MIT
// Public surface for the optional projects package: five tables, proposal /
// T&E / commission store, reports, conditional routes and portfolio summary.

import type { TableSpec } from "@shing.wong/sure-accounting-model";
import {
  renderOptionalProjectsReport,
  type ProjectsOptionalReportContext,
} from "./documents.js";
import { handleOptionalApiRoute } from "./routes.js";

export const OPTIONAL_MODULE_NAME = "projects" as const;
export const OPTIONAL_SCHEMA_VERSION = 1;

export * from "./errors.js";
export * from "./rational.js";
export * from "./tables.js";
export * from "./store.js";
export * from "./documents.js";
export * from "./routes.js";

export { getReportCatalog } from "./documents.js";
export { handleOptionalApiRoute };
export { getProjectsPortfolioSummary as getPortfolioSummary } from "./store.js";

export async function renderOptionalReport(
  type: string,
  params: Record<string, unknown>,
  context: ProjectsOptionalReportContext,
): Promise<Record<string, unknown> | null> {
  return renderOptionalProjectsReport(type, params, context);
}

export type ProjectsTableSpec = TableSpec;
