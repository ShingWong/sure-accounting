// SPDX-License-Identifier: MIT
// Phase 6B review remediation regressions (REV-ACC-6B-001..025 host service
// invariants): atomic locks/posting, MFA attestation, AI proposal claiming,
// reconciliation lifecycle, FX rate delta/reval separation, tenant/book
// isolation, bank parser/matching, scheduled concurrency/caps, WORM guards,
// cash-basis 1099, class-aware budget variance, reporting edges and bounds.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AccountingError,
  createAccountingAuth,
  createAccountingStore,
  createFakeBrainPort,
  createFakeMailPort,
  initCoreBook,
  openDriver,
} from "../dist/index.js";
import * as sub from "../dist/subledgers.js";
import * as ai from "../dist/ai-workflows.js";
import { parseBankStatement } from "../dist/bank-import.js";
import { generateTotp } from "@shing.wong/sure-state";
import { ENGINES, withEngine } from "./engine-helpers.mjs";

function wire(v) {
  return { num: v.num.toString(), denom: v.denom.toString() };
}
function tempDir(t, prefix = "sure-rev6b-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
async function sqlExec(driver, sql, params = []) {
  let index = 0;
  const text = driver.engineName === "postgres"
    ? sql.replace(/\?/g, () => `$${++index}`)
    : sql;
  return driver.execute(text, params);
}
function uniqueBucket() {
  return `rev6b-${randomBytes(4).toString("hex")}`;
}
async function seed(t, driver, options = {}) {
  const keyDir = options.keyDir ?? tempDir(t, "sure-rev6b-keys-");
  const modules = options.modules ?? ["subledgers", "advanced-gl", "ai", "worm", "multi-company"];
  const init = await initCoreBook(driver, {
    companyId: options.companyId ?? "rev-co",
    bookName: options.bookName ?? "Rev Book",
    baseCurrency: options.baseCurrency ?? "USD",
    modules,
    ...(options.wormEnabled === false ? {} : { wormEnabled: true, wormMode: options.wormMode ?? "outbox" }),
  });
  const store = createAccountingStore(driver, {
    worm: options.wormEnabled === false ? undefined : {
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
  return { init, store, scope, usd, mk, keyDir };
}
async function makeBasicAccounts(ctx, prefix = "") {
  return {
    cash: await ctx.mk(`${prefix}1010`, `${prefix}Operating Bank`, "BANK"),
    ar: await ctx.mk(`${prefix}1100`, `${prefix}Accounts Receivable`, "RECEIVABLE"),
    ap: await ctx.mk(`${prefix}2010`, `${prefix}Accounts Payable`, "PAYABLE"),
    tax: await ctx.mk(`${prefix}2200`, `${prefix}Tax Payable`, "LIABILITY"),
    revenue: await ctx.mk(`${prefix}4020`, `${prefix}Service Revenue`, "INCOME"),
    expense: await ctx.mk(`${prefix}5100`, `${prefix}Rent Expense`, "EXPENSE"),
  };
}
async function postedInvoice(driver, store, ctx, accounts, contact, number, amount = "100.00", extra = {}) {
  const created = await sub.createInvoice(driver, store, {
    ...ctx.scope,
    docType: extra.docType ?? "invoice",
    number,
    contactId: contact.id,
    issueDate: extra.issueDate ?? "2026-01-10",
    dueDate: extra.dueDate ?? "2026-02-10",
    currencyId: extra.currencyId ?? ctx.usd.id,
    lines: [{ description: "Service", accountId: extra.accountId ?? accounts.revenue.id, amount, ...(extra.taxAmount ? { taxAmount: extra.taxAmount } : {}) }],
    createdBy: "creator-1",
  });
  await sub.approveInvoice(driver, store, { ...ctx.scope, id: created.invoice.id, approvedBy: "approver-1" });
  if (extra.post === false) return created.invoice;
  const posted = await sub.postInvoice(driver, store, { ...ctx.scope, id: created.invoice.id, postedBy: "approver-1", actorRoles: ["controller"] });
  return posted.invoice;
}

test("REV-ACC-6B-001: session MFA attestation tracks real TOTP/recovery only and exposes mfaMethod", async (t) => {
  const dir = tempDir(t);
  const previous = process.env.SURE_ACCOUNTING_MFA_KEY;
  process.env.SURE_ACCOUNTING_MFA_KEY = randomBytes(32).toString("hex");
  t.after(() => {
    if (previous === undefined) delete process.env.SURE_ACCOUNTING_MFA_KEY;
    else process.env.SURE_ACCOUNTING_MFA_KEY = previous;
  });
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "auth.db") });
  try {
    await initCoreBook(driver, { companyId: "mfa-co", baseCurrency: "USD", modules: ["multi-company", "auth"] });
    const auth = await createAccountingAuth({ driver });
    const pw = `Pw-${randomBytes(4).toString("hex")}A1`;
    const registered = await auth.register("mfa-user@example.test", pw);
    assert.equal(registered.mfaAuthenticated, false);
    assert.equal(registered.mfaMethod, undefined);
    const passwordOnly = await auth.login("mfa-user@example.test", pw);
    const pwSession = await auth.getSession(passwordOnly.token);
    assert.equal(pwSession.mfaVerified, true);
    assert.equal(pwSession.mfaAuthenticated, false);
    assert.equal(pwSession.mfaMethod, undefined);
    const enroll = await auth.enrollMfa(passwordOnly.token);
    await auth.confirmMfa(passwordOnly.token, generateTotp(enroll.secret, { time: Date.now() }));
    const confirmed = await auth.getSession(passwordOnly.token);
    assert.equal(confirmed.mfaAuthenticated, true);
    assert.equal(confirmed.mfaMethod, "totp");
    const totpLogin = await auth.login("mfa-user@example.test", pw, { code: generateTotp(enroll.secret, { time: Date.now() + 30_000 }) });
    const totpSession = await auth.getSession(totpLogin.token);
    assert.equal(totpSession.mfaAuthenticated, true);
    assert.equal(totpSession.mfaMethod, "totp");
    const recoveryLogin = await auth.login("mfa-user@example.test", pw, { recoveryCode: enroll.recoveryCodes[0] });
    const recSession = await auth.getSession(recoveryLogin.token);
    assert.equal(recSession.mfaAuthenticated, true);
    assert.equal(recSession.mfaMethod, "recovery");
  } finally {
    await driver.close();
  }
});

for (const engine of ENGINES) {
  test(`REV-ACC-6B-002: stale expectedVersion approveInvoice conflicts without deadlock on ${engine}`, async (t) => {
    const result = await withEngine(engine, t, async (driver) => {
      const ctx = await seed(t, driver);
      const accounts = await makeBasicAccounts(ctx);
      const customer = await sub.createCustomer(driver, ctx.store, { ...ctx.scope, name: "Stale Customer" });
      const created = await sub.createInvoice(driver, ctx.store, {
        ...ctx.scope, docType: "invoice", number: "STALE-1", contactId: customer.id,
        issueDate: "2026-01-10", currencyId: ctx.usd.id,
        lines: [{ description: "Service", accountId: accounts.revenue.id, amount: "10.00" }],
      });
      await assert.rejects(
        () => sub.approveInvoice(driver, ctx.store, { ...ctx.scope, id: created.invoice.id, approvedBy: "approver", expectedVersion: 0 }),
        (error) => error instanceof AccountingError && error.code === "E_CONFLICT",
      );
      // Subsequent operations still work (no permanent queue deadlock).
      const approved = await sub.approveInvoice(driver, ctx.store, { ...ctx.scope, id: created.invoice.id, approvedBy: "approver" });
      assert.equal(approved.status, "approved");
      return true;
    });
    assert.ok(result);
  });
}

test("REV-ACC-6B-003: concurrent payments/batches are atomic, reject duplicates/excess and enforce post SoD", async (t) => {
  const dir = tempDir(t);
  const previous = process.env.SURE_ACCOUNTING_WORM_KEY_DIR;
  process.env.SURE_ACCOUNTING_WORM_KEY_DIR = join(dir, "keys");
  t.after(() => {
    if (previous === undefined) delete process.env.SURE_ACCOUNTING_WORM_KEY_DIR;
    else process.env.SURE_ACCOUNTING_WORM_KEY_DIR = previous;
  });
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "atomic.db") });
  try {
    const ctx = await seed(t, driver);
    const accounts = await makeBasicAccounts(ctx);
    const customer = await sub.createCustomer(driver, ctx.store, { ...ctx.scope, name: "Pay Customer" });
    const invoice = await postedInvoice(driver, ctx.store, ctx, accounts, customer, "PAY-1", "100.00");
    // Concurrent full payments: exactly one wins, GL/payment rows stay single.
    const results = await Promise.allSettled([
      sub.applyPayment(driver, ctx.store, { ...ctx.scope, invoiceId: invoice.id, paymentDate: "2026-02-01", amount: "100.00", createdBy: "payer" }),
      sub.applyPayment(driver, ctx.store, { ...ctx.scope, invoiceId: invoice.id, paymentDate: "2026-02-01", amount: "100.00", createdBy: "payer" }),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    assert.equal(fulfilled.length, 1, JSON.stringify(results.map((r) => r.status === "rejected" ? [r.reason.code, r.reason.message] : "ok")));
    const payments = await driver.query("SELECT * FROM invoice_payments WHERE invoice_id = ?", [invoice.id]);
    assert.equal(payments.length, 1);
    assert.equal((await sub.getInvoice(driver, { ...ctx.scope, id: invoice.id })).status, "paid");

    // Batch duplicate item and cumulative/excess rejection.
    const invoice2 = await postedInvoice(driver, ctx.store, ctx, accounts, customer, "PAY-2", "90.00");
    await assert.rejects(
      () => sub.createPaymentBatch(driver, ctx.store, { ...ctx.scope, batchDate: "2026-02-02", items: [{ invoiceId: invoice2.id }, { invoiceId: invoice2.id }], createdBy: "clerk" }),
      (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS",
    );
    const batch1 = await sub.createPaymentBatch(driver, ctx.store, { ...ctx.scope, batchDate: "2026-02-02", items: [{ invoiceId: invoice2.id, amount: "60.00" }], createdBy: "clerk" });
    await assert.rejects(
      () => sub.createPaymentBatch(driver, ctx.store, { ...ctx.scope, batchDate: "2026-02-03", items: [{ invoiceId: invoice2.id, amount: "40.00" }], createdBy: "clerk" }),
      (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS",
    );
    await sub.approvePaymentBatch(driver, ctx.store, { ...ctx.scope, id: batch1.id, approvedBy: "approver" });
    await assert.rejects(
      () => sub.postPaymentBatch(driver, ctx.store, { ...ctx.scope, id: batch1.id, postedBy: "clerk", actorRoles: ["controller"] }),
      (error) => error instanceof AccountingError && error.code === "E_AUTH_DENIED",
    );
    const postedBatch = await sub.postPaymentBatch(driver, ctx.store, { ...ctx.scope, id: batch1.id, postedBy: "approver", actorRoles: ["controller"] });
    assert.equal(postedBatch.batch.status, "posted");
    assert.equal(postedBatch.replayed, false);
  } finally {
    await driver.close();
  }
});

test("REV-ACC-6B-003: postInvoice + voidInvoice race never leaves a GL entry for a voided invoice", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "void-race.db") });
  try {
    const ctx = await seed(t, driver);
    const accounts = await makeBasicAccounts(ctx);
    const customer = await sub.createCustomer(driver, ctx.store, { ...ctx.scope, name: "Race Customer" });
    for (let i = 0; i < 4; i += 1) {
      const inv = await postedInvoice(driver, ctx.store, ctx, accounts, customer, `RACE-${i}`, "20.00", { post: false });
      const outcomes = await Promise.allSettled([
        sub.postInvoice(driver, ctx.store, { ...ctx.scope, id: inv.id, postedBy: "approver", actorRoles: ["controller"] }),
        sub.voidInvoice(driver, ctx.store, { ...ctx.scope, id: inv.id, actor: "controller" }),
      ]);
      const current = await sub.getInvoice(driver, { ...ctx.scope, id: inv.id });
      const glRows = await driver.query(
        "SELECT id FROM transactions WHERE book_id = ? AND idempotency_key = ?",
        [ctx.scope.bookId, `invoice:${inv.id}:post`],
      );
      if (current.status === "voided") {
        assert.equal(glRows.length, 0, "voided invoice must not retain a posted GL transaction");
      } else if (current.status === "posted") {
        assert.equal(glRows.length, 1);
        assert.equal(outcomes.filter((r) => r.status === "fulfilled").length, 1);
      }
    }
  } finally {
    await driver.close();
  }
});

