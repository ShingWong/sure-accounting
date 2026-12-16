// SPDX-License-Identifier: MIT
// Report catalog metadata shared by CLI help, API discovery and the Web UI.

import type { ReportType } from "./types.js";

export interface ReportCatalogEntry {
  type: ReportType;
  title: string;
  description: string;
  requiresWorm: boolean;
  formats: readonly ["html", "json", "csv"];
}

export const REPORT_TYPE_TITLES: Record<ReportType, string> = {
  "trial-balance": "Trial Balance",
  "gl-detail": "General Ledger Detail",
  "income-statement": "Income Statement (Profit & Loss)",
  "balance-sheet": "Balance Sheet",
  "cash-flow": "Statement of Cash Flows (indirect)",
  "journal-register": "Journal Entry Register & Audit Trail",
  "worm-certificate": "WORM Provenance Verification Certificate",
  "ar-aging": "Accounts Receivable Aging",
  "ap-aging": "Accounts Payable Aging",
  "vendor-tax": "Vendor 1099 / Tax Summary",
  "budget-variance": "Budget vs Actual",
};

export const REPORT_CATALOG: readonly ReportCatalogEntry[] = [
  {
    type: "trial-balance",
    title: REPORT_TYPE_TITLES["trial-balance"],
    description:
      "Unadjusted, adjusted or post-closing trial balance with exact debit/credit columns and optional comparative prior period.",
    requiresWorm: false,
    formats: ["html", "json", "csv"],
  },
  {
    type: "gl-detail",
    title: REPORT_TYPE_TITLES["gl-detail"],
    description:
      "Multi-page general ledger detail with per-account running balances and exact opening/closing reconciliation.",
    requiresWorm: false,
    formats: ["html", "json", "csv"],
  },
  {
    type: "income-statement",
    title: REPORT_TYPE_TITLES["income-statement"],
    description: "Income statement with period, year-to-date and optional comparative prior period columns.",
    requiresWorm: false,
    formats: ["html", "json", "csv"],
  },
  {
    type: "balance-sheet",
    title: REPORT_TYPE_TITLES["balance-sheet"],
    description:
      "Statement of financial position as of a date with comparative prior period and Assets = Liabilities + Equity guard.",
    requiresWorm: false,
    formats: ["html", "json", "csv"],
  },
  {
    type: "cash-flow",
    title: REPORT_TYPE_TITLES["cash-flow"],
    description:
      "Statement of cash flows using the indirect method, reconciled from beginning to ending cash.",
    requiresWorm: false,
    formats: ["html", "json", "csv"],
  },
  {
    type: "journal-register",
    title: REPORT_TYPE_TITLES["journal-register"],
    description:
      "Journal entry register and audit trail with exact debit/credit totals, lifecycle actors, reversals, attachments and WORM links.",
    requiresWorm: false,
    formats: ["html", "json", "csv"],
  },
  {
    type: "worm-certificate",
    title: REPORT_TYPE_TITLES["worm-certificate"],
    description:
      "WORM provenance verification certificate with chain root, per-entry hashes, hybrid signature algorithms and S3 Object Lock retention receipts.",
    requiresWorm: true,
    formats: ["html", "json", "csv"],
  },
  {
    type: "ar-aging",
    title: REPORT_TYPE_TITLES["ar-aging"],
    description: "Accounts receivable aging by invoice with current, 1-30, 31-60, 61-90 and 90+ buckets.",
    requiresWorm: false,
    formats: ["html", "json", "csv"],
  },
  {
    type: "ap-aging",
    title: REPORT_TYPE_TITLES["ap-aging"],
    description: "Accounts payable aging by bill with current, 1-30, 31-60, 61-90 and 90+ buckets.",
    requiresWorm: false,
    formats: ["html", "json", "csv"],
  },
  {
    type: "vendor-tax",
    title: REPORT_TYPE_TITLES["vendor-tax"],
    description: "Vendor 1099/tax summary of billed and paid amounts for a calendar year.",
    requiresWorm: false,
    formats: ["html", "json", "csv"],
  },
  {
    type: "budget-variance",
    title: REPORT_TYPE_TITLES["budget-variance"],
    description: "Budget vs actual by account/period/dimension with exact variance.",
    requiresWorm: false,
    formats: ["html", "json", "csv"],
  },
];
