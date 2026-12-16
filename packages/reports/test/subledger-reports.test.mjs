// SPDX-License-Identifier: MIT
// Phase 6B subledger report projections (AR/AP aging, vendor 1099/tax and
// budget-vs-actual) on SQLite, Turso and PostgreSQL, with exact rational
// totals, currency scoping, sure-document rendering and fail-closed guards.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildAgingReportPayload,
  buildBudgetVariancePayload,
  buildVendorTaxPayload,
  generateReport,
  renderReportPayload,
} from "../dist/index.js";
import {
  AccountingStore,
  createAccountingStore,
  initCoreBook,
} from "@shing.wong/sure-accounting-host-node";
import * as sub from "@shing.wong/sure-accounting-host-node/subledgers";
import { ENGINES, REQUIRE_ALL, withEngine } from "../../host-node/test/engine-helpers.mjs";

function wire(value) {
  return { num: value.num.toString(), denom: value.denom.toString() };
}

async function runScenario(engine, t) {
  return withEngine(engine, t, async (driver) => {
    const init = await initCoreBook(driver, {
      companyId: "rep-co",
      bookName: "Report Book",
      baseCurrency: "USD",
      modules: ["subledgers", "advanced-gl", "multi-company"],
    });
    const store = createAccountingStore(driver);
    const scope = { companyId: init.companyId, bookId: init.bookId };
    const usd = await store.getDefaultCommodity(init.companyId);
    const mk = (code, name, type, commodityId = usd.id) =>
      store.createAccount({ companyId: init.companyId, bookId: init.bookId, code, name, accountType: type, commodityId });
    const cash = await mk("1010", "Cash", "BANK");
    const ar = await mk("1100", "AR", "RECEIVABLE");
    const ap = await mk("2010", "AP", "PAYABLE");
    const tax = await mk("2200", "Tax", "LIABILITY");
    const rev = await mk("4020", "Revenue", "INCOME");
    const exp = await mk("5100", "Expense", "EXPENSE");
    const customer = await sub.createCustomer(driver, store, { ...scope, name: "Report Customer" });
    const vendor = await sub.createVendor(driver, store, { ...scope, name: "Report Vendor", is1099: true, taxId: "99-1234" });
    const invoice = await sub.createInvoice(driver, store, {
      ...scope,
      docType: "invoice",
      number: "R-INV-1",
      contactId: customer.id,
      issueDate: "2026-01-10",
      dueDate: "2026-02-10",
      currencyId: usd.id,
      lines: [{ description: "Service", accountId: rev.id, amount: "100.00", taxAmount: "10.00" }],
      createdBy: "creator",
    });
    await sub.approveInvoice(driver, store, { ...scope, id: invoice.invoice.id, approvedBy: "approver" });
    await sub.postInvoice(driver, store, { ...scope, id: invoice.invoice.id, postedBy: "approver" });
    await sub.applyPayment(driver, store, {
      ...scope,
      invoiceId: invoice.invoice.id,
      paymentDate: "2026-01-20",
      amount: "40.00",
      createdBy: "approver",
    });
    const bill = await sub.createInvoice(driver, store, {
      ...scope,
      docType: "bill",
      number: "R-BILL-1",
      contactId: vendor.id,
      issueDate: "2026-01-05",
      dueDate: "2026-01-15",
      currencyId: usd.id,
      lines: [{ description: "Rent", accountId: exp.id, amount: "200.00", taxAmount: "20.00" }],
      createdBy: "creator",
    });
    await sub.approveInvoice(driver, store, { ...scope, id: bill.invoice.id, approvedBy: "approver" });
    await sub.postInvoice(driver, store, { ...scope, id: bill.invoice.id, postedBy: "approver" });
    await sub.applyPayment(driver, store, {
      ...scope,
      invoiceId: bill.invoice.id,
      paymentDate: "2026-01-18",
      amount: "220.00",
      createdBy: "approver",
    });
    const budget = await sub.createBudget(driver, { ...scope, name: "Report Budget", fiscalYear: 2026 });
    await sub.setBudgetAmount(driver, {
      ...scope,
      budgetId: budget.id,
      accountId: exp.id,
      period: "2026-01",
      amount: "250.00",
    });

    const arAging = await buildAgingReportPayload(driver, scope, { asOf: "2026-03-01", currency: "USD" }, "ar-aging");
    assert.equal(arAging.rows.length, 1);
    assert.deepEqual(wire(arAging.rows[0].outstanding), { num: "70", denom: "1" });
    assert.equal(arAging.rows[0].bucket, "1_30");
    assert.deepEqual(wire(arAging.totals.days1to30), { num: "70", denom: "1" });
    const arArtifact = renderReportPayload(arAging, { format: "html" });
    assert.match(arArtifact.html, /Accounts Receivable Aging/);
    assert.match(arArtifact.html, /70\.00/);
    assert.equal(arArtifact.guardStatus, "passed");

    const apAging = await buildAgingReportPayload(driver, scope, { asOf: "2026-03-01", currency: "USD" }, "ap-aging");
    assert.equal(apAging.rows.length, 0);
    assert.deepEqual(wire(apAging.totals.outstanding), { num: "0", denom: "1" });

    const vendorTax = await buildVendorTaxPayload(driver, scope, { year: 2026, currency: "USD" });
    assert.equal(vendorTax.rows.length, 1);
    assert.equal(vendorTax.rows[0].taxIdLast4, "1234");
    assert.deepEqual(wire(vendorTax.rows[0].totalBilled), { num: "220", denom: "1" });
    assert.deepEqual(wire(vendorTax.rows[0].totalPaid), { num: "220", denom: "1" });
    const vendorJson = renderReportPayload(vendorTax, { format: "json" });
    assert.equal(JSON.parse(vendorJson.json).reportType, "vendor-tax");
    assert.equal(renderReportPayload(vendorTax, { format: "csv" }).csv.split("\n")[0], "Vendor,Tax ID last 4,Bills,Payments,Total billed,Total paid");

    const variance = await buildBudgetVariancePayload(driver, scope, { budgetId: budget.id, currency: "USD" });
    assert.equal(variance.rows.length, 1);
    assert.deepEqual(wire(variance.rows[0].budget), { num: "250", denom: "1" });
    assert.deepEqual(wire(variance.rows[0].actual), { num: "200", denom: "1" });
    assert.deepEqual(wire(variance.rows[0].variance), { num: "50", denom: "1" });
    assert.deepEqual(wire(variance.totals.variance), { num: "50", denom: "1" });
    const varArtifact = renderReportPayload(variance, { format: "html" });
    assert.match(varArtifact.html, /Budget vs Actual/);
    assert.equal(varArtifact.guardStatus, "passed");

    const viaGenerator = await generateReport({
      type: "ar-aging",
      driver,
      scope,
      options: { asOf: "2026-03-01", currency: "USD", generatedAt: "2026-03-01" },
      format: "json",
    });
    assert.equal(JSON.parse(viaGenerator.json).reportType, "ar-aging");

    // Open credit note and bill credit produce negative aging rows and still render all formats.
    const creditNote = await sub.createInvoice(driver, store, {
      ...scope,
      docType: "credit_note",
      number: "R-CN-1",
      contactId: customer.id,
      issueDate: "2026-01-15",
      dueDate: "2026-02-15",
      currencyId: usd.id,
      lines: [{ description: "Credit return", accountId: rev.id, amount: "25.00" }],
      createdBy: "creator",
    });
    await sub.approveInvoice(driver, store, { ...scope, id: creditNote.invoice.id, approvedBy: "approver" });
    await sub.postInvoice(driver, store, { ...scope, id: creditNote.invoice.id, postedBy: "approver" });
    const billCredit = await sub.createInvoice(driver, store, {
      ...scope,
      docType: "bill_credit",
      number: "R-BC-1",
      contactId: vendor.id,
      issueDate: "2026-01-16",
      dueDate: "2026-02-16",
      currencyId: usd.id,
      lines: [{ description: "Vendor credit", accountId: exp.id, amount: "15.00" }],
      createdBy: "creator",
    });
    await sub.approveInvoice(driver, store, { ...scope, id: billCredit.invoice.id, approvedBy: "approver" });
    await sub.postInvoice(driver, store, { ...scope, id: billCredit.invoice.id, postedBy: "approver" });
    const arWithCredit = await buildAgingReportPayload(driver, scope, { asOf: "2026-03-01", currency: "USD" }, "ar-aging");
    assert.equal(arWithCredit.rows.length, 2);
    assert.ok(arWithCredit.rows.some((row) => JSON.stringify(row.outstanding) === JSON.stringify({ num: "-25", denom: "1" })));
    assert.deepEqual(wire(arWithCredit.totals.outstanding), { num: "45", denom: "1" });
    for (const format of ["html", "json", "csv"]) {
      assert.equal(renderReportPayload(arWithCredit, { format }).guardStatus, "passed");
    }
    const apWithCredit = await buildAgingReportPayload(driver, scope, { asOf: "2026-03-01", currency: "USD" }, "ap-aging");
    assert.equal(apWithCredit.rows.length, 1);
    assert.deepEqual(wire(apWithCredit.totals.outstanding), { num: "-15", denom: "1" });
    for (const format of ["html", "json", "csv"]) {
      assert.equal(renderReportPayload(apWithCredit, { format }).guardStatus, "passed");
    }

    // Guard tampering fails closed.
    const tampered = structuredClone(arAging);
    tampered.totals.days1to30 = { num: "1", denom: "1" };
    assert.throws(
      () => renderReportPayload(tampered, { format: "html" }),
      (error) => error.code === "E_REPORT_GUARD" && error.guardCode === "E_GUARD",
    );

    // Budget variance requires budgetId; unknown budget fails closed.
    await assert.rejects(() => buildBudgetVariancePayload(driver, scope, {}), (error) => error.code === "E_CLI_ARGS");
    await assert.rejects(
      () => buildBudgetVariancePayload(driver, scope, { budgetId: "missing" }),
      (error) => error.code === "E_COMPANY_NOT_FOUND",
    );

    // Mixed-currency aging fails closed without explicit currency.
    const eur = await store.ensureCommodity({ companyId: init.companyId, mnemonic: "EUR" });
    const eurCustomer = await sub.createCustomer(driver, store, { ...scope, name: "Euro Customer" });
    const eurRevenue = await mk("4021", "EUR Revenue", "INCOME", eur.id);
    const eurAr = await mk("1101", "EUR AR", "RECEIVABLE", eur.id);
    void ar;
    const eurInvoice = await sub.createInvoice(driver, store, {
      ...scope,
      docType: "invoice",
      number: "R-EUR-1",
      contactId: eurCustomer.id,
      issueDate: "2026-02-01",
      currencyId: eur.id,
      lines: [{ description: "EUR service", accountId: eurRevenue.id, amount: "50.00" }],
      createdBy: "creator",
    });
    await sub.approveInvoice(driver, store, { ...scope, id: eurInvoice.invoice.id, approvedBy: "approver" });
    await sub.postInvoice(driver, store, { ...scope, id: eurInvoice.invoice.id, postedBy: "approver" });
    await assert.rejects(
      () => buildAgingReportPayload(driver, scope, { asOf: "2026-03-01" }, "ar-aging"),
      (error) => error.code === "E_CLI_ARGS" && /multiple currencies/i.test(error.message),
    );
    void eurAr;
    const eurCo = await initCoreBook(driver, {
      companyId: "rep-eur",
      bookName: "EUR Book",
      baseCurrency: "EUR",
      modules: ["subledgers", "multi-company"],
    });
    const eurScope = { companyId: eurCo.companyId, bookId: eurCo.bookId };
    const eurStore = createAccountingStore(driver);
    const eurCur = await eurStore.getDefaultCommodity("rep-eur");
    const eurRev = await eurStore.createAccount({ companyId: "rep-eur", bookId: eurCo.bookId, code: "4020", name: "EUR Revenue", accountType: "INCOME", commodityId: eurCur.id });
    const eurRecv = await eurStore.createAccount({ companyId: "rep-eur", bookId: eurCo.bookId, code: "1100", name: "EUR AR", accountType: "RECEIVABLE", commodityId: eurCur.id });
    const eurCust = await sub.createCustomer(driver, eurStore, { ...eurScope, name: "Euro Customer" });
    const eurInv = await sub.createInvoice(driver, eurStore, {
      ...eurScope,
      docType: "invoice",
      number: "EUR-INV-1",
      contactId: eurCust.id,
      issueDate: "2026-02-01",
      currencyId: eurCur.id,
      lines: [{ description: "EUR service", accountId: eurRev.id, amount: "50.00" }],
      createdBy: "creator",
    });
    await sub.approveInvoice(driver, eurStore, { ...eurScope, id: eurInv.invoice.id, approvedBy: "approver" });
    await sub.postInvoice(driver, eurStore, { ...eurScope, id: eurInv.invoice.id, postedBy: "approver" });
    const eurAging = await buildAgingReportPayload(driver, eurScope, { asOf: "2026-03-01" }, "ar-aging");
    assert.equal(eurAging.currency.mnemonic, "EUR");
    assert.deepEqual(wire(eurAging.totals.outstanding), { num: "50", denom: "1" });
    void eurRecv;
    void eurCust;

    return { engine };
  });
}

for (const engine of ENGINES) {
  test(`subledger reports (aging/vendor-tax/budget-variance) on ${engine}`, async (t) => {
    const result = await runScenario(engine, t);
    if (!result && !REQUIRE_ALL) t.skip(`${engine} not available`);
  });
}

test("subledger reports fail closed when subledgers schema is missing", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sure-rep-missing-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { openDriver } = await import("@shing.wong/sure-accounting-host-node");
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "core.db") });
  try {
    const init = await initCoreBook(driver, { companyId: "c", baseCurrency: "USD" });
    await assert.rejects(
      () => buildAgingReportPayload(driver, { companyId: "c", bookId: init.bookId }, {}),
      (error) => error.code === "E_CLI_ARGS" && /subledgers schema module/.test(error.message),
    );
  } finally {
    await driver.close();
  }
});
