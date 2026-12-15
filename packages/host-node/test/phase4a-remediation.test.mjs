// SPDX-License-Identifier: MIT
// Phase 4A review remediation regressions (REV-ACC-4A-001 through 016).

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  AccountingError,
  AccountingStore,
  initCoreBook,
  openDriver,
  placeholderFor,
} from "../dist/index.js";
import {
  exportGnuCashFile,
  importGnuCashData,
  importGnuCashFile,
  parseGnuCashXml,
  readGnuCashFile,
  readGnuCashSqlite,
  writeGnuCashFile,
} from "../dist/gnucash/index.js";
import { I64_MIN } from "@shing.wong/sure-accounting-model";
import { loadCore } from "@shing.wong/sure-accounting-core";
import { ENGINES, REQUIRE_ALL, withEngine } from "./engine-helpers.mjs";

function expectCode(code) {
  return (error) => error instanceof AccountingError && error.code === code;
}

function wirePlaceholder(driver, index) {
  return placeholderFor(driver, index);
}

async function setupAccounts(store, init, prefix = "") {
  const cash = await store.createAccount({
    id: `${prefix}cash`,
    companyId: init.companyId,
    bookId: init.bookId,
    code: "1010",
    name: "Cash",
    accountType: "BANK",
    commodityId: init.baseCurrencyId,
  });
  const revenue = await store.createAccount({
    id: `${prefix}revenue`,
    companyId: init.companyId,
    bookId: init.bookId,
    code: "4020",
    name: "Revenue",
    accountType: "INCOME",
    commodityId: init.baseCurrencyId,
  });
  return { cash, revenue };
}

test("REV-ACC-4A-001: cross-tenant idempotency-key and explicit-id lookups do not leak another tenant", async (t) => {
  const results = [];
  for (const engine of ENGINES) {
    const result = await withEngine(engine, t, async (driver) => {
      const initA = await initCoreBook(driver, { companyId: "company-a", bookName: "Book A" });
      const initB = await initCoreBook(driver, { companyId: "company-b", bookName: "Book B" });
      const store = new AccountingStore(driver);
      const a = await setupAccounts(store, initA, "a-");
      const b = await setupAccounts(store, initB, "b-");
      const txA = await store.createTransaction({
        id: "tenant-a-tx-1",
        companyId: "company-a",
        bookId: initA.bookId,
        currencyId: initA.baseCurrencyId,
        postDate: "2026-01-10",
        status: "posted",
        idempotencyKey: "tenant-shared-key",
        splits: [
          { accountId: a.cash.id, valueNum: 10n, valueDenom: 1n },
          { accountId: a.revenue.id, valueNum: -10n, valueDenom: 1n },
        ],
      });
      assert.equal(txA.companyId, "company-a");

      await assert.rejects(
        () =>
          store.createTransaction({
            companyId: "company-b",
            bookId: initA.bookId,
            currencyId: initB.baseCurrencyId,
            postDate: "2026-01-10",
            status: "posted",
            idempotencyKey: "tenant-shared-key",
            splits: [
              { accountId: b.cash.id, valueNum: 10n, valueDenom: 1n },
              { accountId: b.revenue.id, valueNum: -10n, valueDenom: 1n },
            ],
          }),
        expectCode("E_COMPANY_NOT_FOUND"),
      );
      await assert.rejects(
        () =>
          store.createTransaction({
            id: "tenant-a-tx-1",
            companyId: "company-b",
            bookId: initA.bookId,
            currencyId: initB.baseCurrencyId,
            postDate: "2026-01-10",
            status: "posted",
            splits: [
              { accountId: b.cash.id, valueNum: 10n, valueDenom: 1n },
              { accountId: b.revenue.id, valueNum: -10n, valueDenom: 1n },
            ],
          }),
        expectCode("E_COMPANY_NOT_FOUND"),
      );
      // Explicit id belonging to another tenant must not expose mutability
      // status: insertion collides on the primary key and fails with E_CONFLICT.
      const collision = await store
        .createTransaction({
          id: "tenant-a-tx-1",
          companyId: "company-b",
          bookId: initB.bookId,
          currencyId: initB.baseCurrencyId,
          postDate: "2026-01-10",
          status: "posted",
          splits: [
            { accountId: b.cash.id, valueNum: 10n, valueDenom: 1n },
            { accountId: b.revenue.id, valueNum: -10n, valueDenom: 1n },
          ],
        })
        .catch((error) => error);
      assert.ok(collision instanceof AccountingError);
      assert.equal(collision.code, "E_CONFLICT");
      assert.equal(await store.getTransaction(txA.id, { companyId: "company-b" }), null);
      assert.equal(
        await store.findTransactionByIdempotencyKey(initA.bookId, "tenant-shared-key", "company-b"),
        null,
      );
      // Same idempotency key in tenant B's own book creates B's own transaction.
      const txB = await store.createTransaction({
        companyId: "company-b",
        bookId: initB.bookId,
        currencyId: initB.baseCurrencyId,
        postDate: "2026-01-10",
        status: "posted",
        idempotencyKey: "tenant-shared-key",
        splits: [
          { accountId: b.cash.id, valueNum: 7n, valueDenom: 1n },
          { accountId: b.revenue.id, valueNum: -7n, valueDenom: 1n },
        ],
      });
      assert.notEqual(txB.id, txA.id);
      assert.equal(txB.companyId, "company-b");
      return { engine };
    });
    if (result) results.push(result);
  }
  if (REQUIRE_ALL) assert.equal(results.length, 3);
});

test("REV-ACC-4A-002: SQLite and Turso top-level driver methods serialize with open transactions", async (t) => {
  for (const engine of ["sqlite", "turso"]) {
    await withEngine(engine, t, async (driver) => {
      const init = await initCoreBook(driver, { bookName: "Serialized Book" });
      const ph = (index) => wirePlaceholder(driver, index);
      let release;
      let started;
      const gate = new Promise((resolve) => {
        release = resolve;
      });
      const startedPromise = new Promise((resolve) => {
        started = resolve;
      });
      const txPromise = driver.withTransaction(async (tx) => {
        const tph = (index) => wirePlaceholder(tx, index);
        await tx.execute(
          `UPDATE books SET name = ${tph(1)} WHERE id = ${tph(2)}`,
          ["dirty-uncommitted-name", init.bookId],
        );
        started();
        await gate;
        throw new Error("intentional-rollback");
      });
      await startedPromise;
      let readDone = false;
      let writeDone = false;
      let versionDone = false;
      const readPromise = driver
        .query(`SELECT name FROM books WHERE id = ${ph(1)}`, [init.bookId])
        .then((rows) => {
          readDone = true;
          return rows;
        });
      const writePromise = driver
        .execute(`UPDATE books SET name = ${ph(1)} WHERE id = ${ph(2)}`, [
          "outside-write",
          init.bookId,
        ])
        .then((result) => {
          writeDone = true;
          return result;
        });
      const versionPromise = driver.schemaVersion().then((version) => {
        versionDone = true;
        return version;
      });
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(readDone, false, `${engine}: read ran inside open transaction`);
      assert.equal(writeDone, false, `${engine}: write ran inside open transaction`);
      assert.equal(versionDone, false, `${engine}: schemaVersion bypassed serialization`);
      release();
      await assert.rejects(txPromise, /intentional-rollback/);
      const dirtyRead = await readPromise;
      assert.equal(String(dirtyRead[0].name), "Serialized Book");
      await writePromise;
      await versionPromise;
      const after = await driver.query(`SELECT name FROM books WHERE id = ${ph(1)}`, [init.bookId]);
      assert.equal(String(after[0].name), "outside-write");
    });
  }
});

