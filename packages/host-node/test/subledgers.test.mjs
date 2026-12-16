// SPDX-License-Identifier: MIT
// Phase 6B host tests: AR/AP invoicing & payments, bank import/matching and
// reconciliation, FX revaluation/consolidation, budgets/dimensions, scheduled
// journals and optional AI workflows. The core scenario runs on SQLite, Turso
// and PostgreSQL (all engines required when SURE_ACCOUNTING_REQUIRE_ALL_ENGINES=1).

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AccountingError,
  AccountingStore,
  createAccountingStore,
  createFakeBrainPort,
  createFakeMailPort,
  initCoreBook,
  openDriver,
} from "../dist/index.js";
import * as sub from "../dist/subledgers.js";
import * as ai from "../dist/ai-workflows.js";
import { parseBankStatement } from "../dist/bank-import.js";
import { ENGINES, REQUIRE_ALL, withEngine } from "./engine-helpers.mjs";

function wire(value) {
  return { num: value.num.toString(), denom: value.denom.toString() };
}

function uniqueBucket() {
  return `sub-test-${randomBytes(4).toString("hex")}`;
}

async function seedScenario(t, driver) {
  const keyDir = mkdtempSync(join(tmpdir(), "sure-sub-keys-"));
  t.after(() => rmSync(keyDir, { recursive: true, force: true }));
  const init = await initCoreBook(driver, {
    companyId: "sub-co",
    bookName: "Subledger Book",
    baseCurrency: "USD",
    modules: ["subledgers", "advanced-gl", "ai", "worm", "multi-company"],
    wormEnabled: true,
    wormMode: "outbox",
  });
  const store = createAccountingStore(driver, {
    worm: {
      simulator: "memory",
      bucket: uniqueBucket(),
      keyDir,
      retentionDays: 30,
    },
  });
  const scope = { companyId: init.companyId, bookId: init.bookId };
  const usd = await store.getDefaultCommodity(init.companyId);
  const mk = (code, name, type, commodityId = usd.id) =>
    store.createAccount({ companyId: init.companyId, bookId: init.bookId, code, name, accountType: type, commodityId });
  const cash = await mk("1010", "Operating Bank", "BANK");
  const ar = await mk("1100", "Accounts Receivable", "RECEIVABLE");
  const ap = await mk("2010", "Accounts Payable", "PAYABLE");
  const tax = await mk("2200", "Sales Tax Payable", "LIABILITY");
  const revenue = await mk("4020", "Service Revenue", "INCOME");
  const expense = await mk("5100", "Rent Expense", "EXPENSE");
  return { init, store, scope, usd, cash, ar, ap, tax, revenue, expense, keyDir };
}

