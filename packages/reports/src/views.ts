// SPDX-License-Identifier: MIT
// Declarative sure-document views for every Phase 6A report. The guard
// contract comes from the generated sure-factor document parts (never local
// copies), the rows carry both exact display strings and scaled guard numbers,
// and all ledger arithmetic stays exact BigInt rationals.

import { reportGuardError } from "./errors.js";
import { createGuardScaler, moneyDisplay, moneyCsv } from "./format.js";
import { add, compare, ratFromWire, sub, ZERO, type Rat } from "./rational.js";
import { REPORT_PARTS } from "./generated/index.js";
import type {
  AgingReportPayload,
  AgingReportRow,
  BalanceSheetLine,
  BalanceSheetPayload,
  BudgetVariancePayload,
  CashFlowPayload,
  GlDetailPayload,
  IncomeStatementPayload,
  JournalRegisterPayload,
  ReportColumn,
  ReportCurrencyInfo,
  ReportPayload,
  TrialBalancePayload,
  VendorTaxPayload,
  WormCertificatePayload,
} from "./types.js";

export interface ReportView {
  reportType: ReportPayload["reportType"];
  title: string;
  generatedAt: string;
  scope: ReportPayload["scope"];
  currency: ReportCurrencyInfo | null;
  parameters: Record<string, unknown>;
  columns: ReportColumn[];
  displayRows: Array<Record<string, string>>;
  csvRows: Array<Record<string, string>>;
  jsonRows: Array<Record<string, unknown>>;
  totalsDisplay: Record<string, string>;
  exactTotals: Record<string, unknown>;
  guards: string[];
  layout: Record<string, unknown>;
  renderData: {
    params: Record<string, unknown>;
    rows: Array<Record<string, unknown>>;
  };
}

interface LayoutSpec {
  title: string;
  generatedAt: string;
  bookName: string;
  orientation: "portrait" | "landscape";
  subtitle: string;
  summaryLines: string[];
  columns: readonly ReportColumn[];
  guards: readonly string[];
  renderRows: Array<Record<string, unknown>>;
  params: Record<string, unknown>;
  rowHeight?: number;
}

function pageMetrics(orientation: "portrait" | "landscape"): {
  x: number;
  y: number;
  width: number;
  height: number;
  sheetWidth: number;
  sheetHeight: number;
} {
  const sheetWidth = orientation === "landscape" ? 792 : 612;
  const sheetHeight = orientation === "landscape" ? 612 : 792;
  const margin = 36;
  const header = 36;
  const footer = 34;
  return {
    x: margin,
    y: margin + header,
    width: sheetWidth - margin * 2,
    height: sheetHeight - margin * 2 - header - footer,
    sheetWidth,
    sheetHeight,
  };
}

function buildLayout(spec: LayoutSpec): Record<string, unknown> {
  const metrics = pageMetrics(spec.orientation);
  const elements: Array<Record<string, unknown>> = [
    {
      kind: "header",
      id: "report-header",
      repeat: "all",
      zones: { left: spec.title, center: spec.bookName, right: "" },
    },
    {
      kind: "footer",
      id: "report-footer",
      repeat: "all",
      zones: { left: "", center: `Generated ${spec.generatedAt}`, right: "" },
    },
    {
      kind: "date",
      id: "report-date",
      repeat: "all",
      expr: "@generated_at",
      format: "yyyy-MM-dd",
    },
    {
      kind: "pageNumber",
      id: "report-page-number",
      repeat: "all",
      origin: "first",
      total: true,
    },
    {
      kind: "text",
      id: "report-title",
      x: metrics.x,
      y: metrics.y,
      w: metrics.width,
      h: 18,
      text: spec.title,
      bold: true,
      size: 14,
    },
    {
      kind: "text",
      id: "report-subtitle",
      x: metrics.x,
      y: metrics.y + 18,
      w: metrics.width,
      h: 12,
      text: spec.subtitle,
      size: 8,
    },
  ];
  let y = metrics.y + 32;
  spec.summaryLines.forEach((line, index) => {
    elements.push({
      kind: "text",
      id: `report-summary-${index + 1}`,
      x: metrics.x,
      y,
      w: metrics.width,
      h: 11,
      text: line,
      size: 8,
    });
    y += 11;
  });
  const tableY = y + 4;
  elements.push({
    kind: "table",
    id: "report-table",
    x: metrics.x,
    y: tableY,
    w: metrics.width,
    // sure-document's flow geometry helper requires all four box numbers to
    // read x/y/w; h is not used for pagination in flow mode.
    h: 100,
    columns: spec.columns.map((column) => ({
      label: column.label,
      field: column.key,
      align: column.align,
    })),
    rows: [],
    repeatHeader: true,
    rowHeight: spec.rowHeight ?? 12,
  });
  return {
    mode: "flow",
    sheet: {
      size: "letter",
      orientation: spec.orientation,
      margins: { top: 36, right: 36, bottom: 36, left: 36 },
      header: { height: 36 },
      footer: { height: 34 },
    },
    guards: [...spec.guards],
    bands: [{ id: "report-body", elements }],
  };
}

function partGuards(reportType: keyof typeof REPORT_PARTS): string[] {
  return [...REPORT_PARTS[reportType].GUARDS];
}

function headerParams(generatedAt: string): Record<string, unknown> {
  return { generated_at: generatedAt };
}

function money(value: { num: string; denom: string }): Rat {
  return ratFromWire(value);
}

function exactEqual(rule: string, message: string, left: Rat, right: Rat): void {
  if (compare(left, right) !== 0) {
    throw reportGuardError(rule, `${message}: ${left.num}/${left.denom} != ${right.num}/${right.denom}`);
  }
}

function sumRats(values: readonly Rat[]): Rat {
  return values.reduce((total, value) => add(total, value), ZERO);
}

function assertTrialBalanceIdentities(payload: TrialBalancePayload): void {
  let debit = ZERO;
  let credit = ZERO;
  let balance = ZERO;
  let priorDebit = ZERO;
  let priorCredit = ZERO;
  let priorBalance = ZERO;
  for (const account of payload.accounts) {
    const rowDebit = money(account.debit);
    const rowCredit = money(account.credit);
    const rowBalance = money(account.balance);
    exactEqual("row.balance == row.debit - row.credit", "trial balance row balance mismatch", rowBalance, sub(rowDebit, rowCredit));
    if (account.priorDebit !== undefined || account.priorBalance !== undefined) {
      const priorD = money(account.priorDebit ?? { num: "0", denom: "1" });
      const priorC = money(account.priorCredit ?? { num: "0", denom: "1" });
      const priorB = money(account.priorBalance ?? { num: "0", denom: "1" });
      exactEqual("row.prior_balance == row.prior_debit - row.prior_credit", "trial balance prior row balance mismatch", priorB, sub(priorD, priorC));
      priorDebit = add(priorDebit, priorD);
      priorCredit = add(priorCredit, priorC);
      priorBalance = add(priorBalance, priorB);
    }
    debit = add(debit, rowDebit);
    credit = add(credit, rowCredit);
    balance = add(balance, rowBalance);
  }
  exactEqual("totals.total_debit == sum(rows.debit)", "trial balance debit total mismatch", money(payload.totals.debit), debit);
  exactEqual("totals.total_credit == sum(rows.credit)", "trial balance credit total mismatch", money(payload.totals.credit), credit);
  exactEqual("totals.balance == sum(rows.balance)", "trial balance balance total mismatch", money(payload.totals.balance), balance);
  exactEqual("totals.total_debit == totals.total_credit", "trial balance is not balanced", money(payload.totals.debit), money(payload.totals.credit));
  exactEqual("totals.balance == 0", "trial balance net balance is not zero", money(payload.totals.balance), ZERO);
  exactEqual("totals.prior_total_debit == sum(rows.priorDebit)", "prior debit total mismatch", money(payload.totals.priorDebit), priorDebit);
  exactEqual("totals.prior_total_credit == sum(rows.priorCredit)", "prior credit total mismatch", money(payload.totals.priorCredit), priorCredit);
  exactEqual("totals.prior_balance == sum(rows.priorBalance)", "prior balance total mismatch", money(payload.totals.priorBalance), priorBalance);
  if (payload.comparative) {
    exactEqual("totals.prior_total_debit == totals.prior_total_credit", "prior trial balance is not balanced", money(payload.totals.priorDebit), money(payload.totals.priorCredit));
    exactEqual("totals.prior_balance == 0", "prior trial balance net balance is not zero", money(payload.totals.priorBalance), ZERO);
  }
}

function assertGlDetailIdentities(payload: GlDetailPayload): void {
  let opening = ZERO;
  let closing = ZERO;
  let debit = ZERO;
  let credit = ZERO;
  for (const account of payload.accounts) {
    const accountOpening = money(account.openingBalance);
    const accountClosing = money(account.closingBalance);
    const accountDebit = money(account.debitTotal);
    const accountCredit = money(account.creditTotal);
    let entryDebit = ZERO;
    let entryCredit = ZERO;
    let running = accountOpening;
    for (const entry of account.entries) {
      const entryD = money(entry.debit);
      const entryC = money(entry.credit);
      const entryAmount = money(entry.amount);
      exactEqual("row.amount == row.debit - row.credit", "gl entry amount mismatch", entryAmount, sub(entryD, entryC));
      running = add(running, entryAmount);
      exactEqual("row.running_balance", "gl entry running balance mismatch", money(entry.runningBalance), running);
      entryDebit = add(entryDebit, entryD);
      entryCredit = add(entryCredit, entryC);
    }
    exactEqual("account.debit_total == sum(entries.debit)", "gl debit total mismatch", accountDebit, entryDebit);
    exactEqual("account.credit_total == sum(entries.credit)", "gl credit total mismatch", accountCredit, entryCredit);
    exactEqual("opening + debit - credit == closing", "gl account closing mismatch", accountClosing, add(sub(accountOpening, accountCredit), accountDebit));
    opening = add(opening, accountOpening);
    closing = add(closing, accountClosing);
    debit = add(debit, accountDebit);
    credit = add(credit, accountCredit);
  }
  exactEqual("totals.opening_balance == sum(accounts.opening)", "gl opening total mismatch", money(payload.totals.openingBalance), opening);
  exactEqual("totals.closing_balance == sum(accounts.closing)", "gl closing total mismatch", money(payload.totals.closingBalance), closing);
  exactEqual("totals.debit_total == sum(accounts.debit)", "gl debit total mismatch", money(payload.totals.debitTotal), debit);
  exactEqual("totals.credit_total == sum(accounts.credit)", "gl credit total mismatch", money(payload.totals.creditTotal), credit);
  exactEqual("totals.opening + debit - credit == totals.closing", "gl total reconciliation failed", money(payload.totals.closingBalance), add(sub(money(payload.totals.openingBalance), money(payload.totals.creditTotal)), money(payload.totals.debitTotal)));
}