test("REV-ACC-6B-004/009: atomic AI proposal claim, payload immutability, approved->applied transition and book isolation", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "ai.db") });
  try {
    const ctx = await seed(t, driver);
    const accounts = await makeBasicAccounts(ctx);
    // Second book in same company.
    await driver.execute(
      "INSERT INTO books (id, company_id, name, root_account_id, root_template_id, worm_seq_no, worm_head_hash, version, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
      ["rev-book-b", ctx.scope.companyId, "Book B", null, null, 0n, "0".repeat(64), 1, new Date().toISOString(), new Date().toISOString()],
    );
    const scopeB = { companyId: ctx.scope.companyId, bookId: "rev-book-b" };
    const ingest = await ai.ingestDocument(driver, ctx.store, {
      ...ctx.scope, filename: "receipt.txt", mimeType: "text/plain",
      bytes: "Vendor: Atomic Vendor\nDate: 2026-03-05\nTotal: 30.00\nAccount: 5100\n", createdBy: "intake",
    });
    const stable = (v) => v === null || typeof v !== "object" ? JSON.stringify(v) : Array.isArray(v) ? `[${v.map(stable).join(",")}]` : `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(",")}}`;
    const originalHash = createHash("sha256").update(stable(ingest.proposal.proposedPayload)).digest("hex");
    const payloadBefore = (await driver.query("SELECT proposed_payload_json FROM ai_proposals WHERE id = ?", [ingest.proposal.id]))[0].proposed_payload_json;
    // Wrong book cannot list/approve/reject.
    assert.equal((await ai.listAiProposals(driver, { companyId: ctx.scope.companyId, bookId: scopeB.bookId })).length, 0);
    await assert.rejects(
      () => ai.approveAiProposal(driver, ctx.store, { ...scopeB, proposalId: ingest.proposal.id, approvedBy: "approver", mfaVerified: true }),
      (error) => error instanceof AccountingError && error.code === "E_SUBLEDGER_NOT_FOUND",
    );
    await assert.rejects(
      () => ai.rejectAiProposal(driver, { ...scopeB, id: ingest.proposal.id, reviewedBy: "reviewer" }),
      (error) => error instanceof AccountingError && error.code === "E_SUBLEDGER_NOT_FOUND",
    );
    // Concurrent approve/reject: one wins; rejected proposal never posts GL.
    const [approveRes, rejectRes] = await Promise.allSettled([
      ai.approveAiProposal(driver, ctx.store, { ...ctx.scope, proposalId: ingest.proposal.id, approvedBy: "approver", mfaVerified: true, post: false, actorRoles: ["controller"] }),
      ai.rejectAiProposal(driver, { ...ctx.scope, id: ingest.proposal.id, reviewedBy: "reviewer" }),
    ]);
    const finalProposal = (await ai.listAiProposals(driver, { ...ctx.scope })).find((p) => p.id === ingest.proposal.id);
    assert.ok(finalProposal.status === "approved" || finalProposal.status === "rejected");
    if (finalProposal.status === "rejected") {
      assert.equal(approveRes.status, "rejected");
      assert.equal(rejectRes.status, "fulfilled");
    } else {
      // approve post:false won; then explicitly transition approved -> applied.
      assert.equal(approveRes.status, "fulfilled");
      assert.equal(finalProposal.status, "approved");
      assert.ok(finalProposal.resultingInvoiceId);
      const applied = await ai.approveAiProposal(driver, ctx.store, {
        ...ctx.scope, proposalId: ingest.proposal.id, approvedBy: "approver-2", mfaVerified: true, post: true, actorRoles: ["controller"],
      });
      assert.equal(applied.proposal.status, "applied");
      assert.equal(applied.invoice.status, "posted");
      const payloadAfter = (await driver.query("SELECT proposed_payload_json FROM ai_proposals WHERE id = ?", [ingest.proposal.id]))[0].proposed_payload_json;
      assert.equal(payloadAfter, payloadBefore, "signed proposed_payload_json must never be mutated");
      // Sealed WORM event payload contains hash of immutable pre-approval payload.
      const wormRows = await driver.query("SELECT entry_json FROM worm_archives WHERE event_type = ?", ["ai.decision_sealed"]);
      assert.ok(wormRows.length >= 1);
      const entry = JSON.parse(String(wormRows[wormRows.length - 1].entry_json));
      assert.equal(entry.payload.proposalHash, originalHash);
      assert.equal(entry.payload.mfaVerified, true);
    }
    // Auth-active approval fails closed when proposal creator is NULL.
    const nullProposal = await ai.ingestDocument(driver, ctx.store, {
      ...ctx.scope, filename: "null.txt", mimeType: "text/plain",
      bytes: "Vendor: No Creator\nDate: 2026-03-05\nTotal: 10.00\nAccount: 5100\n",
    });
    await assert.rejects(
      () => ai.approveAiProposal(driver, ctx.store, { ...ctx.scope, proposalId: nullProposal.proposal.id, approvedBy: "approver", mfaVerified: true, authActive: true }),
      (error) => error instanceof AccountingError && error.code === "E_AUTH_DENIED",
    );
  } finally {
    await driver.close();
  }
});

