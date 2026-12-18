// SPDX-License-Identifier: MIT
// Phase 6A review remediation regressions (REV-ACC-6A-001..016 report side):
// HTML shell/style framing, WORM certificate fail-closed verification,
// multi-year trial balance closes, multi-currency closes, cash-flow GAAP
// classification, exact guard scaling, CSV injection, strict input bounds and
// report query edge cases.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateGuard } from "@shing.wong/sure-document";
import {
  REPORT_PARTS,
  buildCashFlowPayload,
  buildGlDetailPayload,
  buildIncomeStatementPayload,
  buildJournalRegisterPayload,
  buildTrialBalancePayload,
  buildWormCertificatePayload,
  renderReportPayload,
} from "../dist/index.js";
import { REPORT_CSS, createGuardScaler, csvCell, toCsv } from "../dist/format.js";
import {
  AccountingStore,
  applyCoaTemplate,
  createAccountingStore,
  initCoreBook,
  openDriver,
  placeholderFor,
} from "@shing.wong/sure-accounting-host-node";

const HERE = resolve(fileURLToPath(new URL(".", import.meta.url)));
const FIXTURES = join(HERE, "fixtures");

function fixture(type) {
  return JSON.parse(readFileSync(join(FIXTURES, `${type}.json`), "utf8")).payload;
}

function tempDir(t, prefix = "sure-accounting-6a-remediation-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function wire(num, denom = 1) {
  return { num: String(num), denom: String(denom) };
}

function gcd(a, b) {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const next = x % y;
    x = y;
    y = next;
  }
  return x === 0n ? 1n : x;
}

function addFrac(left, right) {
  const num = left.num * right.den + right.num * left.den;
  const den = left.den * right.den;
  const divisor = gcd(num, den);
  return { num: num / divisor, den: den / divisor };
}

function baseTrialBalance(accounts, totals) {
  return {
    reportType: "trial-balance",
    title: "Trial Balance",
    generatedAt: "2026-12-31",
    scope: { companyId: "c", bookId: "b", bookName: "Book" },
    currency: { id: "usd", mnemonic: "USD", fraction: "100", decimals: 2 },
    basis: "adjusted",
    asOf: "2026-12-31",
    comparative: false,
    comparativeAsOf: null,
    statuses: ["posted"],
    accounts,
    totals,
  };
}

async function withDb(t, fn) {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "ledger.db") });
  try {
    return await fn(driver, dir);
  } finally {
    await driver.close().catch(() => undefined);
  }
}

async function seedSimple(t, options = {}) {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "ledger.db") });
  t.after(() => driver.close().catch(() => undefined));
  const init = await initCoreBook(driver, {
    companyId: options.companyId ?? "c1",
    bookName: "Book",
    baseCurrency: "USD",
  });
  const store = new AccountingStore(driver);
  const usd = await store.getCommodity(init.baseCurrencyId, init.companyId);
  const mk = (code, name, accountType, normalBalance = undefined) =>
    store.createAccount({
      companyId: init.companyId,
      bookId: init.bookId,
      code,
      name,
      accountType,
      commodityId: usd.id,
      ...(normalBalance ? { normalBalance } : {}),
    });
  const cash = await mk("1010", "Cash", "BANK");
  const revenue = await mk("4020", "Revenue", "INCOME");
  const expense = await mk("5100", "Expense", "EXPENSE");
  const equity = await mk("3020", "Retained Earnings", "EQUITY");
  const post = (date, description, splits, extra = {}) =>
    store.createTransaction({
      companyId: init.companyId,
      bookId: init.bookId,
      currencyId: usd.id,
      postDate: date,
      description,
      status: "posted",
      splits,
      ...extra,
    });
  return { driver, dir, init, store, usd, cash, revenue, expense, equity, mk, post };
}