function assertIncomeStatementIdentities(payload: IncomeStatementPayload): void {
  let periodIncome = ZERO;
  let periodExpense = ZERO;
  let ytdIncome = ZERO;
  let ytdExpense = ZERO;
  let priorIncome = ZERO;
  let priorExpense = ZERO;
  for (const account of payload.accounts) {
    const period = money(account.periodAmount);
    const ytd = money(account.ytdAmount);
    const prior = money(account.priorPeriodAmount);
    if (account.accountType === "INCOME") {
      periodIncome = add(periodIncome, period);
      ytdIncome = add(ytdIncome, ytd);
      priorIncome = add(priorIncome, prior);
    } else {
      periodExpense = add(periodExpense, period);
      ytdExpense = add(ytdExpense, ytd);
      priorExpense = add(priorExpense, prior);
    }
  }
  exactEqual("totals.period_income == sum(rows.income)", "income statement period income mismatch", money(payload.totals.periodIncome), periodIncome);
  exactEqual("totals.period_expense == sum(rows.expense)", "income statement period expense mismatch", money(payload.totals.periodExpense), periodExpense);
  exactEqual("totals.period_net_income == period_income - period_expense", "income statement period net income mismatch", money(payload.totals.periodNetIncome), sub(money(payload.totals.periodIncome), money(payload.totals.periodExpense)));
  exactEqual("totals.ytd_income == sum(rows.income)", "income statement ytd income mismatch", money(payload.totals.ytdIncome), ytdIncome);
  exactEqual("totals.ytd_expense == sum(rows.expense)", "income statement ytd expense mismatch", money(payload.totals.ytdExpense), ytdExpense);
  exactEqual("totals.ytd_net_income == ytd_income - ytd_expense", "income statement ytd net income mismatch", money(payload.totals.ytdNetIncome), sub(money(payload.totals.ytdIncome), money(payload.totals.ytdExpense)));
  exactEqual("totals.prior_income == sum(rows.prior)", "income statement prior income mismatch", money(payload.totals.priorIncome), priorIncome);
  exactEqual("totals.prior_expense == sum(rows.prior)", "income statement prior expense mismatch", money(payload.totals.priorExpense), priorExpense);
  exactEqual("totals.prior_net_income == prior_income - prior_expense", "income statement prior net income mismatch", money(payload.totals.priorNetIncome), sub(money(payload.totals.priorIncome), money(payload.totals.priorExpense)));
}

function assertBalanceSheetIdentities(payload: BalanceSheetPayload): void {
  const sumSection = (lines: readonly BalanceSheetLine[], prior: boolean): Rat =>
    sumRats(lines.map((line) => money(prior ? line.priorAmount : line.amount)));
  const totalAssets = sumSection(payload.sections.assets, false);
  const totalLiabilities = sumSection(payload.sections.liabilities, false);
  const totalEquity = sumSection(payload.sections.equity, false);
  exactEqual("totals.total_assets == sum(rows.assetsGuard)", "balance sheet assets mismatch", money(payload.totals.totalAssets), totalAssets);
  exactEqual("totals.total_liabilities == sum(rows.liabilitiesGuard)", "balance sheet liabilities mismatch", money(payload.totals.totalLiabilities), totalLiabilities);
  exactEqual("totals.total_equity == sum(rows.equityGuard)", "balance sheet equity mismatch", money(payload.totals.totalEquity), totalEquity);
  exactEqual("totals.total_assets == totals.total_liabilities + totals.total_equity", "balance sheet equation failed", money(payload.totals.totalAssets), add(money(payload.totals.totalLiabilities), money(payload.totals.totalEquity)));
  exactEqual("totals.total_assets == totals.total_liabilities_and_equity", "balance sheet liabilities+equity total mismatch", money(payload.totals.totalAssets), money(payload.totals.totalLiabilitiesAndEquity));
  exactEqual("totals.total_liabilities_and_equity == liabilities + equity", "balance sheet total liabilities+equity mismatch", money(payload.totals.totalLiabilitiesAndEquity), add(money(payload.totals.totalLiabilities), money(payload.totals.totalEquity)));
  const priorAssets = sumSection(payload.sections.assets, true);
  const priorLiabilities = sumSection(payload.sections.liabilities, true);
  const priorEquity = sumSection(payload.sections.equity, true);
  exactEqual("totals.prior_total_assets == sum(rows.priorAssetsGuard)", "prior balance sheet assets mismatch", money(payload.totals.priorTotalAssets), priorAssets);
  exactEqual("totals.prior_total_liabilities == sum(rows.priorLiabilitiesGuard)", "prior balance sheet liabilities mismatch", money(payload.totals.priorTotalLiabilities), priorLiabilities);
  exactEqual("totals.prior_total_equity == sum(rows.priorEquityGuard)", "prior balance sheet equity mismatch", money(payload.totals.priorTotalEquity), priorEquity);
  exactEqual("totals.prior_total_assets == prior_total_liabilities + prior_total_equity", "prior balance sheet equation failed", money(payload.totals.priorTotalAssets), add(money(payload.totals.priorTotalLiabilities), money(payload.totals.priorTotalEquity)));
  exactEqual("totals.prior_total_assets == totals.prior_total_liabilities_and_equity", "prior balance sheet liabilities+equity mismatch", money(payload.totals.priorTotalAssets), money(payload.totals.priorTotalLiabilitiesAndEquity));
}

function assertCashFlowIdentities(payload: CashFlowPayload): void {
  const t = payload.totals;
  const netIncome = money(t.netIncome);
  const adjustments = money(t.operatingAdjustments);
  const operating = money(t.operatingCash);
  const investing = money(t.investingCash);
  const financing = money(t.financingCash);
  const netChange = money(t.netChange);
  const beginning = money(t.beginningCash);
  const ending = money(t.endingCash);
  exactEqual("totals.operating_cash == totals.net_income + totals.operating_adjustments", "cash flow operating equation failed", operating, add(netIncome, adjustments));
  exactEqual("totals.net_change == operating + investing + financing", "cash flow net change equation failed", netChange, add(add(operating, investing), financing));
  exactEqual("totals.beginning_cash + totals.net_change == totals.ending_cash", "cash flow cash reconciliation failed", ending, add(beginning, netChange));
  const priorNetIncome = money(t.priorNetIncome);
  const priorOperating = money(t.priorOperatingCash);
  const priorInvesting = money(t.priorInvestingCash);
  const priorFinancing = money(t.priorFinancingCash);
  const priorNetChange = money(t.priorNetChange);
  const priorBeginning = money(t.priorBeginningCash);
  const priorEnding = money(t.priorEndingCash);
  exactEqual("totals.prior_net_change == prior_operating + prior_investing + prior_financing", "prior cash flow net change equation failed", priorNetChange, add(add(priorOperating, priorInvesting), priorFinancing));
  exactEqual("totals.prior_beginning_cash + totals.prior_net_change == totals.prior_ending_cash", "prior cash flow cash reconciliation failed", priorEnding, add(priorBeginning, priorNetChange));
  const priorOpAdjustments = payload.lines
    .filter((line) => line.section === "operating" && !line.subtotal && line.id !== "net-income")
    .reduce((total, line) => add(total, money(line.priorAmount)), ZERO);
  exactEqual("totals.prior_operating_cash == totals.prior_net_income + prior_adjustments", "prior cash flow operating equation failed", priorOperating, add(priorNetIncome, priorOpAdjustments));
  const rowSum = payload.lines
    .filter((line) => !line.subtotal)
    .reduce((total, line) => add(total, money(line.amount)), ZERO);
  exactEqual("sum(rows.changeGuard) == totals.net_change", "cash flow row sum mismatch", rowSum, netChange);
  const priorRowSum = payload.lines
    .filter((line) => !line.subtotal)
    .reduce((total, line) => add(total, money(line.priorAmount)), ZERO);
  exactEqual("sum(rows.priorChangeGuard) == totals.prior_net_change", "prior cash flow row sum mismatch", priorRowSum, priorNetChange);
}

function assertJournalRegisterIdentities(payload: JournalRegisterPayload): void {
  let debit = ZERO;
  let credit = ZERO;
  for (const entry of payload.entries) {
    const rowDebit = money(entry.debitTotal);
    const rowCredit = money(entry.creditTotal);
    exactEqual("row.debitGuard == row.creditGuard", "journal entry is not balanced", rowDebit, rowCredit);
    debit = add(debit, rowDebit);
    credit = add(credit, rowCredit);
  }
  exactEqual("totals.total_debit == sum(entries.debit)", "journal register debit total mismatch", money(payload.totals.debitTotal), debit);
  exactEqual("totals.total_credit == sum(entries.credit)", "journal register credit total mismatch", money(payload.totals.creditTotal), credit);
  exactEqual("totals.total_debit == totals.total_credit", "journal register totals differ", money(payload.totals.debitTotal), money(payload.totals.creditTotal));
  if (payload.totals.count !== payload.entries.length) {
    throw reportGuardError("totals.count == count(rows.journal)", "journal register row count mismatch");
  }
}

function assertWormCertificateIdentities(payload: WormCertificatePayload): void {
  if (payload.chain.errors.length > 0) {
    throw reportGuardError("totals.errors == 0", `WORM certificate has verification errors: ${payload.chain.errors.map((error) => error.code).join(", ")}`);
  }
  if (payload.chain.entryCount !== payload.chain.verifiedEntries) {
    throw reportGuardError("totals.entry_count == totals.verified_entries", "WORM certificate verified entry count mismatch");
  }
  if (payload.entries.length !== payload.chain.entryCount) {
    throw reportGuardError("count(rows.entry_hash) == totals.entry_count", "WORM certificate entry count mismatch");
  }
}

