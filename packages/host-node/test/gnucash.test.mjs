// SPDX-License-Identifier: MIT
// Clean-room GnuCash XML/SQLite import/export tests (accounts, commodities,
// transactions/splits, prices, reversal links, error handling and licensing).

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
  importGnuCashFile,
  parseGnuCashXml,
} from "../dist/gnucash/index.js";
import { normalizeRational } from "@shing.wong/sure-accounting-model";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-gnucash-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function seedSource(driver) {
  const init = await initCoreBook(driver, {
    modules: ["advanced-gl"],
    companyId: "source-co",
    bookName: "Source Book",
    baseCurrency: "USD",
  });
  const store = new AccountingStore(driver);
  const eur = await store.ensureCommodity({
    companyId: init.companyId,
    mnemonic: "EUR",
    fullname: "Euro",
    fraction: 100n,
    quoteFlag: true,
    quoteSource: "manual",
  });
  const group = await store.createAccount({
    bookId: init.bookId,
    companyId: init.companyId,
    code: "1000",
    name: "Assets",
    accountType: "ASSET",
    commodityId: init.baseCurrencyId,
    placeholder: true,
  });
  const cash = await store.createAccount({
    bookId: init.bookId,
    companyId: init.companyId,
    code: "1010",
    name: "Cash",
    accountType: "BANK",
    commodityId: init.baseCurrencyId,
    parentId: group.id,
    description: "Main operating cash",
  });
  const revenue = await store.createAccount({
    bookId: init.bookId,
    companyId: init.companyId,
    code: "4020",
    name: "Revenue",
    accountType: "INCOME",
    commodityId: init.baseCurrencyId,
  });
  const expense = await store.createAccount({
    bookId: init.bookId,
    companyId: init.companyId,
    code: "5010",
    name: "Expense",
    accountType: "EXPENSE",
    commodityId: init.baseCurrencyId,
  });
  const eurCash = await store.createAccount({
    bookId: init.bookId,
    companyId: init.companyId,
    code: "1020",
    name: "EUR Cash",
    accountType: "BANK",
    commodityId: eur.id,
  });
  const eurRevenue = await store.createAccount({
    bookId: init.bookId,
    companyId: init.companyId,
    code: "4030",
    name: "EUR Revenue",
    accountType: "INCOME",
    commodityId: eur.id,
  });
  const sale = await store.createTransaction({
    id: "tx-sale-00000000000000000000000001",
    bookId: init.bookId,
    companyId: init.companyId,
    currencyId: init.baseCurrencyId,
    postDate: "2026-01-15",
    num: "INV-1",
    description: 'Sale & <xml> "quoted"',
    status: "posted",
    splits: [
      { accountId: cash.id, valueNum: 12345n, valueDenom: 100n, memo: "receipt", action: "buy" },
      { accountId: revenue.id, valueNum: -12345n, valueDenom: 100n },
    ],
  });
  const expenseTx = await store.createTransaction({
    id: "tx-exp-000000000000000000000000002",
    bookId: init.bookId,
    companyId: init.companyId,
    currencyId: init.baseCurrencyId,
    postDate: "2026-01-16",
    description: "Exact rational expense",
    status: "posted",
    splits: [
      { accountId: expense.id, valueNum: 1n, valueDenom: 3n },
      { accountId: cash.id, valueNum: -1n, valueDenom: 3n },
    ],
  });
  const reversal = await store.reverseTransaction(expenseTx.id, {
    idempotencyKey: "source-reversal",
    postDate: "2026-01-17",
    description: "Reversal of expense",
  });
  const fx = await store.createTransaction({
    id: "tx-fx-000000000000000000000000003",
    bookId: init.bookId,
    companyId: init.companyId,
    currencyId: eur.id,
    postDate: "2026-01-18",
    description: "EUR sale",
    status: "posted",
    splits: [
      { accountId: eurCash.id, valueNum: 45n, valueDenom: 1n },
      { accountId: eurRevenue.id, valueNum: -45n, valueDenom: 1n },
    ],
  });
  // A draft must be excluded from the default export.
  await store.createTransaction({
    bookId: init.bookId,
    companyId: init.companyId,
    currencyId: init.baseCurrencyId,
    postDate: "2026-01-19",
    description: "Draft not exported",
    status: "draft",
    splits: [
      { accountId: cash.id, valueNum: 9n, valueDenom: 1n },
      { accountId: revenue.id, valueNum: -9n, valueDenom: 1n },
    ],
  });
  // Price row (advanced-gl module).
  const ph = (index) => placeholderFor(driver, index);
  const priceValues = [
    "price-eur-usd-0000000000000000000001",
    init.companyId,
    eur.id,
    init.baseCurrencyId,
    "2026-01-31",
    "manual",
    "last",
    108n,
    100n,
    "2026-01-31T00:00:00.000Z",
  ];
  const marks = priceValues.map((_, index) => ph(index + 1)).join(", ");
  await driver.execute(
    `INSERT INTO prices (id, company_id, commodity_id, currency_id, price_date, source, type, value_num, value_denom, created_at) VALUES (${marks})`,
    priceValues,
  );
  assert.ok(sale.id);
  assert.ok(reversal.reversesTxId);
  assert.ok(fx.id);
  return { init, store };
}