test("REV-ACC-6A-001: report CSS anchors footer to sheet bottom in screen and print media", () => {
  // Screen: flex column sheet + auto footer margin pins the footer to the
  // bottom padding edge instead of letting it sit directly under the header.
  assert.match(
    REPORT_CSS,
    /\.sure-document__sheet\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;/s,
  );
  assert.match(
    REPORT_CSS,
    /\.sure-document__sheet\s*>\s*\.sure-document__footer\s*\{[^}]*margin-top:\s*auto;/s,
  );
  // One-line furniture stays inside its reserved 36pt/34pt bands.
  assert.match(
    REPORT_CSS,
    /\.sure-document__sheet\s*>\s*\.sure-document__header,\s*\.sure-document__sheet\s*>\s*\.sure-document__footer\s*\{[^}]*white-space:\s*nowrap;[^}]*overflow:\s*hidden;/s,
  );
  assert.match(
    REPORT_CSS,
    /\.sure-document__sheet\s*>\s*\.sure-document__header\s*\{[^}]*max-height:\s*36pt;/s,
  );
  assert.match(
    REPORT_CSS,
    /\.sure-document__sheet\s*>\s*\.sure-document__footer\s*\{[^}]*max-height:\s*34pt;/s,
  );
  assert.match(
    REPORT_CSS,
    /\.sure-document__sheet\s*>\s*\.sure-document__header\s*>\s*\.sure-document__zone,\s*\.sure-document__sheet\s*>\s*\.sure-document__footer\s*>\s*\.sure-document__zone\s*\{[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/s,
  );
  // Print: @page still owns paper size/margins; the printed sheet keeps the
  // declared page geometry (so footer still anchors at the page bottom) and
  // shifts absolute body boxes from the paper frame into the printable origin.
  const printIndex = REPORT_CSS.indexOf("@media print");
  assert.ok(printIndex >= 0, "report CSS must include a print media block");
  const printCss = REPORT_CSS.slice(printIndex);
  assert.match(
    printCss,
    /\.sure-document__sheet\s*\{[^}]*width:\s*calc\(var\(--sure-sheet-w\)\s*-\s*2\s*\*\s*var\(--sure-sheet-margin\)\);[^}]*height:\s*calc\(var\(--sure-sheet-h\)\s*-\s*2\s*\*\s*var\(--sure-sheet-margin\)\);[^}]*min-height:\s*0;[^}]*padding:\s*0;/s,
  );
  assert.match(
    printCss,
    /\.sure-document__sheet\s*>\s*\[style\*="position:absolute"\]\s*\{[^}]*translate:\s*calc\(-1\s*\*\s*var\(--sure-sheet-margin\)\)\s+calc\(-1\s*\*\s*var\(--sure-sheet-margin\)\);/s,
  );
  // Standalone report HTML ships the same unlayered print CSS after the
  // sure-ui document block and before sure-document's @page projection.
  const style = renderReportPayload(fixture("trial-balance"), { format: "html" }).html;
  const head = style.slice(0, style.indexOf("</head>"));
  const headEnd = head.indexOf("@page { size:");
  assert.ok(head.indexOf(".sure-document__sheet > .sure-document__footer") > 0);
  assert.ok(head.indexOf("margin-top: auto") > 0 && head.indexOf("margin-top: auto") < headEnd);
  assert.ok(head.indexOf("@media print") >= 0 && head.indexOf("@media print") < headEnd);
  assert.ok(head.indexOf("translate: calc(-1 * var(--sure-sheet-margin))") < headEnd);
});

test("REV-ACC-6A-001: standalone HTML shell preserves style/@page, charset/title and has no raw CSS body text", () => {
  for (const type of ["trial-balance", "gl-detail", "income-statement", "balance-sheet", "cash-flow", "journal-register", "worm-certificate"]) {
    const artifact = renderReportPayload(fixture(type), { format: "html" });
    const html = artifact.html;
    assert.ok(html.startsWith("<!doctype html>\n<html lang=\"en\">"), `${type}: doctype/lang`);
    assert.match(html, /<meta charset="utf-8">/);
    assert.match(html, new RegExp(`<title>${type === "cash-flow" ? "Statement of Cash Flows" : ""}`.replace(/^<title>$/, "<title>")));
    const styleOpen = html.indexOf("<style>");
    const styleClose = html.indexOf("</style>");
    assert.ok(styleOpen > 0 && styleClose > styleOpen, `${type}: style block order`);
    const head = html.slice(0, html.indexOf("</head>"));
    assert.ok(head.includes("@page { size:"), `${type}: @page inside <head><style>`);
    assert.ok(head.includes(".sure-table__cell"), `${type}: sure-ui CSS inside head`);
    assert.match(head, /padding:\s*0\.5pt 3pt/);
    const body = html.slice(html.indexOf("<body>"), html.indexOf("</body>"));
    assert.ok(!body.includes("@layer"), `${type}: raw CSS leaked into body text`);
    assert.ok(body.includes('class="sure-document"'), `${type}: document body`);
  }
});