function assertAgingIdentities(payload: AgingReportPayload): void {
  let current = ZERO;
  let days1to30 = ZERO;
  let days31to60 = ZERO;
  let days61to90 = ZERO;
  let days90plus = ZERO;
  let total = ZERO;
  for (const row of payload.rows) {
    const outstanding = money(row.outstanding);
    if (outstanding.num <= 0n) {
      throw reportGuardError("row.outstanding > 0", `aging row ${row.number} has non-positive outstanding balance`);
    }
    const expectedBucket =
      row.ageDays <= 0
        ? "current"
        : row.ageDays <= 30
          ? "1_30"
          : row.ageDays <= 60
            ? "31_60"
            : row.ageDays <= 90
              ? "61_90"
              : "90_plus";
    if (row.bucket !== expectedBucket) {
      throw reportGuardError(`row.bucket == ${expectedBucket}`, `aging row ${row.number} bucket does not match ageDays`);
    }
    total = add(total, outstanding);
    if (row.bucket === "current") current = add(current, outstanding);
    else if (row.bucket === "1_30") days1to30 = add(days1to30, outstanding);
    else if (row.bucket === "31_60") days31to60 = add(days31to60, outstanding);
    else if (row.bucket === "61_90") days61to90 = add(days61to90, outstanding);
    else days90plus = add(days90plus, outstanding);
  }
  exactEqual("totals.current == sum(rows.current)", "aging current bucket mismatch", money(payload.totals.current), current);
  exactEqual("totals.days1to30 == sum(rows.days1to30)", "aging 1-30 bucket mismatch", money(payload.totals.days1to30), days1to30);
  exactEqual("totals.days31to60 == sum(rows.days31to60)", "aging 31-60 bucket mismatch", money(payload.totals.days31to60), days31to60);
  exactEqual("totals.days61to90 == sum(rows.days61to90)", "aging 61-90 bucket mismatch", money(payload.totals.days61to90), days61to90);
  exactEqual("totals.days90plus == sum(rows.days90plus)", "aging 90+ bucket mismatch", money(payload.totals.days90plus), days90plus);
  exactEqual("totals.outstanding == sum(rows.outstanding)", "aging total outstanding mismatch", money(payload.totals.outstanding), total);
  exactEqual(
    "totals.outstanding == current + 1_30 + 31_60 + 61_90 + 90_plus",
    "aging buckets do not sum to total outstanding",
    money(payload.totals.outstanding),
    add(add(add(add(current, days1to30), days31to60), days61to90), days90plus),
  );
}

function assertVendorTaxIdentities(payload: VendorTaxPayload): void {
  let billed = ZERO;
  let paid = ZERO;
  for (const row of payload.rows) {
    billed = add(billed, money(row.totalBilled));
    paid = add(paid, money(row.totalPaid));
    if (!Number.isInteger(row.billCount) || row.billCount < 0 || !Number.isInteger(row.paymentCount) || row.paymentCount < 0) {
      throw reportGuardError("row.counts >= 0", `vendor-tax row ${row.name} has invalid counts`);
    }
  }
  exactEqual("totals.total_billed == sum(rows.totalBilled)", "vendor tax billed total mismatch", money(payload.totals.totalBilled), billed);
  exactEqual("totals.total_paid == sum(rows.totalPaid)", "vendor tax paid total mismatch", money(payload.totals.totalPaid), paid);
}

function assertBudgetVarianceIdentities(payload: BudgetVariancePayload): void {
  let budget = ZERO;
  let actual = ZERO;
  let variance = ZERO;
  for (const row of payload.rows) {
    const rowBudget = money(row.budget);
    const rowActual = money(row.actual);
    const rowVariance = money(row.variance);
    exactEqual("row.variance == row.budget - row.actual", `budget-variance row ${row.accountId}/${row.period} variance mismatch`, rowVariance, sub(rowBudget, rowActual));
    budget = add(budget, rowBudget);
    actual = add(actual, rowActual);
    variance = add(variance, rowVariance);
  }
  exactEqual("totals.budget == sum(rows.budget)", "budget-variance budget total mismatch", money(payload.totals.budget), budget);
  exactEqual("totals.actual == sum(rows.actual)", "budget-variance actual total mismatch", money(payload.totals.actual), actual);
  exactEqual("totals.variance == sum(rows.variance)", "budget-variance variance total mismatch", money(payload.totals.variance), variance);
  exactEqual("totals.variance == totals.budget - totals.actual", "budget-variance identity failed", money(payload.totals.variance), sub(money(payload.totals.budget), money(payload.totals.actual)));
}

export function assertReportIdentities(payload: ReportPayload): void {
  switch (payload.reportType) {
    case "trial-balance":
      assertTrialBalanceIdentities(payload);
      return;
    case "gl-detail":
      assertGlDetailIdentities(payload);
      return;
    case "income-statement":
      assertIncomeStatementIdentities(payload);
      return;
    case "balance-sheet":
      assertBalanceSheetIdentities(payload);
      return;
    case "cash-flow":
      assertCashFlowIdentities(payload);
      return;
    case "journal-register":
      assertJournalRegisterIdentities(payload);
      return;
    case "worm-certificate":
      assertWormCertificateIdentities(payload);
      return;
    case "ar-aging":
    case "ap-aging":
      assertAgingIdentities(payload);
      return;
    case "vendor-tax":
      assertVendorTaxIdentities(payload);
      return;
    case "budget-variance":
      assertBudgetVarianceIdentities(payload);
      return;
  }
}

export function trialBalanceView(payload: TrialBalancePayload): ReportView {
  const decimals = payload.currency.decimals;
  const scaler = createGuardScaler([
    ...payload.accounts.flatMap((account) => [
      money(account.debit),
      money(account.credit),
      money(account.balance),
      money(account.priorDebit ?? account.debit),
      money(account.priorCredit ?? account.credit),
      money(account.priorBalance ?? { num: "0", denom: "1" }),
    ]),
    money(payload.totals.debit),
    money(payload.totals.credit),
    money(payload.totals.balance),
    money(payload.totals.priorDebit),
    money(payload.totals.priorCredit),
    money(payload.totals.priorBalance),
  ]);
  const columns: ReportColumn[] = [
    { key: "code", label: "Code", align: "left" },
    { key: "account", label: "Account", align: "left" },
    { key: "type", label: "Type", align: "left" },
    { key: "debit", label: "Debit", align: "right" },
    { key: "credit", label: "Credit", align: "right" },
    { key: "balance", label: "Balance", align: "right" },
  ];
  if (payload.comparative) {
    columns.push(
      { key: "priorDebit", label: "Prior Debit", align: "right" },
      { key: "priorCredit", label: "Prior Credit", align: "right" },
      { key: "priorBalance", label: "Prior Balance", align: "right" },
    );
  }
  const displayRows: Array<Record<string, string>> = [];
  const csvRows: Array<Record<string, string>> = [];
  const jsonRows: Array<Record<string, unknown>> = [];
  const renderRows: Array<Record<string, unknown>> = [];
  for (const account of payload.accounts) {
    const debit = money(account.debit);
    const credit = money(account.credit);
    const balance = money(account.balance);
    const priorDebit = money(account.priorDebit ?? { num: "0", denom: "1" });
    const priorCredit = money(account.priorCredit ?? { num: "0", denom: "1" });
    const priorBalance = money(account.priorBalance ?? { num: "0", denom: "1" });
    const display: Record<string, string> = {
      code: account.code ?? "",
      account: account.name,
      type: account.accountType,
      debit: moneyDisplay(debit, decimals),
      credit: moneyDisplay(credit, decimals),
      balance: moneyDisplay(balance, decimals),
    };
    const csvRow: Record<string, string> = {
      code: account.code ?? "",
      account: account.name,
      type: account.accountType,
      debit: moneyCsv(debit, decimals),
      credit: moneyCsv(credit, decimals),
      balance: moneyCsv(balance, decimals),
    };
    if (payload.comparative) {
      display.priorDebit = moneyDisplay(priorDebit, decimals);
      display.priorCredit = moneyDisplay(priorCredit, decimals);
      display.priorBalance = moneyDisplay(priorBalance, decimals);
      csvRow.priorDebit = moneyCsv(priorDebit, decimals);
      csvRow.priorCredit = moneyCsv(priorCredit, decimals);
      csvRow.priorBalance = moneyCsv(priorBalance, decimals);
    }
    displayRows.push(display);
    csvRows.push(csvRow);
    const exact: Record<string, unknown> = {
      balance: account.balance,
      debit: account.debit,
      credit: account.credit,
    };
    if (payload.comparative) {
      exact.priorBalance = account.priorBalance ?? { num: "0", denom: "1" };
      exact.priorDebit = account.priorDebit ?? { num: "0", denom: "1" };
      exact.priorCredit = account.priorCredit ?? { num: "0", denom: "1" };
    }
    jsonRows.push({
      accountId: account.accountId,
      ...display,
      exact,
    });
    renderRows.push({
      ...display,
      account: account.name,
      debitGuard: scaler.scaleOf(debit),
      creditGuard: scaler.scaleOf(credit),
      priorDebitGuard: scaler.scaleOf(priorDebit),
      priorCreditGuard: scaler.scaleOf(priorCredit),
    });
  }
  const totalsDisplay: Record<string, string> = {
    balance: moneyDisplay(money(payload.totals.balance), decimals),
    debit: moneyDisplay(money(payload.totals.debit), decimals),
    credit: moneyDisplay(money(payload.totals.credit), decimals),
    priorBalance: moneyDisplay(money(payload.totals.priorBalance), decimals),
    priorDebit: moneyDisplay(money(payload.totals.priorDebit), decimals),
    priorCredit: moneyDisplay(money(payload.totals.priorCredit), decimals),
  };
  const exactTotals: Record<string, unknown> = {
    balance: payload.totals.balance,
    debit: payload.totals.debit,
    credit: payload.totals.credit,
    priorBalance: payload.totals.priorBalance,
    priorDebit: payload.totals.priorDebit,
    priorCredit: payload.totals.priorCredit,
  };
  const guards = partGuards("trial-balance");
  const summaryLines = [
    `Basis: ${payload.basis} · As of: ${payload.asOf ?? "latest"} · Statuses: ${payload.statuses.join(", ")} · Currency: ${payload.currency.mnemonic}`,
    `Debits ${totalsDisplay.debit} · Credits ${totalsDisplay.credit} · Balance ${totalsDisplay.balance}`,
  ];
  if (payload.comparative) {
    summaryLines.push(
      `Prior as of ${payload.comparativeAsOf ?? "n/a"}: Debits ${totalsDisplay.priorDebit} · Credits ${totalsDisplay.priorCredit} · Balance ${totalsDisplay.priorBalance}`,
    );
  }
  const layout = buildLayout({
    title: payload.title,
    generatedAt: payload.generatedAt,
    bookName: payload.scope.bookName,
    orientation: payload.comparative ? "landscape" : "portrait",
    subtitle: `Trial Balance · ${payload.currency.mnemonic} · ${payload.basis}`,
    summaryLines,
    columns,
    guards,
    renderRows,
    params: {
      ...headerParams(payload.generatedAt),
      totals: {
        total_debit: scaler.scaleOf(money(payload.totals.debit)),
        total_credit: scaler.scaleOf(money(payload.totals.credit)),
        balance: scaler.scaleOf(money(payload.totals.balance)),
        prior_total_debit: scaler.scaleOf(money(payload.totals.priorDebit)),
        prior_total_credit: scaler.scaleOf(money(payload.totals.priorCredit)),
        prior_balance: scaler.scaleOf(money(payload.totals.priorBalance)),
      },
    },
  });
  return {
    reportType: payload.reportType,
    title: payload.title,
    generatedAt: payload.generatedAt,
    scope: payload.scope,
    currency: payload.currency,
    parameters: {
      basis: payload.basis,
      asOf: payload.asOf,
      comparative: payload.comparative,
      comparativeAsOf: payload.comparativeAsOf,
      statuses: payload.statuses,
    },
    columns,
    displayRows,
    csvRows,
    jsonRows,
    totalsDisplay,
    exactTotals,
    guards,
    layout,
    renderData: {
      params: {
        ...headerParams(payload.generatedAt),
        totals: {
          total_debit: scaler.scaleOf(money(payload.totals.debit)),
          total_credit: scaler.scaleOf(money(payload.totals.credit)),
          balance: scaler.scaleOf(money(payload.totals.balance)),
          prior_total_debit: scaler.scaleOf(money(payload.totals.priorDebit)),
          prior_total_credit: scaler.scaleOf(money(payload.totals.priorCredit)),
          prior_balance: scaler.scaleOf(money(payload.totals.priorBalance)),
        },
      },
      rows: renderRows,
    },
  };
}