async function verifyImported(driver, target, sourceAccountCodes) {
  const store = new AccountingStore(driver);
  const accounts = await store.listAccounts(target.bookId, {
    companyId: target.companyId,
    includeArchived: true,
  });
  const byCode = new Map(accounts.map((account) => [account.code, account]));
  assert.deepEqual([...byCode.keys()].sort(), [...sourceAccountCodes].sort());
  const parentGroup = byCode.get("1000");
  assert.equal(parentGroup.placeholder, true);
  assert.equal(byCode.get("1010").parentId, parentGroup.id);
  assert.equal(byCode.get("1010").name, "Cash");
  assert.equal(byCode.get("1010").accountType, "BANK");
  assert.equal(byCode.get("1010").description, "Main operating cash");
  assert.equal(byCode.get("1010").normalBalance, "DEBIT");
  const txs = await store.listTransactions(target.bookId);
  assert.equal(txs.length, 4);
  const sale = txs.find((tx) => tx.description === 'Sale & <xml> "quoted"');
  assert.ok(sale);
  assert.equal(sale.postDate, "2026-01-15");
  assert.equal(sale.num, "INV-1");
  const saleSplits = sale.splits.map((split) => ({
    account: accounts.find((account) => account.id === split.accountId).code,
    value: normalizeRational({ num: split.valueNum, denom: split.valueDenom }),
    quantity: normalizeRational({ num: split.quantityNum, denom: split.quantityDenom }),
  }));
  assert.deepEqual(saleSplits, [
    { account: "1010", value: { num: 2469n, denom: 20n }, quantity: { num: 2469n, denom: 20n } },
    { account: "4020", value: { num: -2469n, denom: 20n }, quantity: { num: -2469n, denom: 20n } },
  ]);
  const expense = txs.find((tx) => tx.description === "Exact rational expense");
  assert.ok(expense);
  const reversal = txs.find((tx) => tx.description === "Reversal of expense");
  assert.ok(reversal);
  assert.equal(reversal.reversesTxId, expense.id);
  // Reversal must not have mutated the original.
  assert.equal(expense.status, "posted");
  // Price imported.
  const priceRows = await driver.query(
    `SELECT * FROM prices WHERE company_id = ${placeholderFor(driver, 1)}`,
    [target.companyId],
  );
  assert.equal(priceRows.length, 1);
  assert.equal(BigInt(priceRows[0].value_num), 108n);
  assert.equal(BigInt(priceRows[0].value_denom), 100n);
  assert.equal(String(priceRows[0].price_date), "2026-01-31");
  assert.equal(String(priceRows[0].type), "last");
  // Trial balance remains zero-sum per transaction currency.
  const tb = await store.trialBalanceReport({
    bookId: target.bookId,
    currencyId: target.baseCurrencyId,
    includeZero: true,
  });
  assert.equal(tb.balanced, true);
  assert.deepEqual(tb.total, { num: 0n, denom: 1n });
  // EUR commodity was created.
  const commodities = await store.listCommodities(target.companyId);
  assert.ok(commodities.some((commodity) => commodity.mnemonic === "EUR"));
}

