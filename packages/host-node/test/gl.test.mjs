// SPDX-License-Identifier: MIT
// Phase 4A General Ledger tests: COA catalog bootstrap, account/journal/period
// lifecycle invariants, idempotency and property/fuzz trial-balance proofs
// across SQLite, Turso and PostgreSQL.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  AccountingError,
  AccountingStore,
  applyCoaTemplate,
  getCoaTemplate,
  initCoreBook,
  listCoaTemplates,
} from "../dist/index.js";
import { addRational, normalizeRational, rational } from "@shing.wong/sure-accounting-model";
import { ENGINES, REQUIRE_ALL, withEngine } from "./engine-helpers.mjs";

const EXPECTED_TEMPLATES = [
  "holding-multi-entity",
  "personal-common",
  "us-freelancer-sole-prop",
  "us-nonprofit-501c3",
  "us-payment-settlement-gaap",
  "us-premium-finance-gaap",
  "us-retail-inventory",
  "us-saas-tech",
  "us-small-business-gaap",
];

function expectCode(code) {
  return (error) => error instanceof AccountingError && error.code === code;
}

test("COA catalog: 9 MIT clean-room templates validate and bootstrap on all three engines", async (t) => {
  const summaries = listCoaTemplates();
  assert.deepEqual(summaries.map((summary) => summary.id).sort(), EXPECTED_TEMPLATES);
  for (const id of EXPECTED_TEMPLATES) {
    const template = getCoaTemplate(id);
    assert.equal(template.id, id);
    assert.ok(template.accounts.length >= 25, `${id} should be a usable catalog`);
    assert.equal(template.$comment, "SPDX-License-Identifier: MIT");
    const codes = new Set(template.accounts.map((account) => account.code));
    assert.equal(codes.size, template.accounts.length);
    for (const account of template.accounts) {
      if (account.parentCode) assert.ok(codes.has(account.parentCode));
    }
    assert.equal(template.accounts.some((account) => account.accountType === "ROOT"), true);
    const raw = JSON.parse(
      readFileSync(join(process.cwd(), "catalog", "coa", `${id}.json`), "utf8"),
    );
    assert.match(raw.$comment, /SPDX-License-Identifier: MIT/);
  }
  assert.throws(() => getCoaTemplate("does-not-exist"), expectCode("E_COA_TEMPLATE_NOT_FOUND"));
  assert.throws(() => getCoaTemplate("../escape"), expectCode("E_COA_TEMPLATE_NOT_FOUND"));

  const results = [];
  for (const engine of ENGINES) {
    const result = await withEngine(engine, t, async (driver) => {
      const store = new AccountingStore(driver);
      const appliedByTemplate = {};
      for (const id of EXPECTED_TEMPLATES) {
        const init = await initCoreBook(driver, {
          companyId: `co-${id}`,
          bookName: `Book ${id}`,
        }).catch(() => null);
        // initCoreBook has no bookId option; it seeds one book per company.
        assert.ok(init);
        const applied = await applyCoaTemplate(store, id, {
          bookId: init.bookId,
          companyId: init.companyId,
        });
        const template = getCoaTemplate(id);
        assert.equal(applied.applied, template.accounts.length);
        assert.equal(applied.skipped, 0);
        const replayed = await applyCoaTemplate(store, id, {
          bookId: init.bookId,
          companyId: init.companyId,
        });
        assert.equal(replayed.applied, 0);
        assert.equal(replayed.skipped, template.accounts.length);
        const accounts = await store.listAccounts(init.bookId, {
          companyId: init.companyId,
          includeArchived: true,
        });
        assert.equal(accounts.length, template.accounts.length);
        const byCode = new Map(accounts.map((account) => [account.code, account]));
        for (const account of template.accounts) {
          const persisted = byCode.get(account.code);
          assert.ok(persisted, `${engine}/${id}: missing ${account.code}`);
          assert.equal(persisted.name, account.name);
          assert.equal(persisted.accountType, account.accountType);
          assert.equal(persisted.placeholder, account.placeholder);
          assert.equal(persisted.normalBalance, account.normalBalance);
          if (account.parentCode) {
            assert.equal(persisted.parentId, byCode.get(account.parentCode).id);
          }
        }
        const book = await store.getBook(init.bookId);
        assert.equal(book.rootTemplateId, id);
        assert.equal(book.rootAccountId, byCode.get("0000").id);
        const tb = await store.trialBalanceReport({ bookId: init.bookId });
        assert.equal(tb.balanced, true);
        appliedByTemplate[id] = { applied: applied.applied, skipped: replayed.skipped };
      }
      return { engine, appliedByTemplate };
    });
    if (result) results.push(result);
  }
  if (REQUIRE_ALL) assert.equal(results.length, 3);
  for (const result of results) {
    assert.equal(Object.keys(result.appliedByTemplate).length, 9);
  }
});

