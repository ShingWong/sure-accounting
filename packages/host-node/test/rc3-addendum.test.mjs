// SPDX-License-Identifier: MIT
// RC3 verification addendum regressions: subledger currency metadata for KWD
// payment batches and budgets, branding clear expectedVersion validation and
// UI source guards for decimal formatting, WS RBAC, rational drafts, aging and
// demo copy.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AccountingError,
  createAccountingStore,
  initCoreBook,
} from "../dist/index.js";
import * as sub from "../dist/subledgers.js";
import { clearBrandingLogo } from "../dist/branding.js";
import { ENGINES, withEngine } from "./engine-helpers.mjs";

const here = dirname(fileURLToPath(import.meta.url));

function wire(value) {
  return { num: value.num.toString(), denom: value.denom.toString() };
}

function codeOf(code) {
  return (error) => error instanceof AccountingError && error.code === code;
}

test("RC3 addendum: KWD payment batch and budget records expose currency metadata (3 engines)", async (t) => {
  for (const engine of ENGINES) {
    await withEngine(engine, t, async (driver) => {
      const init = await initCoreBook(driver, {
        modules: ["multi-company", "subledgers", "advanced-gl"],
        companyId: "rc3-co",
        bookName: "RC3 Book",
        baseCurrency: "USD",
      });
      const store = createAccountingStore(driver);
      const scope = { companyId: init.companyId, bookId: init.bookId };
      const kwd = await store.ensureCommodity({
        companyId: init.companyId,
        namespace: "CURRENCY",
        mnemonic: "KWD",
        fullname: "Kuwaiti Dinar",
        fraction: 1000n,
      });
      const mk = (code, name, accountType) =>
        store.createAccount({
          companyId: init.companyId,
          bookId: init.bookId,
          code,
          name,
          accountType,
          commodityId: kwd.id,
        });
      const expense = await mk("5110", "KWD Expense", "EXPENSE");
      await mk("2110", "KWD Accounts Payable", "PAYABLE");
      const vendor = await sub.createVendor(driver, store, {
        companyId: init.companyId,
        bookId: init.bookId,
        name: "KWD Vendor",
        email: "kwd-vendor@example.test",
      });
      const bill = await sub.createInvoice(driver, store, {
        ...scope,
        docType: "bill",
        number: "KWD-BILL-1",
        contactId: vendor.id,
        issueDate: "2026-03-01",
        dueDate: "2026-03-31",
        currencyId: kwd.id,
        lines: [{ description: "KWD supplies", accountId: expense.id, quantity: "1", unitPrice: "1.005" }],
        createdBy: "clerk",
      });
      assert.deepEqual(wire(bill.invoice.total), { num: "201", denom: "200" });
      await sub.approveInvoice(driver, store, { ...scope, id: bill.invoice.id, approvedBy: "controller" });
      await sub.postInvoice(driver, store, {
        ...scope,
        id: bill.invoice.id,
        postedBy: "controller",
        actorRoles: ["controller", "company_owner"],
      });

      const batch = await sub.createPaymentBatch(driver, store, {
        ...scope,
        batchDate: "2026-03-05",
        items: [{ invoiceId: bill.invoice.id }],
        createdBy: "clerk",
      });
      assert.equal(batch.currencyId, kwd.id);
      assert.deepEqual(wire(batch.total), { num: "201", denom: "200" });
      const gotBatch = await sub.getPaymentBatch(driver, { ...scope, id: batch.id });
      assert.equal(gotBatch.currencyId, kwd.id);
      const listedBatches = await sub.listPaymentBatches(driver, { ...scope });
      assert.equal(listedBatches.find((entry) => entry.id === batch.id)?.currencyId, kwd.id);

      const budget = await sub.createBudget(driver, { ...scope, name: "KWD Budget", fiscalYear: 2026 });
      const amount = await sub.setBudgetAmount(driver, {
        ...scope,
        budgetId: budget.id,
        accountId: expense.id,
        period: "2026-03",
        amount: "1.005",
      });
      assert.equal(amount.currencyId, kwd.id);
      assert.deepEqual(wire(amount.amount), { num: "201", denom: "200" });
      const gotBudget = await sub.getBudget(driver, { ...scope, id: budget.id });
      assert.equal(gotBudget.amounts.length, 1);
      assert.equal(gotBudget.amounts[0].currencyId, kwd.id);
      assert.deepEqual(wire(gotBudget.amounts[0].amount), { num: "201", denom: "200" });
      const listedBudgets = await sub.listBudgets(driver, { ...scope });
      assert.equal(listedBudgets.find((entry) => entry.id === budget.id)?.amounts[0]?.currencyId, kwd.id);
    });
  }
});