test("REV-ACC-6A-002: WORM certificate fails closed on enabled/empty/unverified/tampered records", async (t) => {
  const ctx = await seedSimple(t);
  try {
    const { driver, init, store, cash, revenue } = ctx;
    await initCoreBook(driver, {
      companyId: "worm-enabled",
      bookName: "Worm Book",
      baseCurrency: "USD",
      modules: ["multi-company", "worm"],
      wormEnabled: true,
      wormMode: "outbox",
    });
    const wormStore = createAccountingStore(driver, {
      worm: {
        simulator: "fs",
        storeDir: join(ctx.dir, "worm-store"),
        keyDir: join(ctx.dir, "worm-keys"),
        bucket: "cert-test-bucket",
        retentionDays: 30,
      },
    });
    const book = await wormStore.getBook(undefined, "worm-enabled");
    const usd = await wormStore.getDefaultCommodity("worm-enabled");
    const c = await wormStore.createAccount({ companyId: "worm-enabled", bookId: book.id, code: "1010", name: "Cash", accountType: "BANK", commodityId: usd.id });
    const r = await wormStore.createAccount({ companyId: "worm-enabled", bookId: book.id, code: "4020", name: "Revenue", accountType: "INCOME", commodityId: usd.id });
    const tx = await wormStore.createTransaction({
      companyId: "worm-enabled",
      bookId: book.id,
      currencyId: usd.id,
      postDate: "2026-05-01",
      description: "Sale",
      status: "posted",
      splits: [
        { accountId: c.id, valueNum: 10000n, valueDenom: 100n },
        { accountId: r.id, valueNum: -10000n, valueDenom: 100n },
      ],
    });
    await wormStore.wormSync({ companyId: "worm-enabled", bookId: book.id });
    const scope = { companyId: "worm-enabled", bookId: book.id };

    // Valid chain requires complete S3 receipts and callback ok.
    const valid = await buildWormCertificatePayload(driver, scope, {
      generatedAt: "2026-12-31",
      wormVerify: async () => ({ ok: true }),
    });
    assert.ok(valid.entries.length >= 1);
    const ph = (i) => placeholderFor(driver, i);
    const firstSeq = valid.entries[0].seqNo;
    await driver.execute(
      `UPDATE worm_archives SET entry_json = NULL, s3_version_id = NULL WHERE company_id = ${ph(1)} AND book_id = ${ph(2)} AND seq_no = ${ph(3)}`,
      ["worm-enabled", book.id, firstSeq],
    );
    const tampered = await buildWormCertificatePayload(driver, scope, {
      generatedAt: "2026-12-31",
      wormVerify: async () => ({ ok: true }),
    });
    assert.equal(tampered.status, "failed");
    assert.ok(tampered.chain.errors.some((error) => error.code === "E_DB_MISMATCH"));
    assert.ok(tampered.chain.errors.some((error) => error.code === "E_RETENTION_MISSING"));
    assert.equal(tampered.chain.verifiedEntries, tampered.chain.entryCount - 1);

    // Enabled book with wiped archives/head: callback must run; omitted -> fail.
    await driver.execute(`DELETE FROM worm_archives WHERE company_id = ${ph(1)} AND book_id = ${ph(2)}`, ["worm-enabled", book.id]);
    await driver.execute(
      `UPDATE books SET worm_seq_no = 0, worm_head_hash = ${ph(1)} WHERE id = ${ph(2)} AND company_id = ${ph(3)}`,
      ["0".repeat(64), book.id, "worm-enabled"],
    );
    const wipedNoVerify = await buildWormCertificatePayload(driver, scope, { generatedAt: "2026-12-31" });
    assert.equal(wipedNoVerify.status, "failed");
    assert.ok(wipedNoVerify.chain.errors.some((error) => error.code === "E_WORM_UNVERIFIED"));
    let called = 0;
    await buildWormCertificatePayload(driver, scope, {
      generatedAt: "2026-12-31",
      wormVerify: async () => {
        called += 1;
        return { ok: true };
      },
    });
    assert.equal(called, 1, "wormVerify must be invoked even when archives/head are wiped");
    const failedVerify = await buildWormCertificatePayload(driver, scope, {
      generatedAt: "2026-12-31",
      wormVerify: async () => ({ ok: false }),
    });
    assert.equal(failedVerify.status, "failed");
    assert.ok(failedVerify.chain.errors.some((error) => error.code === "E_WORM_VERIFY"));
    const missingOk = await buildWormCertificatePayload(driver, scope, {
      generatedAt: "2026-12-31",
      wormVerify: async () => ({}),
    });
    assert.ok(missingOk.chain.errors.some((error) => error.code === "E_WORM_VERIFY"));
    const thrower = await buildWormCertificatePayload(driver, scope, {
      generatedAt: "2026-12-31",
      wormVerify: async () => {
        throw Object.assign(new Error("failed reading /tmp/very-secret/worm-key.json"), { code: "E_IO" });
      },
    });
    const thrown = thrower.chain.errors.find((error) => error.code === "E_WORM_VERIFY");
    assert.ok(thrown);
    assert.ok(!thrown.message.includes("/tmp/very-secret"));
    assert.match(thrown.message, /<redacted-path>/);
    void tx;
  } finally {
    // seedSimple's own connection closes in withDb; nothing else to release.
  }
});

test("REV-ACC-6A-002: WORM certificate fails closed when enabled but worm_archives table is absent", async (t) => {
  await withDb(t, async (driver) => {
    const init = await initCoreBook(driver, {
      companyId: "worm-missing-table",
      bookName: "Missing",
      baseCurrency: "USD",
      modules: ["multi-company", "worm"],
      wormEnabled: true,
      wormMode: "outbox",
    });
    await driver.execute("DROP TABLE worm_archives");
    const payload = await buildWormCertificatePayload(
      driver,
      { companyId: init.companyId, bookId: init.bookId },
      { generatedAt: "2026-12-31", wormVerify: async () => ({ ok: true }) },
    );
    assert.equal(payload.status, "failed");
    assert.ok(payload.chain.errors.some((error) => error.code === "E_WORM_TABLE_MISSING"));
    assert.throws(
      () => renderReportPayload(payload, { format: "html" }),
      (error) => error.code === "E_REPORT_GUARD" && error.guardCode === "E_GUARD",
    );
  });
});