test("REV-ACC-4A-003: concurrent double reversal is rejected atomically across all engines", async (t) => {
  const results = [];
  for (const engine of ENGINES) {
    const result = await withEngine(engine, t, async (driver) => {
      const init = await initCoreBook(driver, { bookName: "Reversal Book" });
      const store = new AccountingStore(driver);
      const { cash, revenue } = await setupAccounts(store, init);
      const tx = await store.createTransaction({
        companyId: init.companyId,
        bookId: init.bookId,
        currencyId: init.baseCurrencyId,
        postDate: "2026-01-15",
        status: "posted",
        splits: [
          { accountId: cash.id, valueNum: 100n, valueDenom: 1n },
          { accountId: revenue.id, valueNum: -100n, valueDenom: 1n },
        ],
      });
      const outcomes = await Promise.allSettled([
        store.reverseTransaction(tx.id),
        store.reverseTransaction(tx.id),
      ]);
      const fulfilled = outcomes.filter((outcome) => outcome.status === "fulfilled");
      const rejected = outcomes.filter((outcome) => outcome.status === "rejected");
      assert.equal(fulfilled.length, 1);
      assert.equal(rejected.length, 1);
      assert.equal(rejected[0].reason.code, "E_CONFLICT");
      const reversalId = fulfilled[0].value.id;
      const reversal = await store.getTransaction(reversalId);
      assert.equal(reversal.reversesTxId, tx.id);
      const reversalRows = await driver.query(
        `SELECT COUNT(*) AS n FROM transactions WHERE reverses_tx_id = ${wirePlaceholder(driver, 1)} AND status <> 'voided'`,
        [tx.id],
      );
      assert.equal(Number(reversalRows[0].n), 1);
      const report = await store.trialBalanceReport({ bookId: init.bookId });
      assert.equal(report.balanced, true);
      assert.deepEqual(report.total, { num: 0n, denom: 1n });

      // reversesTxId must belong to the same company and book.
      const initOther = await initCoreBook(driver, { companyId: "other-co", bookName: "Other" });
      const otherStore = new AccountingStore(driver);
      const other = await setupAccounts(otherStore, initOther, "o-");
      const otherTx = await otherStore.createTransaction({
        companyId: initOther.companyId,
        bookId: initOther.bookId,
        currencyId: initOther.baseCurrencyId,
        postDate: "2026-01-16",
        status: "posted",
        splits: [
          { accountId: other.cash.id, valueNum: 1n, valueDenom: 1n },
          { accountId: other.revenue.id, valueNum: -1n, valueDenom: 1n },
        ],
      });
      await assert.rejects(
        () =>
          store.createTransaction({
            companyId: init.companyId,
            bookId: init.bookId,
            currencyId: init.baseCurrencyId,
            postDate: "2026-01-17",
            status: "posted",
            reversesTxId: otherTx.id,
            splits: [
              { accountId: cash.id, valueNum: -1n, valueDenom: 1n },
              { accountId: revenue.id, valueNum: 1n, valueDenom: 1n },
            ],
          }),
        expectCode("E_TX_NOT_FOUND"),
      );
      // Two direct reversal creations against the same original also race
      // through the partial unique index and produce exactly one conflict.
      const tx2 = await store.createTransaction({
        companyId: init.companyId,
        bookId: init.bookId,
        currencyId: init.baseCurrencyId,
        postDate: "2026-01-18",
        status: "posted",
        splits: [
          { accountId: cash.id, valueNum: 9n, valueDenom: 1n },
          { accountId: revenue.id, valueNum: -9n, valueDenom: 1n },
        ],
      });
      const directOutcomes = await Promise.allSettled([
        store.createTransaction({
          companyId: init.companyId,
          bookId: init.bookId,
          currencyId: init.baseCurrencyId,
          postDate: "2026-01-18",
          status: "posted",
          idempotencyKey: "direct-rev-1",
          reversesTxId: tx2.id,
          splits: [
            { accountId: cash.id, valueNum: -9n, valueDenom: 1n },
            { accountId: revenue.id, valueNum: 9n, valueDenom: 1n },
          ],
        }),
        store.createTransaction({
          companyId: init.companyId,
          bookId: init.bookId,
          currencyId: init.baseCurrencyId,
          postDate: "2026-01-18",
          status: "posted",
          idempotencyKey: "direct-rev-2",
          reversesTxId: tx2.id,
          splits: [
            { accountId: cash.id, valueNum: -9n, valueDenom: 1n },
            { accountId: revenue.id, valueNum: 9n, valueDenom: 1n },
          ],
        }),
      ]);
      assert.equal(directOutcomes.filter((outcome) => outcome.status === "fulfilled").length, 1);
      assert.equal(directOutcomes.filter((outcome) => outcome.status === "rejected").length, 1);
      assert.equal(
        directOutcomes.find((outcome) => outcome.status === "rejected").reason.code,
        "E_CONFLICT",
      );
      return { engine };
    });
    if (result) results.push(result);
  }
  if (REQUIRE_ALL) assert.equal(results.length, 3);
});

test("REV-ACC-4A-004: idempotency replay verifies payload equivalence and reversal target", async (t) => {
  const results = [];
  for (const engine of ENGINES) {
    const result = await withEngine(engine, t, async (driver) => {
      const init = await initCoreBook(driver, { bookName: "Idempotency Book" });
      const store = new AccountingStore(driver);
      const { cash, revenue } = await setupAccounts(store, init);
      const base = {
        companyId: init.companyId,
        bookId: init.bookId,
        currencyId: init.baseCurrencyId,
        postDate: "2026-01-15",
        description: "Original payload",
        status: "draft",
        idempotencyKey: "payload-key",
        splits: [
          { accountId: cash.id, valueNum: 100n, valueDenom: 1n },
          { accountId: revenue.id, valueNum: -100n, valueDenom: 1n },
        ],
      };
      const draft = await store.createTransaction(base);
      const replay = await store.createTransaction(base);
      assert.equal(replay.id, draft.id);
      const variants = [
        { ...base, description: "Changed description" },
        { ...base, postDate: "2026-01-16" },
        { ...base, status: "posted" },
        {
          ...base,
          splits: [
            { accountId: cash.id, valueNum: 101n, valueDenom: 1n },
            { accountId: revenue.id, valueNum: -101n, valueDenom: 1n },
          ],
        },
        { ...base, attachments: ["a".repeat(64)] },
      ];
      for (const variant of variants) {
        await assert.rejects(() => store.createTransaction(variant), expectCode("E_CONFLICT"));
      }

      // Reusing a reversal key from transaction A must not silently return
      // A's reversal when called for transaction B.
      const txA = await store.createTransaction({
        ...base,
        idempotencyKey: "tx-a-key",
        status: "posted",
        splits: [
          { accountId: cash.id, valueNum: 10n, valueDenom: 1n },
          { accountId: revenue.id, valueNum: -10n, valueDenom: 1n },
        ],
      });
      const txB = await store.createTransaction({
        ...base,
        idempotencyKey: "tx-b-key",
        status: "posted",
        splits: [
          { accountId: cash.id, valueNum: 20n, valueDenom: 1n },
          { accountId: revenue.id, valueNum: -20n, valueDenom: 1n },
        ],
      });
      const reversedA = await store.reverseTransaction(txA.id, { idempotencyKey: "rev-from-a" });
      assert.equal(reversedA.reversesTxId, txA.id);
      await assert.rejects(
        () => store.reverseTransaction(txB.id, { idempotencyKey: "rev-from-a" }),
        expectCode("E_CONFLICT"),
      );
      const reversalsForB = await driver.query(
        `SELECT COUNT(*) AS n FROM transactions WHERE reverses_tx_id = ${wirePlaceholder(driver, 1)} AND status <> 'voided'`,
        [txB.id],
      );
      assert.equal(Number(reversalsForB[0].n), 0);
      const replayA = await store.reverseTransaction(txA.id, { idempotencyKey: "rev-from-a" });
      assert.equal(replayA.id, reversedA.id);
      return { engine };
    });
    if (result) results.push(result);
  }
  if (REQUIRE_ALL) assert.equal(results.length, 3);
});

