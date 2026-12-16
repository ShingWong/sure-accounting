// SPDX-License-Identifier: MIT
// Public report payload types. Monetary values are exact rational wire pairs
// ({ num, denom } as decimal strings) so JSON output never loses precision.

import type { RationalWire } from "./rational.js";

export const REPORT_TYPES = [
  "trial-balance",
  "gl-detail",
  "income-statement",
  "balance-sheet",
  "cash-flow",
  "journal-register",
  "worm-certificate",
  "ar-aging",
  "ap-aging",
  "vendor-tax",
  "budget-variance",
] as const;
export type ReportType = (typeof REPORT_TYPES)[number];
export type ReportFormat = "html" | "json" | "csv";

export interface ReportScope {
  companyId: string;
  bookId?: string;
}

export interface ReportScopeInfo {
  companyId: string;
  bookId: string;
  bookName: string;
}

export interface ReportCurrencyInfo {
  id: string | null;
  mnemonic: string;
  fraction: string;
  decimals: number;
}

export interface ReportOptions {
  currency?: string;
  asOf?: string;
  fromDate?: string;
  toDate?: string;
  period?: string;
  basis?: "unadjusted" | "adjusted" | "post-closing";
  comparative?: boolean;
  comparativeAsOf?: string;
  comparativeFromDate?: string;
  comparativeToDate?: string;
  fiscalYearStart?: string;
  includeZero?: boolean;
  includePending?: boolean;
  account?: string;
  accounts?: readonly string[];
  statuses?: readonly string[];
  generatedAt?: string;
  title?: string;
  budgetId?: string;
  year?: number;
  wormVerify?: (scope: { companyId: string; bookId: string }) => Promise<Record<string, unknown>>;
}

export interface TrialBalanceAccount {
  accountId: string;
  code: string | null;
  name: string;
  accountType: string;
  normalBalance: string;
  balance: RationalWire;
  debit: RationalWire;
  credit: RationalWire;
  priorBalance?: RationalWire;
  priorDebit?: RationalWire;
  priorCredit?: RationalWire;
}

export interface TrialBalancePayload {
  reportType: "trial-balance";
  title: string;
  generatedAt: string;
  scope: ReportScopeInfo;
  currency: ReportCurrencyInfo;
  basis: "unadjusted" | "adjusted" | "post-closing";
  asOf: string | null;
  comparative: boolean;
  comparativeAsOf: string | null;
  statuses: string[];
  accounts: TrialBalanceAccount[];
  totals: {
    balance: RationalWire;
    debit: RationalWire;
    credit: RationalWire;
    priorBalance: RationalWire;
    priorDebit: RationalWire;
    priorCredit: RationalWire;
  };
}

export interface GlDetailEntry {
  splitId: string;
  txId: string;
  postDate: string;
  num: string | null;
  description: string | null;
  memo: string | null;
  reconcileState: string;
  txStatus: string;
  debit: RationalWire;
  credit: RationalWire;
  amount: RationalWire;
  runningBalance: RationalWire;
}

export interface GlDetailAccount {
  accountId: string;
  code: string | null;
  name: string;
  accountType: string;
  normalBalance: string;
  openingBalance: RationalWire;
  closingBalance: RationalWire;
  debitTotal: RationalWire;
  creditTotal: RationalWire;
  entries: GlDetailEntry[];
}

export interface GlDetailPayload {
  reportType: "gl-detail";
  title: string;
  generatedAt: string;
  scope: ReportScopeInfo;
  currency: ReportCurrencyInfo;
  fromDate: string | null;
  toDate: string | null;
  statuses: string[];
  accounts: GlDetailAccount[];
  totals: {
    openingBalance: RationalWire;
    closingBalance: RationalWire;
    debitTotal: RationalWire;
    creditTotal: RationalWire;
  };
}

export interface IncomeStatementAccount {
  accountId: string;
  code: string | null;
  name: string;
  accountType: "INCOME" | "EXPENSE";
  periodAmount: RationalWire;
  ytdAmount: RationalWire;
  priorPeriodAmount: RationalWire;
}