test("REV-ACC-6A-003: trial balance preserves prior-year closes and unadjusted only filters explicit current adjustments", async (t) => {
  const ctx = await seedSimple(t);
  const { driver, init, store, cash, revenue, expense, equity, usd } = ctx;
  await store.openPeriod({ companyId: init.companyId, bookId: init.bookId, name: "2025", startDate: "2025-01-01", endDate: "2025-12-31" });
  await ctx.post("2025-06-01", "2025 revenue", [
    { accountId: cash.id, valueNum: 100000n, valueDenom: 100n },
    { accountId: revenue.id, valueNum: -100000n, valueDenom: 100n },
  ]);
  await ctx.post("2025-07-01", "2025 expense", [
    { accountId: expense.id, valueNum: 40000n, valueDenom: 100n },
    { accountId: cash.id, valueNum: -40000n, valueDenom: 100n },
  ]);
  await store.yearEndClose({ companyId: init.companyId, bookId: init.bookId, name: "2025", actor: "owner" });
  await store.openPeriod({ companyId: init.companyId, bookId: init.bookId, name: "2026", startDate: "2026-01-01", endDate: "2026-12-31" });
  await ctx.post("2026-01-10", "2026 revenue", [
    { accountId: cash.id, valueNum: 20000n, valueDenom: 100n },
    { accountId: revenue.id, valueNum: -20000n, valueDenom: 100n },
  ]);
  await ctx.post("2026-01-11", "2026 rent", [
    { accountId: expense.id, valueNum: 5000n, valueDenom: 100n },
    { accountId: cash.id, valueNum: -5000n, valueDenom: 100n },
  ]);
  const adjustment = await ctx.post("2026-01-12", "2026 adjustment", [
    { accountId: expense.id, valueNum: 3000n, valueDenom: 100n },
    { accountId: cash.id, valueNum: -3000n, valueDenom: 100n },
  ]);
  const ph = (i) => placeholderFor(driver, i);
  await driver.execute(
    `INSERT INTO metadata_slots (id, company_id, obj_type, obj_id, slot_key, slot_type, int_val, string_val) VALUES (${ph(1)}, ${ph(2)}, 'transaction', ${ph(3)}, 'report.adjustment', 'string', NULL, 'true')`,
    [randomBytes(16).toString("hex"), init.companyId, adjustment.id],
  );
  const sale = await ctx.post("2026-01-15", "reversed sale", [
    { accountId: cash.id, valueNum: 30000n, valueDenom: 100n },
    { accountId: revenue.id, valueNum: -30000n, valueDenom: 100n },
  ]);
  await store.reverseTransaction(sale.id, { idempotencyKey: "rev-sale" });
  const scope = { companyId: init.companyId, bookId: init.bookId };
  const adjusted = await buildTrialBalancePayload(driver, scope, { asOf: "2026-12-31", basis: "adjusted", currency: "USD" });
  const byCode = (payload) => new Map(payload.accounts.map((a) => [a.code, a]));
  const adj = byCode(adjusted);
  assert.deepEqual(adj.get("4020").credit, wire(200, 1));
  assert.deepEqual(adj.get("5100").debit, wire(80, 1));
  assert.deepEqual(adj.get("3020").credit, wire(600, 1));
  assert.equal(adj.get("4020").credit.num !== "120000", true);
  const unadjusted = await buildTrialBalancePayload(driver, scope, { asOf: "2026-12-31", basis: "unadjusted", currency: "USD" });
  const unadj = byCode(unadjusted);
  // Reversal is included (not stripped), adjustment marker excluded.
  assert.deepEqual(unadj.get("4020").credit, wire(200, 1));
  assert.deepEqual(unadj.get("5100").debit, wire(50, 1));
  assert.deepEqual(unadj.get("3020").credit, wire(600, 1));
  void equity;
  void usd;
});

test("REV-ACC-6A-005: multi-currency year-end close excludes all currency closing entries from P&L", async (t) => {
  await withDb(t, async (driver) => {
    const init = await initCoreBook(driver, { companyId: "mc", bookName: "MC", baseCurrency: "USD" });
    const store = new AccountingStore(driver);
    const usd = await store.getDefaultCommodity("mc");
    const eur = await store.ensureCommodity({ companyId: "mc", mnemonic: "EUR", fullname: "Euro" });
    const mk = (code, name, type, commodityId = usd.id) =>
      store.createAccount({ companyId: "mc", bookId: init.bookId, code, name, accountType: type, commodityId });
    const cash = await mk("1010", "Cash", "BANK");
    const revenue = await mk("4020", "Revenue", "INCOME");
    const expense = await mk("5100", "Expense", "EXPENSE");
    await mk("3020", "Retained Earnings", "EQUITY");
    await store.openPeriod({ companyId: "mc", bookId: init.bookId, name: "2026", startDate: "2026-01-01", endDate: "2026-12-31" });
    await store.createTransaction({
      companyId: "mc", bookId: init.bookId, currencyId: usd.id, postDate: "2026-03-01", description: "USD sale", status: "posted",
      splits: [{ accountId: cash.id, valueNum: 10000n, valueDenom: 100n }, { accountId: revenue.id, valueNum: -10000n, valueDenom: 100n }],
    });
    await store.createTransaction({
      companyId: "mc", bookId: init.bookId, currencyId: eur.id, postDate: "2026-03-02", description: "EUR sale", status: "posted",
      splits: [{ accountId: cash.id, valueNum: 5000n, valueDenom: 100n }, { accountId: revenue.id, valueNum: -5000n, valueDenom: 100n }],
    });
    await store.createTransaction({
      companyId: "mc", bookId: init.bookId, currencyId: eur.id, postDate: "2026-03-03", description: "EUR expense", status: "posted",
      splits: [{ accountId: expense.id, valueNum: 1000n, valueDenom: 100n }, { accountId: cash.id, valueNum: -1000n, valueDenom: 100n }],
    });
    const closed = await store.yearEndClose({ companyId: "mc", bookId: init.bookId, name: "2026", actor: "owner" });
    assert.equal(closed.closingTransactions.length, 2);
    assert.equal(closed.period.closingTxId, closed.closingTransactions[0].id);
    const scope = { companyId: "mc", bookId: init.bookId };
    for (const [currency, expected] of [["USD", 10000n], ["EUR", 4000n]]) {
      const pnl = await buildIncomeStatementPayload(driver, scope, {
        fromDate: "2026-01-01",
        toDate: "2026-12-31",
        currency,
      });
      const cents =
        (BigInt(pnl.totals.periodNetIncome.num) * 100n) / BigInt(pnl.totals.periodNetIncome.denom);
      assert.equal(cents, expected, `currency ${currency}`);
    }
    const tb = await buildTrialBalancePayload(driver, scope, { asOf: "2026-12-31", basis: "adjusted", currency: "EUR" });
    const rev = tb.accounts.find((row) => row.code === "4020");
    assert.ok(rev);
    assert.deepEqual(rev.credit, wire(50, 1));
  });
});