test("REV-ACC-4A-005: invalid Gregorian dates are rejected for all draft/posted statuses and reports", async (t) => {
  await withEngine("sqlite", t, async (driver) => {
    const init = await initCoreBook(driver, { bookName: "Dates" });
    const store = new AccountingStore(driver);
    const { cash, revenue } = await setupAccounts(store, init);
    const splits = [
      { accountId: cash.id, valueNum: 1n, valueDenom: 1n },
      { accountId: revenue.id, valueNum: -1n, valueDenom: 1n },
    ];
    const jan = await store.openPeriod({
      companyId: init.companyId,
      bookId: init.bookId,
      name: "2026-01",
      startDate: "2026-01-01",
      endDate: "2026-01-31",
    });
    await store.openPeriod({
      companyId: init.companyId,
      bookId: init.bookId,
      name: "2026-02",
      startDate: "2026-02-01",
      endDate: "2026-02-28",
    });
    await store.closePeriod({ bookId: init.bookId, periodId: jan.id, status: "hard_closed" });
    await assert.rejects(
      () =>
        store.createTransaction({
          bookId: init.bookId,
          currencyId: init.baseCurrencyId,
          postDate: "2026-01-32",
          status: "posted",
          splits,
        }),
      expectCode("E_CLI_ARGS"),
    );
    await assert.rejects(
      () =>
        store.createTransaction({
          bookId: init.bookId,
          currencyId: init.baseCurrencyId,
          postDate: "2026-02-29",
          status: "draft",
          splits,
        }),
      expectCode("E_CLI_ARGS"),
    );
    await assert.rejects(
      () => store.trialBalanceReport({ bookId: init.bookId, asOf: "2026-01-32" }),
      expectCode("E_CLI_ARGS"),
    );
    await assert.rejects(
      () =>
        store.openPeriod({
          bookId: init.bookId,
          name: "bad",
          startDate: "2026-02-30",
          endDate: "2026-03-01",
        }),
      expectCode("E_CLI_ARGS"),
    );
    const leap = await store.createTransaction({
      bookId: init.bookId,
      currencyId: init.baseCurrencyId,
      postDate: "2024-02-29",
      status: "draft",
      splits,
    });
    assert.equal(leap.postDate, "2024-02-29");
  });
});

test("REV-ACC-4A-006: store approval, role checks, SoD and protected period reopen", async (t) => {
  await withEngine("sqlite", t, async (driver) => {
    const init = await initCoreBook(driver, { bookName: "Authz" });
    const store = new AccountingStore(driver);
    const { cash, revenue } = await setupAccounts(store, init);
    const splits = [
      { accountId: cash.id, valueNum: 5n, valueDenom: 1n },
      { accountId: revenue.id, valueNum: -5n, valueDenom: 1n },
    ];
    const pending = await store.createTransaction({
      companyId: init.companyId,
      bookId: init.bookId,
      currencyId: init.baseCurrencyId,
      postDate: "2026-02-01",
      status: "pending_approval",
      approvedBy: null,
      createdBy: "creator-1",
      splits,
    });
    const approved = await store.approveTransaction(pending.id, {
      approvedBy: "controller-1",
      actorRole: "controller",
    });
    assert.equal(approved.status, "pending_approval");
    assert.equal(approved.approvedBy, "controller-1");
    assert.equal(approved.version, pending.version + 1);

    await assert.rejects(
      () =>
        store.approveTransaction(pending.id, {
          approvedBy: "bookkeeper-1",
          actorRole: "bookkeeper",
        }),
      expectCode("E_AUTH_DENIED"),
    );
    await assert.rejects(
      () => store.approveTransaction(pending.id, { approvedBy: "creator-1", actorRole: "controller" }),
      expectCode("E_AUTH_DENIED"),
    );
    await assert.rejects(
      () => store.approveTransaction(pending.id, { actorRole: "not-a-role" }),
      expectCode("E_CLI_ARGS"),
    );
    await assert.rejects(
      () => store.postTransaction(pending.id, { postedBy: "bookkeeper-1", actorRole: "bookkeeper" }),
      expectCode("E_AUTH_DENIED"),
    );
    await assert.rejects(
      () =>
        store.createTransaction({
          companyId: init.companyId,
          bookId: init.bookId,
          currencyId: init.baseCurrencyId,
          postDate: "2026-02-02",
          status: "posted",
          actorRole: "bookkeeper",
          splits,
        }),
      expectCode("E_AUTH_DENIED"),
    );
    const posted = await store.postTransaction(pending.id, {
      postedBy: "controller-1",
      actorRole: "controller",
    });
    assert.equal(posted.status, "posted");
    await assert.rejects(
      () => store.reverseTransaction(posted.id, { actorRole: "bookkeeper" }),
      expectCode("E_AUTH_DENIED"),
    );

    const period = await store.openPeriod({
      companyId: init.companyId,
      bookId: init.bookId,
      name: "2026-02",
      startDate: "2026-02-01",
      endDate: "2026-02-28",
    });
    await assert.rejects(
      () => store.closePeriod({ bookId: init.bookId, periodId: period.id, status: "hard_closed", actorRole: "bookkeeper" }),
      expectCode("E_AUTH_DENIED"),
    );
    const hard = await store.closePeriod({
      bookId: init.bookId,
      periodId: period.id,
      status: "hard_closed",
      actorRole: "controller",
    });
    assert.equal(hard.status, "hard_closed");
    await assert.rejects(
      () =>
        store.openPeriod({
          companyId: init.companyId,
          bookId: init.bookId,
          name: "2026-02",
          startDate: "2026-02-01",
          endDate: "2026-02-28",
          reopen: true,
        }),
      expectCode("E_AUTH_DENIED"),
    );
    await assert.rejects(
      () =>
        store.openPeriod({
          companyId: init.companyId,
          bookId: init.bookId,
          name: "2026-02",
          startDate: "2026-02-01",
          endDate: "2026-02-28",
          reopen: true,
          actorRole: "bookkeeper",
        }),
      expectCode("E_AUTH_DENIED"),
    );
    const reopened = await store.openPeriod({
      companyId: init.companyId,
      bookId: init.bookId,
      name: "2026-02",
      startDate: "2026-02-01",
      endDate: "2026-02-28",
      reopen: true,
      actorRole: "controller",
    });
    assert.equal(reopened.status, "open");
  });
});