export function balanceSheetView(payload: BalanceSheetPayload): ReportView {
  const decimals = payload.currency.decimals;
  const allLines = [
    ...payload.sections.assets,
    ...payload.sections.liabilities,
    ...payload.sections.equity,
  ];
  const scaler = createGuardScaler([
    ...allLines.flatMap((line) => [money(line.amount), money(line.priorAmount)]),
    money(payload.totals.totalAssets),
    money(payload.totals.totalLiabilities),
    money(payload.totals.totalEquity),
    money(payload.totals.totalLiabilitiesAndEquity),
    money(payload.totals.priorTotalAssets),
    money(payload.totals.priorTotalLiabilities),
    money(payload.totals.priorTotalEquity),
    money(payload.totals.priorTotalLiabilitiesAndEquity),
  ]);
  const columns: ReportColumn[] = [
    { key: "section", label: "Section", align: "left" },
    { key: "account", label: "Account", align: "left" },
    { key: "assets", label: "Assets", align: "right" },
    { key: "liabilities", label: "Liabilities", align: "right" },
    { key: "equity", label: "Equity", align: "right" },
  ];
  if (payload.comparative) {
    columns.push(
      { key: "priorAssets", label: "Prior Assets", align: "right" },
      { key: "priorLiabilities", label: "Prior Liabilities", align: "right" },
      { key: "priorEquity", label: "Prior Equity", align: "right" },
    );
  }
  const displayRows: Array<Record<string, string>> = [];
  const csvRows: Array<Record<string, string>> = [];
  const jsonRows: Array<Record<string, unknown>> = [];
  const renderRows: Array<Record<string, unknown>> = [];
  const sections: Array<["Assets" | "Liabilities" | "Equity", typeof payload.sections.assets]> = [
    ["Assets", payload.sections.assets],
    ["Liabilities", payload.sections.liabilities],
    ["Equity", payload.sections.equity],
  ];
  for (const [sectionName, lines] of sections) {
    for (const line of lines) {
      const amount = money(line.amount);
      const priorAmount = money(line.priorAmount);
      const display: Record<string, string> = {
        section: sectionName,
        account: `${line.code ? `${line.code} ` : ""}${line.name}`,
        assets: sectionName === "Assets" ? moneyDisplay(amount, decimals) : "",
        liabilities: sectionName === "Liabilities" ? moneyDisplay(amount, decimals) : "",
        equity: sectionName === "Equity" ? moneyDisplay(amount, decimals) : "",
      };
      const csvRow: Record<string, string> = {
        section: sectionName,
        account: `${line.code ? `${line.code} ` : ""}${line.name}`,
        assets: sectionName === "Assets" ? moneyCsv(amount, decimals) : "",
        liabilities: sectionName === "Liabilities" ? moneyCsv(amount, decimals) : "",
        equity: sectionName === "Equity" ? moneyCsv(amount, decimals) : "",
      };
      if (payload.comparative) {
        display.priorAssets = sectionName === "Assets" ? moneyDisplay(priorAmount, decimals) : "";
        display.priorLiabilities = sectionName === "Liabilities" ? moneyDisplay(priorAmount, decimals) : "";
        display.priorEquity = sectionName === "Equity" ? moneyDisplay(priorAmount, decimals) : "";
        csvRow.priorAssets = sectionName === "Assets" ? moneyCsv(priorAmount, decimals) : "";
        csvRow.priorLiabilities = sectionName === "Liabilities" ? moneyCsv(priorAmount, decimals) : "";
        csvRow.priorEquity = sectionName === "Equity" ? moneyCsv(priorAmount, decimals) : "";
      }
      displayRows.push(display);
      csvRows.push(csvRow);
      const exact: Record<string, unknown> = { amount: line.amount };
      if (payload.comparative) exact.priorAmount = line.priorAmount;
      jsonRows.push({
        accountId: line.accountId,
        code: line.code,
        name: line.name,
        ...(line.synthetic ? { synthetic: true } : {}),
        ...display,
        exact,
      });
      renderRows.push({
        ...display,
        assetsGuard: sectionName === "Assets" ? scaler.scaleOf(amount) : 0,
        liabilitiesGuard: sectionName === "Liabilities" ? scaler.scaleOf(amount) : 0,
        equityGuard: sectionName === "Equity" ? scaler.scaleOf(amount) : 0,
        priorAssetsGuard: sectionName === "Assets" ? scaler.scaleOf(priorAmount) : 0,
        priorLiabilitiesGuard: sectionName === "Liabilities" ? scaler.scaleOf(priorAmount) : 0,
        priorEquityGuard: sectionName === "Equity" ? scaler.scaleOf(priorAmount) : 0,
      });
    }
  }
  const totalsDisplay: Record<string, string> = {
    totalAssets: moneyDisplay(money(payload.totals.totalAssets), decimals),
    totalLiabilities: moneyDisplay(money(payload.totals.totalLiabilities), decimals),
    totalEquity: moneyDisplay(money(payload.totals.totalEquity), decimals),
    totalLiabilitiesAndEquity: moneyDisplay(money(payload.totals.totalLiabilitiesAndEquity), decimals),
    priorTotalAssets: moneyDisplay(money(payload.totals.priorTotalAssets), decimals),
    priorTotalLiabilities: moneyDisplay(money(payload.totals.priorTotalLiabilities), decimals),
    priorTotalEquity: moneyDisplay(money(payload.totals.priorTotalEquity), decimals),
    priorTotalLiabilitiesAndEquity: moneyDisplay(money(payload.totals.priorTotalLiabilitiesAndEquity), decimals),
  };
  const exactTotals: Record<string, unknown> = { ...payload.totals };
  const guards = partGuards("balance-sheet");
  const summaryLines = [
    `As of: ${payload.asOf} · Currency: ${payload.currency.mnemonic}${payload.comparative ? ` · Prior as of: ${payload.comparativeAsOf ?? "n/a"}` : ""}`,
    `Total assets ${totalsDisplay.totalAssets} = Total liabilities ${totalsDisplay.totalLiabilities} + Total equity ${totalsDisplay.totalEquity}`,
  ];
  if (payload.comparative) {
    summaryLines.push(
      `Prior: Total assets ${totalsDisplay.priorTotalAssets} = Liabilities ${totalsDisplay.priorTotalLiabilities} + Equity ${totalsDisplay.priorTotalEquity}`,
    );
  }
  const totalsParams = {
    total_assets: scaler.scaleOf(money(payload.totals.totalAssets)),
    total_liabilities: scaler.scaleOf(money(payload.totals.totalLiabilities)),
    total_equity: scaler.scaleOf(money(payload.totals.totalEquity)),
    total_liabilities_and_equity: scaler.scaleOf(money(payload.totals.totalLiabilitiesAndEquity)),
    prior_total_assets: scaler.scaleOf(money(payload.totals.priorTotalAssets)),
    prior_total_liabilities: scaler.scaleOf(money(payload.totals.priorTotalLiabilities)),
    prior_total_equity: scaler.scaleOf(money(payload.totals.priorTotalEquity)),
    prior_total_liabilities_and_equity: scaler.scaleOf(money(payload.totals.priorTotalLiabilitiesAndEquity)),
  };
  const layout = buildLayout({
    title: payload.title,
    generatedAt: payload.generatedAt,
    bookName: payload.scope.bookName,
    orientation: payload.comparative ? "landscape" : "portrait",
    subtitle: `Statement of Financial Position · ${payload.currency.mnemonic}`,
    summaryLines,
    columns,
    guards,
    renderRows,
    params: { ...headerParams(payload.generatedAt), totals: totalsParams },
  });
  return {
    reportType: payload.reportType,
    title: payload.title,
    generatedAt: payload.generatedAt,
    scope: payload.scope,
    currency: payload.currency,
    parameters: {
      asOf: payload.asOf,
      comparative: payload.comparative,
      comparativeAsOf: payload.comparativeAsOf,
    },
    columns,
    displayRows,
    csvRows,
    jsonRows,
    totalsDisplay,
    exactTotals,
    guards,
    layout,
    renderData: {
      params: { ...headerParams(payload.generatedAt), totals: totalsParams },
      rows: renderRows,
    },
  };
}