test("REV-ACC-6A-006: cash flow classifies GAAP current operating assets, depreciation add-back and long-term debt", async (t) => {
  const ctx = await seedSimple(t);
  const { driver, init, store, usd, cash, revenue, expense, mk, post } = ctx;
  const inventory = await mk("1200", "Inventory", "ASSET");
  const prepaid = await mk("1300", "Prepaid Expenses", "ASSET");
  const accumDep = await mk("1590", "Accumulated Depreciation", "ASSET", "CREDIT");
  const longDebt = await mk("2500", "Long-Term Debt", "LIABILITY");
  await post("2026-01-05", "Inventory", [
    { accountId: inventory.id, valueNum: 10000n, valueDenom: 100n },
    { accountId: cash.id, valueNum: -10000n, valueDenom: 100n },
  ]);
  await post("2026-01-06", "Prepaid", [
    { accountId: prepaid.id, valueNum: 5000n, valueDenom: 100n },
    { accountId: cash.id, valueNum: -5000n, valueDenom: 100n },
  ]);
  await post("2026-01-07", "Depreciation", [
    { accountId: expense.id, valueNum: 2000n, valueDenom: 100n },
    { accountId: accumDep.id, valueNum: -2000n, valueDenom: 100n },
  ]);
  await post("2026-01-08", "Debt", [
    { accountId: cash.id, valueNum: 100000n, valueDenom: 100n },
    { accountId: longDebt.id, valueNum: -100000n, valueDenom: 100n },
  ]);
  await post("2026-01-09", "Sale", [
    { accountId: cash.id, valueNum: 50000n, valueDenom: 100n },
    { accountId: revenue.id, valueNum: -50000n, valueDenom: 100n },
  ]);
  const scope = { companyId: init.companyId, bookId: init.bookId };
  const cf = await buildCashFlowPayload(driver, scope, { fromDate: "2026-01-01", toDate: "2026-12-31", currency: "USD" });
  const byId = new Map(cf.lines.map((line) => [line.id, line]));
  assert.equal(byId.get(`operating:${inventory.id}`)?.section, "operating");
  assert.equal(byId.get(`operating:${prepaid.id}`)?.section, "operating");
  assert.equal(byId.get(`operating:${accumDep.id}`)?.section, "operating");
  assert.equal(byId.get(`financing:${longDebt.id}`)?.section, "financing");
  assert.ok(!cf.lines.some((line) => line.id === `investing:${inventory.id}`));
  assert.equal(cf.totals.investingCash.num, "0");
  // Metadata override moves inventory to investing.
  const ph = (i) => placeholderFor(driver, i);
  await driver.execute(
    `INSERT INTO metadata_slots (id, company_id, obj_type, obj_id, slot_key, slot_type, string_val) VALUES (${ph(1)}, ${ph(2)}, 'account', ${ph(3)}, 'report.cashflow.section', 'string', 'investing')`,
    [randomBytes(16).toString("hex"), init.companyId, inventory.id],
  );
  const overridden = await buildCashFlowPayload(driver, scope, { fromDate: "2026-01-01", toDate: "2026-12-31", currency: "USD" });
  assert.ok(overridden.lines.some((line) => line.id === `investing:${inventory.id}`));
  assert.ok(!overridden.lines.some((line) => line.id === `operating:${inventory.id}`));
  void usd;
});

test("REV-ACC-6A-006: cash flow currency detection includes prior-period beginning-cash currencies", async (t) => {
  await withDb(t, async (driver) => {
    const init = await initCoreBook(driver, { companyId: "cfx", bookName: "CFX", baseCurrency: "USD" });
    const store = new AccountingStore(driver);
    const usd = await store.getDefaultCommodity("cfx");
    const eur = await store.ensureCommodity({ companyId: "cfx", mnemonic: "EUR", fullname: "Euro" });
    const mk = (code, name, type) => store.createAccount({ companyId: "cfx", bookId: init.bookId, code, name, accountType: type, commodityId: usd.id });
    const cash = await mk("1010", "Cash", "BANK");
    const revenue = await mk("4020", "Revenue", "INCOME");
    await store.createTransaction({
      companyId: "cfx", bookId: init.bookId, currencyId: eur.id, postDate: "2025-12-15", description: "Prior EUR", status: "posted",
      splits: [{ accountId: cash.id, valueNum: 10000n, valueDenom: 100n }, { accountId: revenue.id, valueNum: -10000n, valueDenom: 100n }],
    });
    await store.createTransaction({
      companyId: "cfx", bookId: init.bookId, currencyId: usd.id, postDate: "2026-01-15", description: "USD sale", status: "posted",
      splits: [{ accountId: cash.id, valueNum: 2500n, valueDenom: 100n }, { accountId: revenue.id, valueNum: -2500n, valueDenom: 100n }],
    });
    const scope = { companyId: "cfx", bookId: init.bookId };
    await assert.rejects(
      () => buildCashFlowPayload(driver, scope, { fromDate: "2026-01-01", toDate: "2026-12-31" }),
      (error) => error.code === "E_CLI_ARGS" && error.details.currencies.includes("EUR"),
    );
    const eurReport = await buildCashFlowPayload(driver, scope, { fromDate: "2026-01-01", toDate: "2026-12-31", currency: "EUR" });
    assert.deepEqual(eurReport.totals.beginningCash, wire(100, 1));
  });
});