test("REV-ACC-4A-007 / 013 / 016: atomic GnuCash import, roundtrip, file safety and XML edge cases", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-p4a-remediation-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "gnucash.db") });
  t.after(async () => {
    await driver.close().catch(() => {});
  });
  const store = new AccountingStore(driver);
  const target = await initCoreBook(driver, {
    modules: ["advanced-gl"],
    companyId: "target-co",
    bookName: "Target",
  });
  const usdId = target.baseCurrencyId;
  const usdCommodity = {
    id: usdId,
    namespace: "CURRENCY",
    mnemonic: "USD",
    fullname: "US Dollar",
    cusip: null,
    fraction: 100n,
    quoteFlag: false,
    quoteSource: null,
  };
  const mkData = (overrides = {}) => ({
    bookId: "import-book",
    rootAccountId: null,
    rootTemplateId: null,
    commodities: [usdCommodity],
    accounts: [
      {
        id: "imp-cash",
        code: "1010",
        name: "Cash",
        accountType: "BANK",
        commodityNamespace: "CURRENCY",
        commodityMnemonic: "USD",
        commodityScu: 100n,
        nonStdScu: false,
        parentId: null,
        description: null,
        hidden: false,
        placeholder: false,
        normalBalance: "DEBIT",
        archived: false,
      },
      {
        id: "imp-rev",
        code: "4020",
        name: "Revenue",
        accountType: "INCOME",
        commodityNamespace: "CURRENCY",
        commodityMnemonic: "USD",
        commodityScu: 100n,
        nonStdScu: false,
        parentId: null,
        description: null,
        hidden: false,
        placeholder: false,
        normalBalance: "CREDIT",
        archived: false,
      },
    ],
    transactions: [
      {
        id: "imp-tx-1",
        currencyNamespace: "CURRENCY",
        currencyMnemonic: "USD",
        num: null,
        postDate: "2026-01-15",
        enterDate: "2026-01-15T00:00:00.000Z",
        description: "Imported sale",
        status: "posted",
        reversesTxId: null,
        splits: [
          {
            id: "imp-split-1",
            accountId: "imp-cash",
            memo: null,
            action: null,
            reconcileState: "n",
            reconcileDate: null,
            valueNum: 10n,
            valueDenom: 1n,
            quantityNum: 10n,
            quantityDenom: 1n,
          },
          {
            id: "imp-split-2",
            accountId: "imp-rev",
            memo: null,
            action: null,
            reconcileState: "n",
            reconcileDate: null,
            valueNum: -10n,
            valueDenom: 1n,
            quantityNum: -10n,
            quantityDenom: 1n,
          },
        ],
      },
    ],
    prices: [],
    ...overrides,
  });

  // Dry-run and prevalidation catch prices, parents, placeholders, statuses,
  // reversal references and missing accounts before writes.
  const badVariants = [
    mkData({
      prices: [
        {
          id: "bad-price-denom",
          commodityNamespace: "CURRENCY",
          commodityMnemonic: "USD",
          currencyNamespace: "CURRENCY",
          currencyMnemonic: "USD",
          priceDate: "2026-01-31",
          source: null,
          type: "last",
          valueNum: 1n,
          valueDenom: 0n,
        },
      ],
    }),
    mkData({
      prices: [
        {
          id: "bad-price-date",
          commodityNamespace: "CURRENCY",
          commodityMnemonic: "USD",
          currencyNamespace: "CURRENCY",
          currencyMnemonic: "USD",
          priceDate: "2026-02-30",
          source: null,
          type: "last",
          valueNum: 1n,
          valueDenom: 1n,
        },
      ],
    }),
    mkData({
      accounts: mkData().accounts.map((account, index) =>
        index === 0 ? { ...account, parentId: "missing-parent" } : account,
      ),
    }),
    mkData({
      accounts: mkData().accounts.map((account, index) =>
        index === 0 ? { ...account, placeholder: true } : account,
      ),
    }),
    mkData({
      transactions: mkData().transactions.map((tx) => ({ ...tx, status: "bogus" })),
    }),
    mkData({
      transactions: mkData().transactions.map((tx) => ({ ...tx, reversesTxId: "missing-tx" })),
    }),
  ];
  for (const bad of badVariants) {
    await assert.rejects(
      () =>
        importGnuCashData(store, bad, {
          dryRun: true,
          bookId: target.bookId,
          companyId: target.companyId,
        }),
      expectCode("E_IMPORT_INVALID"),
    );
  }
  assert.equal((await store.listAccounts(target.bookId, { includeArchived: true })).length, 0);

  // Atomic rollback: a later period-closed transaction must roll back all
  // commodities, accounts, earlier transactions and prices in the batch.
  const closed = await store.openPeriod({
    companyId: target.companyId,
    bookId: target.bookId,
    name: "2026-01",
    startDate: "2026-01-01",
    endDate: "2026-01-31",
  });
  await store.closePeriod({
    bookId: target.bookId,
    periodId: closed.id,
    status: "hard_closed",
  });
  const eur = {
    id: "imp-eur",
    namespace: "CURRENCY",
    mnemonic: "EUR",
    fullname: "Euro",
    cusip: null,
    fraction: 100n,
    quoteFlag: false,
    quoteSource: null,
  };
  const rollbackData = mkData({
    commodities: [usdCommodity, eur],
    accounts: [
      ...mkData().accounts,
      {
        id: "imp-eur-cash",
        code: "1020",
        name: "EUR Cash",
        accountType: "BANK",
        commodityNamespace: "CURRENCY",
        commodityMnemonic: "EUR",
        commodityScu: 100n,
        nonStdScu: false,
        parentId: null,
        description: null,
        hidden: false,
        placeholder: false,
        normalBalance: "DEBIT",
        archived: false,
      },
    ],
  });
  await assert.rejects(
    () =>
      importGnuCashData(store, rollbackData, {
        bookId: target.bookId,
        companyId: target.companyId,
      }),
    expectCode("E_PERIOD_CLOSED"),
  );
  assert.equal((await store.listAccounts(target.bookId, { includeArchived: true })).length, 0);
  assert.equal((await store.listTransactions(target.bookId)).length, 0);
  assert.equal((await store.listCommodities(target.companyId)).some((item) => item.mnemonic === "EUR"), false);

  // Roundtrip historical voided/reversed statuses with --include-non-posted.
  const sourceInit = await initCoreBook(driver, {
    modules: ["advanced-gl"],
    companyId: "source-co",
    bookName: "Source",
  });
  const sourceStore = new AccountingStore(driver);
  const src = await setupAccounts(sourceStore, sourceInit, "src-");
  const srcPosted = await sourceStore.createTransaction({
    id: "src-posted-0000000000000000000001",
    companyId: sourceInit.companyId,
    bookId: sourceInit.bookId,
    currencyId: sourceInit.baseCurrencyId,
    postDate: "2026-01-20",
    description: "Posted",
    status: "posted",
    splits: [
      { accountId: src.cash.id, valueNum: 11n, valueDenom: 1n },
      { accountId: src.revenue.id, valueNum: -11n, valueDenom: 1n },
    ],
  });
  const srcDraft = await sourceStore.createTransaction({
    id: "src-voided-0000000000000000000002",
    companyId: sourceInit.companyId,
    bookId: sourceInit.bookId,
    currencyId: sourceInit.baseCurrencyId,
    postDate: "2026-01-21",
    description: "Voided historical",
    status: "draft",
    splits: [
      { accountId: src.cash.id, valueNum: 12n, valueDenom: 1n },
      { accountId: src.revenue.id, valueNum: -12n, valueDenom: 1n },
    ],
  });
  await sourceStore.voidTransaction(srcDraft.id);
  const srcReversed = await sourceStore.createTransaction({
    id: "src-reversed-0000000000000000003",
    companyId: sourceInit.companyId,
    bookId: sourceInit.bookId,
    currencyId: sourceInit.baseCurrencyId,
    postDate: "2026-01-22",
    description: "Reversed historical",
    status: "reversed",
    splits: [
      { accountId: src.cash.id, valueNum: 13n, valueDenom: 1n },
      { accountId: src.revenue.id, valueNum: -13n, valueDenom: 1n },
    ],
  });
  assert.ok(srcPosted.id && srcReversed.id);
  for (const format of ["xml", "sqlite"]) {
    const exportPath = join(dir, `non-posted.${format === "xml" ? "gnucash" : "sqlite"}`);
    await exportGnuCashFile(sourceStore, {
      path: exportPath,
      format,
      bookId: sourceInit.bookId,
      companyId: sourceInit.companyId,
      includeNonPosted: true,
    });
    const destInit = await initCoreBook(driver, {
      modules: ["advanced-gl"],
      companyId: `dest-${format}`,
      bookName: `Dest ${format}`,
    });
    const imported = await importGnuCashFile(store, {
      path: exportPath,
      format: "auto",
      bookId: destInit.bookId,
      companyId: destInit.companyId,
    });
    assert.equal(imported.transactionsCreated, 3);
    const importedTxs = await store.listTransactions(destInit.bookId, {
      companyId: destInit.companyId,
    });
    assert.deepEqual(
      importedTxs.map((tx) => tx.status).sort(),
      ["posted", "reversed", "voided"],
    );
  }

  // File-read safety: oversized, directory and oversized FIFO-like non-files.
  const oversized = join(dir, "oversized.gnucash");
  writeFileSync(oversized, "");
  truncateSync(oversized, 64 * 1024 * 1024 + 1);
  assert.throws(() => readGnuCashFile(oversized, "xml"), expectCode("E_IMPORT_INVALID"));
  const subDir = join(dir, "a-directory");
  mkdirSync(subDir);
  assert.throws(() => readGnuCashFile(subDir, "xml"), expectCode("E_IMPORT_INVALID"));

  // Atomic overwrite leaves no temp files and replaces existing content.
  const atomicXml = join(dir, "atomic.gnucash");
  writeFileSync(atomicXml, "old-content", "utf8");
  writeGnuCashFile(mkData(), atomicXml, "xml");
  assert.match(readFileSync(atomicXml, "utf8"), /<gnc-v2 /);
  const atomicSqlite = join(dir, "atomic.sqlite");
  writeFileSync(atomicSqlite, "old-content", "utf8");
  writeGnuCashFile(mkData(), atomicSqlite, "sqlite");
  assert.equal(readFileSync(atomicSqlite).subarray(0, 15).toString("utf8"), "SQLite format 3");
  assert.equal(
    readdirSync(dir).some((name) => name.includes(".tmp-")),
    false,
  );

  // SQLite coercion: non-safe REAL values and malformed WITHOUT ROWID schema
  // fail closed as E_IMPORT_INVALID.
  const realDb = new DatabaseSync(atomicSqlite);
  try {
    realDb.exec("UPDATE splits SET value_num = 1.5 WHERE rowid = (SELECT rowid FROM splits LIMIT 1)");
  } finally {
    realDb.close();
  }
  assert.throws(() => readGnuCashSqlite(atomicSqlite), expectCode("E_IMPORT_INVALID"));
  const withoutRowid = join(dir, "without-rowid.sqlite");
  const badDb = new DatabaseSync(withoutRowid);
  try {
    badDb.exec(`
      CREATE TABLE commodities (guid TEXT PRIMARY KEY, namespace TEXT, mnemonic TEXT);
      CREATE TABLE accounts (guid TEXT PRIMARY KEY, name TEXT);
      CREATE TABLE transactions (guid TEXT PRIMARY KEY);
      CREATE TABLE splits (guid TEXT PRIMARY KEY, tx_guid TEXT) WITHOUT ROWID;
    `);
  } finally {
    badDb.close();
  }
  assert.throws(() => readGnuCashSqlite(withoutRowid), expectCode("E_IMPORT_INVALID"));

  // XML parser edge cases.
  const validQuotedGt = `<?xml version="1.0"?>
<gnc-v2 xmlns:gnc="http://www.gnucash.org/XML/gnc" xmlns:book="http://www.gnucash.org/XML/book" note="a > b">
  <gnc:book version="2.0.0"><book:id type="guid">11111111111111111111111111111111</book:id></gnc:book>
</gnc-v2>`;
  assert.equal(parseGnuCashXml(validQuotedGt).bookId.length > 0, true);
  const invalidXml = [
    `<gnc-v2><gnc:book><bad>&#0;</bad></gnc:book></gnc-v2>`,
    `<gnc-v2><gnc:book><bad>&#xD800;</bad></gnc:book></gnc-v2>`,
    `<gnc-v2><gnc:book><bad>&#x1;</bad></gnc:book></gnc-v2>`,
    `<gnc-v2><gnc:book><bad>\u0000</bad></gnc:book></gnc-v2>`,
    `<!DOCTYPE gnc-v2 SYSTEM "x"><gnc-v2/>`,
    `<gnc-v2><gnc:book bad="1" garbage></gnc:book></gnc-v2>`,
    `<gnc-v2><gnc:book a="1" a="2"></gnc:book></gnc-v2>`,
    `<!FOO unterminated`,
    `<gnc-v2><gnc:book><bad>${"\uD800"}</bad></gnc:book></gnc-v2>`,
  ];
  for (const source of invalidXml) {
    assert.throws(() => parseGnuCashXml(source), expectCode("E_IMPORT_INVALID"), source);
  }
});