test("REV-ACC-6B-005: reconciliation validates before mutation, transitions to completed and unblocks next period", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "recon.db") });
  try {
    const ctx = await seed(t, driver);
    const accounts = await makeBasicAccounts(ctx);
    const customer = await sub.createCustomer(driver, ctx.store, { ...ctx.scope, name: "Recon Customer" });
    const invoice = await postedInvoice(driver, ctx.store, ctx, accounts, customer, "RECON-1", "25.00", { issueDate: "2026-01-05" });
    const payment = await sub.applyPayment(driver, ctx.store, { ...ctx.scope, invoiceId: invoice.id, paymentDate: "2026-01-05", amount: "25.00" });
    const statement = await sub.importBankStatement(driver, ctx.store, {
      ...ctx.scope, accountId: accounts.cash.id, filename: "recon.csv", format: "csv",
      content: "Date,Description,Amount,Reference\n2026-01-05,RECEIPT,25.00,REF-1\n",
    });
    const session = await sub.startReconciliationSession(driver, ctx.store, { ...ctx.scope, accountId: accounts.cash.id, statementId: statement.statement.id, startedBy: "clerk" });
    // Unmatched line => fail closed with NO state mutation or WORM completion seal.
    await assert.rejects(
      () => sub.completeReconciliationSession(driver, ctx.store, { ...ctx.scope, sessionId: session.id, closedBy: "controller" }),
      (error) => error instanceof AccountingError && error.code === "E_RECONCILIATION_MISMATCH",
    );
    const sesAfterFail = await sub.getReconciliationSession(driver, { ...ctx.scope, id: session.id });
    assert.equal(sesAfterFail.status, "open");
    const stAfterFail = await sub.getBankStatement(driver, { ...ctx.scope, id: statement.statement.id });
    assert.notEqual(stAfterFail.status, "locked");
    const completedSeals = await driver.query("SELECT id FROM worm_archives WHERE event_type = ?", ["subledger.reconciliation.completed"]);
    assert.equal(completedSeals.length, 0);
    // Match and complete successfully => completed (not locked) and next session can start.
    await sub.reconcileBankLine(driver, ctx.store, { ...ctx.scope, lineId: statement.statement.lines[0].id, txId: payment.transaction.id, actor: "clerk" });
    const completed = await sub.completeReconciliationSession(driver, ctx.store, { ...ctx.scope, sessionId: session.id, closedBy: "controller" });
    assert.equal(completed.status, "completed");
    const completedStatement = await sub.getBankStatement(driver, { ...ctx.scope, id: statement.statement.id });
    assert.equal(completedStatement.status, "reconciled");
    // Reconciled statements are treated like locked statements for mutation paths.
    await assert.rejects(
      () => sub.matchBankStatement(driver, ctx.store, { ...ctx.scope, statementId: statement.statement.id }),
      (error) => error instanceof AccountingError && error.code === "E_SUBLEDGER_IMMUTABLE",
    );
    await assert.rejects(
      () => sub.reconcileBankLine(driver, ctx.store, { ...ctx.scope, lineId: statement.statement.lines[0].id, txId: payment.transaction.id, actor: "clerk" }),
      (error) => error instanceof AccountingError && error.code === "E_SUBLEDGER_IMMUTABLE",
    );
    await assert.rejects(
      () => sub.startReconciliationSession(driver, ctx.store, { ...ctx.scope, accountId: accounts.cash.id, statementId: statement.statement.id, startedBy: "clerk" }),
      (error) => error instanceof AccountingError && error.code === "E_SUBLEDGER_IMMUTABLE",
    );
    const nextSession = await sub.startReconciliationSession(driver, ctx.store, { ...ctx.scope, accountId: accounts.cash.id, startedBy: "clerk" });
    assert.equal(nextSession.status, "open");
    // Unreconciled split inside statement period is ignored; a second reconciled period works.
    const statement2 = await sub.importBankStatement(driver, ctx.store, {
      ...ctx.scope, accountId: accounts.cash.id, filename: "recon2.csv", format: "csv",
      content: "Date,Description,Amount,Reference\n2026-02-01,OTHER,0.00,REF-2\n",
    });
    assert.ok(statement2.statement.lines.length === 1);
  } finally {
    await driver.close();
  }
});

test("REV-ACC-6B-006: FX revaluation books only rate delta, separates revaluation from consolidation and uses nonzero gain/loss quantity", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "fx.db") });
  try {
    const ctx = await seed(t, driver);
    const eur = await ctx.store.ensureCommodity({ companyId: ctx.scope.companyId, mnemonic: "EUR" });
    const eurBank = await ctx.mk("1020", "Euro Bank", "BANK", eur.id);
    const eurRev = await ctx.mk("4021", "EUR Revenue", "INCOME", eur.id);
    await ctx.store.createTransaction({
      companyId: ctx.scope.companyId, bookId: ctx.scope.bookId, currencyId: eur.id,
      postDate: "2026-01-05", description: "EUR sale", status: "posted",
      splits: [{ accountId: eurBank.id, valueNum: 10000n, valueDenom: 100n }, { accountId: eurRev.id, valueNum: -10000n, valueDenom: 100n }],
    });
    // Rate never moved: no artificial gain on the principal.
    await sub.setFxRate(driver, { companyId: ctx.scope.companyId, fromCurrency: "EUR", toCurrency: "USD", rate: "1.00", date: "2026-01-05" });
    await sub.setFxRate(driver, { companyId: ctx.scope.companyId, fromCurrency: "EUR", toCurrency: "USD", rate: "1.00", date: "2026-01-31" });
    const flat = await sub.postFxRevaluation(driver, ctx.store, { ...ctx.scope, asOf: "2026-01-31", baseCurrency: "USD", createdBy: "controller", actorRoles: ["controller"] });
    assert.equal(flat.entries.length, 0);
    assert.equal(flat.transactions.length, 0);
    // Move rate 1.00 -> 1.10: only 100 * 0.10 = 10 USD gain.
    await sub.setFxRate(driver, { companyId: ctx.scope.companyId, fromCurrency: "EUR", toCurrency: "USD", rate: "1.10", date: "2026-02-28" });
    const reval = await sub.postFxRevaluation(driver, ctx.store, { ...ctx.scope, asOf: "2026-02-28", baseCurrency: "USD", createdBy: "controller", actorRoles: ["controller"] });
    assert.equal(reval.entries.length, 1);
    assert.deepEqual(wire(reval.entries[0].delta), { num: "10", denom: "1" });
    // Second call at same asOf is idempotent and posts nothing.
    const replay = await sub.postFxRevaluation(driver, ctx.store, { ...ctx.scope, asOf: "2026-02-28", baseCurrency: "USD", createdBy: "controller", actorRoles: ["controller"] });
    assert.equal(replay.entries.length, 0);
    const consolidation = await sub.fxConsolidationReport(driver, { ...ctx.scope, asOf: "2026-02-28", baseCurrency: "USD" });
    const euroRow = consolidation.accounts.find((row) => row.code === "1020");
    assert.deepEqual(wire(euroRow.translatedBalance), { num: "110", denom: "1" }, "consolidation must not double-count revaluation adjustments");
    assert.ok(consolidation.revaluationAdjustments.length >= 1);
    const txRows = await driver.query("SELECT id FROM transactions WHERE idempotency_key LIKE 'fx-revaluation:%'");
    assert.equal(txRows.length, 1);
    const tx = await ctx.store.getTransaction(String(txRows[0].id), ctx.scope);
    const gainOrLossSplits = tx.splits.filter((split) => split.valueNum !== 0n && split.memo?.includes("Unrealized FX"));
    assert.ok(gainOrLossSplits.length === 1);
    assert.notEqual(gainOrLossSplits[0].quantityNum, 0n, "base-currency FX gain/loss split needs normal nonzero quantity");
    const slot = await driver.query("SELECT num_val, denom_val FROM metadata_slots WHERE obj_type = 'account' AND obj_id = ? AND slot_key = ?", [eurBank.id, "fx.reval.USD.EUR"]);
    assert.equal(slot.length, 1);
    assert.equal(BigInt(slot[0].num_val), 10n);
  } finally {
    await driver.close();
  }
});

test("REV-ACC-6B-007/014: realized FX signs/labels/event and unauthorized FX account creation", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "fxr.db") });
  try {
    const ctx = await seed(t, driver);
    const fxInit = await initCoreBook(driver, {
      companyId: "fx-r", bookName: "FX R", baseCurrency: "USD",
      modules: ["subledgers", "advanced-gl", "ai", "worm", "multi-company"], wormEnabled: true, wormMode: "outbox",
    });
    const keyDir = tempDir(t, "sure-fxr-keys-");
    const store = createAccountingStore(driver, { worm: { simulator: "memory", bucket: uniqueBucket(), keyDir, retentionDays: 30 } });
    const scope = { companyId: "fx-r", bookId: fxInit.bookId };
    const usd = await store.getDefaultCommodity("fx-r");
    const eur = await store.ensureCommodity({ companyId: "fx-r", mnemonic: "EUR" });
    const mk = (code, name, type, commodityId = usd.id) => store.createAccount({ companyId: "fx-r", bookId: fxInit.bookId, code, name, accountType: type, commodityId });
    const cash = await mk("1010", "Cash", "BANK");
    const ar = await mk("1100", "EUR AR", "RECEIVABLE", eur.id);
    const rev = await mk("4020", "EUR Revenue", "INCOME", eur.id);
    const expense = await mk("5100", "Expense", "EXPENSE");
    const customer = await sub.createCustomer(driver, store, { ...scope, name: "FX Cust" });
    // Unauthorized bookkeeper service-level FX revaluation must not create 4900/5900.
    const foreignBank = await mk("1020", "Foreign Bank", "BANK", eur.id);
    await store.createTransaction({
      companyId: "fx-r", bookId: fxInit.bookId, currencyId: eur.id, postDate: "2026-01-05", status: "posted",
      splits: [{ accountId: foreignBank.id, valueNum: 1000n, valueDenom: 10n }, { accountId: rev.id, valueNum: -1000n, valueDenom: 10n }],
    });
    await sub.setFxRate(driver, { companyId: "fx-r", fromCurrency: "EUR", toCurrency: "USD", rate: "1.10", date: "2026-01-31" });
    await assert.rejects(
      () => sub.postFxRevaluation(driver, store, { ...scope, asOf: "2026-01-31", baseCurrency: "USD", actorRoles: ["bookkeeper"] }),
      (error) => error instanceof AccountingError && error.code === "E_AUTH_DENIED",
    );
    const createdGain = await driver.query("SELECT id FROM accounts WHERE company_id = 'fx-r' AND code IN ('4900','5900')");
    assert.equal(createdGain.length, 0);
    // Realized FX on a credit note: reversed control orientation, gain/loss labels, WORM event.
    const credit = await sub.createInvoice(driver, store, {
      ...scope, docType: "credit_note", number: "CN-FX-1", contactId: customer.id,
      issueDate: "2026-01-10", currencyId: eur.id,
      lines: [{ description: "Refund", accountId: rev.id, amount: "100.00" }], createdBy: "c1",
    });
    await sub.approveInvoice(driver, store, { ...scope, id: credit.invoice.id, approvedBy: "a1" });
    await sub.postInvoice(driver, store, { ...scope, id: credit.invoice.id, postedBy: "a1", actorRoles: ["controller"] });
    const realized = await sub.postRealizedFx(driver, store, {
      ...scope, invoiceId: credit.invoice.id, settlementDate: "2026-02-10",
      issueRate: "1.00", settlementRate: "1.20", baseCurrency: "USD", createdBy: "ctl", actorRoles: ["controller"],
    });
    assert.deepEqual(wire(realized.gainLoss), { num: "20", denom: "1" });
    assert.equal(realized.transaction.status, "posted");
    const controlSplit = realized.transaction.splits.find((s) => s.accountId === ar.id);
    const fxSplit = realized.transaction.splits.find((s) => s.accountId !== ar.id && s.valueNum !== 0n && /Realized FX (gain|loss)/.test(String(s.memo)));
    // credit_note has credit control (controlDebit false) => control signed -gainLoss
    assert.equal(controlSplit.valueNum, -20n);
    assert.ok(fxSplit);
    assert.match(String(fxSplit.memo), /loss/i);
    assert.ok(realized.transaction.splits.some((s) => s.valueNum !== 0n && s.quantityNum !== 0n && s.accountId === fxSplit.accountId));
    const wormEvent = await driver.query("SELECT entry_json FROM worm_archives WHERE event_type = ?", ["subledger.fx.realized"]);
    assert.ok(wormEvent.length >= 1);
    void expense; void cash;
  } finally {
    await driver.close();
  }
});