async function runLifecycleScenario(engine, t) {
  return withEngine(engine, t, async (driver) => {
    const init = await initCoreBook(driver, { bookName: "GL Book", baseCurrency: "USD" });
    const store = new AccountingStore(driver);
    const cash = await store.createAccount({
      bookId: init.bookId,
      code: "1010",
      name: "Cash",
      accountType: "BANK",
      commodityId: init.baseCurrencyId,
    });
    const revenue = await store.createAccount({
      bookId: init.bookId,
      code: "4020",
      name: "Revenue",
      accountType: "INCOME",
      commodityId: init.baseCurrencyId,
    });
    const expense = await store.createAccount({
      bookId: init.bookId,
      code: "5010",
      name: "Expense",
      accountType: "EXPENSE",
      commodityId: init.baseCurrencyId,
    });
    const group = await store.createAccount({
      bookId: init.bookId,
      code: "1000",
      name: "Assets Group",
      accountType: "ASSET",
      placeholder: true,
      commodityId: init.baseCurrencyId,
    });
    assert.equal(group.placeholder, true);

    // Account update / optimistic fence / archive.
    const renamed = await store.updateAccount({
      id: cash.id,
      companyId: init.companyId,
      bookId: init.bookId,
      name: "Operating Cash",
      expectedVersion: 1,
    });
    assert.equal(renamed.name, "Operating Cash");
    assert.equal(renamed.version, 2);
    await assert.rejects(
      () => store.updateAccount({ id: cash.id, name: "Stale", expectedVersion: 1 }),
      expectCode("E_CONFLICT"),
    );
    const temporary = await store.createAccount({
      bookId: init.bookId,
      code: "1990",
      name: "Temporary",
      accountType: "ASSET",
      commodityId: init.baseCurrencyId,
    });
    const archived = await store.archiveAccount(temporary.id);
    assert.equal(archived.archived, true);
    await assert.rejects(
      () =>
        store.createTransaction({
          bookId: init.bookId,
          currencyId: init.baseCurrencyId,
          postDate: "2026-01-02",
          status: "posted",
          splits: [
            { accountId: temporary.id, valueNum: 1, valueDenom: 1 },
            { accountId: revenue.id, valueNum: -1, valueDenom: 1 },
          ],
        }),
      expectCode("E_ACCOUNT_ARCHIVED"),
    );
    await assert.rejects(
      () =>
        store.createTransaction({
          bookId: init.bookId,
          currencyId: init.baseCurrencyId,
          postDate: "2026-01-02",
          status: "posted",
          splits: [
            { accountId: group.id, valueNum: 1, valueDenom: 1 },
            { accountId: revenue.id, valueNum: -1, valueDenom: 1 },
          ],
        }),
      expectCode("E_PLACEHOLDER_ACCOUNT"),
    );

    // Draft idempotency, sequential and concurrent retries.
    const draftInput = {
      bookId: init.bookId,
      currencyId: init.baseCurrencyId,
      postDate: "2026-01-15",
      description: "Consulting sale",
      status: "draft",
      idempotencyKey: "draft-key-1",
      splits: [
        { accountId: cash.id, valueNum: 10025n, valueDenom: 100n },
        { accountId: revenue.id, valueNum: -10025n, valueDenom: 100n },
      ],
    };
    const draft = await store.createTransaction(draftInput);
    const replay = await store.createTransaction(draftInput);
    assert.equal(replay.id, draft.id);
    const [concurrentA, concurrentB] = await Promise.all([
      store.createTransaction(draftInput),
      store.createTransaction(draftInput),
    ]);
    assert.equal(concurrentA.id, draft.id);
    assert.equal(concurrentB.id, draft.id);
    const draftRows = await driver.query(
      "SELECT COUNT(*) AS n FROM transactions WHERE idempotency_key = " + (driver.engineName === "postgres" ? "$1" : "?"),
      ["draft-key-1"],
    );
    assert.equal(Number(draftRows[0].n), 1);

    // Concurrent retries of a posted create must not double-post either.
    const postedIdemInput = {
      bookId: init.bookId,
      currencyId: init.baseCurrencyId,
      postDate: "2026-01-17",
      description: "Concurrent posted retry",
      status: "posted",
      idempotencyKey: "posted-concurrent-key",
      splits: [
        { accountId: expense.id, valueNum: 3n, valueDenom: 10n },
        { accountId: cash.id, valueNum: -3n, valueDenom: 10n },
      ],
    };
    const [postedA, postedB] = await Promise.all([
      store.createTransaction(postedIdemInput),
      store.createTransaction(postedIdemInput),
    ]);
    assert.equal(postedA.id, postedB.id);
    assert.equal(postedA.status, "posted");
    const postedRows = await driver.query(
      "SELECT COUNT(*) AS n FROM transactions WHERE idempotency_key = " + (driver.engineName === "postgres" ? "$1" : "?"),
      ["posted-concurrent-key"],
    );
    assert.equal(Number(postedRows[0].n), 1);

    // Draft edit, approval and posting.
    const edited = await store.updateDraft(draft.id, { description: "Consulting sale edited" });
    assert.equal(edited.status, "draft");
    assert.equal(edited.description, "Consulting sale edited");
    const approved = await store.approveTransaction(draft.id, { approvedBy: "controller-1" });
    assert.equal(approved.status, "pending_approval");
    assert.equal(approved.approvedBy, "controller-1");
    const posted = await store.postTransaction(draft.id, { postedBy: "controller-1" });
    assert.equal(posted.status, "posted");
    assert.equal(posted.postedBy, "controller-1");
    assert.ok(posted.postedAt);
    assert.equal(posted.splits.length, 2);

    // Immutability: no edit, post-over, overwrite or void of posted entries.
    await assert.rejects(
      () => store.updateDraft(posted.id, { description: "tamper" }),
      expectCode("E_TX_IMMUTABLE"),
    );
    await assert.rejects(
      () => store.postTransaction(posted.id),
      expectCode("E_TX_IMMUTABLE"),
    );
    await assert.rejects(
      () => store.createTransaction({ ...draftInput, id: posted.id, idempotencyKey: "overwrite-key" }),
      expectCode("E_TX_IMMUTABLE"),
    );
    await assert.rejects(
      () => store.voidTransaction(posted.id),
      expectCode("E_TX_IMMUTABLE"),
    );

    // Reversal links via reverses_tx_id and leaves the original byte-identical.
    const beforeReverse = await store.getTransaction(posted.id);
    const reversal = await store.reverseTransaction(posted.id, {
      idempotencyKey: "rev-key-1",
      postedBy: "controller-1",
    });
    assert.equal(reversal.status, "posted");
    assert.equal(reversal.reversesTxId, posted.id);
    assert.deepEqual(
      reversal.splits.map((split) => ({ accountId: split.accountId, num: split.valueNum, denom: split.valueDenom })),
      posted.splits.map((split) => ({ accountId: split.accountId, num: -split.valueNum, denom: split.valueDenom })),
    );
    const replayReversal = await store.reverseTransaction(posted.id, { idempotencyKey: "rev-key-1" });
    assert.equal(replayReversal.id, reversal.id);
    await assert.rejects(
      () => store.reverseTransaction(posted.id),
      expectCode("E_CONFLICT"),
    );
    const afterReverse = await store.getTransaction(posted.id);
    assert.deepEqual(afterReverse, beforeReverse);
    const balancedAfterReverse = await store.trialBalanceReport({ bookId: init.bookId });
    assert.equal(balancedAfterReverse.balanced, true);
    assert.deepEqual(balancedAfterReverse.total, { num: 0n, denom: 1n });

    // Void only applies to unposted drafts; posted entries remain immutable.
    const voidable = await store.createTransaction({
      ...draftInput,
      idempotencyKey: "void-key-1",
      postDate: "2026-01-16",
      splits: [
        { accountId: expense.id, valueNum: 50n, valueDenom: 1n },
        { accountId: cash.id, valueNum: -50n, valueDenom: 1n },
      ],
    });
    const voided = await store.voidTransaction(voidable.id, { actor: "bookkeeper-1" });
    assert.equal(voided.status, "voided");
    const voidedAgain = await store.voidTransaction(voidable.id);
    assert.equal(voidedAgain.status, "voided");
    await assert.rejects(
      () => store.postTransaction(voidable.id),
      expectCode("E_TX_IMMUTABLE"),
    );

    // Closed period rules: hard_closed blocks all roles; soft_closed permits
    // controller/company_owner only.
    const period = await store.openPeriod({
      companyId: init.companyId,
      bookId: init.bookId,
      name: "2026-02",
      startDate: "2026-02-01",
      endDate: "2026-02-28",
    });
    assert.equal(period.created, true);
    const overlap = await store.openPeriod({
      companyId: init.companyId,
      bookId: init.bookId,
      name: "2026-02-overlap",
      startDate: "2026-02-15",
      endDate: "2026-03-15",
    }).catch((error) => error);
    assert.ok(overlap instanceof AccountingError && overlap.code === "E_CONFLICT");

    const softClosed = await store.closePeriod({
      bookId: init.bookId,
      periodId: period.id,
      status: "soft_closed",
      actor: "controller-1",
    });
    assert.equal(softClosed.status, "soft_closed");
    const closedSplits = [
      { accountId: expense.id, valueNum: 20n, valueDenom: 1n },
      { accountId: cash.id, valueNum: -20n, valueDenom: 1n },
    ];
    const softPostRejected = await store
      .createTransaction({
        bookId: init.bookId,
        currencyId: init.baseCurrencyId,
        postDate: "2026-02-10",
        status: "posted",
        actorRole: "bookkeeper",
        splits: closedSplits,
      })
      .catch((error) => error);
    assert.ok(softPostRejected instanceof AccountingError && softPostRejected.code === "E_PERIOD_CLOSED");
    const softDraft = await store.createTransaction({
      bookId: init.bookId,
      currencyId: init.baseCurrencyId,
      postDate: "2026-02-10",
      status: "draft",
      splits: closedSplits,
    });
    await assert.rejects(() => store.postTransaction(softDraft.id), expectCode("E_PERIOD_CLOSED"));
    const controllerPost = await store.postTransaction(softDraft.id, {
      actorRole: "controller",
      postedBy: "controller-1",
    });
    assert.equal(controllerPost.status, "posted");
    assert.equal(controllerPost.periodId, period.id);
    const ownerInline = await store.createTransaction({
      bookId: init.bookId,
      currencyId: init.baseCurrencyId,
      postDate: "2026-02-11",
      status: "posted",
      actorRole: "company_owner",
      splits: [
        { accountId: expense.id, valueNum: 5n, valueDenom: 1n },
        { accountId: cash.id, valueNum: -5n, valueDenom: 1n },
      ],
    });
    assert.equal(ownerInline.status, "posted");

    const hardClosed = await store.closePeriod({
      bookId: init.bookId,
      periodId: period.id,
      status: "hard_closed",
      actor: "owner-1",
    });
    assert.equal(hardClosed.status, "hard_closed");
    for (const actorRole of [undefined, "bookkeeper", "controller", "company_owner", "system_admin"]) {
      const rejected = await store
        .createTransaction({
          bookId: init.bookId,
          currencyId: init.baseCurrencyId,
          postDate: "2026-02-12",
          status: "posted",
          ...(actorRole ? { actorRole } : {}),
          splits: [
            { accountId: expense.id, valueNum: 1n, valueDenom: 1n },
            { accountId: cash.id, valueNum: -1n, valueDenom: 1n },
          ],
        })
        .catch((error) => error);
      assert.ok(
        rejected instanceof AccountingError && rejected.code === "E_PERIOD_CLOSED",
        `${engine}: role ${actorRole ?? "none"} should be rejected`,
      );
    }
    const reopen = await store.openPeriod({
      companyId: init.companyId,
      bookId: init.bookId,
      name: "2026-02",
      startDate: "2026-02-01",
      endDate: "2026-02-28",
      reopen: true,
      actorRole: "company_owner",
    });
    assert.equal(reopen.status, "open");

    const report = await store.trialBalanceReport({ bookId: init.bookId, includeZero: true });
    assert.equal(report.balanced, true);
    assert.deepEqual(report.difference, { num: 0n, denom: 1n });
    assert.deepEqual(report.totalDebit, report.totalCredit);
    // Net posted activity is balanced to zero (sale + reversal, soft-close
    // adjustments and drafts/voided excluded).
    assert.deepEqual(report.total, { num: 0n, denom: 1n });
    return { engine, balanced: report.balanced };
  });
}