test("GnuCash XML and SQLite export/import roundtrip accounts, splits, commodities, prices and reversals", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "source.db") });
  t.after(async () => {
    await driver.close().catch(() => {});
  });
  const source = await seedSource(driver);
  const store = new AccountingStore(driver);
  const sourceAccounts = await store.listAccounts(source.init.bookId, {
    companyId: source.init.companyId,
    includeArchived: true,
  });
  const sourceCodes = sourceAccounts.map((account) => account.code);

  const xmlPath = join(dir, "export.gnucash");
  const xmlExport = await exportGnuCashFile(store, {
    path: xmlPath,
    format: "xml",
    bookId: source.init.bookId,
    companyId: source.init.companyId,
  });
  assert.equal(xmlExport.format, "xml");
  assert.equal(xmlExport.transactions, 4);
  assert.equal(xmlExport.prices, 1);
  const xmlText = readFileSync(xmlPath, "utf8");
  assert.match(xmlText, /<gnc-v2 /);
  assert.match(xmlText, /Sale &amp; &lt;xml&gt; &quot;quoted&quot;/);
  assert.equal(xmlText.includes("Draft not exported"), false);
  const parsed = parseGnuCashXml(xmlText);
  assert.equal(parsed.transactions.length, 4);
  assert.equal(parsed.prices.length, 1);

  const targetXml = await initCoreBook(driver, {
    modules: ["advanced-gl"],
    companyId: "target-xml",
    bookName: "Target XML",
    baseCurrency: "USD",
  });
  const importedXml = await importGnuCashFile(store, {
    path: xmlPath,
    format: "auto",
    bookId: targetXml.bookId,
    companyId: targetXml.companyId,
  });
  assert.equal(importedXml.format, "xml");
  assert.equal(importedXml.transactionsCreated, 4);
  assert.equal(importedXml.pricesCreated, 1);
  assert.equal(importedXml.splitsCreated, 8);
  await verifyImported(driver, targetXml, sourceCodes);

  const sqlitePath = join(dir, "export.sqlite");
  const sqliteExport = await exportGnuCashFile(store, {
    path: sqlitePath,
    format: "sqlite",
    bookId: source.init.bookId,
    companyId: source.init.companyId,
  });
  assert.equal(sqliteExport.format, "sqlite");
  assert.equal(sqliteExport.prices, 1);
  const magic = readFileSync(sqlitePath).subarray(0, 15).toString("utf8");
  assert.equal(magic, "SQLite format 3");

  const targetSqlite = await initCoreBook(driver, {
    modules: ["advanced-gl"],
    companyId: "target-sqlite",
    bookName: "Target SQLite",
    baseCurrency: "USD",
  });
  const importedSqlite = await importGnuCashFile(store, {
    path: sqlitePath,
    format: "auto",
    bookId: targetSqlite.bookId,
    companyId: targetSqlite.companyId,
  });
  assert.equal(importedSqlite.format, "sqlite");
  assert.equal(importedSqlite.transactionsCreated, 4);
  assert.equal(importedSqlite.pricesCreated, 1);
  await verifyImported(driver, targetSqlite, sourceCodes);

  // Re-importing the same file into a fresh database preserves GUIDs and
  // skips already-imported accounts/transactions idempotently.
  const replayDriver = await openDriver({ engine: "sqlite", path: join(dir, "replay.db") });
  t.after(async () => {
    await replayDriver.close().catch(() => {});
  });
  const replayBook = await initCoreBook(replayDriver, {
    modules: ["advanced-gl"],
    bookName: "Replay Target",
  });
  const replayStore = new AccountingStore(replayDriver);
  const firstReplay = await importGnuCashFile(replayStore, {
    path: xmlPath,
    format: "xml",
    bookId: replayBook.bookId,
    companyId: replayBook.companyId,
  });
  assert.equal(firstReplay.transactionsCreated, 4);
  const replay = await importGnuCashFile(replayStore, {
    path: xmlPath,
    format: "xml",
    bookId: replayBook.bookId,
    companyId: replayBook.companyId,
  });
  assert.equal(replay.transactionsCreated, 0);
  assert.equal(replay.transactionsSkipped, 4);
  assert.equal(replay.accountsCreated, 0);
});