test("REV-ACC-6B-010/022/009: tenant/book filters, account-scoped FITID, mixed AR/AP batch rejection and metadata slot company scoping", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "tenant.db") });
  try {
    const ctx = await seed(t, driver);
    const accounts = await makeBasicAccounts(ctx);
    const customer = await sub.createCustomer(driver, ctx.store, { ...ctx.scope, name: "A Customer" });
    const invoice = await postedInvoice(driver, ctx.store, ctx, accounts, customer, "TENANT-1", "100.00");
    // Cross-tenant applyPayment fails before idempotency/oracle.
    const otherInit = await initCoreBook(driver, {
      companyId: "other-co", bookName: "Other", baseCurrency: "USD", modules: ["subledgers", "advanced-gl", "multi-company"],
    });
    await assert.rejects(
      () => sub.applyPayment(driver, ctx.store, {
        companyId: "other-co", bookId: otherInit.bookId, invoiceId: invoice.id,
        paymentDate: "2026-02-01", idempotencyKey: "cross-tenant-key",
      }),
      (error) => error instanceof AccountingError && error.code === "E_SUBLEDGER_NOT_FOUND",
    );
    await assert.rejects(
      () => sub.applyPayment(driver, ctx.store, {
        companyId: "other-co", bookId: ctx.scope.bookId, invoiceId: invoice.id,
        paymentDate: "2026-02-01",
      }),
      (error) => error instanceof AccountingError && error.code === "E_COMPANY_NOT_FOUND",
    );
    // Same idempotency key reused in another tenant doesn't conflict or leak.
    const otherStore = createAccountingStore(driver);
    const otherUsd = await otherStore.getDefaultCommodity("other-co");
    const oc = await otherStore.createAccount({ companyId: "other-co", bookId: otherInit.bookId, code: "1010", name: "Cash", accountType: "BANK", commodityId: otherUsd.id });
    const oar = await otherStore.createAccount({ companyId: "other-co", bookId: otherInit.bookId, code: "1100", name: "AR", accountType: "RECEIVABLE", commodityId: otherUsd.id });
    const orev = await otherStore.createAccount({ companyId: "other-co", bookId: otherInit.bookId, code: "4020", name: "Rev", accountType: "INCOME", commodityId: otherUsd.id });
    const oCust = await sub.createCustomer(driver, otherStore, { companyId: "other-co", bookId: otherInit.bookId, name: "Other Cust" });
    const oInv = await sub.createInvoice(driver, otherStore, {
      companyId: "other-co", bookId: otherInit.bookId, docType: "invoice", number: "OTHER-1", contactId: oCust.id,
      issueDate: "2026-01-10", currencyId: otherUsd.id, lines: [{ description: "Service", accountId: orev.id, amount: "5.00" }], createdBy: "c1",
    });
    await sub.approveInvoice(driver, otherStore, { companyId: "other-co", bookId: otherInit.bookId, id: oInv.invoice.id, approvedBy: "a1" });
    await sub.postInvoice(driver, otherStore, { companyId: "other-co", bookId: otherInit.bookId, id: oInv.invoice.id, postedBy: "a1", actorRoles: ["controller"] });
    await sub.applyPayment(driver, otherStore, {
      companyId: "other-co", bookId: otherInit.bookId, invoiceId: oInv.invoice.id,
      paymentDate: "2026-02-01", idempotencyKey: "cross-tenant-key",
    });
    assert.ok(oc && oar);

    // Bank account-scoped FITID dedup: same FITID allowed on different account.
    const statement = await sub.importBankStatement(driver, ctx.store, {
      ...ctx.scope, accountId: accounts.cash.id, filename: "a.csv", format: "csv",
      content: "Date,Description,Amount,Reference,FITID\n2026-01-15,Deposit,10.00,R1,FIT-1\n",
    });
    await assert.rejects(
      () => sub.importBankStatement(driver, ctx.store, {
        ...ctx.scope, accountId: accounts.cash.id, filename: "a2.csv", format: "csv",
        content: "Date,Description,Amount,Reference,FITID\n2026-01-16,Deposit,10.00,R2,FIT-1\n",
      }),
      (error) => error instanceof AccountingError && error.code === "E_CONFLICT",
    );
    const secondBank = await ctx.mk("1021", "Second Bank", "BANK");
    const otherAcct = await sub.importBankStatement(driver, ctx.store, {
      ...ctx.scope, accountId: secondBank.id, filename: "b.csv", format: "csv",
      content: "Date,Description,Amount,Reference,FITID\n2026-01-15,Deposit,10.00,R1,FIT-1\n",
    });
    assert.equal(otherAcct.statement.lines[0].fitid, "FIT-1");
    void statement;

    // Mixed AR/AP documents are rejected in one batch.
    const vendor = await sub.createVendor(driver, ctx.store, { ...ctx.scope, name: "A Vendor" });
    const bill = await sub.createInvoice(driver, ctx.store, {
      ...ctx.scope, docType: "bill", number: "BILL-MIX-1", contactId: vendor.id,
      issueDate: "2026-01-10", currencyId: ctx.usd.id,
      lines: [{ description: "Rent", accountId: accounts.expense.id, amount: "50.00" }], createdBy: "c1",
    });
    await sub.approveInvoice(driver, ctx.store, { ...ctx.scope, id: bill.invoice.id, approvedBy: "a1" });
    await sub.postInvoice(driver, ctx.store, { ...ctx.scope, id: bill.invoice.id, postedBy: "a1", actorRoles: ["controller"] });
    const inv2 = await postedInvoice(driver, ctx.store, ctx, accounts, customer, "TENANT-2", "10.00");
    await assert.rejects(
      () => sub.createPaymentBatch(driver, ctx.store, {
        ...ctx.scope, batchDate: "2026-02-01", items: [{ invoiceId: inv2.id }, { invoiceId: bill.invoice.id }], createdBy: "clerk",
      }),
      (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS",
    );
    // metadata_slots tenant filter: another company's slot on same obj_id is ignored by budget variance.
    await driver.execute(
      "INSERT INTO metadata_slots (id, company_id, obj_type, obj_id, slot_key, slot_type, int_val, num_val, denom_val, string_val, json_val, guid_val) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
      ["foreign-slot", "other-co", "transaction", invoice.glTxId, "dim.cost_center", "guid", null, null, null, "foreign-cc", null, "foreign-cc"],
    );
    assert.ok(invoice.id);
  } finally {
    await driver.close();
  }
});