test("GL lifecycle: accounts, journal workflow, immutability, reversal links, idempotency and closed periods on all engines", async (t) => {
  const results = [];
  for (const engine of ENGINES) {
    const result = await runLifecycleScenario(engine, t);
    if (result) results.push(result);
  }
  if (REQUIRE_ALL) assert.equal(results.length, 3);
  for (const result of results) assert.equal(result.balanced, true);
});

async function runMultiCurrencyScenario(engine, t) {
  return withEngine(engine, t, async (driver) => {
    const init = await initCoreBook(driver, { baseCurrency: "USD" });
    const store = new AccountingStore(driver);
    const eur = await store.ensureCommodity({ companyId: init.companyId, mnemonic: "EUR", fullname: "Euro" });
    const usd = await store.getCommodity(init.baseCurrencyId, init.companyId);
    const usdCash = await store.createAccount({
      bookId: init.bookId, code: "1010", name: "USD Cash", accountType: "BANK", commodityId: usd.id,
    });
    const eurCash = await store.createAccount({
      bookId: init.bookId, code: "1020", name: "EUR Cash", accountType: "BANK", commodityId: eur.id,
    });
    const usdTrading = await store.createAccount({
      bookId: init.bookId, code: "9010", name: "Trading USD", accountType: "TRADING", commodityId: usd.id,
    });
    const eurTrading = await store.createAccount({
      bookId: init.bookId, code: "9020", name: "Trading EUR", accountType: "TRADING", commodityId: eur.id,
    });
    // Valid 4-split trading transaction: values balance in USD, quantities
    // balance independently per commodity group (USD and EUR).
    const fx = await store.createTransaction({
      bookId: init.bookId,
      currencyId: usd.id,
      postDate: "2026-03-01",
      status: "posted",
      description: "EUR purchase",
      splits: [
        { accountId: usdCash.id, valueNum: -100n, valueDenom: 1n, quantityNum: -100n, quantityDenom: 1n },
        { accountId: usdTrading.id, valueNum: 100n, valueDenom: 1n, quantityNum: 100n, quantityDenom: 1n },
        { accountId: eurCash.id, valueNum: 100n, valueDenom: 1n, quantityNum: 90n, quantityDenom: 1n },
        { accountId: eurTrading.id, valueNum: -100n, valueDenom: 1n, quantityNum: -90n, quantityDenom: 1n },
      ],
    });
    assert.equal(fx.splits.length, 4);
    // Cross-currency cancellation must never be accepted.
    await assert.rejects(
      () =>
        store.createTransaction({
          bookId: init.bookId,
          currencyId: usd.id,
          postDate: "2026-03-02",
          status: "posted",
          splits: [
            { accountId: usdCash.id, valueNum: 100n, valueDenom: 1n, quantityNum: 100n, quantityDenom: 1n },
            { accountId: eurTrading.id, valueNum: -100n, valueDenom: 1n, quantityNum: -100n, quantityDenom: 1n },
          ],
        }),
      expectCode("E_UNBALANCED_TX"),
    );
    // Quantity group imbalance rejected even though values sum to zero.
    await assert.rejects(
      () =>
        store.createTransaction({
          bookId: init.bookId,
          currencyId: usd.id,
          postDate: "2026-03-02",
          status: "posted",
          splits: [
            { accountId: usdCash.id, valueNum: -50n, valueDenom: 1n, quantityNum: -50n, quantityDenom: 1n },
            { accountId: usdTrading.id, valueNum: 50n, valueDenom: 1n, quantityNum: 50n, quantityDenom: 1n },
            { accountId: eurCash.id, valueNum: 50n, valueDenom: 1n, quantityNum: 45n, quantityDenom: 1n },
            { accountId: eurTrading.id, valueNum: -50n, valueDenom: 1n, quantityNum: -44n, quantityDenom: 1n },
          ],
        }),
      expectCode("E_UNBALANCED_TX"),
    );
    // Rational exactness above Number.MAX_SAFE_INTEGER and thirds.
    const exact = await store.createTransaction({
      bookId: init.bookId,
      currencyId: usd.id,
      postDate: "2026-03-03",
      status: "posted",
      description: "Exact rationals",
      splits: [
        { accountId: usdCash.id, valueNum: 9007199254740993n, valueDenom: 300n },
        { accountId: usdTrading.id, valueNum: -9007199254740993n, valueDenom: 300n },
      ],
    });
    assert.equal(exact.splits[0].valueNum, 9007199254740993n);
    const tb = await store.trialBalanceReport({ bookId: init.bookId, includeZero: true });
    assert.equal(tb.balanced, true);
    assert.deepEqual(tb.totalDebit, tb.totalCredit);
    assert.deepEqual(tb.total, { num: 0n, denom: 1n });
    const cashRow = tb.accounts.find((account) => account.accountId === usdCash.id);
    const cashExpected = normalizeRational(
      addRational(rational(-100n, 1n), rational(9007199254740993n, 300n)),
    );
    assert.deepEqual(cashRow.value, cashExpected);
    const eurRow = tb.accounts.find((account) => account.accountId === eurCash.id);
    assert.deepEqual(eurRow.value, { num: 100n, denom: 1n });
    return { engine, balanced: tb.balanced, totalDebit: tb.totalDebit };
  });
}

