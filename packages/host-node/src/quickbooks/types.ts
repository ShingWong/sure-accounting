// SPDX-License-Identifier: MIT
// Clean-room MIT QuickBooks migration data model, options and result types.
// Authored from the public QuickBooks IIF/CSV interchange concepts; no Intuit
// SDK, template or source code is used.

import type { RationalAmount } from "@shing.wong/sure-accounting-model";

export type QuickBooksSourceSystem = "quickbooks_desktop" | "quickbooks_online";
export type QuickBooksSourceFormat = "iif" | "qbo-csv" | "qbo-zip" | "qbo-dir";
export type QuickBooksEncoding = "utf-8" | "windows-1252";

export type QuickBooksImportFormat =
  | "auto"
  | "iif"
  | "qbo-csv"
  | "qbo-zip"
  | "qbo-dir"
  | "qbo-coa"
  | "qbo-customers"
  | "qbo-vendors"
  | "qbo-journal"
  | "qbo-invoices"
  | "qbo-bills"
  | "qbo-trial-balance";

export type QuickBooksExportFormat =
  | "iif"
  | "qbo-zip"
  | "qbo-coa"
  | "qbo-customers"
  | "qbo-vendors"
  | "qbo-journal"
  | "qbo-invoices"
  | "qbo-bills"
  | "qbo-trial-balance";

export type QuickBooksCompatibilityProfile =
  | "qb_desktop_iif_v1"
  | "sure_qbo_archive_v1"
  | "qbo_import_csv_v1";

export interface CanonicalAccount {
  fullPath: string;
  segments: readonly string[];
  leafName: string;
  code: string | null;
  qbType: string;
  accountType: string;
  normalBalance: "DEBIT" | "CREDIT";
  description: string | null;
  hidden: boolean;
}

export interface CanonicalParty {
  name: string;
  companyName: string | null;
  email: string | null;
  phone: string | null;
  address: string | null;
}

export interface CanonicalSplit {
  accountPath: string;
  value: RationalAmount;
  memo: string | null;
}

export interface CanonicalTransaction {
  nativeId: string | null;
  occurrenceIndex: number;
  fileKey: string;
  postDate: string;
  num: string | null;
  description: string | null;
  transactionType: string | null;
  partyName: string | null;
  splits: readonly CanonicalSplit[];
  sourcePosition: number;
}

export interface CanonicalDocument {
  docType: "invoice" | "bill";
  number: string;
  partyName: string;
  issueDate: string;
  dueDate: string;
  accountPath: string;
  originalAmount: RationalAmount;
  taxAmount: RationalAmount;
  appliedPayments: RationalAmount;
  paymentRef: string | null;
  appliedCredits: RationalAmount;
  creditRef: string | null;
  remainingBalance: RationalAmount;
  status: "open" | "paid" | "voided";
  memo: string | null;
  sourcePosition: number;
}

export type CanonicalInvoice = CanonicalDocument;
export type CanonicalBill = CanonicalDocument;

export interface CanonicalTrialBalanceRow {
  accountPath: string;
  debit: RationalAmount;
  credit: RationalAmount;
}

export interface CanonicalTrialBalanceReference {
  asOfDate: string;
  accountingBasis: "accrual" | "cash";
  currency: string;
}

export interface CanonicalMigrationDataset {
  sourceSystem: QuickBooksSourceSystem;
  sourceFormat: QuickBooksSourceFormat;
  sourceFileHash: string;
  migrationSourceId: string;
  detectedEncoding: QuickBooksEncoding;
  accounts: readonly CanonicalAccount[];
  customers: readonly CanonicalParty[];
  vendors: readonly CanonicalParty[];
  transactions: readonly CanonicalTransaction[];
  invoices: readonly CanonicalDocument[];
  bills: readonly CanonicalDocument[];
  sawInvoicesFile: boolean;
  sawBillsFile: boolean;
  trialBalanceReference: CanonicalTrialBalanceReference | null;
  trialBalanceRows: readonly CanonicalTrialBalanceRow[];
  warnings: readonly string[];
}

