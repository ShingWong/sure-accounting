// SPDX-License-Identifier: MIT
// Phase 3 review remediation regressions (REV-ACC-001/004/005/007) on SQLite.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AccountingError,
  AccountingStore,
  applySchema,
  createAccountingAuth,
  createAccountingLeaseLocks,
  initCoreBook,
  openDriver,
  placeholderFor,
} from "../dist/index.js";

async function withTempSqlite(t, fn) {
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-remediation-"));
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "book.db") });
  t.after(async () => {
    await driver.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  return fn(driver);
}

function expectAccountingError(code) {
  return (error) => error instanceof AccountingError && error.code === code;
}

test("REV-ACC-001: createTransaction enforces book/company/commodity ownership and rejects archived accounts", async (t) => {
  await withTempSqlite(t, async (driver) => {
    const companyA = await initCoreBook(driver, { companyId: "company-a", bookName: "Book A" });
    const companyB = await initCoreBook(driver, { companyId: "company-b", bookName: "Book B" });
    const store = new AccountingStore(driver);

    const cashA = await store.createAccount({
      id: "acct-a-cash",
      companyId: "company-a",
      bookId: companyA.bookId,
      code: "1000",
      name: "Cash A",
      accountType: "ASSET",
      commodityId: companyA.baseCurrencyId,
    });
    const incomeA = await store.createAccount({
      id: "acct-a-income",
      companyId: "company-a",
      bookId: companyA.bookId,
      code: "4000",
      name: "Income A",
      accountType: "INCOME",
      commodityId: companyA.baseCurrencyId,
    });
    const accountB = await store.createAccount({
      id: "acct-b-cash",
      companyId: "company-b",
      bookId: companyB.bookId,
      code: "1000",
      name: "Cash B",
      accountType: "ASSET",
      commodityId: companyB.baseCurrencyId,
    });
    // Store-layer tenant guard now rejects cross-company account creation
    // outright; inject a raw row to prove transaction split validation still
    // rejects a mismatched company_id on an otherwise matching book_id.
    await assert.rejects(
      () =>
        store.createAccount({
          id: "acct-cross-co",
          companyId: "company-b",
          bookId: companyA.bookId,
          code: "1999",
          name: "Wrong Company Account",
          accountType: "ASSET",
          commodityId: companyA.baseCurrencyId,
        }),
      expectAccountingError("E_COMPANY_NOT_FOUND"),
    );
    const rawAccountValues = [
      "acct-cross-co",
      "company-b",
      companyA.bookId,
      "1999",
      "Wrong Company Account",
      "ASSET",
      companyA.baseCurrencyId,
      100n,
      0,
      null,
      null,
      0,
      0,
      "DEBIT",
      0,
      1,
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:00.000Z",
    ];
    const rawMarks = rawAccountValues.map((_, index) => placeholderFor(driver, index + 1)).join(", ");
    await driver.execute(
      `INSERT INTO accounts (id, company_id, book_id, code, name, account_type, commodity_id, commodity_scu, non_std_scu, parent_id, description, hidden, placeholder, normal_balance, archived, version, created_at, updated_at) VALUES (${rawMarks})`,
      rawAccountValues,
    );
    const crossCompanyAccount = { id: "acct-cross-co" };
    const archivedAccount = await store.createAccount({
      id: "acct-a-archived",
      companyId: "company-a",
      bookId: companyA.bookId,
      code: "1001",
      name: "Archived A",
      accountType: "ASSET",
      commodityId: companyA.baseCurrencyId,
      archived: true,
    });
    assert.equal(cashA.archived, false);
    assert.equal(archivedAccount.archived, true);

    const baseTx = {
      bookId: companyA.bookId,
      currencyId: companyA.baseCurrencyId,
      postDate: "2026-01-15",
      status: "posted",
    };

    // Valid baseline transaction in companyA/bookA.
    const valid = await store.createTransaction({
      ...baseTx,
      id: "tx-valid-a",
      companyId: "company-a",
      splits: [
        { accountId: "acct-a-cash", valueNum: 10n, valueDenom: 1n },
        { accountId: "acct-a-income", valueNum: -10n, valueDenom: 1n },
      ],
    });
    assert.equal(valid.companyId, "company-a");

    // Account from bookB/companyB cannot be injected into bookA/companyA.
    await assert.rejects(
      () =>
        store.createTransaction({
          ...baseTx,
          id: "tx-cross-book",
          companyId: "company-a",
          splits: [
            { accountId: "acct-b-cash", valueNum: 10n, valueDenom: 1n },
            { accountId: "acct-a-income", valueNum: -10n, valueDenom: 1n },
          ],
        }),
      expectAccountingError("E_ACCOUNT_NOT_FOUND"),
    );

    // Account with wrong company_id cannot be used even if book_id matches.
    await assert.rejects(
      () =>
        store.createTransaction({
          ...baseTx,
          id: "tx-cross-company",
          companyId: "company-a",
          splits: [
            { accountId: crossCompanyAccount.id, valueNum: 10n, valueDenom: 1n },
            { accountId: "acct-a-income", valueNum: -10n, valueDenom: 1n },
          ],
        }),
      expectAccountingError("E_ACCOUNT_NOT_FOUND"),
    );

    // Archived accounts are rejected.
    await assert.rejects(
      () =>
        store.createTransaction({
          ...baseTx,
          id: "tx-archived",
          companyId: "company-a",
          splits: [
            { accountId: archivedAccount.id, valueNum: 10n, valueDenom: 1n },
            { accountId: "acct-a-income", valueNum: -10n, valueDenom: 1n },
          ],
        }),
      expectAccountingError("E_ACCOUNT_ARCHIVED"),
    );

    // Book must belong to the company.
    await assert.rejects(
      () =>
        store.createTransaction({
          ...baseTx,
          id: "tx-wrong-book-company",
          bookId: companyB.bookId,
          companyId: "company-a",
          splits: [
            { accountId: "acct-a-cash", valueNum: 10n, valueDenom: 1n },
            { accountId: "acct-a-income", valueNum: -10n, valueDenom: 1n },
          ],
        }),
      expectAccountingError("E_COMPANY_NOT_FOUND"),
    );

    // Transaction currency commodity must belong to the company.
    await assert.rejects(
      () =>
        store.createTransaction({
          ...baseTx,
          id: "tx-wrong-commodity-company",
          companyId: "company-a",
          currencyId: companyB.baseCurrencyId,
          splits: [
            { accountId: "acct-a-cash", valueNum: 10n, valueDenom: 1n },
            { accountId: "acct-a-income", valueNum: -10n, valueDenom: 1n },
          ],
        }),
      expectAccountingError("E_COMPANY_NOT_FOUND"),
    );

    // Cross-company account on bookB would only succeed if company matches.
    assert.ok(accountB.id);
    assert.ok(companyA.bookId !== companyB.bookId);
  });
});

test("REV-ACC-004: trialBalance/accountBalances default to posted only and handle empty statuses", async (t) => {
  await withTempSqlite(t, async (driver) => {
    const init = await initCoreBook(driver);
    const store = new AccountingStore(driver);
    await store.createAccount({
      id: "acct-cash",
      bookId: init.bookId,
      code: "1000",
      name: "Cash",
      accountType: "ASSET",
      commodityId: init.baseCurrencyId,
    });
    await store.createAccount({
      id: "acct-income",
      bookId: init.bookId,
      code: "4000",
      name: "Income",
      accountType: "INCOME",
      commodityId: init.baseCurrencyId,
    });
    const base = {
      bookId: init.bookId,
      currencyId: init.baseCurrencyId,
      postDate: "2026-01-20",
      splits: [
        { accountId: "acct-cash", valueNum: 10n, valueDenom: 1n },
        { accountId: "acct-income", valueNum: -10n, valueDenom: 1n },
      ],
    };
    await store.createTransaction({ ...base, id: "tx-posted", status: "posted" });
    await store.createTransaction({
      ...base,
      id: "tx-pending-worm",
      status: "posting_pending_worm",
      splits: [
        { accountId: "acct-cash", valueNum: 5n, valueDenom: 1n },
        { accountId: "acct-income", valueNum: -5n, valueDenom: 1n },
      ],
    });
    await store.createTransaction({
      ...base,
      id: "tx-draft",
      status: "draft",
      splits: [
        { accountId: "acct-cash", valueNum: 7n, valueDenom: 1n },
        { accountId: "acct-income", valueNum: -7n, valueDenom: 1n },
      ],
    });

    const cashOf = (balances) => balances.find((entry) => entry.accountId === "acct-cash");

    const defaultBalances = await store.accountBalances(init.bookId);
    assert.deepEqual(cashOf(defaultBalances), { accountId: "acct-cash", value: { num: 10n, denom: 1n } });
    const defaultTrial = await store.trialBalance(init.bookId);
    assert.deepEqual(cashOf(defaultTrial.accounts), { accountId: "acct-cash", value: { num: 10n, denom: 1n } });
    assert.deepEqual(defaultTrial.total, { num: 0n, denom: 1n });

    const pendingOnly = await store.accountBalances(init.bookId, ["posting_pending_worm"]);
    assert.deepEqual(cashOf(pendingOnly), { accountId: "acct-cash", value: { num: 5n, denom: 1n } });
    const withPending = await store.trialBalance(init.bookId, ["posted", "posting_pending_worm"]);
    assert.deepEqual(cashOf(withPending.accounts), { accountId: "acct-cash", value: { num: 15n, denom: 1n } });

    assert.deepEqual(await store.accountBalances(init.bookId, []), []);
    const emptyTrial = await store.trialBalance(init.bookId, []);
    assert.deepEqual(emptyTrial.accounts, []);
    assert.deepEqual(emptyTrial.total, { num: 0n, denom: 1n });
  });
});

test("REV-ACC-005: DB role revocation overrides stale caller companyRoles cache", async (t) => {
  await withTempSqlite(t, async (driver) => {
    await applySchema(driver, { modules: ["auth"] });
    const auth = await createAccountingAuth({ driver });
    const password = `P-${randomBytes(12).toString("hex")}`;
    const session = await auth.register(`revoke-${randomBytes(4).toString("hex")}@example.test`, password);
    const userId = session.identity.id;
    await auth.assignRole({ companyId: "default", userId, role: "controller" });

    const staleIdentity = {
      id: userId,
      companyRoles: { default: ["controller"] },
    };
    const context = {
      companyId: "default",
      resource: "journal",
      creatorId: "someone-else",
      amountMinor: 100,
    };
    assert.equal(await auth.can(staleIdentity, "journal:post", context), true);

    await driver.execute(
      `DELETE FROM company_memberships WHERE user_id = ${placeholderFor(driver, 1)} AND company_id = ${placeholderFor(driver, 2)}`,
      [userId, "default"],
    );

    assert.deepEqual(await auth.rolesFor(userId, "default"), []);
    assert.equal(await auth.can(staleIdentity, "journal:post", context), false);
    await assert.rejects(
      () => auth.authorize(staleIdentity, "journal:post", context),
      expectAccountingError("E_AUTH_DENIED"),
    );
  });
});

test("REV-ACC-005: sure-state session/lock tables are aligned with no shadow tables", async (t) => {
  await withTempSqlite(t, async (driver) => {
    await applySchema(driver, { modules: ["auth"] });
    const auth = await createAccountingAuth({ driver });
    await auth.register(`align-${randomBytes(4).toString("hex")}@example.test`, `P-${randomBytes(8).toString("hex")}`);
    const locks = await createAccountingLeaseLocks({ driver });
    await locks.acquire("align:lock", "owner-a");

    const tables = (
      await driver.query(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
    ).map((row) => String(row.name));
    assert.ok(tables.includes("sure_state_sessions"));
    assert.ok(tables.includes("sure_state_leases"));
    assert.equal(tables.includes("sessions"), false);
    assert.equal(tables.includes("resource_locks"), false);

    const columnsOf = async (table) =>
      (await driver.query(`PRAGMA table_info(${table})`)).map((row) => String(row.name)).sort();
    assert.deepEqual(await columnsOf("sure_state_sessions"), [
      "expires_at",
      "identity_id",
      "session_json",
      "token_hash",
    ]);
    assert.deepEqual(await columnsOf("sure_state_leases"), [
      "acquired_at",
      "expires_at",
      "fence_token",
      "lock_key",
      "owner_id",
    ]);
  });
});

test("REV-ACC-007: initCoreBook seeds a second company without slug collision", async (t) => {
  await withTempSqlite(t, async (driver) => {
    const first = await initCoreBook(driver, {
      modules: ["multi-company"],
      companyId: "company-alpha",
      legalName: "Alpha",
    });
    const second = await initCoreBook(driver, {
      modules: ["multi-company"],
      companyId: "company-beta",
      slug: "beta-co",
      legalName: "Beta",
    });
    assert.notEqual(first.bookId, second.bookId);
    const companies = await driver.query("SELECT id, slug FROM companies ORDER BY id");
    assert.deepEqual(
      companies.map((row) => ({ id: String(row.id), slug: String(row.slug) })),
      [
        { id: "company-alpha", slug: "company-alpha" },
        { id: "company-beta", slug: "beta-co" },
      ],
    );
    const books = await driver.query("SELECT COUNT(*) AS n FROM books");
    assert.equal(Number(books[0].n), 2);
    const commodities = await driver.query("SELECT COUNT(*) AS n FROM commodities");
    assert.equal(Number(commodities[0].n), 2);
  });
});
