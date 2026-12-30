// SPDX-License-Identifier: MIT
// Public API for @shing.wong/sure-accounting-reports.

export {
  generateReport,
  renderReportPayload,
  buildReportPayload,
  buildTrialBalancePayload,
  buildGlDetailPayload,
  buildIncomeStatementPayload,
  buildBalanceSheetPayload,
  buildCashFlowPayload,
  buildJournalRegisterPayload,
  buildWormCertificatePayload,
} from "./render.js";
export type { ReportArtifact, GenerateReportRequest, ReportGeneratorOptions } from "./render.js";
export { REPORT_TYPES } from "./types.js";
export type {
  ReportType,
  ReportFormat,
  ReportScope,
  ReportScopeInfo,
  ReportCurrencyInfo,
  ReportOptions,
  ReportColumn,
  ReportPayload,
  TrialBalancePayload,
  GlDetailPayload,
  IncomeStatementPayload,
  BalanceSheetPayload,
  CashFlowPayload,
  JournalRegisterPayload,
  WormCertificatePayload,
} from "./types.js";
export { ReportError } from "./errors.js";
export { REPORT_PARTS } from "./generated/index.js";
export { REPORT_CSS, attachReportStylesheet } from "./format.js";
export {
  buildAgingReportPayload,
  buildVendorTaxPayload,
  buildBudgetVariancePayload,
} from "./subledger.js";
export { buildReportView } from "./views.js";
export type { ReportView } from "./views.js";
export {
  buildInvoiceDocumentPayload,
  renderInvoiceDocumentPayload,
  generateInvoiceDocument,
} from "./invoice.js";
export type {
  InvoiceDocumentPayload,
  InvoiceDocumentArtifact,
  InvoiceDocumentLine,
  InvoiceDocumentBranding,
  InvoicePaymentLink,
  InvoicePaymentLinkRequest,
  InvoicePaymentLinkResolver,
} from "./invoice.js";
export { REPORT_CATALOG, REPORT_TYPE_TITLES } from "./catalog.js";
export type { ReportCatalogEntry } from "./catalog.js";