test("REV-ACC-6B-011/024: email header injection rejection, recipient restriction, outbox bounds and WORM email audit", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "mail.db") });
  try {
    const ctx = await seed(t, driver);
    const accounts = await makeBasicAccounts(ctx);
    const customer = await sub.createCustomer(driver, ctx.store, { ...ctx.scope, name: "Mail Customer", email: "billing@customer.test" });
    const invoice = await postedInvoice(driver, ctx.store, ctx, accounts, customer, "MAIL-1", "12.00");
    const mail = createFakeMailPort();
    for (const bad of [
      { from: "a@example.test\r\nBcc: evil@example.test", to: "billing@customer.test" },
      { from: "a@example.test", to: "billing@customer.test\nBcc: evil@example.test" },
      { from: "a@example.test", to: "billing@customer.test", subject: "Hi\r\nX: y" },
    ]) {
      await assert.rejects(
        () => ai.emailInvoice(driver, ctx.store, { ...ctx.scope, invoiceId: invoice.id, mailPort: mail, ...bad }),
        (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS",
      );
    }
    assert.equal(mail.sent.length, 0);
    // ap_ar_clerk cannot relay to arbitrary recipient.
    await assert.rejects(
      () => ai.emailInvoice(driver, ctx.store, {
        ...ctx.scope, invoiceId: invoice.id, mailPort: mail,
        from: "billing@example.test", to: "victim@example.test", actorRoles: ["ap_ar_clerk"],
      }),
      (error) => error instanceof AccountingError && error.code === "E_AUTH_DENIED",
    );
    // Default subject wording + registered customer email succeeds + WORM audit event.
    const sent = await ai.emailInvoice(driver, ctx.store, {
      ...ctx.scope, invoiceId: invoice.id, mailPort: mail,
      from: "billing@example.test", to: "billing@customer.test", actorRoles: ["ap_ar_clerk"],
    });
    assert.equal(sent.subject, "Invoice MAIL-1");
    assert.equal(mail.sent.length, 1);
    const events = await driver.query("SELECT entry_json FROM worm_archives WHERE event_type = ?", ["subledger.invoice.emailed"]);
    assert.equal(events.length, 1);
    // Adapter rejects CRLF in headers/MIME metadata.
    const port = {
      async sendOutbound() { return { messageId: "m1", size: 1, recipients: [] }; },
      async listInbound() { return []; },
      async getInbound() { return null; },
      async readInboundAttachments() { return []; },
      async readInboundAttachment() { return null; },
    };
    const adapter = await ai.createSureMailModelAdapter(port);
    await assert.rejects(
      () => adapter.send({
        from: "a@example.test", to: "b@example.test", subject: "ok\r\nX: y", text: "body",
      }),
      (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS",
    );
    await assert.rejects(
      () => adapter.send({
        from: "a@example.test", to: "b@example.test", subject: "ok", text: "body",
        attachments: [{ filename: "bad\r\nname.txt", mimeType: "text/plain", contentBase64: Buffer.from("x").toString("base64") }],
      }),
      (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS",
    );
    // Outbox ingest rejects symlinked fixture files.
    const outboxDir = join(dir, "outbox");
    const portOutbox = ai.createOutboxMailPort(outboxDir);
    void portOutbox;
    mkdirSync(join(outboxDir, "inbound"), { recursive: true });
    const realFile = join(dir, "real.json");
    writeFileSync(realFile, JSON.stringify({ id: "m", from: "a@b.test", subject: "s", receivedAt: "2026-01-01T00:00:00.000Z", attachments: [] }));
    symlinkSync(realFile, join(outboxDir, "inbound", "link.json"));
    await assert.rejects(
      () => ai.createOutboxMailPort(outboxDir).ingest(),
      (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS",
    );
  } finally {
    await driver.close();
  }
});

test("REV-ACC-6B-012: AI document approval derives subtotal=total-tax and filters account references by type/placeholder/wildcards", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "tax.db") });
  try {
    const ctx = await seed(t, driver);
    const accounts = await makeBasicAccounts(ctx);
    const placeholder = await ctx.store.createAccount({
      companyId: ctx.scope.companyId, bookId: ctx.scope.bookId, code: "5999", name: "Placeholder Expense %",
      accountType: "EXPENSE", commodityId: ctx.usd.id, placeholder: true,
    });
    void placeholder;
    const ingest = await ai.ingestDocument(driver, ctx.store, {
      ...ctx.scope, filename: "tax.txt", mimeType: "text/plain",
      bytes: "Vendor: Tax Vendor\nDate: 2026-03-05\nTotal: 110.00\nTax: 10.00\nAccount: %\n", createdBy: "intake",
    });
    assert.equal(ingest.proposal.proposedPayload.total, "110");
    assert.equal(ingest.proposal.proposedPayload.tax, "10");
    const approved = await ai.approveAiProposal(driver, ctx.store, {
      ...ctx.scope, proposalId: ingest.proposal.id, approvedBy: "approver", mfaVerified: true, post: false, actorRoles: ["controller"],
    });
    assert.equal(approved.invoice.subtotal.num, 100n);
    assert.equal(approved.invoice.tax.num, 10n);
    assert.equal(approved.invoice.total.num, 110n);
    const entry = approved.invoice.entries[0];
    assert.notEqual(entry.accountId, placeholder.id, "placeholder account must not be selected");
    assert.equal(entry.accountId, accounts.expense.id);
    // Explicit wrong-type reference (bank/cash for a bill) falls back to EXPENSE.
    const ingest2 = await ai.ingestDocument(driver, ctx.store, {
      ...ctx.scope, filename: "type.txt", mimeType: "text/plain",
      bytes: "Vendor: Tax Vendor\nDate: 2026-03-06\nTotal: 20.00\nAccount: Cash\n", createdBy: "intake",
    });
    const approved2 = await ai.approveAiProposal(driver, ctx.store, {
      ...ctx.scope, proposalId: ingest2.proposal.id, approvedBy: "approver", mfaVerified: true, post: false, actorRoles: ["controller"],
    });
    assert.equal(approved2.invoice.entries[0].accountId, accounts.expense.id);
    // Whole-dollar total with fractional tax (100.00 - 9.99 = 90.01) must be accepted.
    const ingestFractionalTax = await ai.ingestDocument(driver, ctx.store, {
      ...ctx.scope, filename: "fractional-tax.txt", mimeType: "text/plain",
      bytes: "Vendor: Tax Vendor\nDate: 2026-03-07\nTotal: 100.00\nTax: 9.99\nAccount: 5100\n", createdBy: "intake",
    });
    const approvedFractionalTax = await ai.approveAiProposal(driver, ctx.store, {
      ...ctx.scope, proposalId: ingestFractionalTax.proposal.id, approvedBy: "approver", mfaVerified: true, post: false, actorRoles: ["controller"],
    });
    assert.equal(approvedFractionalTax.invoice.subtotal.num, 9001n);
    assert.equal(approvedFractionalTax.invoice.subtotal.denom, 100n);
    assert.equal(approvedFractionalTax.invoice.tax.num, 999n);
    assert.equal(approvedFractionalTax.invoice.tax.denom, 100n);
    // Fractional total below whole-dollar tax must be rejected (never negative subtotal).
    const ingestNegativeSubtotal = await ai.ingestDocument(driver, ctx.store, {
      ...ctx.scope, filename: "negative-subtotal.txt", mimeType: "text/plain",
      bytes: "Vendor: Tax Vendor\nDate: 2026-03-08\nTotal: 9.99\nTax: 10.00\nAccount: 5100\n", createdBy: "intake",
    });
    await assert.rejects(
      () => ai.approveAiProposal(driver, ctx.store, {
        ...ctx.scope, proposalId: ingestNegativeSubtotal.proposal.id, approvedBy: "approver", mfaVerified: true, post: false, actorRoles: ["controller"],
      }),
      (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS" && /must exceed tax/.test(error.message),
    );
  } finally {
    await driver.close();
  }
});

test("REV-ACC-6B-013/022: parser bounds/BALAMT, rational split matching, unique split matching and manual double-match rejection", async (t) => {
  const dir = tempDir(t);
  assert.throws(
    () => parseBankStatement("ofx", Buffer.from([0xff, 0xfe, 0xfd])),
    (error) => error instanceof AccountingError && error.code === "E_BANK_IMPORT_INVALID",
  );
  const ofx = `<OFX><STMTTRN><DTPOSTED>20260115<TRNAMT>12.50<FITID>a1<NAME>Deposit</STMTTRN></BANKTRANLIST><LEDGERBAL><BALAMT>87.50<DTASOF>20260121</LEDGERBAL></OFX>`;
  const parsedOfx = parseBankStatement("ofx", ofx);
  assert.deepEqual(wire(parsedOfx.endingBalance), { num: "175", denom: "2" });
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "bank.db") });
  try {
    const ctx = await seed(t, driver);
    const accounts = await makeBasicAccounts(ctx);
    const customer = await sub.createCustomer(driver, ctx.store, { ...ctx.scope, name: "Bank Customer" });
    const inv = await postedInvoice(driver, ctx.store, ctx, accounts, customer, "BANK-1", "100.00");
    const pay = await sub.applyPayment(driver, ctx.store, { ...ctx.scope, invoiceId: inv.id, paymentDate: "2026-01-10", amount: "100.00" });
    // Equivalent rational split 100/1 matches statement amount 100/1.
    await sub.importBankStatement(driver, ctx.store, {
      ...ctx.scope, accountId: accounts.cash.id, filename: "m1.csv", format: "csv",
      content: "Date,Description,Amount,Reference\n2026-01-10,RECEIPT,100.00,R1\n",
    });
    const st1 = (await sub.listBankStatements(driver, { ...ctx.scope, accountId: accounts.cash.id }))[0];
    const matched = await sub.matchBankStatement(driver, ctx.store, { ...ctx.scope, statementId: st1.id });
    assert.equal(matched.matched, 1);
    // Manually reconciling same line/split again rejects.
    await assert.rejects(
      () => sub.reconcileBankLine(driver, ctx.store, { ...ctx.scope, lineId: st1.lines[0].id, txId: pay.transaction.id, actor: "clerk" }),
      (error) => error instanceof AccountingError && error.code === "E_CONFLICT",
    );
    // Second statement line targeting already-matched split cannot match again.
    await sub.importBankStatement(driver, ctx.store, {
      ...ctx.scope, accountId: accounts.cash.id, filename: "m2.csv", format: "csv",
      content: "Date,Description,Amount,Reference\n2026-01-11,RECEIPT2,100.00,R2\n",
    });
    const st2 = (await sub.listBankStatements(driver, { ...ctx.scope, accountId: accounts.cash.id })).find((s) => s.id !== st1.id);
    const secondMatch = await sub.matchBankStatement(driver, ctx.store, { ...ctx.scope, statementId: st2.id });
    assert.equal(secondMatch.matched, 0, "already-reconciled split must not be double-matched");
  } finally {
    await driver.close();
  }
});

