// SPDX-License-Identifier: MIT
// RC2 backend data-entry prerequisite tests: draft journal update with
// period/immutability/version rules, contact and draft invoice/bill updates
// with exact server-side rational recomputation, and list filters/cursor
// pagination across invoice, payment, batch and bank statement APIs on all
// three storage engines.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AccountingError,
  createAccountingStore,
  initCoreBook,
} from "../dist/index.js";
import * as sub from "../dist/subledgers.js";
import { ENGINES, withEngine } from "./engine-helpers.mjs";

function wire(value) {
  return { num: value.num.toString(), denom: value.denom.toString() };
}

async function runUpdateScenario(engine, t) {
  return withEngine(engine, t, async (driver) => {
    const init = await initCoreBook(driver, {
      modules: ["multi-company", "subledgers", "advanced-gl"],
      companyId: "upd-co",
      bookName: "Update Book",
      baseCurrency: "USD",
    });
    const store = createAccountingStore(driver);
    const scope = { companyId: init.companyId, bookId: init.bookId };
    const usd = await store.getDefaultCommodity(init.companyId);
    const eur = await store.ensureCommodity({ companyId: init.companyId, namespace: "CURRENCY", mnemonic: "EUR", fullname: "Euro", fraction: 100n });
    const mk = (code, name, type, commodityId = usd.id, extra = {}) =>
      store.createAccount({ companyId: init.companyId, bookId: init.bookId, code, name, accountType: type, commodityId, ...extra });
    const bank = await mk("1010", "Operating Bank", "BANK");
    const ar = await mk("1100", "AR", "RECEIVABLE");
    const ap = await mk("2010", "AP", "PAYABLE");
    const rev = await mk("4020", "Service Revenue", "INCOME");
    const exp = await mk("5100", "Expense", "EXPENSE");
    const placeholder = await mk("4050", "Placeholder Income", "INCOME", usd.id, { placeholder: true });
    const archived = await mk("5190", "Archived Expense", "EXPENSE");
    await store.archiveAccount(archived.id, { companyId: init.companyId, bookId: init.bookId });
    const eurRev = await mk("4030", "EUR Revenue", "INCOME", eur.id);

    // Draft journal update: fields/splits, optimistic version, posted and closed period guards.
    const draft = await store.createTransaction({
      companyId: init.companyId,
      bookId: init.bookId,
      currencyId: usd.id,
      postDate: "2026-03-01",
      description: "Draft to edit",
      status: "draft",
      createdBy: "clerk",
      splits: [
        { accountId: bank.id, valueNum: 10000n, valueDenom: 100n, quantityNum: 10000n, quantityDenom: 100n },
        { accountId: rev.id, valueNum: -10000n, valueDenom: 100n, quantityNum: -10000n, quantityDenom: 100n },
      ],
    });
    const updatedDraft = await store.updateDraft(draft.id, {
      description: "Updated draft",
      postDate: "2026-03-02",
      expectedVersion: 1,
      splits: [
        { accountId: bank.id, valueNum: 25000n, valueDenom: 100n, quantityNum: 25000n, quantityDenom: 100n },
        { accountId: rev.id, valueNum: -25000n, valueDenom: 100n, quantityNum: -25000n, quantityDenom: 100n },
      ],
    }, scope);
    assert.equal(updatedDraft.description, "Updated draft");
    assert.equal(updatedDraft.postDate, "2026-03-02");
    assert.equal(updatedDraft.version, 2);
    assert.equal(updatedDraft.splits[0].valueNum, 25000n);
    await assert.rejects(
      () => store.updateDraft(draft.id, { description: "Stale", expectedVersion: 1 }, scope),
      (error) => error instanceof AccountingError && error.code === "E_CONFLICT",
    );
    const posted = await store.createTransaction({
      companyId: init.companyId,
      bookId: init.bookId,
      currencyId: usd.id,
      postDate: "2026-03-03",
      description: "Posted immutable",
      status: "posted",
      createdBy: "clerk",
      postedBy: "owner",
      splits: [
        { accountId: bank.id, valueNum: 1000n, valueDenom: 100n, quantityNum: 1000n, quantityDenom: 100n },
        { accountId: rev.id, valueNum: -1000n, valueDenom: 100n, quantityNum: -1000n, quantityDenom: 100n },
      ],
    });
    await assert.rejects(
      () => store.updateDraft(posted.id, { description: "Nope" }, scope),
      (error) => error instanceof AccountingError && error.code === "E_TX_IMMUTABLE",
    );
    // Closed-period draft update rejection.
    const closedDraft = await store.createTransaction({
      companyId: init.companyId,
      bookId: init.bookId,
      currencyId: usd.id,
      postDate: "2026-04-10",
      description: "Draft in April",
      status: "draft",
      createdBy: "clerk",
      splits: [
        { accountId: bank.id, valueNum: 500n, valueDenom: 100n, quantityNum: 500n, quantityDenom: 100n },
        { accountId: rev.id, valueNum: -500n, valueDenom: 100n, quantityNum: -500n, quantityDenom: 100n },
      ],
    });
    await store.openPeriod({
      companyId: init.companyId,
      bookId: init.bookId,
      name: "2026-04",
      startDate: "2026-04-01",
      endDate: "2026-04-30",
    });
    await store.closePeriod({
      companyId: init.companyId,
      bookId: init.bookId,
      companyIdForQuery: undefined,
      name: "2026-04",
      status: "hard_closed",
      actor: "owner",
      actorRoles: ["company_owner"],
    });
    await assert.rejects(
      () => store.updateDraft(closedDraft.id, { description: "Blocked in closed period" }, scope),
      (error) => error instanceof AccountingError && error.code === "E_PERIOD_CLOSED",
    );

    // Contacts update/filter/pagination/archive.
    const customers = [];
    for (let index = 1; index <= 3; index += 1) {
      customers.push(await sub.createCustomer(driver, store, {
        id: `cust-${index}`,
        ...scope,
        name: `Customer ${index}`,
        email: `customer${index}@example.invalid`,
      }));
    }
    const updatedCustomer = await sub.updateContact(driver, store, "customer", {
      ...scope,
      id: "cust-2",
      expectedVersion: 1,
      name: "Customer Two Updated",
      phone: "+1-555-0111",
      termsDays: 15,
      taxId: "00-0000002",
      actor: "clerk",
    });
    assert.equal(updatedCustomer.name, "Customer Two Updated");
    assert.equal(updatedCustomer.version, 2);
    assert.equal(updatedCustomer.termsDays, 15);
    await assert.rejects(
      () => sub.updateContact(driver, store, "customer", { ...scope, id: "cust-2", expectedVersion: 1, name: "Stale" }),
      (error) => error instanceof AccountingError && error.code === "E_CONFLICT",
    );
    const page1 = await sub.listCustomers(driver, { ...scope, limit: 1 });
    assert.equal(page1.length, 1);
    const page2 = await sub.listCustomers(driver, { ...scope, limit: 2, cursor: sub.encodeListCursor(1) });
    assert.equal(page2.length, 2);
    assert.ok(!page2.some((row) => row.id === page1[0].id));
    const searched = await sub.listCustomers(driver, { ...scope, q: "two updated" });
    assert.equal(searched.length, 1);
    assert.equal(searched[0].id, "cust-2");
    const byEmail = await sub.listCustomers(driver, { ...scope, q: "customer3@" });
    assert.equal(byEmail.length, 1);
    await assert.rejects(
      () => sub.listCustomers(driver, { ...scope, cursor: "not-a-valid-cursor!" }),
      (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS",
    );
    const archivedCustomer = await sub.archiveContact(driver, store, "customer", { ...scope, id: "cust-3", expectedVersion: 1 });
    assert.equal(archivedCustomer.status, "archived");
    assert.equal((await sub.listCustomers(driver, { ...scope })).length, 2);
    assert.equal((await sub.listCustomers(driver, { ...scope, includeArchived: true })).length, 3);

    const vendor = await sub.createVendor(driver, store, { id: "vend-1", ...scope, name: "Vendor One" });
    const updatedVendor = await sub.updateContact(driver, store, "vendor", {
      ...scope,
      id: vendor.id,
      expectedVersion: 1,
      name: "Vendor One Updated",
      is1099: true,
      taxId: "00-0000101",
      defaultExpenseAccountId: exp.id,
      email: "vendor1@example.example",
    });
    assert.equal(updatedVendor.is1099, true);
    assert.equal(updatedVendor.defaultExpenseAccountId, exp.id);
    assert.equal(updatedVendor.version, 2);
    assert.equal((await sub.listVendors(driver, { ...scope, only1099: true, q: "one updated" })).length, 1);

    // Invoice draft update: server-side exact rational recomputation and validation rules.
    const createdInvoice = await sub.createInvoice(driver, store, {
      ...scope,
      id: "inv-upd-1",
      docType: "invoice",
      number: "INV-UPD-1",
      contactId: "cust-1",
      issueDate: "2026-05-01",
      dueDate: "2026-06-01",
      currencyId: usd.id,
      memo: "Initial memo",
      lines: [
        { description: "Line A", accountId: rev.id, quantity: "2", unitPrice: "50.00" },
        { description: "Line B", accountId: rev.id, amount: "25.00" },
      ],
      createdBy: "clerk",
    });
    assert.deepEqual(wire(createdInvoice.invoice.total), { num: "125", denom: "1" });
    const updatedInvoice = await sub.updateInvoice(driver, store, {
      ...scope,
      id: "inv-upd-1",
      expectedVersion: 1,
      number: "INV-UPD-1A",
      issueDate: "2026-05-02",
      dueDate: "2026-06-02",
      memo: "Updated memo",
      lines: [
        { description: "Line A2", accountId: rev.id, quantity: "3", unitPrice: "25.00", taxAmount: "5.50" },
        { description: "Line B2", accountId: rev.id, amount: "14.50" },
      ],
    });
    assert.equal(updatedInvoice.number, "INV-UPD-1A");
    assert.equal(updatedInvoice.version, 2);
    assert.equal(updatedInvoice.entries.length, 2);
    assert.deepEqual(wire(updatedInvoice.subtotal), { num: "179", denom: "2" });
    assert.deepEqual(wire(updatedInvoice.tax), { num: "11", denom: "2" });
    assert.deepEqual(wire(updatedInvoice.total), { num: "95", denom: "1" });
    assert.equal(updatedInvoice.memo, "Updated memo");
    await assert.rejects(
      () => sub.updateInvoice(driver, store, { ...scope, id: "inv-upd-1", expectedVersion: 1, memo: "Stale" }),
      (error) => error instanceof AccountingError && error.code === "E_CONFLICT",
    );
    await assert.rejects(
      () => sub.updateInvoice(driver, store, {
        ...scope,
        id: "inv-upd-1",
        expectedVersion: 2,
        lines: [{ description: "Bad math", accountId: rev.id, quantity: "2", unitPrice: "10.00", amount: "25.00" }],
      }),
      (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS",
    );
    await assert.rejects(
      () => sub.updateInvoice(driver, store, {
        ...scope,
        id: "inv-upd-1",
        expectedVersion: 2,
        lines: [{ description: "Placeholder", accountId: placeholder.id, amount: "10.00" }],
      }),
      (error) => error instanceof AccountingError && error.code === "E_PLACEHOLDER_ACCOUNT",
    );
    await assert.rejects(
      () => sub.updateInvoice(driver, store, {
        ...scope,
        id: "inv-upd-1",
        expectedVersion: 2,
        lines: [{ description: "Archived", accountId: archived.id, amount: "10.00" }],
      }),
      (error) => error instanceof AccountingError && error.code === "E_ACCOUNT_ARCHIVED",
    );
    await assert.rejects(
      () => sub.updateInvoice(driver, store, {
        ...scope,
        id: "inv-upd-1",
        expectedVersion: 2,
        lines: [{ description: "Wrong currency", accountId: eurRev.id, amount: "10.00" }],
      }),
      (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS",
    );

    const approvedInvoice = await sub.createInvoice(driver, store, {
      ...scope,
      id: "inv-upd-2",
      docType: "invoice",
      number: "INV-UPD-2",
      contactId: "cust-1",
      issueDate: "2026-05-03",
      dueDate: "2026-06-03",
      currencyId: usd.id,
      memo: "Searchable alpha invoice",
      lines: [{ description: "Approved line", accountId: rev.id, quantity: "1", unitPrice: "75.00" }],
      createdBy: "clerk",
    });
    await sub.approveInvoice(driver, store, { ...scope, id: approvedInvoice.invoice.id, approvedBy: "controller" });
    await assert.rejects(
      () => sub.updateInvoice(driver, store, { ...scope, id: approvedInvoice.invoice.id, expectedVersion: 2, memo: "Nope" }),
      (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS",
    );
    const postedInvoice = await sub.postInvoice(driver, store, {
      ...scope,
      id: approvedInvoice.invoice.id,
      postedBy: "controller",
      actorRoles: ["controller"],
    });
    assert.equal(postedInvoice.invoice.status, "posted");
    await assert.rejects(
      () => sub.updateInvoice(driver, store, { ...scope, id: approvedInvoice.invoice.id, memo: "Nope" }),
      (error) => error instanceof AccountingError && error.code === "E_SUBLEDGER_IMMUTABLE",
    );

    const otherDraft = await sub.createInvoice(driver, store, {
      ...scope,
      id: "inv-upd-3",
      docType: "invoice",
      number: "INV-UPD-3",
      contactId: "cust-2",
      issueDate: "2026-04-20",
      dueDate: "2026-05-20",
      currencyId: usd.id,
      memo: "Earlier draft",
      lines: [{ description: "Earlier line", accountId: rev.id, amount: "40.00" }],
      createdBy: "clerk",
    });
    assert.ok(otherDraft.invoice.id);
    const filtered = await sub.listInvoices(driver, {
      ...scope,
      docType: "invoice",
      contactId: "cust-1",
      fromDate: "2026-05-01",
      toDate: "2026-05-31",
      currencyId: usd.id,
      q: "alpha",
      limit: 10,
    });
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].id, "inv-upd-2");
    const pagedInvoices = await sub.listInvoices(driver, { ...scope, docType: "invoice", limit: 1 });
    assert.equal(pagedInvoices.length, 1);
    const nextInvoices = await sub.listInvoices(driver, { ...scope, docType: "invoice", limit: 2, cursor: sub.encodeListCursor(1) });
    assert.equal(nextInvoices.length, 2);
    assert.ok(!nextInvoices.some((row) => row.id === pagedInvoices[0].id));

    // Payment and payment batch list/get filters.
    const payment = await sub.applyPayment(driver, store, {
      ...scope,
      id: "pay-upd-1",
      invoiceId: "inv-upd-2",
      paymentDate: "2026-05-15",
      amount: "25.00",
      method: "ach",
      reference: "REF-ALPHA",
      bankAccountId: bank.id,
      idempotencyKey: "pay:upd:1",
      createdBy: "clerk",
      postedBy: "controller",
      actorRoles: ["controller"],
    });
    assert.equal(payment.invoice.status, "posted");
    const listedPayments = await sub.listPayments(driver, { ...scope, invoiceId: "inv-upd-2", q: "alpha", limit: 5 });
    assert.equal(listedPayments.length, 1);
    assert.equal(listedPayments[0].id, "pay-upd-1");
    assert.equal((await sub.listPayments(driver, { ...scope, q: "no-such-reference" })).length, 0);

    const bill = await sub.createInvoice(driver, store, {
      ...scope,
      id: "bill-upd-1",
      docType: "bill",
      number: "BILL-UPD-1",
      contactId: "vend-1",
      issueDate: "2026-05-05",
      dueDate: "2026-06-04",
      currencyId: usd.id,
      memo: "Batch bill",
      lines: [{ description: "Vendor expense", accountId: exp.id, amount: "60.00" }],
      createdBy: "clerk",
    });
    await sub.approveInvoice(driver, store, { ...scope, id: bill.invoice.id, approvedBy: "controller" });
    await sub.postInvoice(driver, store, { ...scope, id: bill.invoice.id, postedBy: "controller", actorRoles: ["controller"] });
    const batch = await sub.createPaymentBatch(driver, store, {
      ...scope,
      id: "batch-upd-1",
      batchDate: "2026-05-20",
      items: [{ invoiceId: "bill-upd-1" }],
      memo: "Searchable batch memo",
      createdBy: "clerk",
    });
    await sub.approvePaymentBatch(driver, store, { ...scope, id: batch.id, approvedBy: "controller" });
    const postedBatch = await sub.postPaymentBatch(driver, store, {
      ...scope,
      id: batch.id,
      postedBy: "controller",
      bankAccountId: bank.id,
      actorRoles: ["controller"],
    });
    assert.equal(postedBatch.batch.status, "posted");
    const fetchedBatch = await sub.getPaymentBatch(driver, { ...scope, id: batch.id });
    assert.equal(fetchedBatch.payments.length, 1);
    const listedBatches = await sub.listPaymentBatches(driver, {
      ...scope,
      status: "posted",
      fromDate: "2026-05-01",
      toDate: "2026-05-31",
      q: "searchable",
      limit: 5,
    });
    assert.equal(listedBatches.length, 1);
    assert.equal(listedBatches[0].id, batch.id);
    assert.equal((await sub.listPaymentBatches(driver, { ...scope, status: "draft" })).length, 0);

    // Bank statement filters/cursor.
    const csv = ["Date,Description,Amount,Reference,Fitid", "2026-05-20,BATCH PAYMENT,-60.00,REF-1,FIT-UPD-1", ""].join("\n");
    const imported = await sub.importBankStatement(driver, store, {
      ...scope,
      id: "stmt-upd-1",
      accountId: bank.id,
      filename: "upd-statement.csv",
      format: "csv",
      content: csv,
      importedBy: "clerk",
    });
    assert.equal(imported.statement.lines.length, 1);
    const statements = await sub.listBankStatements(driver, {
      ...scope,
      accountId: bank.id,
      status: "imported",
      fromDate: "2026-05-01",
      toDate: "2026-05-31",
      q: "upd-statement",
      limit: 1,
    });
    assert.equal(statements.length, 1);
    assert.equal(statements[0].id, "stmt-upd-1");
    assert.equal((await sub.listBankStatements(driver, { ...scope, q: "missing-file" })).length, 0);
  });
}

for (const engine of ENGINES) {
  test(`RC2 update and filter APIs with exact recomputation (${engine})`, async (t) => {
    await runUpdateScenario(engine, t);
  });
}