export interface IncomeStatementPayload {
  reportType: "income-statement";
  title: string;
  generatedAt: string;
  scope: ReportScopeInfo;
  currency: ReportCurrencyInfo;
  period: { fromDate: string; toDate: string };
  ytd: { fromDate: string; toDate: string };
  comparative: boolean;
  comparativePeriod: { fromDate: string; toDate: string } | null;
  accounts: IncomeStatementAccount[];
  totals: {
    periodIncome: RationalWire;
    periodExpense: RationalWire;
    periodNetIncome: RationalWire;
    ytdIncome: RationalWire;
    ytdExpense: RationalWire;
    ytdNetIncome: RationalWire;
    priorIncome: RationalWire;
    priorExpense: RationalWire;
    priorNetIncome: RationalWire;
  };
}

export interface BalanceSheetLine {
  accountId: string | null;
  code: string | null;
  name: string;
  amount: RationalWire;
  priorAmount: RationalWire;
  synthetic?: boolean;
}

export interface BalanceSheetPayload {
  reportType: "balance-sheet";
  title: string;
  generatedAt: string;
  scope: ReportScopeInfo;
  currency: ReportCurrencyInfo;
  asOf: string;
  comparative: boolean;
  comparativeAsOf: string | null;
  sections: {
    assets: BalanceSheetLine[];
    liabilities: BalanceSheetLine[];
    equity: BalanceSheetLine[];
  };
  totals: {
    totalAssets: RationalWire;
    totalLiabilities: RationalWire;
    totalEquity: RationalWire;
    totalLiabilitiesAndEquity: RationalWire;
    priorTotalAssets: RationalWire;
    priorTotalLiabilities: RationalWire;
    priorTotalEquity: RationalWire;
    priorTotalLiabilitiesAndEquity: RationalWire;
  };
}

export type CashFlowSection = "operating" | "investing" | "financing" | "summary";

export interface CashFlowLine {
  id: string;
  section: CashFlowSection;
  label: string;
  amount: RationalWire;
  priorAmount: RationalWire;
  subtotal?: boolean;
}

export interface CashFlowPayload {
  reportType: "cash-flow";
  title: string;
  generatedAt: string;
  scope: ReportScopeInfo;
  currency: ReportCurrencyInfo;
  method: "indirect";
  period: { fromDate: string; toDate: string };
  comparative: boolean;
  comparativePeriod: { fromDate: string; toDate: string } | null;
  lines: CashFlowLine[];
  totals: {
    netIncome: RationalWire;
    operatingAdjustments: RationalWire;
    operatingCash: RationalWire;
    investingCash: RationalWire;
    financingCash: RationalWire;
    netChange: RationalWire;
    beginningCash: RationalWire;
    endingCash: RationalWire;
    priorNetIncome: RationalWire;
    priorOperatingCash: RationalWire;
    priorInvestingCash: RationalWire;
    priorFinancingCash: RationalWire;
    priorNetChange: RationalWire;
    priorBeginningCash: RationalWire;
    priorEndingCash: RationalWire;
  };
}

export interface JournalRegisterEntry {
  txId: string;
  postDate: string;
  enterDate: string;
  num: string | null;
  description: string | null;
  status: string;
  currencyId: string;
  currencyMnemonic: string | null;
  debitTotal: RationalWire;
  creditTotal: RationalWire;
  createdBy: string | null;
  approvedBy: string | null;
  postedBy: string | null;
  postedAt: string | null;
  reversesTxId: string | null;
  periodId: string | null;
  attachments: string[];
  version: number;
  worm: { seqNo: number; entryHash: string; status: string } | null;
}

export interface JournalRegisterPayload {
  reportType: "journal-register";
  title: string;
  generatedAt: string;
  scope: ReportScopeInfo;
  currency: ReportCurrencyInfo | null;
  fromDate: string | null;
  toDate: string | null;
  asOf: string | null;
  statuses: string[];
  entries: JournalRegisterEntry[];
  totals: {
    count: number;
    debitTotal: RationalWire;
    creditTotal: RationalWire;
  };
}