test("REV-ACC-4A-008 / 009 / 011 / 012 / 015: tenant scoping, revalidation, expectedVersion, currency reports and openPeriod race", async (t) => {
  await withEngine("sqlite", t, async (driver) => {
    const initA = await initCoreBook(driver, { companyId: "company-a", bookName: "A Book" });
    const initB = await initCoreBook(driver, { companyId: "company-b", bookName: "B Book" });
    const store = new AccountingStore(driver);
    const a = await setupAccounts(store, initA, "a-");
    const b = await setupAccounts(store, initB, "b-");
    const eurA = await store.ensureCommodity({ companyId: "company-a", mnemonic: "EUR", fullname: "Euro" });
    const eurB = await store.ensureCommodity({ companyId: "company-b", mnemonic: "EUR", fullname: "Euro B" });

    await assert.rejects(
      () =>
        store.createAccount({
          companyId: "company-b",
          bookId: initA.bookId,
          code: "9999",
          name: "Cross Book",
          accountType: "ASSET",
          commodityId: initB.baseCurrencyId,
        }),
      expectCode("E_COMPANY_NOT_FOUND"),
    );
    await assert.rejects(
      () =>
        store.createAccount({
          companyId: "company-a",
          bookId: initA.bookId,
          code: "9998",
          name: "Cross Commodity",
          accountType: "ASSET",
          commodityId: initB.baseCurrencyId,
        }),
      expectCode("E_COMPANY_NOT_FOUND"),
    );
    await assert.rejects(
      () => store.updateAccount({ id: a.cash.id, companyId: "company-a", commodityId: eurB.id }),
      expectCode("E_COMPANY_NOT_FOUND"),
    );
    const bookB = await store.getBook(undefined, "company-b");
    assert.equal(bookB.id, initB.bookId);
    assert.equal((await store.getBook(initA.bookId, "company-b")), null);
    const txA = await store.createTransaction({
      companyId: "company-a",
      bookId: initA.bookId,
      currencyId: initA.baseCurrencyId,
      postDate: "2026-03-01",
      status: "posted",
      splits: [
        { accountId: a.cash.id, valueNum: 50n, valueDenom: 1n },
        { accountId: a.revenue.id, valueNum: -50n, valueDenom: 1n },
      ],
    });
    assert.deepEqual(await store.listTransactions(initA.bookId, { companyId: "company-b" }), []);
    assert.equal(await store.getTransaction(txA.id, { companyId: "company-b" }), null);
    const periodA = await store.openPeriod({
      companyId: "company-a",
      bookId: initA.bookId,
      name: "2026-03",
      startDate: "2026-03-01",
      endDate: "2026-03-31",
    });
    assert.equal(await store.getPeriod(periodA.id, { companyId: "company-b" }), null);
    assert.deepEqual(await store.listPeriods(initA.bookId, "company-b"), []);
    const reportB = await store.trialBalanceReport({
      companyId: "company-b",
      bookId: initB.bookId,
      includeZero: true,
    });
    assert.equal(reportB.accounts.every((account) => account.accountId.startsWith("b-")), true);

    // 009: updateAccount guards accounts with splits; postTransaction revalidates.
    await assert.rejects(
      () => store.updateAccount({ id: a.cash.id, placeholder: true }),
      expectCode("E_CONFLICT"),
    );
    await assert.rejects(
      () => store.updateAccount({ id: a.cash.id, commodityId: eurA.id }),
      expectCode("E_CONFLICT"),
    );
    const draftArchived = await store.createTransaction({
      companyId: "company-a",
      bookId: initA.bookId,
      currencyId: initA.baseCurrencyId,
      postDate: "2026-03-02",
      status: "draft",
      splits: [
        { accountId: a.cash.id, valueNum: 1n, valueDenom: 1n },
        { accountId: a.revenue.id, valueNum: -1n, valueDenom: 1n },
      ],
    });
    await store.archiveAccount(a.cash.id, { companyId: "company-a", bookId: initA.bookId });
    await assert.rejects(() => store.postTransaction(draftArchived.id), expectCode("E_ACCOUNT_ARCHIVED"));
    const temp = await store.createAccount({
      companyId: "company-a",
      bookId: initA.bookId,
      code: "1099",
      name: "Temp",
      accountType: "ASSET",
      commodityId: initA.baseCurrencyId,
    });
    const draftPlaceholder = await store.createTransaction({
      companyId: "company-a",
      bookId: initA.bookId,
      currencyId: initA.baseCurrencyId,
      postDate: "2026-03-03",
      status: "draft",
      splits: [
        { accountId: temp.id, valueNum: 2n, valueDenom: 1n },
        { accountId: a.revenue.id, valueNum: -2n, valueDenom: 1n },
      ],
    });
    const ph = (index) => wirePlaceholder(driver, index);
    await driver.execute(
      `UPDATE accounts SET placeholder = ${ph(1)} WHERE id = ${ph(2)}`,
      [driver.engineName === "postgres" ? true : 1, temp.id],
    );
    await assert.rejects(() => store.postTransaction(draftPlaceholder.id), expectCode("E_PLACEHOLDER_ACCOUNT"));

    // 011: expectedVersion across lifecycle mutations.
    const active = await store.createAccount({
      companyId: "company-a",
      bookId: initA.bookId,
      code: "1098",
      name: "Active",
      accountType: "ASSET",
      commodityId: initA.baseCurrencyId,
    });
    const draftVersion = await store.createTransaction({
      companyId: "company-a",
      bookId: initA.bookId,
      currencyId: initA.baseCurrencyId,
      postDate: "2026-03-04",
      status: "draft",
      splits: [
        { accountId: active.id, valueNum: 3n, valueDenom: 1n },
        { accountId: a.revenue.id, valueNum: -3n, valueDenom: 1n },
      ],
    });
    await assert.rejects(
      () => store.updateDraft(draftVersion.id, { description: "stale", expectedVersion: 99 }),
      expectCode("E_CONFLICT"),
    );
    const edited = await store.updateDraft(draftVersion.id, { description: "ok", expectedVersion: 1 });
    assert.equal(edited.version, 2);
    await assert.rejects(
      () => store.approveTransaction(draftVersion.id, { expectedVersion: 1 }),
      expectCode("E_CONFLICT"),
    );
    const confirmed = await store.approveTransaction(draftVersion.id, { expectedVersion: 2 });
    assert.equal(confirmed.status, "pending_approval");
    await assert.rejects(
      () => store.postTransaction(draftVersion.id, { expectedVersion: 1 }),
      expectCode("E_CONFLICT"),
    );
    const postedVersion = await store.postTransaction(draftVersion.id, { expectedVersion: confirmed.version });
    assert.equal(postedVersion.status, "posted");
    const voidDraft = await store.createTransaction({
      companyId: "company-a",
      bookId: initA.bookId,
      currencyId: initA.baseCurrencyId,
      postDate: "2026-03-05",
      status: "draft",
      splits: [
        { accountId: active.id, valueNum: 4n, valueDenom: 1n },
        { accountId: a.revenue.id, valueNum: -4n, valueDenom: 1n },
      ],
    });
    await assert.rejects(
      () => store.voidTransaction(voidDraft.id, { expectedVersion: 2 }),
      expectCode("E_CONFLICT"),
    );
    const voided = await store.voidTransaction(voidDraft.id, { expectedVersion: 1 });
    assert.equal(voided.status, "voided");
    await assert.rejects(
      () => store.archiveAccount(temp.id, { expectedVersion: 3 }),
      expectCode("E_CONFLICT"),
    );
    const tempCurrent = await store.getAccount(temp.id);
    const archived = await store.archiveAccount(temp.id, { expectedVersion: tempCurrent.version });
    assert.equal(archived.archived, true);
    await assert.rejects(
      () =>
        store.openPeriod({
          companyId: "company-a",
          bookId: initA.bookId,
          name: "2026-03",
          startDate: "2026-03-01",
          endDate: "2026-03-31",
          expectedVersion: 99,
        }),
      expectCode("E_CONFLICT"),
    );
    await assert.rejects(
      () =>
        store.closePeriod({
          bookId: initA.bookId,
          periodId: periodA.id,
          status: "soft_closed",
          expectedVersion: 99,
        }),
      expectCode("E_CONFLICT"),
    );
    const closed = await store.closePeriod({
      bookId: initA.bookId,
      periodId: periodA.id,
      status: "soft_closed",
      expectedVersion: periodA.version,
    });
    assert.equal(closed.status, "soft_closed");
    await assert.rejects(
      () =>
        store.openPeriod({
          companyId: "company-a",
          bookId: initA.bookId,
          name: "2026-03",
          startDate: "2026-03-01",
          endDate: "2026-03-31",
          reopen: true,
          actorRole: "controller",
          expectedVersion: 99,
        }),
      expectCode("E_CONFLICT"),
    );

    // 012: mixed-currency reports require an explicit currencyId filter and
    // register running balances use account-commodity quantities.
    const initC = await initCoreBook(driver, { companyId: "company-c", bookName: "FX" });
    const fxStore = new AccountingStore(driver);
    const usd = await fxStore.getCommodity(initC.baseCurrencyId, initC.companyId);
    const eur = await fxStore.ensureCommodity({ companyId: initC.companyId, mnemonic: "EUR", fullname: "Euro" });
    const usdCash = await fxStore.createAccount({
      companyId: initC.companyId,
      bookId: initC.bookId,
      code: "1010",
      name: "USD Cash",
      accountType: "BANK",
      commodityId: usd.id,
    });
    const usdRev = await fxStore.createAccount({
      companyId: initC.companyId,
      bookId: initC.bookId,
      code: "4010",
      name: "USD Revenue",
      accountType: "INCOME",
      commodityId: usd.id,
    });
    const eurCash = await fxStore.createAccount({
      companyId: initC.companyId,
      bookId: initC.bookId,
      code: "1020",
      name: "EUR Cash",
      accountType: "BANK",
      commodityId: eur.id,
    });
    const eurRev = await fxStore.createAccount({
      companyId: initC.companyId,
      bookId: initC.bookId,
      code: "4020",
      name: "EUR Revenue",
      accountType: "INCOME",
      commodityId: eur.id,
    });
    const usdTrading = await fxStore.createAccount({
      companyId: initC.companyId,
      bookId: initC.bookId,
      code: "9010",
      name: "USD Trading",
      accountType: "TRADING",
      commodityId: usd.id,
    });
    const eurTrading = await fxStore.createAccount({
      companyId: initC.companyId,
      bookId: initC.bookId,
      code: "9020",
      name: "EUR Trading",
      accountType: "TRADING",
      commodityId: eur.id,
    });
    await fxStore.createTransaction({
      companyId: initC.companyId,
      bookId: initC.bookId,
      currencyId: usd.id,
      postDate: "2026-04-01",
      status: "posted",
      splits: [
        { accountId: usdCash.id, valueNum: 10n, valueDenom: 1n },
        { accountId: usdRev.id, valueNum: -10n, valueDenom: 1n },
      ],
    });
    await fxStore.createTransaction({
      companyId: initC.companyId,
      bookId: initC.bookId,
      currencyId: eur.id,
      postDate: "2026-04-02",
      status: "posted",
      splits: [
        { accountId: eurCash.id, valueNum: 25n, valueDenom: 1n },
        { accountId: eurRev.id, valueNum: -25n, valueDenom: 1n },
      ],
    });
    await assert.rejects(
      () => fxStore.trialBalanceReport({ bookId: initC.bookId }),
      expectCode("E_CLI_ARGS"),
    );
    await assert.rejects(
      () => fxStore.accountBalances(initC.bookId),
      expectCode("E_CLI_ARGS"),
    );
    const usdReport = await fxStore.trialBalanceReport({
      bookId: initC.bookId,
      currencyId: usd.id,
      includeZero: true,
    });
    assert.equal(usdReport.balanced, true);
    assert.deepEqual(usdReport.totalDebit, { num: 10n, denom: 1n });
    const eurOnly = await fxStore.accountBalances(initC.bookId, ["posted"], {
      currencyId: eur.id,
    });
    const eurCashBalance = eurOnly.find((entry) => entry.accountId === eurCash.id);
    assert.deepEqual(eurCashBalance.value, { num: 25n, denom: 1n });

    await fxStore.createTransaction({
      companyId: initC.companyId,
      bookId: initC.bookId,
      currencyId: usd.id,
      postDate: "2026-04-03",
      status: "posted",
      splits: [
        { accountId: usdCash.id, valueNum: -100n, valueDenom: 1n, quantityNum: -100n, quantityDenom: 1n },
        { accountId: usdTrading.id, valueNum: 100n, valueDenom: 1n, quantityNum: 100n, quantityDenom: 1n },
        { accountId: eurCash.id, valueNum: 100n, valueDenom: 1n, quantityNum: 90n, quantityDenom: 1n },
        { accountId: eurTrading.id, valueNum: -100n, valueDenom: 1n, quantityNum: -90n, quantityDenom: 1n },
      ],
    });
    const register = await fxStore.getRegister({
      bookId: initC.bookId,
      companyId: initC.companyId,
      account: eurCash.id,
      statuses: ["posted"],
      fromDate: "2026-04-03",
    });
    assert.equal(register.entries.length, 1);
    assert.deepEqual(register.entries[0].value, { num: 100n, denom: 1n });
    assert.deepEqual(register.entries[0].quantity, { num: 90n, denom: 1n });
    assert.deepEqual(register.entries[0].runningBalance, { num: 115n, denom: 1n });
    assert.deepEqual(register.openingBalance, { num: 25n, denom: 1n });
    assert.deepEqual(register.closingBalance, { num: 115n, denom: 1n });

    // 015: overlapping period open is atomic under concurrency.
    const initRace = await initCoreBook(driver, { companyId: "race-co", bookName: "Race" });
    const raceStore = new AccountingStore(driver);
    const outcomes = await Promise.allSettled([
      raceStore.openPeriod({
        companyId: initRace.companyId,
        bookId: initRace.bookId,
        name: "race-1",
        startDate: "2026-06-01",
        endDate: "2026-06-30",
      }),
      raceStore.openPeriod({
        companyId: initRace.companyId,
        bookId: initRace.bookId,
        name: "race-2",
        startDate: "2026-06-15",
        endDate: "2026-07-15",
      }),
    ]);
    assert.equal(outcomes.filter((outcome) => outcome.status === "fulfilled").length, 1);
    const rejected = outcomes.find((outcome) => outcome.status === "rejected");
    assert.equal(rejected.reason.code, "E_CONFLICT");
    assert.equal((await raceStore.listPeriods(initRace.bookId)).length, 1);
  });
});