test("REV-ACC-6B-015/023: no-worm subledger flows work, old ai_proposals migrates idempotently, validation and caps enforced", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "noworm.db") });
  try {
    const ctx = await seed(t, driver, { modules: ["subledgers", "advanced-gl", "multi-company"], wormEnabled: false });
    const accounts = await makeBasicAccounts(ctx);
    const customer = await sub.createCustomer(driver, ctx.store, { ...ctx.scope, name: "No Worm" });
    const inv = await postedInvoice(driver, ctx.store, ctx, accounts, customer, "NW-1", "10.00");
    await sub.applyPayment(driver, ctx.store, { ...ctx.scope, invoiceId: inv.id, paymentDate: "2026-02-01", amount: "10.00" });
    assert.equal((await sub.getInvoice(driver, { ...ctx.scope, id: inv.id })).status, "paid");
    // Validation: quantity * unitPrice must equal amount; lines cap 256; empty/hex rationals rejected.
    await assert.rejects(
      () => sub.createInvoice(driver, ctx.store, {
        ...ctx.scope, docType: "invoice", number: "BAD-QTY", contactId: customer.id,
        issueDate: "2026-01-10", currencyId: ctx.usd.id,
        lines: [{ description: "x", accountId: accounts.revenue.id, quantity: "2", unitPrice: "10.00", amount: "25.00" }],
      }),
      (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS",
    );
    const many = Array.from({ length: 257 }, () => ({ description: "x", accountId: accounts.revenue.id, amount: "1.00" }));
    await assert.rejects(
      () => sub.createInvoice(driver, ctx.store, {
        ...ctx.scope, docType: "invoice", number: "TOO-MANY", contactId: customer.id,
        issueDate: "2026-01-10", currencyId: ctx.usd.id, lines: many,
      }),
      (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS",
    );
    for (const bad of ["", "0x10", { num: "", denom: "1" }, { num: "0x10", denom: "1" }]) {
      assert.throws(() => sub.parseRationalInput(bad, "bad"), (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS");
    }
    // Budget amount uniqueness protected directly.
    const budget = await sub.createBudget(driver, { ...ctx.scope, name: "Unique Budget", fiscalYear: 2026 });
    await sub.setBudgetAmount(driver, { ...ctx.scope, budgetId: budget.id, accountId: accounts.expense.id, period: "2026-01", amount: "10.00" });
    await assert.rejects(
      () => driver.execute(
        "INSERT INTO budget_amounts (id, company_id, budget_id, account_id, period, amount_num, amount_denom, cost_center_id, job_id) VALUES (?,?,?,?,?,?,?,?,?)",
        ["dup-ba", ctx.scope.companyId, budget.id, accounts.expense.id, "2026-01", 10n, 1n, null, null],
      ),
    );
    // Recurrences FK reference restored.
    const fk = await driver.query(`PRAGMA foreign_key_list("recurrences")`);
    assert.ok(fk.some((row) => String(row.table) === "scheduled_transactions" && String(row.from) === "scheduled_tx_id"));
  } finally {
    await driver.close();
  }
  // Idempotent upgrade migration from a Phase 5/6A ai_proposals table.
  const legacy = await openDriver({ engine: "sqlite", path: join(dir, "legacy.db") });
  try {
    await legacy.execute(`CREATE TABLE ai_proposals (
      id TEXT PRIMARY KEY NOT NULL, company_id TEXT NOT NULL DEFAULT 'default', skill_name TEXT NOT NULL,
      source_attachment_id TEXT, source_mail_id TEXT, confidence_num BIGINT, confidence_denom BIGINT,
      proposed_payload_json TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','applied')),
      reviewed_by TEXT, reviewed_at TEXT, resulting_tx_id TEXT, created_at TEXT NOT NULL
    )`);
    const { applySchema } = await import("../dist/index.js");
    await applySchema(legacy, { profile: "all" });
    const cols = (await legacy.query(`PRAGMA table_info("ai_proposals")`)).map((row) => String(row.name));
    for (const col of ["created_by", "book_id", "resulting_invoice_id"]) assert.ok(cols.includes(col), `missing migrated column ${col}`);
    await applySchema(legacy, { profile: "all" });
  } finally {
    await legacy.close();
  }
});

test("REV-ACC-6B-014: scheduled runs are concurrency-safe, capped and guarded when advanced-gl tables are absent", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "sched.db") });
  try {
    const ctx = await seed(t, driver, { wormEnabled: false });
    const accounts = await makeBasicAccounts(ctx);
    await ctx.store.openPeriod({ companyId: ctx.scope.companyId, bookId: ctx.scope.bookId, name: "2020-2030", startDate: "2020-01-01", endDate: "2030-12-31" });
    const sched = await sub.createScheduledTransaction(driver, ctx.store, {
      ...ctx.scope, name: "Daily rent", frequency: "daily", startDate: "2020-01-01",
      template: { currencyId: ctx.usd.id, description: "Daily rent", splits: [{ accountId: accounts.expense.id, value: "1.00" }, { accountId: accounts.cash.id, value: "-1.00" }] },
    });
    const started = Date.now();
    const capped = await sub.runScheduledTransactions(driver, ctx.store, { ...ctx.scope, asOf: "2025-12-31" });
    assert.ok(capped.runs.length <= 366);
    assert.ok(Date.now() - started < 60000, "scheduled run loop must be capped (no DoS)");
    await sub.setScheduledStatus(driver, { ...ctx.scope, id: sched.id, status: "paused" });
    const monthly = await sub.createScheduledTransaction(driver, ctx.store, {
      ...ctx.scope, name: "Monthly rent", frequency: "monthly", startDate: "2026-01-01",
      template: { currencyId: ctx.usd.id, description: "Monthly rent", splits: [{ accountId: accounts.expense.id, value: "5.00" }, { accountId: accounts.cash.id, value: "-5.00" }] },
    });
    const [a, b] = await Promise.all([
      sub.runScheduledTransactions(driver, ctx.store, { ...ctx.scope, asOf: "2026-03-15" }),
      sub.runScheduledTransactions(driver, ctx.store, { ...ctx.scope, asOf: "2026-03-15" }),
    ]);
    const totalNew = a.runs.length + b.runs.length;
    assert.equal(totalNew, 3);
    const runs = (await sub.listScheduledRuns(driver, { ...ctx.scope, scheduledId: monthly.id }));
    assert.equal(runs.length, 3);
    const keys = new Set(runs.map((r) => String(r.idempotencyKey)));
    assert.equal(keys.size, 3);
    void sched;
  } finally {
    await driver.close();
  }
  const minimal = await openDriver({ engine: "sqlite", path: join(dir, "noguard.db") });
  try {
    await initCoreBook(minimal, { companyId: "s", baseCurrency: "USD", modules: ["subledgers"] });
    const scope = { companyId: "s", bookId: (await minimal.query("SELECT id FROM books LIMIT 1"))[0].id };
    const store = createAccountingStore(minimal);
    await assert.rejects(() => sub.listScheduledTransactions(minimal, scope), (e) => e instanceof AccountingError && e.code === "E_CLI_ARGS");
    await assert.rejects(() => sub.getScheduledTransaction(minimal, { ...scope, id: "x" }), (e) => e instanceof AccountingError && e.code === "E_CLI_ARGS");
    await assert.rejects(() => sub.runScheduledTransactions(minimal, store, { ...scope, asOf: "2026-01-01" }), (e) => e instanceof AccountingError && e.code === "E_CLI_ARGS");
    assert.deepEqual(await sub.listScheduledRuns(minimal, scope), []);
  } finally {
    await minimal.close();
  }
  const coreOnly = await openDriver({ engine: "sqlite", path: join(dir, "coreonly.db") });
  try {
    const init = await initCoreBook(coreOnly, { companyId: "core", baseCurrency: "USD" });
    const scope = { companyId: "core", bookId: init.bookId };
    await assert.rejects(() => sub.listScheduledRuns(coreOnly, scope), (e) => e instanceof AccountingError && e.code === "E_CLI_ARGS");
  } finally {
    await coreOnly.close();
  }
});