export function incomeStatementView(payload: IncomeStatementPayload): ReportView {
  const decimals = payload.currency.decimals;
  const scaler = createGuardScaler([
    ...payload.accounts.flatMap((account) => [
      money(account.periodAmount),
      money(account.ytdAmount),
      money(account.priorPeriodAmount),
    ]),
    ...Object.values(payload.totals).map((value) => money(value)),
  ]);
  const columns: ReportColumn[] = [
    { key: "section", label: "Section", align: "left" },
    { key: "account", label: "Account", align: "left" },
    { key: "period", label: "Period", align: "right" },
    { key: "ytd", label: "YTD", align: "right" },
  ];
  if (payload.comparative) {
    columns.push({ key: "priorPeriod", label: "Comparative", align: "right" });
  }
  const displayRows: Array<Record<string, string>> = [];
  const csvRows: Array<Record<string, string>> = [];
  const jsonRows: Array<Record<string, unknown>> = [];
  const renderRows: Array<Record<string, unknown>> = [];
  for (const account of payload.accounts) {
    const periodAmount = money(account.periodAmount);
    const ytdAmount = money(account.ytdAmount);
    const priorAmount = money(account.priorPeriodAmount);
    const display: Record<string, string> = {
      section: account.accountType === "INCOME" ? "Income" : "Expense",
      account: `${account.code ? `${account.code} ` : ""}${account.name}`,
      period: moneyDisplay(periodAmount, decimals),
      ytd: moneyDisplay(ytdAmount, decimals),
    };
    const csvRow: Record<string, string> = {
      section: account.accountType === "INCOME" ? "Income" : "Expense",
      account: `${account.code ? `${account.code} ` : ""}${account.name}`,
      period: moneyCsv(periodAmount, decimals),
      ytd: moneyCsv(ytdAmount, decimals),
    };
    if (payload.comparative) {
      display.priorPeriod = moneyDisplay(priorAmount, decimals);
      csvRow.priorPeriod = moneyCsv(priorAmount, decimals);
    }
    displayRows.push(display);
    csvRows.push(csvRow);
    const exact: Record<string, unknown> = {
      periodAmount: account.periodAmount,
      ytdAmount: account.ytdAmount,
    };
    if (payload.comparative) exact.priorPeriodAmount = account.priorPeriodAmount;
    jsonRows.push({ accountId: account.accountId, code: account.code, name: account.name, ...display, exact });
    renderRows.push({
      ...display,
      periodAmountGuard: scaler.scaleOf(periodAmount),
      ytdAmountGuard: scaler.scaleOf(ytdAmount),
      priorPeriodAmountGuard: scaler.scaleOf(priorAmount),
    });
  }
  const totalsDisplay: Record<string, string> = {};
  const exactTotals: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload.totals)) {
    totalsDisplay[key] = moneyDisplay(money(value), decimals);
    exactTotals[key] = value;
  }
  const guards = partGuards("income-statement");
  const summaryLines = [
    `Period ${payload.period.fromDate} → ${payload.period.toDate} · YTD ${payload.ytd.fromDate} → ${payload.ytd.toDate} · Currency: ${payload.currency.mnemonic}`,
    `Period net income ${totalsDisplay.periodNetIncome} (income ${totalsDisplay.periodIncome} − expense ${totalsDisplay.periodExpense})`,
    `YTD net income ${totalsDisplay.ytdNetIncome} (income ${totalsDisplay.ytdIncome} − expense ${totalsDisplay.ytdExpense})`,
  ];
  if (payload.comparative && payload.comparativePeriod) {
    summaryLines.push(
      `Comparative ${payload.comparativePeriod.fromDate} → ${payload.comparativePeriod.toDate}: net income ${totalsDisplay.priorNetIncome}`,
    );
  }
  const totalsParams = {
    period_income: scaler.scaleOf(money(payload.totals.periodIncome)),
    period_expense: scaler.scaleOf(money(payload.totals.periodExpense)),
    period_net_income: scaler.scaleOf(money(payload.totals.periodNetIncome)),
    ytd_income: scaler.scaleOf(money(payload.totals.ytdIncome)),
    ytd_expense: scaler.scaleOf(money(payload.totals.ytdExpense)),
    ytd_net_income: scaler.scaleOf(money(payload.totals.ytdNetIncome)),
    prior_income: scaler.scaleOf(money(payload.totals.priorIncome)),
    prior_expense: scaler.scaleOf(money(payload.totals.priorExpense)),
    prior_net_income: scaler.scaleOf(money(payload.totals.priorNetIncome)),
  };
  const layout = buildLayout({
    title: payload.title,
    generatedAt: payload.generatedAt,
    bookName: payload.scope.bookName,
    orientation: "portrait",
    subtitle: `Income Statement (Profit & Loss) · ${payload.currency.mnemonic}`,
    summaryLines,
    columns,
    guards,
    renderRows,
    params: { ...headerParams(payload.generatedAt), totals: totalsParams },
  });
  return {
    reportType: payload.reportType,
    title: payload.title,
    generatedAt: payload.generatedAt,
    scope: payload.scope,
    currency: payload.currency,
    parameters: {
      period: payload.period,
      ytd: payload.ytd,
      comparative: payload.comparative,
      comparativePeriod: payload.comparativePeriod,
    },
    columns,
    displayRows,
    csvRows,
    jsonRows,
    totalsDisplay,
    exactTotals,
    guards,
    layout,
    renderData: {
      params: { ...headerParams(payload.generatedAt), totals: totalsParams },
      rows: renderRows,
    },
  };
}

export function cashFlowView(payload: CashFlowPayload): ReportView {
  const decimals = payload.currency.decimals;
  const scaler = createGuardScaler([
    ...payload.lines.flatMap((line) => [money(line.amount), money(line.priorAmount)]),
    ...Object.values(payload.totals).map((value) => money(value)),
  ]);
  const columns: ReportColumn[] = [
    { key: "section", label: "Section", align: "left" },
    { key: "line", label: "Line", align: "left" },
    { key: "amount", label: "Amount", align: "right" },
  ];
  if (payload.comparative) {
    columns.push({ key: "priorAmount", label: "Comparative", align: "right" });
  }
  const sectionLabels: Record<string, string> = {
    operating: "Operating activities",
    investing: "Investing activities",
    financing: "Financing activities",
    summary: "Summary",
  };
  const displayRows: Array<Record<string, string>> = [];
  const csvRows: Array<Record<string, string>> = [];
  const jsonRows: Array<Record<string, unknown>> = [];
  const renderRows: Array<Record<string, unknown>> = [];
  for (const line of payload.lines) {
    const amount = money(line.amount);
    const priorAmount = money(line.priorAmount);
    const display: Record<string, string> = {
      section: sectionLabels[line.section] ?? line.section,
      line: line.label,
      amount: moneyDisplay(amount, decimals),
    };
    const csvRow: Record<string, string> = {
      section: sectionLabels[line.section] ?? line.section,
      line: line.label,
      amount: moneyCsv(amount, decimals),
    };
    if (payload.comparative) {
      display.priorAmount = moneyDisplay(priorAmount, decimals);
      csvRow.priorAmount = moneyCsv(priorAmount, decimals);
    }
    displayRows.push(display);
    csvRows.push(csvRow);
    const exact: Record<string, unknown> = { amount: line.amount };
    if (payload.comparative) exact.priorAmount = line.priorAmount;
    jsonRows.push({
      id: line.id,
      sectionKey: line.section,
      subtotal: Boolean(line.subtotal),
      ...display,
      exact,
    });
    renderRows.push({
      ...display,
      line: line.label,
      changeGuard: line.subtotal ? 0 : scaler.scaleOf(amount),
      priorChangeGuard: line.subtotal ? 0 : scaler.scaleOf(priorAmount),
    });
  }
  const totalsDisplay: Record<string, string> = {};
  const exactTotals: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload.totals)) {
    totalsDisplay[key] = moneyDisplay(money(value), decimals);
    exactTotals[key] = value;
  }
  const guards = partGuards("cash-flow");
  const summaryLines = [
    `Indirect method · Period ${payload.period.fromDate} → ${payload.period.toDate} · Currency: ${payload.currency.mnemonic}`,
    `Operating ${totalsDisplay.operatingCash} · Investing ${totalsDisplay.investingCash} · Financing ${totalsDisplay.financingCash} · Net change ${totalsDisplay.netChange}`,
    `Beginning cash ${totalsDisplay.beginningCash} + Net change ${totalsDisplay.netChange} = Ending cash ${totalsDisplay.endingCash}`,
  ];
  if (payload.comparative && payload.comparativePeriod) {
    summaryLines.push(
      `Comparative ${payload.comparativePeriod.fromDate} → ${payload.comparativePeriod.toDate}: net change ${totalsDisplay.priorNetChange} · ending cash ${totalsDisplay.priorEndingCash}`,
    );
  }
  const totalsParams = {
    net_income: scaler.scaleOf(money(payload.totals.netIncome)),
    operating_adjustments: scaler.scaleOf(money(payload.totals.operatingAdjustments)),
    operating_cash: scaler.scaleOf(money(payload.totals.operatingCash)),
    investing_cash: scaler.scaleOf(money(payload.totals.investingCash)),
    financing_cash: scaler.scaleOf(money(payload.totals.financingCash)),
    net_change: scaler.scaleOf(money(payload.totals.netChange)),
    beginning_cash: scaler.scaleOf(money(payload.totals.beginningCash)),
    ending_cash: scaler.scaleOf(money(payload.totals.endingCash)),
    prior_net_income: scaler.scaleOf(money(payload.totals.priorNetIncome)),
    prior_operating_cash: scaler.scaleOf(money(payload.totals.priorOperatingCash)),
    prior_investing_cash: scaler.scaleOf(money(payload.totals.priorInvestingCash)),
    prior_financing_cash: scaler.scaleOf(money(payload.totals.priorFinancingCash)),
    prior_net_change: scaler.scaleOf(money(payload.totals.priorNetChange)),
    prior_beginning_cash: scaler.scaleOf(money(payload.totals.priorBeginningCash)),
    prior_ending_cash: scaler.scaleOf(money(payload.totals.priorEndingCash)),
  };
  const layout = buildLayout({
    title: payload.title,
    generatedAt: payload.generatedAt,
    bookName: payload.scope.bookName,
    orientation: "portrait",
    subtitle: `Statement of Cash Flows (indirect method) · ${payload.currency.mnemonic}`,
    summaryLines,
    columns,
    guards,
    renderRows,
    params: { ...headerParams(payload.generatedAt), totals: totalsParams },
  });
  return {
    reportType: payload.reportType,
    title: payload.title,
    generatedAt: payload.generatedAt,
    scope: payload.scope,
    currency: payload.currency,
    parameters: {
      method: payload.method,
      period: payload.period,
      comparative: payload.comparative,
      comparativePeriod: payload.comparativePeriod,
    },
    columns,
    displayRows,
    csvRows,
    jsonRows,
    totalsDisplay,
    exactTotals,
    guards,
    layout,
    renderData: {
      params: { ...headerParams(payload.generatedAt), totals: totalsParams },
      rows: renderRows,
    },
  };
}

