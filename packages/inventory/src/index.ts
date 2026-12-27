// SPDX-License-Identifier: MIT
// Public surface for the optional inventory package and its generated-registry
// contract (tables, reports, routes and portfolio summary).

import type { StoreDriver } from "@shing.wong/sure-store";
import { AccountingError } from "./errors.js";
import {
  buildInventoryReportPayload,
  getReportCatalog,
  renderInventoryReport,
  resolveInventoryReportType,
} from "./documents.js";
import { handleOptionalApiRoute } from "./routes.js";

export * from "./errors.js";
export * from "./rational.js";
export * from "./tables.js";
export * from "./store.js";
export * from "./documents.js";
export * from "./routes.js";

export const OPTIONAL_MODULE_NAME = "inventory" as const;
export const OPTIONAL_SCHEMA_VERSION = 1;

export { getTableSpecs } from "./tables.js";
export { getReportCatalog };
export { handleOptionalApiRoute };
export { getInventoryPortfolioSummary as getPortfolioSummary } from "./routes.js";

export interface OptionalInventoryReportContext {
  readonly companyId: string;
  readonly bookId: string;
  readonly driver?: unknown;
  readonly effective?: unknown;
  readonly reportType?: string;
  readonly params?: Record<string, unknown>;
  readonly format?: string;
  readonly actorRoles?: readonly string[];
  readonly store?: unknown;
}

export async function renderOptionalReport(
  reportTypeInput: string,
  params: Record<string, unknown>,
  context: OptionalInventoryReportContext,
): Promise<Record<string, unknown> | null> {
  const reportType = resolveInventoryReportType(String(reportTypeInput ?? ""));
  if (!reportType) return null;
  const driver = context?.driver as StoreDriver | undefined;
  if (!driver) {
    throw new AccountingError("E_CLI_ARGS", "inventory report requires a driver in the optional report context");
  }
  const companyId = String(context.companyId ?? "");
  const bookId = String(context.bookId ?? "");
  if (!companyId || !bookId) {
    throw new AccountingError("E_CLI_ARGS", "inventory report requires companyId and bookId");
  }
  const requestedFormat = String(
    context.format ??
      (typeof params.format === "string" && params.format ? params.format : "html"),
  ).toLowerCase();
  if (requestedFormat !== "html" && requestedFormat !== "json" && requestedFormat !== "csv") {
    throw new AccountingError("E_CLI_ARGS", "format must be html, json or csv");
  }
  const payload = await buildInventoryReportPayload(
    driver,
    reportType,
    { companyId, bookId },
    params,
  );
  const artifact = renderInventoryReport(payload, { format: requestedFormat });
  const contentType =
    requestedFormat === "html"
      ? "text/html; charset=utf-8"
      : requestedFormat === "csv"
        ? "text/csv; charset=utf-8"
        : "application/json; charset=utf-8";
  return {
    format: requestedFormat,
    title: artifact.title,
    generatedAt: artifact.generatedAt,
    contentType,
    content: artifact.content,
    filename: `${reportType}-${artifact.generatedAt.slice(0, 10)}.${requestedFormat}`,
    sha256: artifact.contentSha256,
    sheetCount: artifact.sheetCount,
    guards: [...artifact.guards],
    ...(artifact.jsonData !== undefined ? { jsonData: artifact.jsonData, data: artifact.jsonData } : {}),
  };
}