export interface WormCertificateEntry {
  seqNo: number;
  eventType: string;
  objId: string | null;
  occurredAt: string | null;
  entryHash: string;
  prevEntryHash: string | null;
  payloadSha256: string;
  signatures: Array<{ alg: string; keyId: string }>;
  s3Bucket: string | null;
  s3Key: string | null;
  s3VersionId: string | null;
  s3Etag: string | null;
  s3LastModified: string | null;
  retentionMode: string | null;
  retainUntil: string | null;
  status: string;
  archivedAt: string | null;
  verifiedAt: string | null;
}

export interface WormCertificatePayload {
  reportType: "worm-certificate";
  title: string;
  generatedAt: string;
  scope: ReportScopeInfo;
  status: "enabled" | "not-enabled" | "failed";
  mode: string | null;
  bucket: string | null;
  prefix: string | null;
  lockMode: string | null;
  retentionDays: number | null;
  chain: {
    genesisHash: string;
    rootHash: string;
    headSeqNo: number;
    headHash: string;
    entryCount: number;
    verifiedEntries: number;
    errors: Array<{ code: string; seqNo?: number; message: string }>;
  };
  entries: WormCertificateEntry[];
  verification: Record<string, unknown> | null;
}

export type SubledgerReportPayload =
  | AgingReportPayload
  | VendorTaxPayload
  | BudgetVariancePayload;

export type AgingReportType = "ar-aging" | "ap-aging";

export interface AgingReportRow {
  invoiceId: string;
  number: string;
  contactName: string;
  issueDate: string;
  dueDate: string;
  outstanding: RationalWire;
  ageDays: number;
  bucket: "current" | "1_30" | "31_60" | "61_90" | "90_plus";
}

export interface AgingReportPayload {
  reportType: AgingReportType;
  title: string;
  generatedAt: string;
  scope: ReportScopeInfo;
  currency: ReportCurrencyInfo;
  asOf: string;
  rows: AgingReportRow[];
  totals: {
    current: RationalWire;
    days1to30: RationalWire;
    days31to60: RationalWire;
    days61to90: RationalWire;
    days90plus: RationalWire;
    outstanding: RationalWire;
  };
}

export interface VendorTaxSummaryRow {
  vendorId: string;
  name: string;
  taxIdLast4: string | null;
  billCount: number;
  paymentCount: number;
  totalBilled: RationalWire;
  totalPaid: RationalWire;
}

export interface VendorTaxPayload {
  reportType: "vendor-tax";
  title: string;
  generatedAt: string;
  scope: ReportScopeInfo;
  currency: ReportCurrencyInfo;
  year: number;
  rows: VendorTaxSummaryRow[];
  totals: {
    totalBilled: RationalWire;
    totalPaid: RationalWire;
  };
}

export interface BudgetVarianceRow {
  accountId: string;
  code: string | null;
  name: string;
  accountType: string;
  period: string;
  costCenterId: string | null;
  jobId: string | null;
  budget: RationalWire;
  actual: RationalWire;
  variance: RationalWire;
}

export interface BudgetVariancePayload {
  reportType: "budget-variance";
  title: string;
  generatedAt: string;
  scope: ReportScopeInfo;
  currency: ReportCurrencyInfo;
  budgetId: string;
  budgetName: string;
  fiscalYear: number;
  rows: BudgetVarianceRow[];
  totals: {
    budget: RationalWire;
    actual: RationalWire;
    variance: RationalWire;
  };
}

export type ReportPayload =
  | TrialBalancePayload
  | GlDetailPayload
  | IncomeStatementPayload
  | BalanceSheetPayload
  | CashFlowPayload
  | JournalRegisterPayload
  | WormCertificatePayload
  | SubledgerReportPayload;

export interface ReportColumn {
  key: string;
  label: string;
  align: "left" | "right" | "center";
}