export function glDetailView(payload: GlDetailPayload): ReportView {
  const decimals = payload.currency.decimals;
  const entries = payload.accounts.flatMap((account) => account.entries);
  const scaler = createGuardScaler([
    ...entries.flatMap((entry) => [money(entry.debit), money(entry.credit)]),
    money(payload.totals.openingBalance),
    money(payload.totals.closingBalance),
    money(payload.totals.debitTotal),
    money(payload.totals.creditTotal),
  ]);
  const columns: ReportColumn[] = [
    { key: "date", label: "Date", align: "left" },
    { key: "account", label: "Account", align: "left" },
    { key: "journal", label: "Journal", align: "left" },
    { key: "description", label: "Description", align: "left" },
    { key: "memo", label: "Memo", align: "left" },
    { key: "debit", label: "Debit", align: "right" },
    { key: "credit", label: "Credit", align: "right" },
    { key: "balance", label: "Running Balance", align: "right" },
  ];
  const displayRows: Array<Record<string, string>> = [];
  const csvRows: Array<Record<string, string>> = [];
  const jsonRows: Array<Record<string, unknown>> = [];
  const renderRows: Array<Record<string, unknown>> = [];
  for (const account of payload.accounts) {
    const accountLabel = `${account.code ? `${account.code} ` : ""}${account.name}`;
    const opening = money(account.openingBalance);
    const openingDisplay: Record<string, string> = {
      date: payload.fromDate ?? "",
      account: accountLabel,
      journal: "OPENING",
      description: "Opening balance",
      memo: "",
      debit: "",
      credit: "",
      balance: moneyDisplay(opening, decimals),
    };
    displayRows.push(openingDisplay);
    csvRows.push({
      ...openingDisplay,
      balance: moneyCsv(opening, decimals),
    });
    jsonRows.push({
      accountId: account.accountId,
      entryKind: "opening",
      ...openingDisplay,
      exact: { debit: { num: "0", denom: "1" }, credit: { num: "0", denom: "1" }, balance: account.openingBalance },
    });
    renderRows.push({
      ...openingDisplay,
      debitGuard: 0,
      creditGuard: 0,
    });
    for (const entry of account.entries) {
      const debit = money(entry.debit);
      const credit = money(entry.credit);
      const amount = money(entry.amount);
      const running = money(entry.runningBalance);
      const display: Record<string, string> = {
        date: entry.postDate,
        account: accountLabel,
        journal: entry.num ?? entry.txId,
        description: entry.description ?? "",
        memo: entry.memo ?? "",
        debit: debit.num > 0n ? moneyDisplay(debit, decimals) : "",
        credit: credit.num > 0n ? moneyDisplay(credit, decimals) : "",
        balance: moneyDisplay(running, decimals),
      };
      displayRows.push(display);
      csvRows.push({
        ...display,
        debit: debit.num > 0n ? moneyCsv(debit, decimals) : "",
        credit: credit.num > 0n ? moneyCsv(credit, decimals) : "",
        balance: moneyCsv(running, decimals),
      });
      jsonRows.push({
        accountId: account.accountId,
        entryKind: "entry",
        splitId: entry.splitId,
        txId: entry.txId,
        reconcileState: entry.reconcileState,
        txStatus: entry.txStatus,
        ...display,
        exact: {
          debit: entry.debit,
          credit: entry.credit,
          amount: entry.amount,
          runningBalance: entry.runningBalance,
        },
      });
      renderRows.push({
        ...display,
        debitGuard: scaler.scaleOf(debit),
        creditGuard: scaler.scaleOf(credit),
      });
    }
  }
  const totalsDisplay: Record<string, string> = {
    openingBalance: moneyDisplay(money(payload.totals.openingBalance), decimals),
    closingBalance: moneyDisplay(money(payload.totals.closingBalance), decimals),
    debitTotal: moneyDisplay(money(payload.totals.debitTotal), decimals),
    creditTotal: moneyDisplay(money(payload.totals.creditTotal), decimals),
  };
  const exactTotals: Record<string, unknown> = { ...payload.totals };
  const guards = partGuards("gl-detail");
  const summaryLines = [
    `Period ${payload.fromDate ?? "beginning"} → ${payload.toDate ?? "latest"} · Statuses: ${payload.statuses.join(", ")} · Currency: ${payload.currency.mnemonic}`,
    `Opening ${totalsDisplay.openingBalance} + Debits ${totalsDisplay.debitTotal} − Credits ${totalsDisplay.creditTotal} = Closing ${totalsDisplay.closingBalance}`,
  ];
  const totalsParams = {
    opening_balance: scaler.scaleOf(money(payload.totals.openingBalance)),
    closing_balance: scaler.scaleOf(money(payload.totals.closingBalance)),
    debit_total: scaler.scaleOf(money(payload.totals.debitTotal)),
    credit_total: scaler.scaleOf(money(payload.totals.creditTotal)),
  };
  const layout = buildLayout({
    title: payload.title,
    generatedAt: payload.generatedAt,
    bookName: payload.scope.bookName,
    orientation: "landscape",
    subtitle: `General Ledger Detail · ${payload.currency.mnemonic}`,
    summaryLines,
    columns,
    guards,
    renderRows,
    params: { ...headerParams(payload.generatedAt), totals: totalsParams },
    rowHeight: 11,
  });
  return {
    reportType: payload.reportType,
    title: payload.title,
    generatedAt: payload.generatedAt,
    scope: payload.scope,
    currency: payload.currency,
    parameters: {
      fromDate: payload.fromDate,
      toDate: payload.toDate,
      statuses: payload.statuses,
    },
    columns,
    displayRows,
    csvRows,
    jsonRows,
    totalsDisplay,
    exactTotals,
    guards,
    layout,
    renderData: {
      params: { ...headerParams(payload.generatedAt), totals: totalsParams },
      rows: renderRows,
    },
  };
}

export function journalRegisterView(payload: JournalRegisterPayload): ReportView {
  const decimals = payload.currency?.decimals ?? 2;
  const scaler = createGuardScaler([
    ...payload.entries.flatMap((entry) => [money(entry.debitTotal), money(entry.creditTotal)]),
    money(payload.totals.debitTotal),
    money(payload.totals.creditTotal),
  ]);
  const columns: ReportColumn[] = [
    { key: "date", label: "Date", align: "left" },
    { key: "journal", label: "Journal / Ref", align: "left" },
    { key: "status", label: "Status", align: "left" },
    { key: "description", label: "Description", align: "left" },
    { key: "debit", label: "Debit", align: "right" },
    { key: "credit", label: "Credit", align: "right" },
    { key: "audit", label: "Lifecycle audit", align: "left" },
    { key: "evidence", label: "Evidence", align: "left" },
  ];
  const displayRows: Array<Record<string, string>> = [];
  const csvRows: Array<Record<string, string>> = [];
  const jsonRows: Array<Record<string, unknown>> = [];
  const renderRows: Array<Record<string, unknown>> = [];
  for (const entry of payload.entries) {
    const debit = money(entry.debitTotal);
    const credit = money(entry.creditTotal);
    const display: Record<string, string> = {
      date: entry.postDate,
      journal: entry.num ? `${entry.num} · ${entry.txId}` : entry.txId,
      status: entry.status,
      description: entry.description ?? "",
      debit: moneyDisplay(debit, decimals),
      credit: moneyDisplay(credit, decimals),
      audit: `created ${entry.createdBy ?? "-"} · approved ${entry.approvedBy ?? "-"} · posted ${entry.postedBy ?? "-"} @ ${entry.postedAt ?? "-"}`,
      evidence: [
        `attachments ${entry.attachments.length}`,
        ...(entry.reversesTxId ? [`reverses ${entry.reversesTxId}`] : []),
        ...(entry.worm ? [`worm #${entry.worm.seqNo} ${entry.worm.entryHash.slice(0, 12)} ${entry.worm.status}`] : []),
      ].join(" · "),
    };
    displayRows.push(display);
    csvRows.push({
      ...display,
      debit: moneyCsv(debit, decimals),
      credit: moneyCsv(credit, decimals),
    });
    jsonRows.push({
      txId: entry.txId,
      enterDate: entry.enterDate,
      currencyId: entry.currencyId,
      currencyMnemonic: entry.currencyMnemonic,
      postedAt: entry.postedAt,
      reversals: entry.reversesTxId,
      periodId: entry.periodId,
      attachments: entry.attachments,
      version: entry.version,
      worm: entry.worm,
      ...display,
      exact: { debitTotal: entry.debitTotal, creditTotal: entry.creditTotal },
    });
    renderRows.push({
      ...display,
      debitGuard: scaler.scaleOf(debit),
      creditGuard: scaler.scaleOf(credit),
    });
  }
  const totalsDisplay: Record<string, string> = {
    count: String(payload.totals.count),
    debitTotal: moneyDisplay(money(payload.totals.debitTotal), decimals),
    creditTotal: moneyDisplay(money(payload.totals.creditTotal), decimals),
  };
  const exactTotals: Record<string, unknown> = { ...payload.totals };
  const guards = [...partGuards("journal-register")];
  if (payload.entries.length > 0) guards.push("row.debitGuard == row.creditGuard");
  const summaryLines = [
    `Period ${payload.fromDate ?? "beginning"} → ${payload.toDate ?? "latest"}${payload.asOf ? ` · As of ${payload.asOf}` : ""} · Statuses: ${payload.statuses.join(", ")} · Currency: ${payload.currency?.mnemonic ?? "all"}`,
    `Entries ${payload.totals.count} · Debits ${totalsDisplay.debitTotal} · Credits ${totalsDisplay.creditTotal}`,
  ];
  const totalsParams = {
    total_debit: scaler.scaleOf(money(payload.totals.debitTotal)),
    total_credit: scaler.scaleOf(money(payload.totals.creditTotal)),
  };
  const layout = buildLayout({
    title: payload.title,
    generatedAt: payload.generatedAt,
    bookName: payload.scope.bookName,
    orientation: "landscape",
    subtitle: `Journal Entry Register & Audit Trail · ${payload.currency?.mnemonic ?? "all"}`,
    summaryLines,
    columns,
    guards,
    renderRows,
    params: { ...headerParams(payload.generatedAt), totals: totalsParams },
    rowHeight: 11,
  });
  return {
    reportType: payload.reportType,
    title: payload.title,
    generatedAt: payload.generatedAt,
    scope: payload.scope,
    currency: payload.currency,
    parameters: {
      fromDate: payload.fromDate,
      toDate: payload.toDate,
      asOf: payload.asOf,
      statuses: payload.statuses,
    },
    columns,
    displayRows,
    csvRows,
    jsonRows,
    totalsDisplay,
    exactTotals,
    guards,
    layout,
    renderData: {
      params: { ...headerParams(payload.generatedAt), totals: totalsParams },
      rows: renderRows,
    },
  };
}