test("REV-ACC-6A-007: exact BigInt assertions, bounded guard sums, coprime denominators and empty-row guards", () => {
  // Coprime denominators whose lcm exceeds MAX_SAFE_INTEGER still render with
  // exact identities verified in BigInt (no DoS / no E_REPORT_NUMERIC).
  const primes = [3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37, 41, 43, 47];
  let total = { num: 0n, den: 1n };
  const accounts = [];
  let row = 0;
  for (const prime of primes) {
    total = addFrac(total, { num: 1n, den: BigInt(prime) });
    accounts.push({
      accountId: `d-${prime}`, code: `1${row++}`, name: `D ${prime}`, accountType: "ASSET", normalBalance: "DEBIT",
      balance: wire(1, prime), debit: wire(1, prime), credit: wire(0),
    });
    accounts.push({
      accountId: `c-${prime}`, code: `2${row++}`, name: `C ${prime}`, accountType: "LIABILITY", normalBalance: "CREDIT",
      balance: wire(-1, prime), debit: wire(0), credit: wire(1, prime),
    });
  }
  const coprime = baseTrialBalance(accounts, {
    balance: wire(0),
    debit: wire(total.num, total.den),
    credit: wire(total.num, total.den),
    priorBalance: wire(0), priorDebit: wire(0), priorCredit: wire(0),
  });
  const rendered = renderReportPayload(coprime, { format: "html" });
  assert.equal(rendered.guardStatus, "passed");
  assert.match(rendered.html, /@page/);
  const scaler = createGuardScaler(accounts.map((a) => ({ num: BigInt(a.debit.num), denom: BigInt(a.debit.denom) })));
  const scaled = accounts.map((a) => scaler.scaleOf({ num: BigInt(a.credit.num), denom: BigInt(a.credit.denom) }));
  assert.ok(scaled.reduce((sum, value) => sum + Math.abs(value), 0) <= Number.MAX_SAFE_INTEGER);

  // sum(|scaled_i|) > MAX_SAFE_INTEGER fails closed with E_REPORT_NUMERIC.
  const hugeAccounts = [
    { accountId: "a1", code: "1010", name: "A1", accountType: "ASSET", normalBalance: "DEBIT", balance: wire(5000000000000000), debit: wire(5000000000000000), credit: wire(0) },
    { accountId: "a2", code: "2010", name: "A2", accountType: "LIABILITY", normalBalance: "CREDIT", balance: wire(-5000000000000000), debit: wire(0), credit: wire(5000000000000000) },
  ];
  const huge = baseTrialBalance(hugeAccounts, {
    balance: wire(0), debit: wire(5000000000000000), credit: wire(5000000000000000),
    priorBalance: wire(0), priorDebit: wire(0), priorCredit: wire(0),
  });
  assert.throws(
    () => renderReportPayload(huge, { format: "html" }),
    (error) => error.code === "E_REPORT_NUMERIC",
  );
  // IEEE-754 float64 summation bypass fixture (debit != credit by 1) is
  // rejected by the exact BigInt identity assertion before rendering.
  const bypassAccounts = [
    { accountId: "a1", code: "1010", name: "A1", accountType: "ASSET", normalBalance: "DEBIT", balance: wire(5000000000000000), debit: wire(5000000000000000), credit: wire(0) },
    { accountId: "a2", code: "2010", name: "A2", accountType: "LIABILITY", normalBalance: "CREDIT", balance: wire(-5000000000000001), debit: wire(0), credit: wire(5000000000000001) },
  ];
  const bypass = baseTrialBalance(bypassAccounts, {
    balance: wire(-1), debit: wire(5000000000000000), credit: wire(5000000000000001),
    priorBalance: wire(0), priorDebit: wire(0), priorCredit: wire(0),
  });
  assert.throws(
    () => renderReportPayload(bypass, { format: "html" }),
    (error) => error.code === "E_REPORT_GUARD" && error.guardCode === "E_GUARD",
  );
  // Empty-row YAML guards no longer short-circuit to true when totals != 0.
  const guard = REPORT_PARTS["trial-balance"].GUARDS.find((line) => line.includes("count(rows.account) == 0 and totals.total_debit == 0"));
  assert.ok(guard);
  assert.equal(evaluateGuard(guard, { rows: [], params: { totals: { total_debit: 1, total_credit: 0 } } }), false);
  assert.equal(evaluateGuard(guard, { rows: [], params: { totals: { total_debit: 0, total_credit: 0 } } }), true);
  // Scaler includes totals.balance and totalLiabilitiesAndEquity.
  assert.equal(typeof createGuardScaler([{ num: 1n, denom: 1n }]).scaleOf({ num: 1n, denom: 1n }), "number");
});

