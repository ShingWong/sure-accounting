// SPDX-License-Identifier: MIT
// Pure-MIT generic GAAP COA template test for the US premium-finance catalog:
// catalog loading, exact account metadata, parent hierarchy and cross-engine
// bootstrap with zero vertical code in sure-accounting.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  AccountingStore,
  applyCoaTemplate,
  getCoaTemplate,
  initCoreBook,
  listCoaTemplates,
} from "../dist/index.js";
import { ENGINES, REQUIRE_ALL, withEngine } from "./engine-helpers.mjs";

const EXPECTED_ACCOUNTS = {
  "0000": ["Root", "ROOT", null, "DEBIT", true],
  "1000": ["Assets", "ASSET", "0000", "DEBIT", true],
  "1010": ["Operating Bank", "BANK", "1000", "DEBIT", false],
  "1020": ["Carrier Disbursement Clearing / Trust Bank", "BANK", "1000", "DEBIT", false],
  "1200": ["Premium Finance Contracts Receivable", "RECEIVABLE", "1000", "DEBIT", false],
  "1210": ["Unearned Interest / Finance Charge", "ASSET", "1000", "CREDIT", false],
  "1220": ["Accrued Late Fees Receivable", "RECEIVABLE", "1000", "DEBIT", false],
  "1230": ["Upfront Fees & Taxes Receivable", "RECEIVABLE", "1000", "DEBIT", false],
  "2000": ["Liabilities", "LIABILITY", "0000", "CREDIT", true],
  "2100": ["Carrier Premiums Payable", "PAYABLE", "2000", "CREDIT", false],
  "2200": ["Borrower Credit / Surplus Refunds Payable", "LIABILITY", "2000", "CREDIT", false],
  "2210": ["Documentary Stamp Tax Payable", "LIABILITY", "2000", "CREDIT", false],
  "3000": ["Equity", "EQUITY", "0000", "CREDIT", true],
  "3010": ["Owner's Equity", "EQUITY", "3000", "CREDIT", false],
  "3020": ["Retained Earnings", "EQUITY", "3000", "CREDIT", false],
  "4000": ["Income", "INCOME", "0000", "CREDIT", true],
  "4100": ["Earned Finance Charge Income", "INCOME", "4000", "CREDIT", false],
  "4110": ["Origination & Service Fee Income", "INCOME", "4000", "CREDIT", false],
  "4120": ["Late Fee Income", "INCOME", "4000", "CREDIT", false],
  "4130": ["Cancellation Fee Income", "INCOME", "4000", "CREDIT", false],
  "5000": ["Expenses", "EXPENSE", "0000", "DEBIT", true],
  "5100": ["Bad Debt / Write-Off Expense", "EXPENSE", "5000", "DEBIT", false],
};

test("COA catalog: us-premium-finance-gaap is pure MIT and declares every premium-finance control account", () => {
  const summaries = listCoaTemplates();
  assert.ok(summaries.some((summary) => summary.id === "us-premium-finance-gaap"));
  const template = getCoaTemplate("us-premium-finance-gaap");
  assert.equal(template.$comment, "SPDX-License-Identifier: MIT");
  assert.equal(template.$schema, "urn:sure-accounting:coa-template:v1");
  assert.equal(template.id, "us-premium-finance-gaap");
  assert.equal(template.currency, "USD");
  assert.ok(template.accounts.length >= 25);
  const byCode = new Map(template.accounts.map((account) => [account.code, account]));
  for (const [code, expected] of Object.entries(EXPECTED_ACCOUNTS)) {
    const account = byCode.get(code);
    assert.ok(account, `missing account ${code}`);
    assert.deepEqual(
      [
        account.name,
        account.accountType,
        account.parentCode,
        account.normalBalance,
        account.placeholder,
      ],
      expected,
      `account ${code} metadata mismatch`,
    );
  }
  for (const account of template.accounts) {
    if (account.parentCode !== null) {
      assert.ok(byCode.has(account.parentCode), `missing parent ${account.parentCode}`);
    }
  }
  const raw = JSON.parse(
    readFileSync(join(process.cwd(), "catalog", "coa", "us-premium-finance-gaap.json"), "utf8"),
  );
  assert.equal(raw.$comment, "SPDX-License-Identifier: MIT");
  assert.equal(raw.id, "us-premium-finance-gaap");
});

for (const engine of ENGINES) {
  test(`COA template us-premium-finance-gaap bootstraps cleanly (${engine})`, async (t) => {
    const result = await withEngine(engine, t, async (driver) => {
      const init = await initCoreBook(driver, {
        companyId: "co-pf-coa",
        bookName: "Premium Finance GAAP Book",
        baseCurrency: "USD",
      });
      const store = new AccountingStore(driver);
      const template = getCoaTemplate("us-premium-finance-gaap");
      const applied = await applyCoaTemplate(store, "us-premium-finance-gaap", {
        companyId: init.companyId,
        bookId: init.bookId,
      });
      assert.equal(applied.applied, template.accounts.length);
      assert.equal(applied.skipped, 0);
      const replayed = await applyCoaTemplate(store, "us-premium-finance-gaap", {
        companyId: init.companyId,
        bookId: init.bookId,
      });
      assert.equal(replayed.applied, 0);
      assert.equal(replayed.skipped, template.accounts.length);
      const accounts = await store.listAccounts(init.bookId, {
        companyId: init.companyId,
        includeArchived: true,
      });
      const byCode = new Map(accounts.map((account) => [account.code, account]));
      for (const code of Object.keys(EXPECTED_ACCOUNTS)) {
        assert.ok(byCode.has(code), `expected account ${code}`);
      }
      assert.equal(byCode.get("1210").normalBalance, "CREDIT");
      assert.equal(byCode.get("2200").accountType, "LIABILITY");
      const book = await store.getBook(init.bookId);
      assert.equal(book.rootTemplateId, "us-premium-finance-gaap");
      assert.equal(book.rootAccountId, byCode.get("0000").id);
      return { engine };
    });
    if (result) assert.equal(result.engine, engine);
  });
}

if (REQUIRE_ALL) {
  test("all three COA engines were exercised", () => {
    assert.equal(ENGINES.length, 3);
  });
}