async function runSubledgerScenario(engine, t) {
  return withEngine(engine, t, async (driver) => {
    const ctx = await seedScenario(t, driver);
    const { store, scope, init, usd, cash, ar, ap, tax, revenue, expense } = ctx;

    // Contacts
    const customer = await sub.createCustomer(driver, store, {
      companyId: scope.companyId,
      bookId: scope.bookId,
      name: "Acme Customer",
      email: "billing@acme.test",
    });
    const vendor = await sub.createVendor(driver, store, {
      companyId: scope.companyId,
      bookId: scope.bookId,
      name: "Acme Vendor",
      is1099: true,
      taxId: "12-3456789",
    });
    assert.equal((await sub.listCustomers(driver, scope)).length, 1);
    assert.equal((await sub.listVendors(driver, { ...scope, only1099: true })).length, 1);

    // Invoice: SoD, approval, posting with AR + revenue + tax lines.
    const created = await sub.createInvoice(driver, store, {
      companyId: scope.companyId,
      bookId: scope.bookId,
      docType: "invoice",
      number: "INV-1001",
      contactId: customer.id,
      issueDate: "2026-01-10",
      dueDate: "2026-02-10",
      currencyId: usd.id,
      memo: "January services",
      lines: [
        { description: "Consulting", accountId: revenue.id, quantity: "2", unitPrice: "50.00", taxAmount: "10.00" },
      ],
      createdBy: "bookkeeper-1",
      idempotencyKey: "inv-1001-create",
    });
    assert.equal(created.invoice.status, "draft");
    assert.deepEqual(wire(created.invoice.total), { num: "110", denom: "1" });
    await assert.rejects(
      () => sub.approveInvoice(driver, store, { ...scope, id: created.invoice.id, approvedBy: "bookkeeper-1" }),
      (error) => error instanceof AccountingError && error.code === "E_AUTH_DENIED",
    );
    const approved = await sub.approveInvoice(driver, store, {
      ...scope,
      id: created.invoice.id,
      approvedBy: "controller-1",
    });
    assert.equal(approved.status, "approved");
    await assert.rejects(
      () =>
        sub.postInvoice(driver, store, {
          ...scope,
          id: created.invoice.id,
          postedBy: "controller-1",
          actorRoles: ["ap_ar_clerk"],
        }),
      (error) => error instanceof AccountingError && error.code === "E_AUTH_DENIED",
    );
    const posted = await sub.postInvoice(driver, store, {
      ...scope,
      id: created.invoice.id,
      postedBy: "controller-1",
      actorRoles: ["controller"],
    });
    assert.equal(posted.invoice.status, "posted");
    assert.ok(posted.transaction);
    const splitSum = posted.transaction.splits.reduce((total, split) => total + split.valueNum * (1n), 0n);
    assert.equal(splitSum, posted.transaction.splits.reduce((total, split) => total + 0n, 0n));
    // exact balance check in common denominators
    assert.equal(posted.transaction.splits.reduce((sum, split) => sum + split.valueNum, 0n), 0n);
    const arSplit = posted.transaction.splits.find((split) => split.accountId === ar.id);
    const revSplit = posted.transaction.splits.find((split) => split.accountId === revenue.id);
    const taxSplit = posted.transaction.splits.find((split) => split.accountId === tax.id);
    assert.ok(arSplit && revSplit && taxSplit);
    assert.equal(arSplit.valueNum, 110n);
    assert.equal(arSplit.valueDenom, 1n);
    assert.equal(revSplit.valueNum, -100n);
    assert.equal(taxSplit.valueNum, -10n);
    await assert.rejects(
      () => sub.voidInvoice(driver, store, { ...scope, id: created.invoice.id, actor: "controller-1" }),
      (error) => error instanceof AccountingError && error.code === "E_SUBLEDGER_IMMUTABLE",
    );
    // Idempotent post replay
    const replay = await sub.postInvoice(driver, store, { ...scope, id: created.invoice.id, postedBy: "controller-1", actorRoles: ["controller"] });
    assert.equal(replay.replayed, true);

    // Aging: outstanding before payment
    const agingBefore = await sub.invoiceAgingReport(driver, { ...scope, asOf: "2026-03-01", currency: "USD" });
    assert.equal(agingBefore.rows.length, 1);
    assert.equal(agingBefore.rows[0].bucket, "1_30");
    assert.deepEqual(wire(agingBefore.totals.outstanding), { num: "110", denom: "1" });

    // Payment application: full payment closes invoice
    const payment = await sub.applyPayment(driver, store, {
      companyId: scope.companyId,
      bookId: scope.bookId,
      invoiceId: created.invoice.id,
      paymentDate: "2026-01-15",
      createdBy: "bookkeeper-2",
      idempotencyKey: "inv-1001-pay",
    });
    assert.deepEqual(wire(payment.payment.amount), { num: "110", denom: "1" });
    assert.equal(payment.invoice.status, "paid");
    const paymentReplay = await sub.applyPayment(driver, store, {
      companyId: scope.companyId,
      bookId: scope.bookId,
      invoiceId: created.invoice.id,
      paymentDate: "2026-01-15",
      createdBy: "bookkeeper-2",
      idempotencyKey: "inv-1001-pay",
    });
    assert.equal(paymentReplay.replayed, true);
    await assert.rejects(
      () =>
        sub.applyPayment(driver, store, {
          companyId: scope.companyId,
          bookId: scope.bookId,
          invoiceId: created.invoice.id,
          paymentDate: "2026-01-16",
          amount: "1.00",
        }),
      (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS",
    );

    // Credit note reverses signs.
    const credit = await sub.createInvoice(driver, store, {
      companyId: scope.companyId,
      bookId: scope.bookId,
      docType: "credit_note",
      number: "CN-1001",
      contactId: customer.id,
      issueDate: "2026-01-20",
      currencyId: usd.id,
      lines: [{ description: "Refund", accountId: revenue.id, amount: "10.00" }],
      createdBy: "bookkeeper-1",
    });
    await sub.approveInvoice(driver, store, { ...scope, id: credit.invoice.id, approvedBy: "controller-1" });
    const postedCredit = await sub.postInvoice(driver, store, { ...scope, id: credit.invoice.id, postedBy: "controller-1", actorRoles: ["controller"] });
    assert.equal(postedCredit.invoice.status, "posted");
    assert.ok(postedCredit.transaction.splits.some((split) => split.accountId === revenue.id && split.valueNum === 10n));
    assert.ok(postedCredit.transaction.splits.some((split) => split.accountId === ar.id && split.valueNum === -10n));

    // Bill + payment batch + 1099 summary.
    const bill = await sub.createInvoice(driver, store, {
      companyId: scope.companyId,
      bookId: scope.bookId,
      docType: "bill",
      number: "BILL-2001",
      contactId: vendor.id,
      issueDate: "2026-02-01",
      dueDate: "2026-03-01",
      currencyId: usd.id,
      lines: [{ description: "Office rent", accountId: expense.id, amount: "200.00", taxAmount: "20.00" }],
      createdBy: "bookkeeper-1",
    });
    await sub.approveInvoice(driver, store, { ...scope, id: bill.invoice.id, approvedBy: "controller-1" });
    await sub.postInvoice(driver, store, { ...scope, id: bill.invoice.id, postedBy: "controller-1", actorRoles: ["controller"] });
    const batch = await sub.createPaymentBatch(driver, store, {
      companyId: scope.companyId,
      bookId: scope.bookId,
      batchDate: "2026-02-05",
      items: [{ invoiceId: bill.invoice.id }],
      createdBy: "bookkeeper-1",
      memo: "February vendor batch",
    });
    assert.equal(batch.status, "draft");
    await assert.rejects(
      () => sub.approvePaymentBatch(driver, store, { ...scope, id: batch.id, approvedBy: "bookkeeper-1" }),
      (error) => error instanceof AccountingError && error.code === "E_AUTH_DENIED",
    );
    await sub.approvePaymentBatch(driver, store, { ...scope, id: batch.id, approvedBy: "controller-1" });
    const batchPosted = await sub.postPaymentBatch(driver, store, { ...scope, id: batch.id, postedBy: "controller-1", actorRoles: ["controller"] });
    assert.equal(batchPosted.batch.status, "posted");
    assert.equal((await sub.getInvoice(driver, { ...scope, id: bill.invoice.id })).status, "paid");
    const taxSummary = await sub.vendorTaxSummary(driver, { ...scope, year: 2026, currency: "USD" });
    assert.equal(taxSummary.rows.length, 1);
    assert.equal(taxSummary.rows[0].taxIdLast4, "6789");
    assert.deepEqual(wire(taxSummary.rows[0].totalBilled), { num: "220", denom: "1" });
    assert.deepEqual(wire(taxSummary.rows[0].totalPaid), { num: "220", denom: "1" });

    // Bank statement import (CSV), rule matching and reconciliation session.
    await sub.createBankRule(driver, {
      companyId: scope.companyId,
      bookId: scope.bookId,
      name: "Customer receipts",
      pattern: "CUSTOMER PAYMENT",
      matchField: "description",
    });
    const csv = [
      "Date,Description,Amount,Reference",
      "2026-01-15,CUSTOMER PAYMENT ACME,110.00,PAY-1",
      "2026-02-05,VENDOR PAYMENT BATCH,-220.00,PAY-2",
    ].join("\n");
    const imported = await sub.importBankStatement(driver, store, {
      companyId: scope.companyId,
      bookId: scope.bookId,
      accountId: cash.id,
      filename: "jan-feb.csv",
      format: "csv",
      content: csv,
      importedBy: "bookkeeper-2",
    });
    assert.equal(imported.statement.lines.length, 2);
    assert.equal(imported.parsed.format, "csv");
    await assert.rejects(
      () =>
        sub.importBankStatement(driver, store, {
          accountId: cash.id,
          companyId: scope.companyId,
          bookId: scope.bookId,
          filename: "jan-feb.csv",
          format: "csv",
          content: csv,
        }),
      (error) => error instanceof AccountingError && error.code === "E_CONFLICT",
    );
    const matched = await sub.matchBankStatement(driver, store, { ...scope, statementId: imported.statement.id });
    assert.equal(matched.matched, 2);
    assert.equal(matched.remaining, 0);
    const session = await sub.startReconciliationSession(driver, store, {
      ...scope,
      accountId: cash.id,
      statementId: imported.statement.id,
      startedBy: "bookkeeper-2",
    });
    await assert.rejects(
      () => sub.startReconciliationSession(driver, store, { ...scope, accountId: cash.id, startedBy: "bookkeeper-2" }),
      (error) => error instanceof AccountingError && error.code === "E_LOCK_HELD",
    );
    // Bank balance is 110 - 220 = -110; statement ending is -110 => balanced.
    const completed = await sub.completeReconciliationSession(driver, store, { ...scope, sessionId: String(session.id), closedBy: "controller-1" });
    assert.equal(completed.status, "completed");

    // FX rate feed + unrealized revaluation + consolidation.
    const eur = await store.ensureCommodity({ companyId: scope.companyId, mnemonic: "EUR" });
    const eurBank = await store.createAccount({
      companyId: scope.companyId,
      bookId: scope.bookId,
      code: "1020",
      name: "Euro Bank",
      accountType: "BANK",
      commodityId: eur.id,
    });
    const eurRevenue = await store.createAccount({
      companyId: scope.companyId,
      bookId: scope.bookId,
      code: "4021",
      name: "EUR Revenue",
      accountType: "INCOME",
      commodityId: eur.id,
    });
    await store.createTransaction({
      companyId: scope.companyId,
      bookId: scope.bookId,
      currencyId: eur.id,
      postDate: "2026-01-05",
      description: "EUR sale",
      status: "posted",
      splits: [
        { accountId: eurBank.id, valueNum: 10000n, valueDenom: 100n },
        { accountId: eurRevenue.id, valueNum: -10000n, valueDenom: 100n },
      ],
    });
    await sub.setFxRate(driver, {
      companyId: scope.companyId,
      fromCurrency: "EUR",
      toCurrency: "USD",
      rate: "1.00",
      date: "2026-01-05",
    });
    await sub.setFxRate(driver, {
      companyId: scope.companyId,
      fromCurrency: "EUR",
      toCurrency: "USD",
      rate: "1.10",
      date: "2026-01-31",
    });
    const direct = await sub.getFxRate(driver, { companyId: scope.companyId, fromCurrency: "EUR", toCurrency: "USD", date: "2026-01-31" });
    assert.deepEqual(wire(direct.rate), { num: "11", denom: "10" });
    const inverse = await sub.getFxRate(driver, { companyId: scope.companyId, fromCurrency: "USD", toCurrency: "EUR", date: "2026-01-31" });
    assert.deepEqual(wire(inverse.rate), { num: "10", denom: "11" });
    await assert.rejects(
      () => sub.getFxRate(driver, { companyId: scope.companyId, fromCurrency: "GBP", toCurrency: "USD", date: "2026-01-31" }),
      (error) => error instanceof AccountingError && error.code === "E_FX_RATE_MISSING",
    );
    const reval = await sub.postFxRevaluation(driver, store, {
      ...scope,
      asOf: "2026-01-31",
      baseCurrency: "USD",
      createdBy: "controller-1",
      actorRoles: ["controller"],
    });
    assert.equal(reval.entries.length, 1);
    // Strictly the rate delta: 100 EUR * (1.10 - 1.00) = 10 USD, not the 110 principal.
    assert.deepEqual(wire(reval.entries[0].delta), { num: "10", denom: "1" });
    const consolidation = await sub.fxConsolidationReport(driver, { ...scope, asOf: "2026-01-31", baseCurrency: "USD" });
    assert.ok(Number(consolidation.accountCount) >= 2);
    const euroAccount = consolidation.accounts.find((row) => row.code === "1020");
    assert.deepEqual(wire(euroAccount.translatedBalance), { num: "110", denom: "1" });
    assert.ok(Array.isArray(consolidation.revaluationAdjustments) && consolidation.revaluationAdjustments.length >= 1);

    // Realized FX gain on a foreign-currency invoice in a separate company.
    const fxInit = await initCoreBook(driver, {
      companyId: "fx-co",
      bookName: "FX Book",
      baseCurrency: "USD",
      modules: ["subledgers", "advanced-gl", "multi-company"],
    });
    const fxScope = { companyId: "fx-co", bookId: fxInit.bookId };
    const fxStore = createAccountingStore(driver);
    const fxUsd = await fxStore.getDefaultCommodity("fx-co");
    const fxEur = await fxStore.ensureCommodity({ companyId: "fx-co", mnemonic: "EUR" });
    const fxAr = await fxStore.createAccount({ companyId: "fx-co", bookId: fxInit.bookId, code: "1100", name: "EUR AR", accountType: "RECEIVABLE", commodityId: fxEur.id });
    const fxAp = await fxStore.createAccount({ companyId: "fx-co", bookId: fxInit.bookId, code: "2010", name: "EUR AP", accountType: "PAYABLE", commodityId: fxEur.id });
    const fxTax = await fxStore.createAccount({ companyId: "fx-co", bookId: fxInit.bookId, code: "2200", name: "EUR Tax", accountType: "LIABILITY", commodityId: fxEur.id });
    const fxRevenue = await fxStore.createAccount({ companyId: "fx-co", bookId: fxInit.bookId, code: "4020", name: "EUR Revenue", accountType: "INCOME", commodityId: fxEur.id });
    const fxGain = await fxStore.createAccount({ companyId: "fx-co", bookId: fxInit.bookId, code: "4900", name: "Foreign Exchange Gain", accountType: "INCOME", commodityId: fxUsd.id });
    void fxGain;
    const fxCustomer = await sub.createCustomer(driver, fxStore, { companyId: "fx-co", bookId: fxInit.bookId, name: "Euro Customer" });
    const fxInvoice = await sub.createInvoice(driver, fxStore, {
      companyId: "fx-co",
      bookId: fxInit.bookId,
      docType: "invoice",
      number: "EUR-INV-1",
      contactId: fxCustomer.id,
      issueDate: "2026-01-10",
      currencyId: fxEur.id,
      lines: [{ description: "EUR services", accountId: fxRevenue.id, amount: "100.00" }],
      createdBy: "creator-fx",
    });
    await sub.approveInvoice(driver, fxStore, { ...fxScope, id: fxInvoice.invoice.id, approvedBy: "approver-fx" });
    await sub.postInvoice(driver, fxStore, { ...fxScope, id: fxInvoice.invoice.id, postedBy: "approver-fx" });
    await sub.setFxRate(driver, { companyId: "fx-co", fromCurrency: "EUR", toCurrency: "USD", rate: "1.00", date: "2026-01-10" });
    const realized = await sub.postRealizedFx(driver, fxStore, {
      companyId: "fx-co",
      bookId: fxInit.bookId,
      invoiceId: fxInvoice.invoice.id,
      settlementDate: "2026-02-10",
      settlementRate: "1.20",
      issueRate: "1.00",
      baseCurrency: "USD",
      createdBy: "approver-fx",
    });
    assert.deepEqual(wire(realized.gainLoss), { num: "20", denom: "1" });
    void fxAr;
    void fxAp;
    void fxTax;

    // Budgets, dimensions and variance.
    const cc = await sub.createCostCenter(driver, { companyId: scope.companyId, bookId: scope.bookId, code: "OPS", name: "Operations" });
    assert.equal((await sub.listCostCenters(driver, scope)).length, 1);
    const budget = await sub.createBudget(driver, {
      companyId: scope.companyId,
      bookId: scope.bookId,
      name: "FY2026 Operating",
      fiscalYear: 2026,
      createdBy: "controller-1",
    });
    await sub.setBudgetAmount(driver, {
      companyId: scope.companyId,
      bookId: scope.bookId,
      budgetId: budget.id,
      accountId: expense.id,
      period: "2026-02",
      amount: "250.00",
    });
    const variance = await sub.budgetVarianceReport(driver, { ...scope, budgetId: budget.id });
    assert.equal(variance.rows.length, 1);
    assert.deepEqual(wire(variance.rows[0].budget), { num: "250", denom: "1" });
    assert.deepEqual(wire(variance.rows[0].actual), { num: "200", denom: "1" });
    assert.deepEqual(wire(variance.rows[0].variance), { num: "50", denom: "1" });
    const txs = await store.listTransactions(scope.bookId, { ...scope, statuses: ["posted"], limit: 20 });
    await sub.tagTransactionDimension(driver, store, { ...scope, txId: txs[0].id, costCenterId: cc.id });

    // Scheduled recurring journal: idempotent runs through period gates.
    await store.openPeriod({
      companyId: scope.companyId,
      bookId: scope.bookId,
      name: "2026",
      startDate: "2026-01-01",
      endDate: "2026-12-31",
    });
    const scheduled = await sub.createScheduledTransaction(driver, store, {
      ...scope,
      name: "Monthly parking",
      frequency: "monthly",
      startDate: "2026-03-01",
      template: {
        currencyId: usd.id,
        description: "Monthly parking",
        splits: [
          { accountId: expense.id, value: "25.00" },
          { accountId: cash.id, value: "-25.00" },
        ],
      },
    });
    const firstRun = await sub.runScheduledTransactions(driver, store, { ...scope, asOf: "2026-04-15" });
    assert.equal(firstRun.runs.length, 2);
    const secondRun = await sub.runScheduledTransactions(driver, store, { ...scope, asOf: "2026-04-15" });
    assert.equal(secondRun.runs.length, 0);
    assert.equal((await sub.listScheduledRuns(driver, scope)).length, 2);
    await sub.setScheduledStatus(driver, { ...scope, id: scheduled.id, status: "paused" });
    assert.equal((await sub.getScheduledTransaction(driver, { ...scope, id: scheduled.id })).status, "paused");

    // AI proposal: document ingestion, MFA/SoD gate, posting and WORM seal.
    const sourceText = `Vendor: ${vendor.name}\nDate: 2026-03-05\nTotal: 30.00\nAccount: 5100\n`;
    const ingest = await ai.ingestDocument(driver, store, {
      ...scope,
      filename: "march-receipt.txt",
      mimeType: "text/plain",
      bytes: sourceText,
      createdBy: "ai-ingest",
    });
    assert.equal(ingest.proposal.skillName, "document-ingestion");
    assert.equal(ingest.proposal.proposedPayload.total, "30");
    assert.equal(ingest.proposal.status, "pending");
    assert.equal(ingest.sourceSha256, createHash("sha256").update(sourceText).digest("hex"));
    await assert.rejects(
      () => ai.approveAiProposal(driver, store, { ...scope, proposalId: ingest.proposal.id, approvedBy: "reviewer-1", mfaVerified: false }),
      (error) => error instanceof AccountingError && error.code === "E_MFA_REQUIRED",
    );
    await assert.rejects(
      () => ai.approveAiProposal(driver, store, { ...scope, proposalId: ingest.proposal.id, approvedBy: "ai-ingest", mfaVerified: true }),
      (error) => error instanceof AccountingError && error.code === "E_AUTH_DENIED",
    );
    const approvedAi = await ai.approveAiProposal(driver, store, {
      ...scope,
      proposalId: ingest.proposal.id,
      approvedBy: "controller-mfa",
      mfaVerified: true,
      post: true,
      actorRoles: ["controller"],
    });
    assert.equal(approvedAi.proposal.status, "applied");
    assert.equal(approvedAi.invoice.status, "posted");
    assert.ok(approvedAi.transaction);
    const categorize = await ai.autoCategorizeProposal(driver, store, {
      ...scope,
      description: "Monthly office rent",
      createdBy: "ai-ingest",
      brainPort: createFakeBrainPort({ episodes: [{ id: "e1", subject: "Rent", summary: "Coded to Rent Expense" }] }),
    });
    assert.equal(categorize.skillName, "auto-categorization");
    assert.ok(categorize.proposedPayload.accountId);
    const anomalies = await ai.detectAnomalies(driver, store, { ...scope, createdBy: "ai-ingest" });
    assert.ok(Array.isArray(anomalies));
    const qa = await ai.qaFinancial(driver, store, { ...scope, question: "What is the rent expense balance?" });
    assert.equal(qa.readOnly, true);
    assert.ok(qa.citations.length >= 1);
    const checklist = await ai.monthEndChecklist(driver, store, { ...scope, asOf: "2026-12-31" });
    assert.ok(Array.isArray(checklist.items));
    assert.ok(checklist.items.some((item) => item.id === "worm-pending"));
    const worm = await store.wormStatus(scope);
    assert.equal(worm.enabled, true);
    assert.ok(Number(worm.entries) >= 6);

    return { engine, invoiceCount: (await sub.listInvoices(driver, scope)).length };
  });
}

for (const engine of ENGINES) {
  test(`subledgers AR/AP/bank/FX/budget/schedule/AI scenario on ${engine}`, async (t) => {
    const result = await runSubledgerScenario(engine, t);
    if (!result && !REQUIRE_ALL) t.skip(`${engine} not available`);
    if (result) assert.ok(result.invoiceCount >= 3);
  });
}

async function runFlagshipEmailScenario(engine, t) {
  return withEngine(engine, t, async (driver) => {
    const ctx = await seedScenario(t, driver);
    const { store, scope, usd } = ctx;
    await store.createAccount({
      companyId: scope.companyId,
      bookId: scope.bookId,
      code: "1100",
      name: "Accounts Receivable",
      accountType: "RECEIVABLE",
      commodityId: usd.id,
    }).catch(() => undefined);

    // Inbound mail -> proposal -> MFA/RBAC approval -> posted GL + WORM seal.
    const mailPort = createFakeMailPort();
    const receiptText = "Vendor: Acme Vendor\nDate: 2026-03-05\nTotal: 30.00\nAccount: 5100\n";
    mailPort.queueInbound({
      from: "vendor@example.test",
      subject: "March receipt",
      attachments: [
        {
          filename: "march-receipt.txt",
          mimeType: "text/plain",
          contentBase64: Buffer.from(receiptText, "utf8").toString("base64"),
        },
      ],
    });
    const ingested = await ai.ingestMailInbox(driver, store, {
      companyId: scope.companyId,
      bookId: scope.bookId,
      mailPort,
      createdBy: "mail-intake",
    });
    assert.equal(ingested.messages, 1);
    assert.equal(ingested.proposals.length, 1);
    assert.equal(ingested.proposals[0].sourceAttachmentId !== null, true);
    assert.equal(ingested.proposals[0].status, "pending");
    const approved = await ai.approveAiProposal(driver, store, {
      companyId: scope.companyId,
      bookId: scope.bookId,
      proposalId: ingested.proposals[0].id,
      approvedBy: "controller-mfa",
      mfaVerified: true,
      post: true,
      actorRoles: ["controller"],
    });
    assert.equal(approved.proposal.status, "applied");
    assert.equal(approved.invoice.status, "posted");
    const tb = await store.trialBalanceReport({ companyId: scope.companyId, bookId: scope.bookId, statuses: ["posted"] });
    // Bill posts debit expense 30 and credit AP 30; plus WORM/Tier2 chain entries.
    const status = await store.wormStatus(scope);
    assert.equal(status.enabled, true);
    assert.ok(Number(status.entries) >= 3);
    assert.ok(tb.balanced);
    void ctx;

    // Offline MailPort adapter around sure-mail-model contract.
    const sent = [];
    const modelPort = {
      async sendOutbound(message) {
        sent.push(message);
        return { messageId: "msg-1", size: 10, recipients: [] };
      },
      async listInbound(query) {
        assert.equal(query.hasAttachments, true);
        return [
          {
            id: "in-1",
            accountId: "acct-1",
            folder: "INBOX",
            uid: 1,
            uidvalidity: 1,
            threadId: "t-1",
            messageId: "<m1@example.test>",
            subject: "Receipt",
            from: { name: "Vendor", address: "vendor@example.test" },
            to: [{ address: "ap@example.test" }],
            date: Date.UTC(2026, 2, 5),
            internalDate: Date.UTC(2026, 2, 5),
            size: 10,
            flags: [],
            hasAttachments: true,
            attachmentCount: 1,
          },
        ];
      },
      async getInbound(id) {
        return {
          id,
          accountId: "acct-1",
          folder: "INBOX",
          uid: 1,
          uidvalidity: 1,
          threadId: "t-1",
          messageId: "<m1@example.test>",
          subject: "Receipt",
          from: { name: "Vendor", address: "vendor@example.test" },
          to: [{ address: "ap@example.test" }],
          cc: [],
          inReplyTo: null,
          references: [],
          headers: {},
          date: Date.UTC(2026, 2, 5),
          internalDate: Date.UTC(2026, 2, 5),
          size: 10,
          flags: [],
          hasAttachments: true,
          attachmentCount: 1,
          text: "body",
          html: null,
          attachments: [{ filename: "receipt.txt", contentType: "text/plain", size: 5, partPath: "1" }],
          rawAvailable: false,
        };
      },
      async readInboundAttachments() {
        return [
          {
            filename: "receipt.txt",
            contentType: "text/plain",
            size: 5,
            partPath: "1",
            bytes: new TextEncoder().encode("hello"),
          },
        ];
      },
      async readInboundAttachment() {
        return null;
      },
    };
    const adapter = await ai.createSureMailModelAdapter(modelPort, { accountId: "acct-1" });
    const inbound = await adapter.ingest();
    assert.equal(inbound.length, 1);
    assert.equal(inbound[0].attachments[0].sha256, createHash("sha256").update("hello").digest("hex"));
    const outbound = await adapter.send({
      from: "billing@example.test",
      to: "customer@example.test",
      subject: "Invoice",
      text: "Thanks",
      attachments: [{ filename: "invoice.txt", mimeType: "text/plain", contentBase64: Buffer.from("doc").toString("base64") }],
    });
    assert.equal(outbound.messageId, "msg-1");
    assert.equal(sent.length, 1);

    // Invoice email path is gated by injected MailPort; no SMTP duplication.
    const customer = await sub.createCustomer(driver, store, {
      companyId: scope.companyId,
      bookId: scope.bookId,
      name: "Email Customer",
    });
    const arAccount = await store.createAccount({
      companyId: scope.companyId,
      bookId: scope.bookId,
      code: "1101",
      name: "AR control",
      accountType: "RECEIVABLE",
      commodityId: usd.id,
    }).catch(() => undefined);
    const revenue = (await store.listAccounts(scope.bookId, { companyId: scope.companyId })).find((a) => a.code === "4020");
    const invoice = await sub.createInvoice(driver, store, {
      companyId: scope.companyId,
      bookId: scope.bookId,
      docType: "invoice",
      number: "EMAIL-INV-1",
      contactId: customer.id,
      issueDate: "2026-04-01",
      currencyId: usd.id,
      lines: [{ description: "Service", accountId: revenue.id, amount: "10.00" }],
      createdBy: "bookkeeper-1",
    });
    await sub.approveInvoice(driver, store, { ...scope, id: invoice.invoice.id, approvedBy: "controller-1" });
    const emailed = await ai.emailInvoice(driver, store, {
      ...scope,
      invoiceId: invoice.invoice.id,
      from: "billing@example.test",
      to: "customer@example.test",
      mailPort,
    });
    assert.equal(emailed.invoiceStatus, "approved");
    assert.equal(mailPort.sent.length, 1);
    await assert.rejects(
      () =>
        ai.emailInvoice(driver, store, {
          ...scope,
          invoiceId: invoice.invoice.id,
          from: "billing@example.test",
          to: "customer@example.test",
        }),
      (error) => error instanceof AccountingError && error.code === "E_MAIL_DISABLED",
    );
    void arAccount;
    return { engine };
  });
}

for (const engine of ENGINES) {
  test(`flagship offline mail -> AI proposal -> MFA/RBAC approve -> GL + WORM seal + mail adapter on ${engine}`, async (t) => {
    const result = await runFlagshipEmailScenario(engine, t);
    if (!result && !REQUIRE_ALL) t.skip(`${engine} not available`);
  });
}

test("bank statement clean-room parsers: OFX/QFX/QIF/CSV/MT940 and malformed fail-closed", () => {
  const ofx = `<OFX><BANKTRANLIST>
    <STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260115<TRNAMT>-12.50<FITID>a1<NAME>Coffee Shop</STMTTRN>
    <STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20260120<TRNAMT>100.00<FITID>a2<NAME>Refund</STMTTRN>
  </BANKTRANLIST><LEDGERBAL><BAL>87.50<DTASOF>20260121</LEDGERBAL></OFX>`;
  const parsedOfx = parseBankStatement("ofx", ofx);
  assert.equal(parsedOfx.lines.length, 2);
  assert.deepEqual(wire(parsedOfx.lines[0].amount), { num: "-25", denom: "2" });
  assert.equal(parsedOfx.format, "ofx");
  assert.deepEqual(wire(parsedOfx.endingBalance), { num: "175", denom: "2" });

  const qfx = `<OFX><STMTTRN><DTPOSTED>20260201<TRNAMT>25.00<FITID>q1<NAME>QFX</STMTTRN></OFX>`;
  const parsedQfx = parseBankStatement("qfx", qfx);
  assert.equal(parsedQfx.format, "qfx");
  assert.equal(parsedQfx.lines.length, 1);

  const qif = `!Type:Bank\nD01/15/2026\nT-12.34\nPPayee\nMMemo\n^`;
  const parsedQif = parseBankStatement("qif", qif);
  assert.equal(parsedQif.lines[0].date, "2026-01-15");
  assert.deepEqual(wire(parsedQif.lines[0].amount), { num: "-617", denom: "50" });

  const csv = `Date,Description,Amount,Reference,FITID\n2026-01-15,"Coffee, Inc",-12.34,R1,F1\n`;
  const parsedCsv = parseBankStatement("csv", csv);
  assert.equal(parsedCsv.lines[0].description, "Coffee, Inc");
  assert.equal(parsedCsv.lines[0].reference, "R1");
  assert.equal(parsedCsv.lines[0].fitid, "F1");

  const mt940 = `:20:STMT\n:60F:C260115USD100,00\n:61:260115C100,00NTRFNONREF\n:86:Wire deposit\n:62F:C260115USD200,00`;
  const parsedMt = parseBankStatement("mt940", mt940);
  assert.equal(parsedMt.lines.length, 1);
  assert.deepEqual(wire(parsedMt.lines[0].amount), { num: "100", denom: "1" });
  assert.deepEqual(wire(parsedMt.endingBalance), { num: "200", denom: "1" });

  assert.throws(() => parseBankStatement("ofx", "<OFX><STMTTRN><DTPOSTED>20260115<TRNAMT>not-a-number</STMTTRN>"), (error) => error.code === "E_BANK_IMPORT_INVALID");
  assert.throws(() => parseBankStatement("csv", "Date,Description,Amount\n2026-02-30,Bad,1.00\n"), (error) => error.code === "E_BANK_IMPORT_INVALID");
  assert.throws(() => parseBankStatement("qif", "D01/15/2026\n^"), (error) => error.code === "E_BANK_IMPORT_INVALID");
  assert.throws(() => parseBankStatement("csx", "a,b,c"), (error) => error.code === "E_BANK_IMPORT_INVALID");
  assert.throws(() => parseBankStatement("csv", "Date,Description,Amount\n2026-01-01,a,1\n2026-01-02,b,2\n".replaceAll("\n", "\0")), (error) => error.code === "E_BANK_IMPORT_INVALID");
  assert.throws(() => parseBankStatement("ofx", Buffer.alloc(9 * 1024 * 1024, 65)), (error) => error.code === "E_BANK_IMPORT_INVALID");
});