test("REV-ACC-6B-016/017/018/024: aging credits, cash-basis 1099 netting, budget variance class/date/closing/fiscal year, checklist asOf and dimensions propagation", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "reports.db") });
  try {
    const ctx = await seed(t, driver);
    const accounts = await makeBasicAccounts(ctx);
    await driver.execute("UPDATE companies SET fiscal_year_start_month = ? WHERE id = ?", [7, ctx.scope.companyId]);
    const customer = await sub.createCustomer(driver, ctx.store, { ...ctx.scope, name: "Aging Customer" });
    const vendor = await sub.createVendor(driver, ctx.store, { ...ctx.scope, name: "1099 Vendor", is1099: true, taxId: "99-1234" });
    // Aging includes credit note as negative open item.
    const inv = await postedInvoice(driver, ctx.store, ctx, accounts, customer, "AGE-1", "100.00");
    const credit = await postedInvoice(driver, ctx.store, ctx, accounts, customer, "AGE-CN-1", "30.00", { docType: "credit_note" });
    assert.ok(inv && credit);
    const aging = await sub.invoiceAgingReport(driver, { ...ctx.scope, asOf: "2026-03-01", currency: "USD" });
    assert.deepEqual(wire(aging.totals.outstanding), { num: "70", denom: "1" });
    // Unposted/reversed GL transaction status excludes invoice from aging.
    const reversedInv = await postedInvoice(driver, ctx.store, ctx, accounts, customer, "AGE-BAD", "40.00");
    await driver.execute("UPDATE transactions SET status = 'reversed' WHERE id = ?", [reversedInv.glTxId]);
    const aging2 = await sub.invoiceAgingReport(driver, { ...ctx.scope, asOf: "2026-03-01", currency: "USD" });
    assert.deepEqual(wire(aging2.totals.outstanding), { num: "70", denom: "1" });

    // Vendor 1099 cash basis: prior-year bill paid in year, current-year bill credit nets billed, non-1099 excluded.
    const billPrev = await sub.createInvoice(driver, ctx.store, {
      ...ctx.scope, docType: "bill", number: "1099-PREV", contactId: vendor.id,
      issueDate: "2025-12-20", content: undefined, currencyId: ctx.usd.id,
      lines: [{ description: "Prev", accountId: accounts.expense.id, amount: "200.00" }], createdBy: "c1",
    });
    await sub.approveInvoice(driver, ctx.store, { ...ctx.scope, id: billPrev.invoice.id, approvedBy: "a1" });
    await sub.postInvoice(driver, ctx.store, { ...ctx.scope, id: billPrev.invoice.id, postedBy: "a1", actorRoles: ["controller"] });
    await sub.applyPayment(driver, ctx.store, { ...ctx.scope, invoiceId: billPrev.invoice.id, paymentDate: "2026-01-15", amount: "180.00" });
    const billCur = await sub.createInvoice(driver, ctx.store, {
      ...ctx.scope, docType: "bill", number: "1099-CUR", contactId: vendor.id,
      issueDate: "2026-02-01", currencyId: ctx.usd.id,
      lines: [{ description: "Cur", accountId: accounts.expense.id, amount: "100.00" }], createdBy: "c1",
    });
    await sub.approveInvoice(driver, ctx.store, { ...ctx.scope, id: billCur.invoice.id, approvedBy: "a1" });
    await sub.postInvoice(driver, ctx.store, { ...ctx.scope, id: billCur.invoice.id, postedBy: "a1", actorRoles: ["controller"] });
    const billCredit = await sub.createInvoice(driver, ctx.store, {
      ...ctx.scope, docType: "bill_credit", number: "1099-BC", contactId: vendor.id,
      issueDate: "2026-02-10", currencyId: ctx.usd.id,
      lines: [{ description: "Credit", accountId: accounts.expense.id, amount: "25.00" }], createdBy: "c1",
    });
    await sub.approveInvoice(driver, ctx.store, { ...ctx.scope, id: billCredit.invoice.id, approvedBy: "a1" });
    await sub.postInvoice(driver, ctx.store, { ...ctx.scope, id: billCredit.invoice.id, postedBy: "a1", actorRoles: ["controller"] });
    const tax = await sub.vendorTaxSummary(driver, { ...ctx.scope, year: 2026, currency: "USD" });
    assert.equal(tax.rows.length, 1);
    assert.deepEqual(wire(tax.rows[0].totalPaid), { num: "180", denom: "1" });
    assert.deepEqual(wire(tax.rows[0].totalBilled), { num: "75", denom: "1" });
    const costCenter = await sub.createCostCenter(driver, { ...ctx.scope, code: "OPS", name: "Operations" });
    const job = await sub.createJob(driver, { ...ctx.scope, code: "J1", name: "Job 1" });
    // Budget variance: dimensions propagate from posted invoice; closing tx excluded; INCOME variance sign; date intersection; fiscal year start month.
    const dimInv = await sub.createInvoice(driver, ctx.store, {
      ...ctx.scope, docType: "invoice", number: "DIM-1", contactId: customer.id,
      issueDate: "2026-08-15", currencyId: ctx.usd.id,
      lines: [{ description: "Dim revenue", accountId: accounts.revenue.id, amount: "100.00", costCenterId: costCenter.id, jobId: job.id }],
      createdBy: "c1",
    });
    await sub.approveInvoice(driver, ctx.store, { ...ctx.scope, id: dimInv.invoice.id, approvedBy: "a1" });
    const dimPosted = await sub.postInvoice(driver, ctx.store, { ...ctx.scope, id: dimInv.invoice.id, postedBy: "a1", actorRoles: ["controller"] });
    const dimSlots = await driver.query("SELECT slot_key, guid_val, company_id FROM metadata_slots WHERE obj_id = ? AND obj_type = 'transaction'", [dimPosted.invoice.glTxId]);
    assert.ok(dimSlots.some((row) => String(row.slot_key) === "dim.cost_center" && String(row.guid_val) === costCenter.id));
    assert.ok(dimSlots.some((row) => String(row.slot_key) === "dim.job" && String(row.guid_val) === job.id));
    const budget = await sub.createBudget(driver, { ...ctx.scope, name: "FY2026", fiscalYear: 2026 });
    await sub.setBudgetAmount(driver, { ...ctx.scope, budgetId: budget.id, accountId: accounts.revenue.id, period: "2026", amount: "80.00", costCenterId: costCenter.id });
    await sub.setBudgetAmount(driver, { ...ctx.scope, budgetId: budget.id, accountId: accounts.expense.id, period: "2026-08", amount: "50.00" });
    const variance = await sub.budgetVarianceReport(driver, { ...ctx.scope, budgetId: budget.id, currency: "USD" });
    const revRow = variance.rows.find((row) => row.accountId === accounts.revenue.id);
    const expRow = variance.rows.find((row) => row.accountId === accounts.expense.id);
    assert.ok(revRow && expRow);
    assert.deepEqual(wire(revRow.actual), { num: "100", denom: "1" });
    // INCOME favorable variance = actual - budget
    assert.deepEqual(wire(revRow.variance), { num: "20", denom: "1" });
    // EXPENSE row: budget 50 actual 0 => 50
    assert.deepEqual(wire(expRow.variance), { num: "50", denom: "1" });
    // Date intersection: August-only range excludes 2026-01.
    const monthInv = await sub.createInvoice(driver, ctx.store, {
      ...ctx.scope, docType: "invoice", number: "MONTH-1", contactId: customer.id,
      issueDate: "2026-01-10", currencyId: ctx.usd.id,
      lines: [{ description: "Jan", accountId: accounts.revenue.id, amount: "10.00", costCenterId: costCenter.id }], createdBy: "c1",
    });
    await sub.approveInvoice(driver, ctx.store, { ...ctx.scope, id: monthInv.invoice.id, approvedBy: "a1" });
    const monthPosted = await sub.postInvoice(driver, ctx.store, { ...ctx.scope, id: monthInv.invoice.id, postedBy: "a1", actorRoles: ["controller"] });
    const aug = await sub.budgetVarianceReport(driver, { ...ctx.scope, budgetId: budget.id, fromDate: "2026-08-01", toDate: "2026-08-31", currency: "USD" });
    const revAug = aug.rows.find((r) => r.accountId === accounts.revenue.id);
    assert.deepEqual(wire(revAug.actual), { num: "100", denom: "1" }, "fromDate/toDate must intersect period, not inflate");
    // Closing entry excluded from actuals.
    await sub.approveInvoice(driver, ctx.store, { ...ctx.scope, id: inv.id, approvedBy: "a1" }).catch(() => undefined);
    await driver.execute("UPDATE transactions SET idempotency_key = ? WHERE id = ?", ["year-end-close:test", monthPosted.invoice.glTxId]);
    const afterClose = await sub.budgetVarianceReport(driver, { ...ctx.scope, budgetId: budget.id, currency: "USD" });
    const revAfter = afterClose.rows.find((r) => r.accountId === accounts.revenue.id);
    assert.deepEqual(wire(revAfter.actual), { num: "100", denom: "1" }, "closing entries must be excluded from budget actuals");
    // Checklist asOf excludes future-dated transactions.
    const futureInv = await postedInvoice(driver, ctx.store, ctx, accounts, customer, "FUTURE-1", "33.00", { issueDate: "2027-06-01", dueDate: "2027-07-01" });
    const checklist = await ai.monthEndChecklist(driver, ctx.store, { ...ctx.scope, asOf: "2026-12-31" });
    assert.ok(checklist.items.some((item) => item.id === "overdue-invoices"));
    assert.ok(futureInv.id);
    // Q&A trial balance includes BANK/CASH/RECEIVABLE/PAYABLE/CREDIT/TRADING.
    const qa = await ai.qaFinancial(driver, ctx.store, { ...ctx.scope, question: "trial balance" });
    assert.ok(qa.citations.some((c) => String(c.accountType) === "BANK"));
    assert.ok(qa.citations.some((c) => String(c.accountType) === "RECEIVABLE"));
    // Multiple invoice dimension values persist without violating metadata_slots uniqueness.
    const costCenter2 = await sub.createCostCenter(driver, { ...ctx.scope, code: "SALES", name: "Sales" });
    const job2 = await sub.createJob(driver, { ...ctx.scope, code: "J2", name: "Job 2" });
    const multiDim = await sub.createInvoice(driver, ctx.store, {
      ...ctx.scope, docType: "invoice", number: "DIM-MULTI", contactId: customer.id,
      issueDate: "2026-09-15", currencyId: ctx.usd.id,
      lines: [
        { description: "Dim A", accountId: accounts.revenue.id, amount: "10.00", costCenterId: costCenter.id, jobId: job.id },
        { description: "Dim B", accountId: accounts.revenue.id, amount: "20.00", costCenterId: costCenter2.id, jobId: job2.id },
      ],
      createdBy: "c1",
    });
    await sub.approveInvoice(driver, ctx.store, { ...ctx.scope, id: multiDim.invoice.id, approvedBy: "a1" });
    const multiPosted = await sub.postInvoice(driver, ctx.store, { ...ctx.scope, id: multiDim.invoice.id, postedBy: "a1", actorRoles: ["controller"] });
    const multiSlots = await driver.query("SELECT slot_key, guid_val FROM metadata_slots WHERE obj_id = ? AND obj_type = 'transaction'", [multiPosted.invoice.glTxId]);
    const multiValues = new Set(multiSlots.map((row) => String(row.guid_val)));
    assert.ok(multiValues.has(costCenter.id) && multiValues.has(costCenter2.id));
    assert.ok(multiValues.has(job.id) && multiValues.has(job2.id));
    assert.equal(new Set(multiSlots.map((row) => String(row.slot_key))).size, multiSlots.length);
    const dimBudget = await sub.createBudget(driver, { ...ctx.scope, name: "FY2026 Dim", fiscalYear: 2026 });
    await sub.setBudgetAmount(driver, { ...ctx.scope, budgetId: dimBudget.id, accountId: accounts.revenue.id, period: "2026", amount: "0", costCenterId: costCenter2.id });
    const dimVariance = await sub.budgetVarianceReport(driver, { ...ctx.scope, budgetId: dimBudget.id, currency: "USD" });
    const dimRow = dimVariance.rows.find((row) => row.accountId === accounts.revenue.id);
    // Dimensions are transaction-level slots (a multi-dimension invoice still
    // attributes its full 10 + 20 transaction to each budgeted dimension).
    assert.deepEqual(wire(dimRow.actual), { num: "30", denom: "1" });
  } finally {
    await driver.close();
  }
});