export interface LegacySubledgerAdjustment {
  ledgerSide: "ar" | "ap";
  sourceProvenance: string;
  amount: string | RationalAmount;
  explanation: string;
  partyName?: string;
  migrationStatus: "reviewed" | "pending_review";
}

export interface QuickBooksImportOptions {
  format?: QuickBooksImportFormat;
  path?: string;
  file?: string;
  content?: string | Uint8Array;
  bytes?: Uint8Array;
  filename?: string;
  companyId?: string;
  bookId?: string;
  sourceId?: string;
  encoding?: QuickBooksEncoding;
  dryRun?: boolean;
  expectedPlanFingerprint?: string;
  trialBalanceReference?: Partial<CanonicalTrialBalanceReference> & {
    rows?: readonly CanonicalTrialBalanceRow[];
  };
  requireFullPeriodCoverage?: boolean;
  legacyAdjustments?: readonly LegacySubledgerAdjustment[];
  now?: () => Date;
}

export type ReconciliationStatus = "PASS" | "FAIL" | "NOT_CHECKED";

export interface ReconciliationReport {
  journalBalance: ReconciliationStatus;
  trialBalance: ReconciliationStatus;
  accountsReceivable: ReconciliationStatus;
  accountsPayable: ReconciliationStatus;
  sourceCompleteness: ReconciliationStatus;
}

export interface TrialBalancePreviewRow {
  accountId: string;
  code: string | null;
  fullPath: string;
  accountType: string;
  debit: { num: string; denom: string };
  credit: { num: string; denom: string };
  balance: { num: string; denom: string };
}

export interface QuickBooksImportResult {
  format: QuickBooksSourceFormat;
  path?: string;
  sourceSystem: QuickBooksSourceSystem;
  migrationSourceId: string;
  sourceFileHash: string;
  detectedEncoding: QuickBooksEncoding;
  bookId: string;
  companyId: string;
  dryRun: boolean;
  planFingerprint: string;
  importBatchId: string;
  accountsCreated: number;
  accountsMatched: number;
  implicitParentAccounts: number;
  customersCreated: number;
  customersMatched: number;
  vendorsCreated: number;
  vendorsMatched: number;
  transactionsCreated: number;
  transactionsSkipped: number;
  invoicesImported: number;
  billsImported: number;
  creditNotesImported: number;
  invoicePaymentsImported: number;
  skippedDuplicates: number;
  reconciliation: ReconciliationReport;
  trialBalancePreview: readonly TrialBalancePreviewRow[];
  trialBalanceReference: CanonicalTrialBalanceReference | null;
  excludedAfterAsOfCount: number;
  includedPreExistingBookActivity: boolean;
  warnings: readonly string[];
  legacyAdjustments: readonly LegacySubledgerAdjustment[];
  persistedProvenanceCount: number;
  counts: Record<string, number>;
}

export interface QuickBooksExportOptions {
  format?: QuickBooksExportFormat | "auto";
  compatibilityProfile?: QuickBooksCompatibilityProfile;
  path?: string;
  file?: string;
  companyId?: string;
  bookId?: string;
  includeNonPosted?: boolean;
  asOfDate?: string;
  currency?: string;
  now?: () => Date;
}

export interface QuickBooksExportResult {
  format: QuickBooksExportFormat;
  compatibilityProfile: QuickBooksCompatibilityProfile;
  path?: string;
  content?: string;
  bytes?: Uint8Array;
  files?: Readonly<Record<string, Uint8Array>>;
  accounts: number;
  customers: number;
  vendors: number;
  transactions: number;
  splits: number;
  invoices: number;
  bills: number;
  creditNotes: number;
  payments: number;
  bytesWritten: number;
}

export interface MigrationProvenance {
  companyId: string;
  bookId: string;
  sourceSystem: QuickBooksSourceSystem;
  sourceFormat: QuickBooksSourceFormat;
  migrationSourceId: string;
  sourceFileHash: string;
  sourceRecordIdentity: string;
  sourceRecordFingerprint: string;
  importBatchId: string;
  importTimestamp: string;
  canonicalizationVersion: "qb-canon-v1";
  mappingVersion: "qb-map-v1";
  detectedEncoding: QuickBooksEncoding;
  [key: string]: unknown;
}

export type { MigrationPlan } from "./planner.js";