test("GnuCash import accepts a standard-style external XML fixture and maps accounts/splits", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "fixture.db") });
  t.after(async () => {
    await driver.close().catch(() => {});
  });
  const target = await initCoreBook(driver, { bookName: "Fixture Target", baseCurrency: "USD" });
  const fixture = `<?xml version="1.0" encoding="utf-8"?>
<gnc-v2 xmlns:gnc="http://www.gnucash.org/XML/gnc" xmlns:act="http://www.gnucash.org/XML/act" xmlns:book="http://www.gnucash.org/XML/book" xmlns:cd="http://www.gnucash.org/XML/cd" xmlns:cmdty="http://www.gnucash.org/XML/cmdty" xmlns:price="http://www.gnucash.org/XML/price" xmlns:slot="http://www.gnucash.org/XML/slot" xmlns:split="http://www.gnucash.org/XML/split" xmlns:trn="http://www.gnucash.org/XML/trn" xmlns:ts="http://www.gnucash.org/XML/ts">
  <gnc:count-data cd:type="book">1</gnc:count-data>
  <gnc:book version="2.0.0">
    <book:id type="guid">11111111111111111111111111111111</book:id>
    <gnc:commodity version="2.0.0">
      <cmdty:space>CURRENCY</cmdty:space>
      <cmdty:id>USD</cmdty:id>
      <cmdty:name>US Dollar</cmdty:name>
      <cmdty:fraction>100</cmdty:fraction>
    </gnc:commodity>
    <gnc:account version="2.0.0">
      <act:name>Cash</act:name>
      <act:id type="guid">aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa</act:id>
      <act:type>BANK</act:type>
      <act:commodity><cmdty:space>CURRENCY</cmdty:space><cmdty:id>USD</cmdty:id></act:commodity>
      <act:commodity-scu>100</act:commodity-scu>
      <act:code>1010</act:code>
    </gnc:account>
    <gnc:account version="2.0.0">
      <act:name>Revenue</act:name>
      <act:id type="guid">bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb</act:id>
      <act:type>INCOME</act:type>
      <act:commodity><cmdty:space>CURRENCY</cmdty:space><cmdty:id>USD</cmdty:id></act:commodity>
      <act:commodity-scu>100</act:commodity-scu>
      <act:code>4020</act:code>
    </gnc:account>
    <gnc:transaction version="2.0.0">
      <trn:id type="guid">cccccccccccccccccccccccccccccccc</trn:id>
      <trn:currency><cmdty:space>CURRENCY</cmdty:space><cmdty:id>USD</cmdty:id></trn:currency>
      <trn:num>FIX-1</trn:num>
      <trn:date-posted><ts:date>2026-02-01 12:00:00 +0000</ts:date></trn:date-posted>
      <trn:date-entered><ts:date>2026-02-01 12:00:00 +0000</ts:date></trn:date-entered>
      <trn:description>External fixture sale</trn:description>
      <trn:splits>
        <trn:split>
          <split:id type="guid">dddddddddddddddddddddddddddddddd</split:id>
          <split:memo>cash leg</split:memo>
          <split:reconciled-state>n</split:reconciled-state>
          <split:value>2500/100</split:value>
          <split:quantity>2500/100</split:quantity>
          <split:account type="guid">aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa</split:account>
        </trn:split>
        <trn:split>
          <split:id type="guid">eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee</split:id>
          <split:reconciled-state>n</split:reconciled-state>
          <split:value>-25/1</split:value>
          <split:quantity>-25/1</split:quantity>
          <split:account type="guid">bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb</split:account>
        </trn:split>
      </trn:splits>
    </gnc:transaction>
  </gnc:book>
</gnc-v2>`;
  const file = join(dir, "external.gnucash");
  writeFileSync(file, fixture, "utf8");
  const store = new AccountingStore(driver);
  const result = await importGnuCashFile(store, {
    path: file,
    format: "auto",
    bookId: target.bookId,
    companyId: target.companyId,
  });
  assert.equal(result.format, "xml");
  assert.equal(result.accountsCreated, 2);
  assert.equal(result.transactionsCreated, 1);
  const txs = await store.listTransactions(target.bookId);
  assert.equal(txs.length, 1);
  assert.equal(txs[0].postDate, "2026-02-01");
  assert.equal(txs[0].num, "FIX-1");
  const cash = await store.getAccountByCode(target.bookId, "1010", target.companyId);
  const tb = await store.trialBalanceReport({ bookId: target.bookId });
  assert.equal(tb.balanced, true);
  const cashRow = tb.accounts.find((account) => account.accountId === cash.id);
  assert.deepEqual(cashRow.value, { num: 25n, denom: 1n });
});