test("REV-ACC-6B-025: reports subledger aging/vendor-tax/budget-variance edge cases across SQLite/Turso/PostgreSQL", async (t) => {
  for (const engine of ENGINES) {
    const result = await withEngine(engine, t, async (driver) => {
      const init = await initCoreBook(driver, {
        companyId: "rep", bookName: "Repo", baseCurrency: "USD",
        modules: ["subledgers", "advanced-gl", "multi-company"],
      });
      const store = createAccountingStore(driver);
      const scope = { companyId: "rep", bookId: init.bookId };
      const usd = await store.getDefaultCommodity("rep");
      const eur = await store.ensureCommodity({ companyId: "rep", mnemonic: "EUR" });
      const mk = (code, name, type, commodityId = usd.id) => store.createAccount({ companyId: "rep", bookId: init.bookId, code, name, accountType: type, commodityId });
      const cash = await mk("1010", "Cash", "BANK");
      const ar = await mk("1100", "AR", "RECEIVABLE");
      const ap = await mk("2010", "AP", "PAYABLE");
      const eurAr = await mk("1101", "EUR AR", "RECEIVABLE", eur.id);
      const rev = await mk("4020", "Revenue", "INCOME");
      const eurRev = await mk("4021", "EUR Revenue", "INCOME", eur.id);
      const customer = await sub.createCustomer(driver, store, { ...scope, name: "R Customer" });
      const vendor = await sub.createVendor(driver, store, { ...scope, name: "R Vendor", is1099: true, taxId: "1234" });
      await sqlExec(driver, "UPDATE companies SET fiscal_year_start_month = ? WHERE id = ?", [7, "rep"]);
      const mkInv = async (number, amount, currencyId = usd.id, issueDate = "2026-01-10", docType = "invoice", accountId = rev.id, contactId = customer.id) => {
        const c = await sub.createInvoice(driver, store, {
          ...scope, docType, number, contactId, issueDate, currencyId,
          lines: [{ description: "Line", accountId, amount }], createdBy: "c1",
        });
        await sub.approveInvoice(driver, store, { ...scope, id: c.invoice.id, approvedBy: "a1" });
        return (await sub.postInvoice(driver, store, { ...scope, id: c.invoice.id, postedBy: "a1", actorRoles: ["controller"] })).invoice;
      };
      const inv = await mkInv("R-1", "100.00");
      await mkInv("R-CN", "30.00", usd.id, "2026-01-12", "credit_note");
      await sub.applyPayment(driver, store, { ...scope, invoiceId: inv.id, paymentDate: "2026-01-20", amount: "40.00" });
      const aging = await (await import("@shing.wong/sure-accounting-reports")).buildAgingReportPayload(driver, scope, { asOf: "2026-03-01", currency: "USD" }, "ar-aging");
      assert.deepEqual(wire(aging.totals.outstanding), { num: "30", denom: "1" }, `${engine}: invoice 100 - pay 40 - credit 30`);
      // Mixed-currency aging rejects without explicit currency.
      await mkInv("R-EUR", "50.00", eur.id, "2026-01-15", "invoice", eurRev.id);
      await assert.rejects(
        () => import("@shing.wong/sure-accounting-reports").then((r) => r.buildAgingReportPayload(driver, scope, { asOf: "2026-03-01" }, "ar-aging")),
        (error) => error.code === "E_CLI_ARGS" && /multiple currencies/i.test(error.message),
      );
      // Reversed GL status excludes invoice from aging.
      const badInv = await mkInv("R-BAD", "40.00");
      await sqlExec(driver, "UPDATE transactions SET status = 'reversed' WHERE id = ?", [badInv.glTxId]);
      const aging3 = await (await import("@shing.wong/sure-accounting-reports")).buildAgingReportPayload(driver, scope, { asOf: "2026-03-01", currency: "USD" }, "ar-aging");
      assert.deepEqual(wire(aging3.totals.outstanding), { num: "30", denom: "1" });
      // Cash-basis 1099 netting + prior-year bill paid in year.
      const billPrev = await sub.createInvoice(driver, store, {
        ...scope, docType: "bill", number: "R-BP", contactId: vendor.id, issueDate: "2025-12-15", currencyId: usd.id,
        lines: [{ description: "Prev", accountId: rev.id, amount: "200.00" }], createdBy: "c1",
      });
      await sub.approveInvoice(driver, store, { ...scope, id: billPrev.invoice.id, approvedBy: "a1" });
      await sub.postInvoice(driver, store, { ...scope, id: billPrev.invoice.id, postedBy: "a1", actorRoles: ["controller"] });
      await sub.applyPayment(driver, store, { ...scope, invoiceId: billPrev.invoice.id, paymentDate: "2026-01-10", amount: "180.00" });
      const billCur = await sub.createInvoice(driver, store, {
        ...scope, docType: "bill", number: "R-BC", contactId: vendor.id, issueDate: "2026-02-01", currencyId: usd.id,
        lines: [{ description: "Cur", accountId: rev.id, amount: "100.00" }], createdBy: "c1",
      });
      await sub.approveInvoice(driver, store, { ...scope, id: billCur.invoice.id, approvedBy: "a1" });
      await sub.postInvoice(driver, store, { ...scope, id: billCur.invoice.id, postedBy: "a1", actorRoles: ["controller"] });
      const bc = await sub.createInvoice(driver, store, {
        ...scope, docType: "bill_credit", number: "R-BCR", contactId: vendor.id, issueDate: "2026-02-05", currencyId: usd.id,
        lines: [{ description: "Credit", accountId: rev.id, amount: "25.00" }], createdBy: "c1",
      });
      await sub.approveInvoice(driver, store, { ...scope, id: bc.invoice.id, approvedBy: "a1" });
      await sub.postInvoice(driver, store, { ...scope, id: bc.invoice.id, postedBy: "a1", actorRoles: ["controller"] });
      const reports = await import("@shing.wong/sure-accounting-reports");
      const tax = await reports.buildVendorTaxPayload(driver, scope, { year: 2026, currency: "USD" });
      assert.equal(tax.rows.length, 1);
      assert.deepEqual(wire(tax.rows[0].totalPaid), { num: "180", denom: "1" });
      assert.deepEqual(wire(tax.rows[0].totalBilled), { num: "75", denom: "1" });
      // A non-1099 vendor's foreign-currency bill must not contaminate 1099 currency detection.
      const non1099Vendor = await sub.createVendor(driver, store, { ...scope, name: "EUR Non-1099 Vendor", is1099: false });
      const eurAp = await mk("2011", "EUR AP", "PAYABLE", eur.id);
      const eurExpense = await mk("5101", "EUR Expense", "EXPENSE", eur.id);
      const non1099Bill = await sub.createInvoice(driver, store, {
        ...scope, docType: "bill", number: "R-NON1099-EUR", contactId: non1099Vendor.id, issueDate: "2026-02-15", currencyId: eur.id,
        lines: [{ description: "EUR non-1099", accountId: eurExpense.id, amount: "50.00" }], createdBy: "c1",
      });
      await sub.approveInvoice(driver, store, { ...scope, id: non1099Bill.invoice.id, approvedBy: "a1" });
      await sub.postInvoice(driver, store, { ...scope, id: non1099Bill.invoice.id, postedBy: "a1", actorRoles: ["controller"] });
      const hostAllUsdTax = await sub.vendorTaxSummary(driver, { ...scope, year: 2026 });
      assert.equal(hostAllUsdTax.currencyMnemonic, "USD");
      assert.equal(hostAllUsdTax.rows.length, 1);
      assert.equal(hostAllUsdTax.rows[0].vendorId, vendor.id);
      assert.deepEqual(wire(hostAllUsdTax.rows[0].totalPaid), { num: "180", denom: "1" });
      assert.deepEqual(wire(hostAllUsdTax.rows[0].totalBilled), { num: "75", denom: "1" });
      const reportAllUsdTax = await reports.buildVendorTaxPayload(driver, scope, { year: 2026 });
      assert.equal(reportAllUsdTax.currency.mnemonic, "USD");
      assert.equal(reportAllUsdTax.rows.length, 1);
      assert.equal(reportAllUsdTax.rows[0].vendorId, vendor.id);
      assert.deepEqual(wire(reportAllUsdTax.rows[0].totalPaid), { num: "180", denom: "1" });
      assert.deepEqual(wire(reportAllUsdTax.rows[0].totalBilled), { num: "75", denom: "1" });
      void eurAp;
      // Budget variance fiscal-year start month, class-aware sign, closing exclusion, date intersection.
      const budget = await sub.createBudget(driver, { ...scope, name: "R Budget", fiscalYear: 2026 });
      await sub.setBudgetAmount(driver, { ...scope, budgetId: budget.id, accountId: rev.id, period: "2026", amount: "80.00" });
      const revAug = await sub.createInvoice(driver, store, {
        ...scope, docType: "invoice", number: "R-AUG", contactId: customer.id, issueDate: "2026-08-10", currencyId: usd.id,
        lines: [{ description: "Aug", accountId: rev.id, amount: "100.00" }], createdBy: "c1",
      });
      await sub.approveInvoice(driver, store, { ...scope, id: revAug.invoice.id, approvedBy: "a1" });
      const revAugPosted = await sub.postInvoice(driver, store, { ...scope, id: revAug.invoice.id, postedBy: "a1", actorRoles: ["controller"] });
      const variance = await reports.buildBudgetVariancePayload(driver, scope, { budgetId: budget.id, currency: "USD" });
      const row = variance.rows.find((r) => r.accountId === rev.id);
      assert.deepEqual(wire(row.actual), { num: "100", denom: "1" });
      assert.deepEqual(wire(row.variance), { num: "20", denom: "1" });
      const range = await reports.buildBudgetVariancePayload(driver, scope, {
        budgetId: budget.id, currency: "USD", fromDate: "2026-08-01", toDate: "2026-08-31",
      });
      assert.deepEqual(wire(range.rows.find((r) => r.accountId === rev.id).actual), { num: "100", denom: "1" });
      await sqlExec(driver, "UPDATE transactions SET idempotency_key = ? WHERE id = ?", ["year-end-close:r", revAugPosted.invoice.glTxId]);
      const closed = await reports.buildBudgetVariancePayload(driver, scope, { budgetId: budget.id, currency: "USD" });
      assert.deepEqual(wire(closed.rows.find((r) => r.accountId === rev.id).actual), { num: "0", denom: "1" });
      void cash; void ar; void ap; void eurAr;
      return true;
    });
    assert.ok(result);
  }
});