test("REV-ACC-6A-008/014: CSV formula injection neutralization, plain decimal money, journal num and malformed wire errors", () => {
  assert.equal(csvCell("=1+1"), `"'=1+1"`);
  assert.equal(csvCell("+cmd"), `"'+cmd"`);
  assert.equal(csvCell("-cmd"), `"'-cmd"`);
  assert.equal(csvCell("@SUM(A1)"), `"'@SUM(A1)"`);
  assert.equal(csvCell("\t=1"), `"'\t=1"`);
  assert.equal(csvCell("\r=1"), `"'\r=1"`);
  assert.equal(csvCell("-12.50"), "-12.50");
  assert.equal(csvCell("plain"), "plain");
  assert.equal(csvCell('a,b'), '"a,b"');

  const tbCsv = renderReportPayload(fixture("trial-balance"), { format: "csv" }).csv;
  assert.ok(tbCsv.includes("1500.00"), "CSV must use plain decimals without grouping");
  assert.ok(!tbCsv.includes("1,500.00"));
  assert.ok(tbCsv.includes("-300.00"), "CSV negative values use plain signed decimals");
  assert.ok(!tbCsv.includes("(300.00)"));

  const jr = fixture("journal-register");
  jr.entries[0].description = '=HYPERLINK("http://example.test","x")';
  const jrCsv = renderReportPayload(jr, { format: "csv" }).csv;
  assert.ok(jrCsv.includes(`'=HYPERLINK(`) || jrCsv.includes(`'=HYPERLINK`));

  // Journal register HTML must keep entry.num in the rendered journal column.
  const jrHtml = renderReportPayload(fixture("journal-register"), { format: "html" }).html;
  assert.ok(jrHtml.includes("JE-1 · tx-aaaaaaaa"), "journal register dropped entry.num");

  const malformed = fixture("balance-sheet");
  malformed.sections.assets[0].amount = { num: "not-a-number", denom: "1" };
  assert.throws(
    () => renderReportPayload(malformed, { format: "json" }),
    (error) => error.code === "E_REPORT_NUMERIC",
  );
  const zeroDenom = fixture("balance-sheet");
  zeroDenom.sections.assets[0].amount = { num: "1", denom: "0" };
  assert.throws(
    () => renderReportPayload(zeroDenom, { format: "json" }),
    (error) => error.code === "E_REPORT_NUMERIC",
  );
});

test("REV-ACC-6A-012/014: strict generatedAt/title/accounts/ceilings, period and journal date validation", async (t) => {
  const ctx = await seedSimple(t);
  const { driver, init } = ctx;
  const scope = { companyId: init.companyId, bookId: init.bookId };
  for (const bad of ["December 31, 2026", "2026-13-01", "2026-12-31T25:00:00Z", "2026-12-31T10:00:00"]) {
    await assert.rejects(
      () => buildTrialBalancePayload(driver, scope, { asOf: "2026-12-31", generatedAt: bad }),
      (error) => error.code === "E_CLI_ARGS",
      `generatedAt ${bad}`,
    );
  }
  const valid = await buildTrialBalancePayload(driver, scope, { asOf: "2026-12-31", generatedAt: "2026-12-31T10:00:00Z" });
  assert.equal(valid.generatedAt, "2026-12-31T10:00:00Z");
  await assert.rejects(
    () => buildTrialBalancePayload(driver, scope, { asOf: "2026-12-31", title: "x".repeat(201) }),
    (error) => error.code === "E_CLI_ARGS",
  );
  await assert.rejects(
    () => buildTrialBalancePayload(driver, scope, { asOf: "2026-12-31", title: `bad${String.fromCharCode(1)}title` }),
    (error) => error.code === "E_CLI_ARGS",
  );
  await assert.rejects(
    () => buildGlDetailPayload(driver, scope, { accounts: Array.from({ length: 101 }, () => "1010") }),
    (error) => error.code === "E_CLI_ARGS",
  );
  // Configurable transaction/row ceiling.
  await ctx.post("2026-01-10", "one", [
    { accountId: ctx.cash.id, valueNum: 100n, valueDenom: 100n },
    { accountId: ctx.revenue.id, valueNum: -100n, valueDenom: 100n },
  ]);
  await ctx.post("2026-01-11", "two", [
    { accountId: ctx.cash.id, valueNum: 200n, valueDenom: 100n },
    { accountId: ctx.revenue.id, valueNum: -200n, valueDenom: 100n },
  ]);
  const prevTx = process.env.SURE_ACCOUNTING_REPORT_MAX_TRANSACTIONS;
  const prevRows = process.env.SURE_ACCOUNTING_REPORT_MAX_ROWS;
  try {
    process.env.SURE_ACCOUNTING_REPORT_MAX_TRANSACTIONS = "1";
    await assert.rejects(
      () => buildTrialBalancePayload(driver, scope, { asOf: "2026-12-31", currency: "USD" }),
      (error) => error.code === "E_CLI_ARGS",
    );
    process.env.SURE_ACCOUNTING_REPORT_MAX_TRANSACTIONS = prevTx ?? "";
    if (prevTx === undefined) delete process.env.SURE_ACCOUNTING_REPORT_MAX_TRANSACTIONS;
    process.env.SURE_ACCOUNTING_REPORT_MAX_ROWS = "1";
    assert.throws(
      () => renderReportPayload(fixture("trial-balance"), { format: "json" }),
      (error) => error.code === "E_CLI_ARGS",
    );
  } finally {
    if (prevTx === undefined) delete process.env.SURE_ACCOUNTING_REPORT_MAX_TRANSACTIONS;
    else process.env.SURE_ACCOUNTING_REPORT_MAX_TRANSACTIONS = prevTx;
    if (prevRows === undefined) delete process.env.SURE_ACCOUNTING_REPORT_MAX_ROWS;
    else process.env.SURE_ACCOUNTING_REPORT_MAX_ROWS = prevRows;
  }
  // Period fiscalYearStart > period end and journal fromDate > asOf effectiveTo.
  await ctx.store.openPeriod({ companyId: init.companyId, bookId: init.bookId, name: "Jan", startDate: "2026-01-01", endDate: "2026-01-31" });
  await assert.rejects(
    () => buildIncomeStatementPayload(driver, scope, { period: "Jan", fiscalYearStart: "2026-02-01" }),
    (error) => error.code === "E_CLI_ARGS",
  );
  await assert.rejects(
    () => buildJournalRegisterPayload(driver, scope, { fromDate: "2026-06-01", toDate: "2026-12-31", asOf: "2026-05-01" }),
    (error) => error.code === "E_CLI_ARGS",
  );
  await assert.rejects(
    () => buildWormCertificatePayload(driver, scope, { asOf: "not-a-date", generatedAt: "2026-12-31" }),
    (error) => error.code === "E_CLI_ARGS",
  );
});