export function wormCertificateView(payload: WormCertificatePayload): ReportView {
  const columns: ReportColumn[] = [
    { key: "seq", label: "Seq", align: "right" },
    { key: "event", label: "Event", align: "left" },
    { key: "object", label: "Object", align: "left" },
    { key: "entryHash", label: "Entry hash", align: "left" },
    { key: "retention", label: "Retention", align: "left" },
    { key: "s3Receipt", label: "S3 retention receipt", align: "left" },
  ];
  const displayRows: Array<Record<string, string>> = [];
  const csvRows: Array<Record<string, string>> = [];
  const jsonRows: Array<Record<string, unknown>> = [];
  const renderRows: Array<Record<string, unknown>> = [];
  for (const entry of payload.entries) {
    const display: Record<string, string> = {
      seq: String(entry.seqNo),
      event: `${entry.eventType} [${entry.signatures.map((signature) => signature.alg).join("+") || "unsigned"}]`,
      object: entry.objId ?? "",
      entryHash: entry.entryHash,
      retention: `${entry.status} · ${entry.retentionMode ?? "-"} until ${entry.retainUntil ?? "-"}`,
      s3Receipt: `${entry.s3Bucket ?? "-"}/${entry.s3Key ?? "-"} · v${entry.s3VersionId ?? "-"} · etag ${entry.s3Etag ?? "-"}`,
    };
    displayRows.push(display);
    csvRows.push(display);
    jsonRows.push({
      seqNo: entry.seqNo,
      eventType: entry.eventType,
      objId: entry.objId,
      occurredAt: entry.occurredAt,
      entryHash: entry.entryHash,
      prevEntryHash: entry.prevEntryHash,
      payloadSha256: entry.payloadSha256,
      signatures: entry.signatures,
      s3Bucket: entry.s3Bucket,
      s3Key: entry.s3Key,
      s3VersionId: entry.s3VersionId,
      s3Etag: entry.s3Etag,
      s3LastModified: entry.s3LastModified,
      retentionMode: entry.retentionMode,
      retainUntil: entry.retainUntil,
      status: entry.status,
      archivedAt: entry.archivedAt,
      verifiedAt: entry.verifiedAt,
      ...display,
      entry_hash: entry.entryHash,
      event_type: entry.eventType,
    });
    renderRows.push({
      ...display,
      entry_hash: entry.entryHash,
      event_type: entry.eventType,
    });
  }
  const guards = partGuards("worm-certificate");
  const errors = payload.chain.errors ?? [];
  const totalsDisplay: Record<string, string> = {
    entryCount: String(payload.chain.entryCount),
    verifiedEntries: String(payload.chain.verifiedEntries),
    errors: String(errors.length),
    rootHash: payload.chain.rootHash,
    headHash: payload.chain.headHash,
  };
  const exactTotals: Record<string, unknown> = {
    entryCount: payload.chain.entryCount,
    verifiedEntries: payload.chain.verifiedEntries,
    errors: errors.length,
    genesisHash: payload.chain.genesisHash,
    rootHash: payload.chain.rootHash,
    headSeqNo: payload.chain.headSeqNo,
    headHash: payload.chain.headHash,
  };
  const summaryLines = [
    `Status: ${payload.status}${payload.mode ? ` · Mode: ${payload.mode}` : ""}${payload.lockMode ? ` · Lock: ${payload.lockMode}` : ""}${payload.retentionDays ? ` · Retention: ${payload.retentionDays} days` : ""} · Bucket: ${payload.bucket ?? "-"} · Prefix: ${payload.prefix ?? "-"}`,
    `Chain root: ${payload.chain.rootHash}`,
    `Genesis: ${payload.chain.genesisHash} · Head seq ${payload.chain.headSeqNo} · Head hash: ${payload.chain.headHash}`,
    `Entries ${payload.chain.entryCount} · Verified ${payload.chain.verifiedEntries} · Errors ${errors.length}`,
  ];
  if (errors.length > 0) {
    summaryLines.push(`Verification errors: ${errors.map((error) => `${error.code}${error.seqNo !== undefined ? `@${error.seqNo}` : ""}: ${error.message}`).join("; ")}`);
  }
  if (payload.verification) {
    summaryLines.push(`WORM verify: ${JSON.stringify(payload.verification)}`);
  }
  const layout = buildLayout({
    title: payload.title,
    generatedAt: payload.generatedAt,
    bookName: payload.scope.bookName,
    orientation: "landscape",
    subtitle: "WORM Provenance Verification Certificate",
    summaryLines,
    columns,
    guards,
    renderRows,
    params: {
      ...headerParams(payload.generatedAt),
      totals: {
        errors: errors.length,
        entry_count: payload.chain.entryCount,
        verified_entries: payload.chain.verifiedEntries,
      },
    },
    rowHeight: 11,
  });
  return {
    reportType: payload.reportType,
    title: payload.title,
    generatedAt: payload.generatedAt,
    scope: payload.scope,
    currency: null,
    parameters: {},
    columns,
    displayRows,
    csvRows,
    jsonRows,
    totalsDisplay,
    exactTotals,
    guards,
    layout,
    renderData: {
      params: {
        ...headerParams(payload.generatedAt),
        totals: {
          errors: errors.length,
          entry_count: payload.chain.entryCount,
          verified_entries: payload.chain.verifiedEntries,
        },
      },
      rows: renderRows,
    },
  };
}

export function agingView(payload: AgingReportPayload): ReportView {
  const decimals = payload.currency.decimals;
  const totals = payload.totals;
  const scaler = createGuardScaler([
    ...payload.rows.map((row) => money(row.outstanding)),
    money(totals.current),
    money(totals.days1to30),
    money(totals.days31to60),
    money(totals.days61to90),
    money(totals.days90plus),
    money(totals.outstanding),
  ]);
  const columns: ReportColumn[] = [
    { key: "number", label: "Document", align: "left" },
    { key: "contactName", label: payload.reportType === "ar-aging" ? "Customer" : "Vendor", align: "left" },
    { key: "issueDate", label: "Issue date", align: "left" },
    { key: "dueDate", label: "Due date", align: "left" },
    { key: "bucket", label: "Bucket", align: "left" },
    { key: "ageDays", label: "Days past due", align: "right" },
    { key: "outstanding", label: "Outstanding", align: "right" },
  ];
  const displayRows: Array<Record<string, string>> = [];
  const csvRows: Array<Record<string, string>> = [];
  const jsonRows: Array<Record<string, unknown>> = [];
  const renderRows: Array<Record<string, unknown>> = [];
  const bucketLabel: Record<AgingReportRow["bucket"], string> = {
    current: "Current",
    "1_30": "1-30 days",
    "31_60": "31-60 days",
    "61_90": "61-90 days",
    "90_plus": "90+ days",
  };
  for (const row of payload.rows) {
    const outstanding = money(row.outstanding);
    const display: Record<string, string> = {
      number: row.number,
      contactName: row.contactName,
      issueDate: row.issueDate,
      dueDate: row.dueDate,
      bucket: bucketLabel[row.bucket],
      ageDays: String(row.ageDays),
      outstanding: moneyDisplay(outstanding, decimals),
    };
    displayRows.push(display);
    csvRows.push({ ...display, outstanding: moneyCsv(outstanding, decimals) });
    jsonRows.push({
      ...row,
      invoiceId: row.invoiceId,
      exact: { outstanding: row.outstanding },
    });
    const scaled = scaler.scaleOf(outstanding);
    renderRows.push({
      ...display,
      outstandingGuard: scaled,
      currentGuard: row.bucket === "current" ? scaled : 0,
      days1to30Guard: row.bucket === "1_30" ? scaled : 0,
      days31to60Guard: row.bucket === "31_60" ? scaled : 0,
      days61to90Guard: row.bucket === "61_90" ? scaled : 0,
      days90plusGuard: row.bucket === "90_plus" ? scaled : 0,
    });
  }
  const totalsDisplay: Record<string, string> = {
    current: moneyDisplay(money(totals.current), decimals),
    days1to30: moneyDisplay(money(totals.days1to30), decimals),
    days31to60: moneyDisplay(money(totals.days31to60), decimals),
    days61to90: moneyDisplay(money(totals.days61to90), decimals),
    days90plus: moneyDisplay(money(totals.days90plus), decimals),
    outstanding: moneyDisplay(money(totals.outstanding), decimals),
  };
  const totalsParams = {
    current: scaler.scaleOf(money(totals.current)),
    days1to30: scaler.scaleOf(money(totals.days1to30)),
    days31to60: scaler.scaleOf(money(totals.days31to60)),
    days61to90: scaler.scaleOf(money(totals.days61to90)),
    days90plus: scaler.scaleOf(money(totals.days90plus)),
    outstanding: scaler.scaleOf(money(totals.outstanding)),
  };
  const guards = partGuards(payload.reportType);
  const summaryLines = [
    `As of ${payload.asOf} · Currency: ${payload.currency.mnemonic}`,
    `Current ${totalsDisplay.current} · 1-30 ${totalsDisplay.days1to30} · 31-60 ${totalsDisplay.days31to60} · 61-90 ${totalsDisplay.days61to90} · 90+ ${totalsDisplay.days90plus} · Total ${totalsDisplay.outstanding}`,
  ];
  const layout = buildLayout({
    title: payload.title,
    generatedAt: payload.generatedAt,
    bookName: payload.scope.bookName,
    orientation: "landscape",
    subtitle: `${payload.title} · ${payload.currency.mnemonic}`,
    summaryLines,
    columns,
    guards,
    renderRows,
    params: { ...headerParams(payload.generatedAt), totals: totalsParams },
    rowHeight: 11,
  });
  return {
    reportType: payload.reportType,
    title: payload.title,
    generatedAt: payload.generatedAt,
    scope: payload.scope,
    currency: payload.currency,
    parameters: { asOf: payload.asOf, currency: payload.currency.mnemonic },
    columns,
    displayRows,
    csvRows,
    jsonRows,
    totalsDisplay,
    exactTotals: { ...totals },
    guards,
    layout,
    renderData: {
      params: { ...headerParams(payload.generatedAt), totals: totalsParams },
      rows: renderRows,
    },
  };
}

