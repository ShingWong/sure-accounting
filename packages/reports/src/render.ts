// SPDX-License-Identifier: MIT
// Public report projection: payload + declarative view -> deterministic
// sure-document HTML, exact JSON and CSV. Closed-grammar guards run before any
// output is produced; a failed guard throws E_REPORT_GUARD (details.guard=E_GUARD).

import { DocumentError, renderDocument } from "@shing.wong/sure-document";
import type { StoreDriver } from "@shing.wong/sure-store";
import { createHash } from "node:crypto";
import { ReportError, reportGuardError } from "./errors.js";
import { attachReportStylesheet, toCsv } from "./format.js";
import { buildReportPayload, reportRowCeiling } from "./query.js";
import type {
  ReportColumn,
  ReportCurrencyInfo,
  ReportFormat,
  ReportOptions,
  ReportPayload,
  ReportScope,
  ReportType,
} from "./types.js";
import { REPORT_TYPES } from "./types.js";
import { buildReportView, type ReportView } from "./views.js";

export interface ReportArtifact {
  reportType: ReportType;
  format: ReportFormat;
  title: string;
  generatedAt: string;
  scope: ReportPayload["scope"];
  currency: ReportCurrencyInfo | null;
  parameters: Record<string, unknown>;
  columns: ReportColumn[];
  rows: Array<Record<string, unknown>>;
  displayRows: Array<Record<string, string>>;
  totals: Record<string, string>;
  exactTotals: Record<string, unknown>;
  guards: string[];
  guardStatus: "passed";
  html: string;
  json: string;
  csv: string;
  jsonData?: Record<string, unknown>;
  content: string;
  sheets: string[];
  sheetCount: number;
  htmlSha256: string;
  contentSha256: string;
}

export type ReportGeneratorOptions = Omit<ReportOptions, "wormVerify"> & {
  format?: ReportFormat;
};

function validateFormat(format: string | undefined): ReportFormat {
  const value = format ?? "html";
  if (value !== "html" && value !== "json" && value !== "csv") {
    throw new ReportError("E_CLI_ARGS", `report format must be html, json or csv (got "${value}")`);
  }
  return value;
}

function buildJsonArtifact(view: ReportView, payload: ReportPayload): { object: Record<string, unknown>; text: string } {
  const {
    reportType: _reportType,
    title: _title,
    generatedAt: _generatedAt,
    scope: _scope,
    currency: _currency,
    totals: _totals,
    ...payloadFields
  } = payload as unknown as Record<string, unknown>;
  const report = {
    schema: "sure-accounting-report/1",
    reportType: view.reportType,
    title: view.title,
    generatedAt: view.generatedAt,
    scope: view.scope,
    currency: view.currency,
    ...payloadFields,
    parameters: view.parameters,
    columns: view.columns,
    rows: view.jsonRows,
    totals: view.totalsDisplay,
    exactTotals: view.exactTotals,
    guards: view.guards,
    guardStatus: "passed",
  };
  return { object: report, text: `${JSON.stringify(report, null, 2)}\n` };
}

export function renderReportPayload(
  payload: ReportPayload,
  options: { format?: ReportFormat | string } = {},
): ReportArtifact {
  const format = validateFormat(options.format);
  const view = buildReportView(payload);
  const maxRows = reportRowCeiling();
  if (view.renderData.rows.length > maxRows) {
    throw new ReportError(
      "E_CLI_ARGS",
      `report row count ${view.renderData.rows.length} exceeds the configured limit ${maxRows}`,
      { limit: maxRows },
    );
  }
  let html = "";
  let json = "";
  let csv = "";
  let jsonData: Record<string, unknown> | undefined;
  let sheets: string[] = [];
  let sheetCount = 0;
  let content: string;
  if (format === "html") {
    let rendered: ReturnType<typeof renderDocument>;
    try {
      rendered = renderDocument({ layout: view.layout, data: view.renderData });
    } catch (error) {
      if (error instanceof DocumentError) {
        if (error.code === "E_GUARD") {
          const rule = typeof error.details?.rule === "string" ? error.details.rule : undefined;
          throw reportGuardError(rule ?? "unknown guard", error.message, {
            ...(error.details ?? {}),
            ...(rule ? { rule } : {}),
          });
        }
        throw new ReportError("E_REPORT_GUARD", `sure-document ${error.code}: ${error.message}`, {
          documentCode: error.code,
          ...(error.details ?? {}),
        });
      }
      throw error;
    }
    html = attachReportStylesheet(rendered.html, view.title);
    sheets = rendered.sheets;
    sheetCount = rendered.sheetCount;
    content = html;
  } else if (format === "json") {
    const built = buildJsonArtifact(view, payload);
    json = built.text;
    jsonData = built.object;
    content = json;
  } else {
    csv = toCsv(view.columns, view.csvRows);
    content = csv;
  }
  const sha = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");
  return {
    reportType: view.reportType,
    format,
    title: view.title,
    generatedAt: view.generatedAt,
    scope: view.scope,
    currency: view.currency,
    parameters: view.parameters,
    columns: view.columns,
    rows: view.jsonRows,
    displayRows: view.displayRows,
    totals: view.totalsDisplay,
    exactTotals: view.exactTotals,
    guards: view.guards,
    guardStatus: "passed",
    html,
    json,
    csv,
    ...(jsonData ? { jsonData } : {}),
    content,
    sheets,
    sheetCount,
    htmlSha256: format === "html" ? sha(html) : "",
    contentSha256: sha(content),
  };
}

export interface GenerateReportRequest {
  type: ReportType | string;
  driver: StoreDriver;
  scope: ReportScope;
  options?: ReportGeneratorOptions;
  format?: ReportFormat | string;
  wormVerify?: ReportOptions["wormVerify"];
}

/** Query a scoped report from the ledger and project it deterministically. */
export async function generateReport(request: GenerateReportRequest): Promise<ReportArtifact> {
  const type = request.type as ReportType;
  if (!REPORT_TYPES.includes(type)) {
    throw new ReportError(
      "E_CLI_ARGS",
      `unknown report type "${String(request.type)}" (expected: ${REPORT_TYPES.join(", ")})`,
    );
  }
  const options: ReportOptions = {
    ...(request.options ?? {}),
    ...(request.wormVerify ? { wormVerify: request.wormVerify } : {}),
  };
  const payload = await buildReportPayload(request.driver, type, request.scope, options);
  return renderReportPayload(payload, {
    format: request.format ?? "html",
  });
}

export { buildReportPayload } from "./query.js";
export {
  buildTrialBalancePayload,
  buildGlDetailPayload,
  buildIncomeStatementPayload,
  buildBalanceSheetPayload,
  buildCashFlowPayload,
  buildJournalRegisterPayload,
  buildWormCertificatePayload,
} from "./query.js";
export type { ReportPayload, ReportScope, ReportType } from "./types.js";