test("GnuCash importer fails closed on invalid XML, unbalanced entries, bad SQLite and drops prices on core-only books", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "errors.db") });
  t.after(async () => {
    await driver.close().catch(() => {});
  });
  const target = await initCoreBook(driver, { bookName: "Errors" });
  const store = new AccountingStore(driver);
  const badXml = join(dir, "bad.gnucash");
  writeFileSync(badXml, "<gnc-v2><gnc:book></gnc:book>", "utf8");
  await assert.rejects(
    () => importGnuCashFile(store, { path: badXml, format: "xml", bookId: target.bookId }),
    (error) => error instanceof AccountingError && error.code === "E_IMPORT_INVALID",
  );
  const unbalancedXml = join(dir, "unbalanced.gnucash");
  writeFileSync(
    unbalancedXml,
    `<?xml version="1.0"?>
<gnc-v2 xmlns:gnc="http://www.gnucash.org/XML/gnc" xmlns:act="http://www.gnucash.org/XML/act" xmlns:book="http://www.gnucash.org/XML/book" xmlns:cmdty="http://www.gnucash.org/XML/cmdty" xmlns:split="http://www.gnucash.org/XML/split" xmlns:trn="http://www.gnucash.org/XML/trn" xmlns:ts="http://www.gnucash.org/XML/ts">
  <gnc:book version="2.0.0">
    <book:id type="guid">11111111111111111111111111111111</book:id>
    <gnc:commodity version="2.0.0"><cmdty:space>CURRENCY</cmdty:space><cmdty:id>USD</cmdty:id><cmdty:fraction>100</cmdty:fraction></gnc:commodity>
    <gnc:account version="2.0.0"><act:name>Cash</act:name><act:id type="guid">aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa</act:id><act:type>BANK</act:type><act:commodity><cmdty:space>CURRENCY</cmdty:space><cmdty:id>USD</cmdty:id></act:commodity><act:commodity-scu>100</act:commodity-scu><act:code>1010</act:code></gnc:account>
    <gnc:account version="2.0.0"><act:name>Revenue</act:name><act:id type="guid">bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb</act:id><act:type>INCOME</act:type><act:commodity><cmdty:space>CURRENCY</cmdty:space><cmdty:id>USD</cmdty:id></act:commodity><act:commodity-scu>100</act:commodity-scu><act:code>4020</act:code></gnc:account>
    <gnc:transaction version="2.0.0">
      <trn:id type="guid">cccccccccccccccccccccccccccccccc</trn:id>
      <trn:currency><cmdty:space>CURRENCY</cmdty:space><cmdty:id>USD</cmdty:id></trn:currency>
      <trn:date-posted><ts:date>2026-02-01 00:00:00 +0000</ts:date></trn:date-posted>
      <trn:date-entered><ts:date>2026-02-01 00:00:00 +0000</ts:date></trn:date-entered>
      <trn:description>Unbalanced</trn:description>
      <trn:splits>
        <trn:split><split:id type="guid">dddddddddddddddddddddddddddddddd</split:id><split:reconciled-state>n</split:reconciled-state><split:value>10/1</split:value><split:quantity>10/1</split:quantity><split:account type="guid">aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa</split:account></trn:split>
        <trn:split><split:id type="guid">eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee</split:id><split:reconciled-state>n</split:reconciled-state><split:value>-9/1</split:value><split:quantity>-9/1</split:quantity><split:account type="guid">bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb</split:account></trn:split>
      </trn:splits>
    </gnc:transaction>
  </gnc:book>
</gnc-v2>`,
    "utf8",
  );
  await assert.rejects(
    () => importGnuCashFile(store, { path: unbalancedXml, format: "xml", bookId: target.bookId }),
    (error) => error instanceof AccountingError && error.code === "E_IMPORT_INVALID",
  );
  const badSqlite = join(dir, "not-gnucash.sqlite");
  const db = new DatabaseSync(badSqlite);
  try {
    db.exec("CREATE TABLE unrelated (id INTEGER PRIMARY KEY)");
  } finally {
    db.close();
  }
  await assert.rejects(
    () => importGnuCashFile(store, { path: badSqlite, format: "sqlite", bookId: target.bookId }),
    (error) => error instanceof AccountingError && error.code === "E_IMPORT_INVALID",
  );

  // Source with prices exported, then imported into core-only book: prices skipped.
  const sourceInit = await initCoreBook(driver, {
    modules: ["advanced-gl"],
    companyId: "price-source",
    bookName: "Price Source",
  });
  const sourceStore = new AccountingStore(driver);
  const eur = await sourceStore.ensureCommodity({ companyId: sourceInit.companyId, mnemonic: "EUR" });
  const ph = (index) => placeholderFor(driver, index);
  const values = ["price-skip-00000000000000000000001", sourceInit.companyId, eur.id, sourceInit.baseCurrencyId, "2026-01-31", "manual", "last", 108n, 100n, "2026-01-31T00:00:00.000Z"];
  const marks = values.map((_, index) => ph(index + 1)).join(", ");
  await driver.execute(
    `INSERT INTO prices (id, company_id, commodity_id, currency_id, price_date, source, type, value_num, value_denom, created_at) VALUES (${marks})`,
    values,
  );
  const priceFile = join(dir, "price.gnucash");
  await exportGnuCashFile(sourceStore, {
    path: priceFile,
    format: "xml",
    bookId: sourceInit.bookId,
    companyId: sourceInit.companyId,
  });
  const coreOnlyDriver = await openDriver({ engine: "sqlite", path: join(dir, "core-only.db") });
  t.after(async () => {
    await coreOnlyDriver.close().catch(() => {});
  });
  const coreOnlyInit = await initCoreBook(coreOnlyDriver, { bookName: "Core Only" });
  const coreOnlyStore = new AccountingStore(coreOnlyDriver);
  const replayCore = await importGnuCashFile(coreOnlyStore, {
    path: priceFile,
    format: "xml",
    bookId: coreOnlyInit.bookId,
    companyId: coreOnlyInit.companyId,
  });
  assert.equal(replayCore.pricesSkipped, 1);
  assert.equal(replayCore.pricesCreated, 0);
});

test("clean-room licensing: GnuCash bridge and COA catalog are authored under MIT with no .gnucash-xea assets", () => {
  function walk(dir) {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = join(dir, entry.name);
      return entry.isDirectory() ? walk(full) : [full];
    });
  }
  const gnucashFiles = walk(join(process.cwd(), "packages/host-node/src/gnucash"));
  assert.ok(gnucashFiles.length >= 4);
  for (const file of gnucashFiles) {
    assert.equal(file.endsWith(".gnucash-xea"), false);
    assert.match(readFileSync(file, "utf8"), /SPDX-License-Identifier: MIT/);
  }
  const coaFiles = walk(join(process.cwd(), "catalog/coa")).filter((file) => file.endsWith(".json"));
  assert.equal(coaFiles.length, 7);
  for (const file of coaFiles) {
    assert.match(readFileSync(file, "utf8"), /SPDX-License-Identifier: MIT/);
  }
});