export function vendorTaxView(payload: VendorTaxPayload): ReportView {
  const decimals = payload.currency.decimals;
  const totals = payload.totals;
  const scaler = createGuardScaler([
    ...payload.rows.flatMap((row) => [money(row.totalBilled), money(row.totalPaid)]),
    money(totals.totalBilled),
    money(totals.totalPaid),
  ]);
  const columns: ReportColumn[] = [
    { key: "name", label: "Vendor", align: "left" },
    { key: "taxIdLast4", label: "Tax ID last 4", align: "left" },
    { key: "billCount", label: "Bills", align: "right" },
    { key: "paymentCount", label: "Payments", align: "right" },
    { key: "totalBilled", label: "Total billed", align: "right" },
    { key: "totalPaid", label: "Total paid", align: "right" },
  ];
  const displayRows: Array<Record<string, string>> = [];
  const csvRows: Array<Record<string, string>> = [];
  const jsonRows: Array<Record<string, unknown>> = [];
  const renderRows: Array<Record<string, unknown>> = [];
  for (const row of payload.rows) {
    const billed = money(row.totalBilled);
    const paid = money(row.totalPaid);
    const display: Record<string, string> = {
      name: row.name,
      taxIdLast4: row.taxIdLast4 ?? "",
      billCount: String(row.billCount),
      paymentCount: String(row.paymentCount),
      totalBilled: moneyDisplay(billed, decimals),
      totalPaid: moneyDisplay(paid, decimals),
    };
    displayRows.push(display);
    csvRows.push({
      ...display,
      totalBilled: moneyCsv(billed, decimals),
      totalPaid: moneyCsv(paid, decimals),
    });
    jsonRows.push({ ...row, vendorId: row.vendorId, exact: { totalBilled: row.totalBilled, totalPaid: row.totalPaid } });
    renderRows.push({
      ...display,
      totalBilledGuard: scaler.scaleOf(billed),
      totalPaidGuard: scaler.scaleOf(paid),
    });
  }
  const totalsDisplay: Record<string, string> = {
    totalBilled: moneyDisplay(money(totals.totalBilled), decimals),
    totalPaid: moneyDisplay(money(totals.totalPaid), decimals),
  };
  const totalsParams = {
    total_billed: scaler.scaleOf(money(totals.totalBilled)),
    total_paid: scaler.scaleOf(money(totals.totalPaid)),
  };
  const guards = partGuards("vendor-tax");
  const layout = buildLayout({
    title: payload.title,
    generatedAt: payload.generatedAt,
    bookName: payload.scope.bookName,
    orientation: "landscape",
    subtitle: `Tax year ${payload.year} · ${payload.currency.mnemonic}`,
    summaryLines: [
      `Calendar year ${payload.year} · Currency ${payload.currency.mnemonic}`,
      `Billed ${totalsDisplay.totalBilled} · Paid ${totalsDisplay.totalPaid}`,
    ],
    columns,
    guards,
    renderRows,
    params: { ...headerParams(payload.generatedAt), totals: totalsParams },
    rowHeight: 11,
  });
  return {
    reportType: "vendor-tax",
    title: payload.title,
    generatedAt: payload.generatedAt,
    scope: payload.scope,
    currency: payload.currency,
    parameters: { year: payload.year, currency: payload.currency.mnemonic },
    columns,
    displayRows,
    csvRows,
    jsonRows,
    totalsDisplay,
    exactTotals: { ...payload.totals },
    guards,
    layout,
    renderData: {
      params: { ...headerParams(payload.generatedAt), totals: totalsParams },
      rows: renderRows,
    },
  };
}

export function budgetVarianceView(payload: BudgetVariancePayload): ReportView {
  const decimals = payload.currency.decimals;
  const totals = payload.totals;
  const scaler = createGuardScaler([
    ...payload.rows.flatMap((row) => [money(row.budget), money(row.actual), money(row.variance)]),
    money(totals.budget),
    money(totals.actual),
    money(totals.variance),
  ]);
  const columns: ReportColumn[] = [
    { key: "account", label: "Account", align: "left" },
    { key: "period", label: "Period", align: "left" },
    { key: "dimension", label: "Dimension", align: "left" },
    { key: "budget", label: "Budget", align: "right" },
    { key: "actual", label: "Actual", align: "right" },
    { key: "variance", label: "Variance (budget - actual)", align: "right" },
  ];
  const displayRows: Array<Record<string, string>> = [];
  const csvRows: Array<Record<string, string>> = [];
  const jsonRows: Array<Record<string, unknown>> = [];
  const renderRows: Array<Record<string, unknown>> = [];
  for (const row of payload.rows) {
    const budget = money(row.budget);
    const actual = money(row.actual);
    const variance = money(row.variance);
    const accountLabel = row.code ? `${row.code} ${row.name}` : row.name;
    const dims = [
      row.costCenterId ? `CC ${row.costCenterId}` : null,
      row.jobId ? `Job ${row.jobId}` : null,
    ].filter(Boolean);
    const display: Record<string, string> = {
      account: accountLabel,
      period: row.period,
      dimension: dims.length > 0 ? dims.join(" · ") : "—",
      budget: moneyDisplay(budget, decimals),
      actual: moneyDisplay(actual, decimals),
      variance: moneyDisplay(variance, decimals),
    };
    displayRows.push(display);
    csvRows.push({
      ...display,
      budget: moneyCsv(budget, decimals),
      actual: moneyCsv(actual, decimals),
      variance: moneyCsv(variance, decimals),
    });
    jsonRows.push({ ...row, exact: { budget: row.budget, actual: row.actual, variance: row.variance } });
    renderRows.push({
      ...display,
      budgetGuard: scaler.scaleOf(budget),
      actualGuard: scaler.scaleOf(actual),
      varianceGuard: scaler.scaleOf(variance),
    });
  }
  const totalsDisplay: Record<string, string> = {
    budget: moneyDisplay(money(totals.budget), decimals),
    actual: moneyDisplay(money(totals.actual), decimals),
    variance: moneyDisplay(money(totals.variance), decimals),
  };
  const totalsParams = {
    budget: scaler.scaleOf(money(totals.budget)),
    actual: scaler.scaleOf(money(totals.actual)),
    variance: scaler.scaleOf(money(totals.variance)),
  };
  const guards = partGuards("budget-variance");
  const layout = buildLayout({
    title: payload.title,
    generatedAt: payload.generatedAt,
    bookName: payload.scope.bookName,
    orientation: "landscape",
    subtitle: `${payload.budgetName} · FY${payload.fiscalYear} · ${payload.currency.mnemonic}`,
    summaryLines: [
      `Budget ${payload.budgetName} · Fiscal year ${payload.fiscalYear} · Currency ${payload.currency.mnemonic}`,
      `Budget ${totalsDisplay.budget} · Actual ${totalsDisplay.actual} · Variance ${totalsDisplay.variance}`,
    ],
    columns,
    guards,
    renderRows,
    params: { ...headerParams(payload.generatedAt), totals: totalsParams },
    rowHeight: 11,
  });
  return {
    reportType: "budget-variance",
    title: payload.title,
    generatedAt: payload.generatedAt,
    scope: payload.scope,
    currency: payload.currency,
    parameters: { budgetId: payload.budgetId, fiscalYear: payload.fiscalYear, currency: payload.currency.mnemonic },
    columns,
    displayRows,
    csvRows,
    jsonRows,
    totalsDisplay,
    exactTotals: { ...payload.totals },
    guards,
    layout,
    renderData: {
      params: { ...headerParams(payload.generatedAt), totals: totalsParams },
      rows: renderRows,
    },
  };
}

export function buildReportView(payload: ReportPayload): ReportView {
  assertReportIdentities(payload);
  switch (payload.reportType) {
    case "trial-balance":
      return trialBalanceView(payload);
    case "gl-detail":
      return glDetailView(payload);
    case "income-statement":
      return incomeStatementView(payload);
    case "balance-sheet":
      return balanceSheetView(payload);
    case "cash-flow":
      return cashFlowView(payload);
    case "journal-register":
      return journalRegisterView(payload);
    case "worm-certificate":
      return wormCertificateView(payload);
    case "ar-aging":
    case "ap-aging":
      return agingView(payload);
    case "vendor-tax":
      return vendorTaxView(payload);
    case "budget-variance":
      return budgetVarianceView(payload);
  }
}