test("RC3 addendum: clearBrandingLogo validates expectedVersion before missing-row return", async (t) => {
  await withEngine("sqlite", t, async (driver) => {
    await initCoreBook(driver, {
      modules: ["multi-company", "subledgers"],
      companyId: "brand-rc3",
      legalName: "Brand RC3",
      baseCurrency: "USD",
    });
    await assert.rejects(
      () => clearBrandingLogo(driver, { companyId: "brand-rc3", expectedVersion: 1 }),
      codeOf("E_CONFLICT"),
    );
    await assert.rejects(
      () => clearBrandingLogo(driver, { companyId: "brand-rc3", expectedVersion: -1 }),
      codeOf("E_BRANDING_INVALID"),
    );
    const cleared = await clearBrandingLogo(driver, { companyId: "brand-rc3", expectedVersion: 0 });
    assert.equal(cleared.version, 0);
    assert.equal(cleared.logoSvg, null);
  });
});

test("RC3 addendum: UI source guards for decimals, WS RBAC, rational drafts, aging and demo copy", () => {
  const read = (name) => readFileSync(resolve(here, "..", "..", "..", "ui", "src", name), "utf8");
  const contacts = read("contacts-payments-screens.ts");
  assert.match(contacts, /const batchCurrencyFor = \(batch: Rec\)/);
  assert.match(contacts, /docById\.get\(firstInvoiceId\)\?\.currencyId/);
  assert.doesNotMatch(contacts, /formatRational\(batch\.total, currencyDecimals\(batch\.currencyId/);

  const treasury = read("treasury-screens.ts");
  assert.match(treasury, /const budgetAmountDecimals = \(amount: Rec, budget: Rec\)/);
  assert.match(treasury, /amount\.currencyId \?\? budget\.currencyId \?\? account\?\.commodityId/);
  // Stage 2: the scheduled composer renders only on demand inside a dialog;
  // the accounts-store WS subscription must never mount line-editor inputs
  // for read-only roles.
  assert.match(treasury, /const unsubscribeAccounts = ctx\.stores\.accounts\.subscribe\(\(\) => \{\s*accounts = activeAccounts\(ctx\);\s*\}\);/);
  assert.ok(!treasury.includes("renderLines()"));

  const journals = read("journals-screen.ts");
  // Stage 2: the journal composer renders only on demand inside a dialog; the
  // accounts-store WS subscription refreshes list/detail only and never mounts
  // the composer lines for read-only roles.
  assert.match(journals, /const unsubscribeAccounts = ctx\.stores\.accounts\.subscribe\(\(\) => \{[\s\S]*?renderList\(\);\s*renderDetail\(\);\s*\}\);/);
  assert.ok(!journals.includes("renderComposerLines"));
  assert.match(journals, /if \(!draftAllowed\)/);

  const screens = read("screens.ts");
  assert.match(screens, /lastParams\.get\("currency"\)/);
  assert.ok(screens.includes("const fallbackCurrencyId = String("));
  assert.ok(screens.includes("queriedCurrency?.id ??"));
  assert.ok(!screens.includes('decimalsForFraction(currencyById.get(String(ctx.session.baseCurrencyId ?? ""))?.fraction)'));

  const journalLines = read("journal-lines.ts");
  assert.match(journalLines, /export function journalTotals\(/);
  assert.match(journalLines, /splitTotals\(mapped, \{ currency, allowRationals: true \}\)/);
  assert.match(journalLines, /export function validateJournalLines\(/);
  assert.doesNotMatch(journalLines, /parseDecimalToMinor|resolveDecimals|addRat|subRat|formatRatFixed|RAT_ZERO/);

  const docs = read("document-workbench.ts");
  assert.match(docs, /if \(String\(doc\.status\) !== "posted"\) return false;/);
  assert.ok(!docs.includes('["posted", "paid"].includes(String(doc.status))'));

  const demo = read("demo-panel.ts");
  assert.ok(demo.includes("Demo create/reset/remove require system_admin."));
  assert.ok(!demo.includes("require system_admin or company_owner"));
});