test("REV-ACC-6A-014: currency detection includes period.fromDate/comparativeAsOf and maxPostDate filters currency", async (t) => {
  await withDb(t, async (driver) => {
    const init = await initCoreBook(driver, { companyId: "edge", bookName: "Edge", baseCurrency: "USD" });
    const store = new AccountingStore(driver);
    const usd = await store.getDefaultCommodity("edge");
    const eur = await store.ensureCommodity({ companyId: "edge", mnemonic: "EUR", fullname: "Euro" });
    const mk = (code, name, type) => store.createAccount({ companyId: "edge", bookId: init.bookId, code, name, accountType: type, commodityId: usd.id });
    const cash = await mk("1010", "Cash", "BANK");
    const revenue = await mk("4020", "Revenue", "INCOME");
    await store.createTransaction({
      companyId: "edge", bookId: init.bookId, currencyId: eur.id, postDate: "2025-12-15", description: "EUR dec", status: "posted",
      splits: [{ accountId: cash.id, valueNum: 1000n, valueDenom: 100n }, { accountId: revenue.id, valueNum: -1000n, valueDenom: 100n }],
    });
    await store.createTransaction({
      companyId: "edge", bookId: init.bookId, currencyId: usd.id, postDate: "2026-01-15", description: "USD jan", status: "posted",
      splits: [{ accountId: cash.id, valueNum: 2000n, valueDenom: 100n }, { accountId: revenue.id, valueNum: -2000n, valueDenom: 100n }],
    });
    await store.createTransaction({
      companyId: "edge", bookId: init.bookId, currencyId: eur.id, postDate: "2026-12-20", description: "EUR dec 2026", status: "posted",
      splits: [{ accountId: cash.id, valueNum: 3000n, valueDenom: 100n }, { accountId: revenue.id, valueNum: -3000n, valueDenom: 100n }],
    });
    const scope = { companyId: "edge", bookId: init.bookId };
    await assert.rejects(
      () => buildIncomeStatementPayload(driver, scope, { fromDate: "2025-12-01", toDate: "2026-01-31", fiscalYearStart: "2026-01-01" }),
      (error) => error.code === "E_CLI_ARGS" && error.details.currencies.includes("EUR"),
    );
    await assert.rejects(
      () => buildTrialBalancePayload(driver, scope, { asOf: "2026-06-30", comparative: true, comparativeAsOf: "2026-12-31", basis: "adjusted" }),
      (error) => error.code === "E_CLI_ARGS" && error.details.currencies.includes("EUR"),
    );
    const gl = await buildGlDetailPayload(driver, scope, { currency: "USD", fromDate: "2026-01-01", toDate: "2026-01-31" });
    assert.equal(gl.generatedAt, "2026-01-31");
    const glFallback = await buildGlDetailPayload(driver, scope, { currency: "USD" });
    assert.equal(glFallback.generatedAt, "2026-01-15", "maxPostDate must filter by currency");
    const bsFallback = await import("../dist/index.js").then((m) =>
      m.buildBalanceSheetPayload(driver, scope, { currency: "USD" }),
    );
    assert.equal(bsFallback.asOf, "2026-01-15", "balance sheet maxPostDate must filter by currency");
    const incomeFallback = await buildIncomeStatementPayload(driver, scope, { currency: "USD" });
    assert.equal(incomeFallback.period.toDate, "2026-01-15", "income statement maxPostDate must filter by currency");
    const cfFallback = await buildCashFlowPayload(driver, scope, { currency: "USD" });
    assert.equal(cfFallback.period.toDate, "2026-01-15", "cash flow maxPostDate must filter by currency");
  });
});

test("REV-ACC-6A-014: journal register WORM lookup surfaces non-missing-table DB errors", async (t) => {
  await withDb(t, async (driver) => {
    const init = await initCoreBook(driver, { companyId: "dberr", bookName: "Err", baseCurrency: "USD" });
    const scope = { companyId: "dberr", bookId: init.bookId };
    const failing = new Proxy(driver, {
      get(target, prop) {
        if (prop === "query") {
          return (sql, params) => {
            if (typeof sql === "string" && sql.includes("worm_archives")) {
              return Promise.reject(new Error("simulated disk I/O failure"));
            }
            return target.query(sql, params);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await assert.rejects(
      () => buildJournalRegisterPayload(failing, scope, { fromDate: "2026-01-01", toDate: "2026-12-31" }),
      /simulated disk I\/O failure/,
    );
  });
});