test("REV-ACC-4A-015: openPeriod overlap race is serialized across all engines", async (t) => {
  const results = [];
  for (const engine of ENGINES) {
    const result = await withEngine(engine, t, async (driver) => {
      const init = await initCoreBook(driver, { companyId: "race-co", bookName: "Race" });
      const store = new AccountingStore(driver);
      const outcomes = await Promise.allSettled([
        store.openPeriod({
          companyId: init.companyId,
          bookId: init.bookId,
          name: "race-1",
          startDate: "2026-06-01",
          endDate: "2026-06-30",
        }),
        store.openPeriod({
          companyId: init.companyId,
          bookId: init.bookId,
          name: "race-2",
          startDate: "2026-06-15",
          endDate: "2026-07-15",
        }),
      ]);
      assert.equal(outcomes.filter((outcome) => outcome.status === "fulfilled").length, 1);
      const rejected = outcomes.find((outcome) => outcome.status === "rejected");
      assert.equal(rejected.reason.code, "E_CONFLICT");
      assert.equal((await store.listPeriods(init.bookId)).length, 1);
      return { engine };
    });
    if (result) results.push(result);
  }
  if (REQUIRE_ALL) assert.equal(results.length, 3);
});

test("REV-ACC-4A-010: assertI64, denominator normalization, positive fraction/scu and negateExact guards", async (t) => {
  const core = loadCore();
  assert.throws(() => core.normalize(1n << 63n, 1n), (error) => error.code === "E_NUMERIC_OVERFLOW");
  assert.throws(
    () => core.compare({ num: 1n << 63n, denom: 1n }, { num: 0n, denom: 1n }),
    (error) => error.code === "E_NUMERIC_OVERFLOW",
  );
  assert.throws(
    () => core.sum([{ num: 1n << 63n, denom: 1n }]),
    (error) => error.code === "E_NUMERIC_OVERFLOW",
  );
  assert.throws(
    () => core.validateSplits([{ valueNum: 1n << 63n, valueDenom: 1n }]),
    (error) => error.code === "E_NUMERIC_OVERFLOW",
  );
  assert.equal(core.validateSplits([{ valueNum: 10n, valueDenom: 1n }, { valueNum: -10n, valueDenom: 1n }]).ok, true);
  assert.equal(core.validateSplits([{ valueNum: 1n, valueDenom: 0n }]).ok, false);

  await withEngine("sqlite", t, async (driver) => {
    const init = await initCoreBook(driver, { bookName: "Numeric" });
    const store = new AccountingStore(driver);
    const { cash, revenue } = await setupAccounts(store, init);
    await assert.rejects(
      () =>
        store.createTransaction({
          bookId: init.bookId,
          currencyId: init.baseCurrencyId,
          postDate: "2026-01-10",
          status: "draft",
          splits: [
            { accountId: cash.id, valueNum: 1n << 63n, valueDenom: 1n },
            { accountId: revenue.id, valueNum: -(1n << 63n), valueDenom: 1n },
          ],
        }),
      expectCode("E_NUMERIC_OVERFLOW"),
    );
    await assert.rejects(
      () =>
        store.createTransaction({
          bookId: init.bookId,
          currencyId: init.baseCurrencyId,
          postDate: "2026-01-10",
          status: "draft",
          splits: [
            { accountId: cash.id, valueNum: 1n, valueDenom: 0n },
            { accountId: revenue.id, valueNum: -1n, valueDenom: 1n },
          ],
        }),
      expectCode("E_NUMERIC_OVERFLOW"),
    );
    const normalized = await store.createTransaction({
      bookId: init.bookId,
      currencyId: init.baseCurrencyId,
      postDate: "2026-01-10",
      status: "draft",
      splits: [
        { accountId: cash.id, valueNum: 10n, valueDenom: -2n },
        { accountId: revenue.id, valueNum: 10n, valueDenom: 2n },
      ],
    });
    assert.deepEqual(
      normalized.splits.map((split) => ({ num: split.valueNum, denom: split.valueDenom })),
      [
        { num: -10n, denom: 2n },
        { num: 10n, denom: 2n },
      ],
    );
    await assert.rejects(
      () => store.ensureCommodity({ companyId: init.companyId, mnemonic: "BAD", fraction: 0n }),
      expectCode("E_CLI_ARGS"),
    );
    await assert.rejects(
      () => store.ensureCommodity({ companyId: init.companyId, mnemonic: "BAD2", fraction: -5n }),
      expectCode("E_CLI_ARGS"),
    );
    await assert.rejects(
      () =>
        store.createAccount({
          bookId: init.bookId,
          code: "8888",
          name: "Bad SCU",
          accountType: "ASSET",
          commodityId: init.baseCurrencyId,
          commodityScu: 0,
        }),
      expectCode("E_CLI_ARGS"),
    );
    await assert.rejects(
      () => store.updateAccount({ id: cash.id, commodityScu: -1 }),
      expectCode("E_CLI_ARGS"),
    );

    // Trial balance credit negation of I64_MIN fails closed instead of wrap.
    const rawTxValues = [
      "raw-i64-min-tx",
      init.companyId,
      init.bookId,
      init.baseCurrencyId,
      null,
      "2026-01-12",
      "2026-01-12T00:00:00.000Z",
      "I64_MIN",
      "posted",
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      1,
      "2026-01-12T00:00:00.000Z",
      "2026-01-12T00:00:00.000Z",
    ];
    const txPh = rawTxValues.map((_, index) => wirePlaceholder(driver, index + 1)).join(", ");
    await driver.execute(
      `INSERT INTO transactions (id, company_id, book_id, currency_id, num, post_date, enter_date, description, status, idempotency_key, reverses_tx_id, created_by, approved_by, posted_by, posted_at, period_id, version, created_at, updated_at) VALUES (${txPh})`,
      rawTxValues,
    );
    const rawSplitValues = [
      "raw-i64-min-split",
      init.companyId,
      "raw-i64-min-tx",
      cash.id,
      null,
      null,
      "n",
      null,
      I64_MIN,
      1n,
      I64_MIN,
      1n,
      null,
      0,
    ];
    const splitPh = rawSplitValues.map((_, index) => wirePlaceholder(driver, index + 1)).join(", ");
    await driver.execute(
      `INSERT INTO splits (id, company_id, tx_id, account_id, memo, action, reconcile_state, reconcile_date, value_num, value_denom, quantity_num, quantity_denom, lot_id, line_order) VALUES (${splitPh})`,
      rawSplitValues,
    );
    await assert.rejects(
      () => store.trialBalanceReport({ bookId: init.bookId }),
      expectCode("E_NUMERIC_OVERFLOW"),
    );
  });
});