test("multi-currency trading validation and exact rational trial balance across SQLite/Turso/PostgreSQL", async (t) => {
  const results = [];
  for (const engine of ENGINES) {
    const result = await runMultiCurrencyScenario(engine, t);
    if (result) results.push(result);
  }
  if (REQUIRE_ALL) assert.equal(results.length, 3);
  for (const result of results) {
    assert.equal(result.balanced, true);
    assert.deepEqual(
      result.totalDebit,
      normalizeRational(rational(9007199254740993n, 300n)),
    );
  }
});

function lcg(seed) {
  let state = BigInt(seed) & 0xffffffffn;
  return () => {
    state = (state * 1664525n + 1013904223n) & 0xffffffffn;
    return state;
  };
}

async function runFuzzScenario(engine, t, engineIndex) {
  return withEngine(engine, t, async (driver) => {
    const init = await initCoreBook(driver, { baseCurrency: "USD" });
    const store = new AccountingStore(driver);
    const eur = await store.ensureCommodity({ companyId: init.companyId, mnemonic: "EUR" });
    const usd = await store.getCommodity(init.baseCurrencyId, init.companyId);
    const cash = await store.createAccount({
      bookId: init.bookId, code: "1010", name: "USD Cash", accountType: "BANK", commodityId: usd.id,
    });
    const income = await store.createAccount({
      bookId: init.bookId, code: "4010", name: "USD Income", accountType: "INCOME", commodityId: usd.id,
    });
    const expense = await store.createAccount({
      bookId: init.bookId, code: "5010", name: "USD Expense", accountType: "EXPENSE", commodityId: usd.id,
    });
    const equity = await store.createAccount({
      bookId: init.bookId, code: "3010", name: "USD Equity", accountType: "EQUITY", commodityId: usd.id,
    });
    const eurCash = await store.createAccount({
      bookId: init.bookId, code: "1020", name: "EUR Cash", accountType: "BANK", commodityId: eur.id,
    });
    const usdTrading = await store.createAccount({
      bookId: init.bookId, code: "9010", name: "Trading USD", accountType: "TRADING", commodityId: usd.id,
    });
    const eurTrading = await store.createAccount({
      bookId: init.bookId, code: "9020", name: "Trading EUR", accountType: "TRADING", commodityId: eur.id,
    });
    const usdAccounts = [cash, income, expense, equity];
    const expected = new Map();
    const applyExpected = (accountId, value) => {
      const current = expected.get(accountId) ?? rational(0n, 1n);
      expected.set(accountId, normalizeRational(addRational(current, value)));
    };
    const rand = lcg(0x51f15e + engineIndex * 7919 + 1);
    const denominators = [1n, 2n, 3n, 4n, 5n, 10n, 100n];
    const iterations = 18;
    const postedIds = [];
    let reversals = 0;
    let voids = 0;
    let multiCurrency = 0;

    for (let index = 0; index < iterations; index += 1) {
      const postDate = `2026-04-${String((index % 28) + 1).padStart(2, "0")}`;
      if (index % 6 === 5) {
        // Multi-currency trading journal with exact rational quantities.
        const usdQty = (rand() % 900n) + 100n;
        const eurQty = (rand() % 900n) + 90n;
        const usdDen = denominators[Number(rand() % BigInt(denominators.length))];
        const eurDen = denominators[Number(rand() % BigInt(denominators.length))];
        const tx = await store.createTransaction({
          bookId: init.bookId,
          currencyId: usd.id,
          postDate,
          description: `fx-${index}`,
          status: "posted",
          idempotencyKey: `fuzz-fx-${index}`,
          splits: [
            { accountId: cash.id, valueNum: -usdQty, valueDenom: usdDen, quantityNum: -usdQty, quantityDenom: usdDen },
            { accountId: usdTrading.id, valueNum: usdQty, valueDenom: usdDen, quantityNum: usdQty, quantityDenom: usdDen },
            { accountId: eurCash.id, valueNum: usdQty, valueDenom: usdDen, quantityNum: eurQty, quantityDenom: eurDen },
            { accountId: eurTrading.id, valueNum: -usdQty, valueDenom: usdDen, quantityNum: -eurQty, quantityDenom: eurDen },
          ],
        });
        postedIds.push(tx.id);
        applyExpected(cash.id, normalizeRational({ num: -usdQty, denom: usdDen }));
        applyExpected(usdTrading.id, normalizeRational({ num: usdQty, denom: usdDen }));
        applyExpected(eurCash.id, normalizeRational({ num: usdQty, denom: usdDen }));
        applyExpected(eurTrading.id, normalizeRational({ num: -usdQty, denom: usdDen }));
        multiCurrency += 1;
        continue;
      }
      const splitCount = 2 + Number(rand() % 3n);
      const values = [];
      let runningSum = rational(0n, 1n);
      for (let split = 0; split < splitCount - 1; split += 1) {
        const sign = rand() % 2n === 0n ? 1n : -1n;
        const num = sign * ((rand() % 4001n) + 1n);
        const den = denominators[Number(rand() % BigInt(denominators.length))];
        const value = normalizeRational({ num, denom: den });
        values.push(value);
        runningSum = addRational(runningSum, value);
      }
      values.push(normalizeRational({ num: -runningSum.num, denom: runningSum.denom }));
      const splits = values.map((value, splitIndex) => ({
        accountId: usdAccounts[(index + splitIndex) % usdAccounts.length].id,
        valueNum: value.num,
        valueDenom: value.denom,
      }));
      const tx = await store.createTransaction({
        bookId: init.bookId,
        currencyId: usd.id,
        postDate,
        description: `fuzz-${index}`,
        status: "posted",
        idempotencyKey: `fuzz-tx-${index}`,
        splits,
      });
      postedIds.push(tx.id);
      for (let splitIndex = 0; splitIndex < splits.length; splitIndex += 1) {
        applyExpected(splits[splitIndex].accountId, values[splitIndex]);
      }

      // Every draft that is created is voided; every posted entry rejects edits.
      if (index % 5 === 2) {
        const draft = await store.createTransaction({
          bookId: init.bookId,
          currencyId: usd.id,
          postDate,
          description: `void-draft-${index}`,
          status: "draft",
          idempotencyKey: `fuzz-draft-${index}`,
          splits: [
            { accountId: cash.id, valueNum: 7n, valueDenom: 1n },
            { accountId: income.id, valueNum: -7n, valueDenom: 1n },
          ],
        });
        const voided = await store.voidTransaction(draft.id);
        assert.equal(voided.status, "voided");
        voids += 1;
      }
      if (index % 4 === 1) {
        const before = await store.getTransaction(tx.id);
        const reverse = await store.reverseTransaction(tx.id, {
          idempotencyKey: `fuzz-reverse-${index}`,
        });
        assert.equal(reverse.reversesTxId, tx.id);
        assert.deepEqual(await store.getTransaction(tx.id), before);
        for (let splitIndex = 0; splitIndex < splits.length; splitIndex += 1) {
          applyExpected(splits[splitIndex].accountId, {
            num: -values[splitIndex].num,
            denom: values[splitIndex].denom,
          });
        }
        reversals += 1;
      }
      // Unbalanced variants and post-over attempts always fail closed.
      const unbalanced = splits.map((split, splitIndex) =>
        splitIndex === 0 ? { ...split, valueNum: split.valueNum + 1n } : split,
      );
      await assert.rejects(
        () =>
          store.createTransaction({
            bookId: init.bookId,
            currencyId: usd.id,
            postDate,
            status: "posted",
            splits: unbalanced,
          }),
        expectCode("E_UNBALANCED_TX"),
      );
      await assert.rejects(
        () => store.postTransaction(tx.id),
        expectCode("E_TX_IMMUTABLE"),
      );
      await assert.rejects(
        () => store.updateDraft(tx.id, { description: "mutate posted" }),
        expectCode("E_TX_IMMUTABLE"),
      );
    }

    // Close a period and prove backdated posts are rejected for all roles while
    // the posted trial balance remains exact and zero-sum.
    const period = await store.openPeriod({
      companyId: init.companyId,
      bookId: init.bookId,
      name: "2026-04",
      startDate: "2026-04-01",
      endDate: "2026-04-30",
    });
    await store.closePeriod({
      bookId: init.bookId,
      periodId: period.id,
      status: "hard_closed",
      actor: "owner-1",
    });
    for (const actorRole of ["bookkeeper", "controller", "company_owner"]) {
      await assert.rejects(
        () =>
          store.createTransaction({
            bookId: init.bookId,
            currencyId: usd.id,
            postDate: "2026-04-15",
            status: "posted",
            actorRole,
            splits: [
              { accountId: cash.id, valueNum: 1n, valueDenom: 1n },
              { accountId: income.id, valueNum: -1n, valueDenom: 1n },
            ],
          }),
        expectCode("E_PERIOD_CLOSED"),
      );
    }
    // A later open-period transaction must still balance.
    const later = await store.createTransaction({
      bookId: init.bookId,
      currencyId: usd.id,
      postDate: "2026-05-01",
      status: "posted",
      splits: [
        { accountId: cash.id, valueNum: 1234567n, valueDenom: 1000n },
        { accountId: equity.id, valueNum: -1234567n, valueDenom: 1000n },
      ],
    });
    assert.ok(later.id);
    applyExpected(cash.id, normalizeRational({ num: 1234567n, denom: 1000n }));
    applyExpected(equity.id, normalizeRational({ num: -1234567n, denom: 1000n }));

    const report = await store.trialBalanceReport({
      bookId: init.bookId,
      includeZero: true,
      statuses: ["posted"],
    });
    assert.equal(report.balanced, true);
    assert.deepEqual(report.total, { num: 0n, denom: 1n });
    assert.deepEqual(report.difference, { num: 0n, denom: 1n });
    assert.deepEqual(report.totalDebit, report.totalCredit);
    const reportByAccount = new Map(report.accounts.map((account) => [account.accountId, account.value]));
    const allAccounts = [
      cash.id, income.id, expense.id, equity.id, eurCash.id, usdTrading.id, eurTrading.id,
    ];
    for (const accountId of allAccounts) {
      const actual = reportByAccount.get(accountId) ?? rational(0n, 1n);
      const wanted = expected.get(accountId) ?? rational(0n, 1n);
      assert.deepEqual(actual, wanted, `${engine}: balance mismatch for ${accountId}`);
    }
    // As-of filter before May proves historical zero-sum too.
    const asOfApril = await store.trialBalanceReport({
      bookId: init.bookId,
      asOf: "2026-04-30",
      includeZero: true,
    });
    assert.equal(asOfApril.balanced, true);
    assert.deepEqual(asOfApril.totalDebit, asOfApril.totalCredit);
    return { engine, iterations, reversals, voids, multiCurrency };
  });
}

test("property/fuzz: every posted journal yields zero-sum trial balance and closed-period/immutability invariants hold", async (t) => {
  const results = [];
  for (let index = 0; index < ENGINES.length; index += 1) {
    const result = await runFuzzScenario(ENGINES[index], t, index);
    if (result) results.push(result);
  }
  if (REQUIRE_ALL) assert.equal(results.length, 3);
  for (const result of results) {
    assert.equal(result.iterations, 18);
    assert.equal(result.reversals > 0, true);
    assert.equal(result.voids > 0, true);
    assert.equal(result.multiCurrency > 0, true);
  }
});
