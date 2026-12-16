// SPDX-License-Identifier: MIT
// Phase 6A report tests: golden snapshots for every report, closed-grammar
// E_GUARD fail-closed checks, real GL query parity across SQLite/Turso/PG,
// tenant/book scoping, multi-currency filtering and WORM certificate evidence.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { DocumentError, evaluateGuard } from "@shing.wong/sure-document";
import {
  REPORT_PARTS,
  REPORT_TYPES,
  generateReport,
  renderReportPayload,
} from "../dist/index.js";
import {
  AccountingError,
  AccountingStore,
  applyCoaTemplate,
  createAccountingStore,
  initCoreBook,
  openDriver,
  placeholderFor,
} from "@shing.wong/sure-accounting-host-node";
import { ENGINES, REQUIRE_ALL, withEngine } from "../../host-node/test/engine-helpers.mjs";

const HERE = resolve(fileURLToPath(new URL(".", import.meta.url)));
const FIXTURES = join(HERE, "fixtures");
const GOLDENS = join(HERE, "goldens");

function fixturePayload(type) {
  return JSON.parse(readFileSync(join(FIXTURES, `${type}.json`), "utf8")).payload;
}

function golden(type) {
  return JSON.parse(readFileSync(join(GOLDENS, `${type}.golden.json`), "utf8"));
}

function sha(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function parseJson(text) {
  return JSON.parse(text);
}

test("golden snapshots: every report renders deterministic HTML/JSON/CSV with guards", () => {
  assert.deepEqual([...REPORT_TYPES].sort(), [
    "ap-aging",
    "ar-aging",
    "balance-sheet",
    "budget-variance",
    "cash-flow",
    "gl-detail",
    "income-statement",
    "journal-register",
    "trial-balance",
    "vendor-tax",
    "worm-certificate",
  ]);
  for (const type of REPORT_TYPES) {
    const payload = fixturePayload(type);
    const expected = golden(type);
    const first = renderReportPayload(payload, { format: "html" });
    const second = renderReportPayload(payload, { format: "html" });
    const firstJson = renderReportPayload(payload, { format: "json" });
    const secondJson = renderReportPayload(payload, { format: "json" });
    const firstCsv = renderReportPayload(payload, { format: "csv" });
    const secondCsv = renderReportPayload(payload, { format: "csv" });
    assert.equal(first.html, second.html, `${type}: HTML not deterministic`);
    assert.equal(firstJson.json, secondJson.json, `${type}: JSON not deterministic`);
    assert.equal(firstCsv.csv, secondCsv.csv, `${type}: CSV not deterministic`);
    assert.equal(first.json, "", `${type}: HTML render must not materialize JSON`);
    assert.equal(first.csv, "", `${type}: HTML render must not materialize CSV`);
    assert.equal(firstJson.html, "", `${type}: JSON render must not materialize HTML`);
    assert.equal(firstCsv.html, "", `${type}: CSV render must not materialize HTML`);
    assert.equal(first.html, expected.html, `${type}: HTML golden drift`);
    assert.equal(firstJson.json, expected.json, `${type}: JSON golden drift`);
    assert.equal(firstCsv.csv, expected.csv, `${type}: CSV golden drift`);
    assert.equal(sha(first.html), expected.htmlSha256);
    assert.equal(sha(firstJson.json), expected.jsonSha256);
    assert.equal(sha(firstCsv.csv), expected.csvSha256);
    assert.equal(first.sheetCount, expected.sheetCount);
    assert.deepEqual(first.guards, expected.guards);
    assert.equal(first.guardStatus, "passed");
    assert.ok(first.html.startsWith("<!doctype html>"), `${type}: missing doctype`);
    assert.match(first.html, /<meta charset="utf-8">/);
    assert.match(first.html, /<style>/);
    assert.match(first.html, /@page \{ size: [0-9.]+pt [0-9.]+pt; margin: /);
    assert.match(first.html, /sure-document__sheet/);
    assert.ok(first.rows.length > 0, `${type}: expected rows`);
    assert.ok(first.columns.length > 0, `${type}: expected columns`);
    if (type !== "worm-certificate") {
      const parsed = parseJson(firstJson.json);
      assert.equal(parsed.schema, "sure-accounting-report/1");
      assert.equal(parsed.reportType, type);
      assert.equal(parsed.guardStatus, "passed");
      assert.equal(parsed.rows.length, first.rows.length);
      assert.equal(parsed.payload, undefined);
      assert.ok(firstCsv.csv.endsWith("\n"));
    }
  }
});

test("closed-grammar guards: catalog guards validate and pass real document-part fixtures", () => {
  for (const type of REPORT_TYPES) {
    const part = REPORT_PARTS[type];
    assert.ok(part, `${type}: missing generated sure-factor part`);
    assert.ok(Array.isArray(part.GUARDS) && part.GUARDS.length > 0, `${type}: no guards`);
    assert.ok(Array.isArray(part.PROJECTION) && part.PROJECTION.length > 0, `${type}: no projection`);
    assert.ok(Array.isArray(part.STYLE_BLOCKS) && part.STYLE_BLOCKS.includes("table"));
    const fixture = part.REPORT.fixture.command ?? part.REPORT.fixture;
    assert.equal(fixture.input.synthetic, true);
    const rows = fixture.input.rows ?? [];
    const params = { ...(fixture.input.totals ?? {}) };
    const guardCtx = { rows, params: { ...params, totals: params } };
    for (const guard of part.GUARDS) {
      assert.equal(evaluateGuard(guard, guardCtx), true, `${type}: fixture guard failed: ${guard}`);
    }
  }
  assert.equal(
    evaluateGuard("sum(rows.amount) == totals.total", { rows: [{ amount: 1 }], params: { totals: { total: 2 } } }),
    false,
  );
  assert.equal(evaluateGuard("totals.a == totals.b", { params: { totals: { a: 1, b: 1 } } }), true);
  assert.equal(evaluateGuard("totals.a == totals.b", { params: { totals: { a: 1, b: 2 } } }), false);
  assert.throws(
    () => evaluateGuard("bare == 1", {}),
    (error) => error instanceof DocumentError && error.code === "E_SCOPE_INVALID",
  );
});

test("synthetic imbalance fixtures fail closed with E_GUARD before any output", () => {
  const mutate = {
    "trial-balance": (p) => {
      p.totals.credit = { num: "1", denom: "1" };
    },
    "gl-detail": (p) => {
      p.totals.creditTotal = { num: "1", denom: "1" };
    },
    "income-statement": (p) => {
      p.totals.periodNetIncome = { num: "1", denom: "1" };
    },
    "balance-sheet": (p) => {
      p.totals.totalEquity = { num: "1", denom: "1" };
    },
    "cash-flow": (p) => {
      p.totals.netChange = { num: "1", denom: "1" };
    },
    "journal-register": (p) => {
      p.totals.debitTotal = { num: "1", denom: "1" };
    },
    "worm-certificate": (p) => {
      p.chain.errors = [{ code: "E_DB_MISMATCH", message: "synthetic imbalance" }];
    },
    "ar-aging": (p) => {
      p.totals.outstanding = { num: "1", denom: "1" };
    },
    "ap-aging": (p) => {
      p.totals.outstanding = { num: "1", denom: "1" };
    },
    "vendor-tax": (p) => {
      p.totals.totalBilled = { num: "1", denom: "1" };
    },
    "budget-variance": (p) => {
      p.totals.variance = { num: "1", denom: "1" };
    },
  };
  for (const type of REPORT_TYPES) {
    for (const format of ["html", "json", "csv"]) {
      const payload = fixturePayload(type);
      mutate[type](payload);
      assert.throws(
        () => renderReportPayload(payload, { format }),
        (error) => {
          assert.equal(error.code, "E_REPORT_GUARD");
          assert.equal(error.guardCode, "E_GUARD");
          assert.equal(error.details.guard, "E_GUARD");
          assert.match(error.message, /E_GUARD/);
          return true;
        },
        `${type}/${format}: imbalance must fail closed`,
      );
    }
  }
  // A tampered line item (not just totals) is caught by row-sum guards too.
  const tamperedRows = fixturePayload("trial-balance");
  tamperedRows.accounts[0].debit = { num: "1", denom: "1" };
  assert.throws(
    () => renderReportPayload(tamperedRows, { format: "html" }),
    (error) => error.code === "E_REPORT_GUARD" && error.guardCode === "E_GUARD",
  );
  const tamperedStatement = fixturePayload("balance-sheet");
  tamperedStatement.sections.assets[0].amount = { num: "999999", denom: "1" };
  assert.throws(
    () => renderReportPayload(tamperedStatement, { format: "json" }),
    (error) => error.code === "E_REPORT_GUARD" && error.guardCode === "E_GUARD",
  );
});

function d(day) {
  return new Date(`${day}T12:00:00.000Z`);
}

async function seedGl(driver) {
  const init = await initCoreBook(driver, {
    companyId: "co-reports",
    bookName: "Reports Book",
    baseCurrency: "USD",
    modules: ["subledgers"],
  });
  const store = new AccountingStore(driver);
  const usd = await store.getCommodity(init.baseCurrencyId, init.companyId);
  const eur = await store.ensureCommodity({ companyId: init.companyId, mnemonic: "EUR", fullname: "Euro" });
  const mk = async (code, name, accountType, commodityId = usd.id) =>
    store.createAccount({
      companyId: init.companyId,
      bookId: init.bookId,
      code,
      name,
      accountType,
      commodityId,
    });
  const cash = await mk("1010", "Cash", "BANK");
  const equipment = await mk("1500", "Equipment", "ASSET");
  const receivable = await mk("1100", "Accounts Receivable", "RECEIVABLE");
  const payable = await mk("2010", "Accounts Payable", "PAYABLE");
  const equity = await mk("3000", "Owner Equity", "EQUITY");
  const revenue = await mk("4020", "Service Revenue", "INCOME");
  const rent = await mk("5100", "Rent Expense", "EXPENSE");
  const post = (id, date, description, currencyId, splits) =>
    store.createTransaction({
      id,
      companyId: init.companyId,
      bookId: init.bookId,
      currencyId,
      postDate: date,
      status: "posted",
      description,
      num: id,
      now: () => d(date),
      createdBy: "owner-1",
      approvedBy: "controller-1",
      postedBy: "controller-1",
      splits,
    });
  const v = (num, denom = 1) => ({ valueNum: BigInt(num), valueDenom: BigInt(denom) });
  // Prior year 2025.
  await post("prior-capital", "2025-06-01", "Prior capital", usd.id, [
    { accountId: cash.id, ...v(100000, 100) },
    { accountId: equity.id, ...v(-100000, 100) },
  ]);
  await post("prior-rent", "2025-07-01", "Prior rent", usd.id, [
    { accountId: rent.id, ...v(20000, 100) },
    { accountId: cash.id, ...v(-20000, 100) },
  ]);
  await post("prior-revenue", "2025-08-01", "Prior revenue", usd.id, [
    { accountId: cash.id, ...v(60000, 100) },
    { accountId: revenue.id, ...v(-60000, 100) },
  ]);
  // Current year 2026.
  await post("cap-2026", "2026-01-02", "Owner capital", usd.id, [
    { accountId: cash.id, ...v(500000, 100) },
    { accountId: equity.id, ...v(-500000, 100) },
  ]);
  await post("sale-2026", "2026-01-15", "Service sale", usd.id, [
    { accountId: cash.id, ...v(120000, 100) },
    { accountId: revenue.id, ...v(-120000, 100) },
  ]);
  await post("rent-2026", "2026-01-20", "Rent", usd.id, [
    { accountId: rent.id, ...v(35000, 100) },
    { accountId: cash.id, ...v(-35000, 100) },
  ]);
  await post("equipment-2026", "2026-02-01", "Equipment purchase", usd.id, [
    { accountId: equipment.id, ...v(80000, 100) },
    { accountId: cash.id, ...v(-80000, 100) },
  ]);
  await post("credit-sale-2026", "2026-02-10", "Credit sale", usd.id, [
    { accountId: receivable.id, ...v(40000, 100) },
    { accountId: revenue.id, ...v(-40000, 100) },
  ]);
  await post("payable-expense-2026", "2026-02-15", "Accrued service", usd.id, [
    { accountId: rent.id, ...v(10000, 100) },
    { accountId: payable.id, ...v(-10000, 100) },
  ]);
  // A reversal (adjusting entry): adjusted includes it; unadjusted excludes it.
  await post("sale-adjust", "2026-02-20", "Reversal of sale", usd.id, [
    { accountId: revenue.id, ...v(20000, 100) },
    { accountId: cash.id, ...v(-20000, 100) },
  ]);
  // Version 1 of sale-adjust carries reversesTxId so basis filters recognise it.
  const ph = (index) => placeholderFor(driver, index);
  await driver.execute(
    `UPDATE transactions SET reverses_tx_id = ${ph(1)} WHERE id = ${ph(2)} AND company_id = ${ph(3)} AND book_id = ${ph(4)}`,
    ["sale-2026", "sale-adjust", init.companyId, init.bookId],
  );
  // Mark rent-2026 as an adjusting entry via a metadata slot.
  await driver.execute(
    `INSERT INTO metadata_slots (id, company_id, obj_type, obj_id, slot_key, slot_type, int_val, string_val) VALUES (${ph(1)}, ${ph(2)}, 'transaction', ${ph(3)}, 'report.adjustment', 'string', NULL, 'true')`,
    [randomBytes(16).toString("hex"), init.companyId, "rent-2026"],
  );
  // Multiple currency transaction in EUR (same account commodity is allowed;
  // quantity group balances equal value group and both net to zero).
  await post("eur-transfer", "2026-03-01", "EUR receipt", eur.id, [
    { accountId: cash.id, ...v(10000, 100) },
    { accountId: revenue.id, ...v(-10000, 100) },
  ]);
  return { init, store, accounts: { cash, equipment, receivable, payable, equity, revenue, rent }, usd, eur };
}

async function runReportsScenario(engine, t) {
  return withEngine(engine, t, async (driver) => {
    const seeded = await seedGl(driver);
    const scope = { companyId: seeded.init.companyId, bookId: seeded.init.bookId };
    const base = { currency: "USD", generatedAt: "2026-12-31" };
    const sub = await import("@shing.wong/sure-accounting-host-node/subledgers");
    const budget = await sub.createBudget(driver, {
      companyId: seeded.init.companyId,
      bookId: seeded.init.bookId,
      name: "Reports Budget",
      fiscalYear: 2026,
    });

    const reports = {};
    const htmlReports = {};
    for (const type of REPORT_TYPES) {
      const options =
        type === "trial-balance"
          ? { ...base, asOf: "2026-12-31", comparative: true, comparativeAsOf: "2025-12-31", basis: "adjusted" }
          : type === "gl-detail"
            ? { ...base, fromDate: "2026-01-01", toDate: "2026-12-31" }
            : type === "income-statement"
              ? { ...base, fromDate: "2026-01-01", toDate: "2026-12-31", comparative: true }
              : type === "balance-sheet"
                ? { ...base, asOf: "2026-12-31", comparative: true, comparativeAsOf: "2025-12-31" }
                : type === "cash-flow"
                  ? { ...base, fromDate: "2026-01-01", toDate: "2026-12-31", comparative: true }
                  : type === "journal-register"
                    ? { ...base, fromDate: "2026-01-01", toDate: "2026-12-31" }
                    : type === "ar-aging" || type === "ap-aging"
                      ? { ...base, asOf: "2026-12-31" }
                      : type === "vendor-tax"
                        ? { ...base, year: 2026 }
                        : type === "budget-variance"
                          ? { ...base, budgetId: budget.id }
                          : { ...base };
      const htmlArtifact = await generateReport({
        type,
        driver,
        scope,
        options,
        format: "html",
      });
      assert.equal(htmlArtifact.guardStatus, "passed", `${engine}/${type}: guards must pass`);
      assert.match(htmlArtifact.html, /@page/);
      htmlReports[type] = htmlArtifact.html;
      const artifact = await generateReport({
        type,
        driver,
        scope,
        options,
        format: "json",
      });
      reports[type] = artifact;
    }

    const tb = parseJson(reports["trial-balance"].json);
    assert.equal(tb.guardStatus, "passed");
    const cashRow = tb.rows.find((row) => row.code === "1010");
    assert.ok(cashRow, "cash row present");
    assert.equal(cashRow.debit, "6,250.00");
    // First row of trial balance has positive debit.
    assert.ok(tb.rows.some((row) => row.code === "4020" && row.credit));

    // Basis filters: unadjusted excludes reversals/adjustments; adjusted
    // includes the marked adjusting/reversing rows.
    const unadjusted = parseJson(
      (await generateReport({
        type: "trial-balance",
        driver,
        scope,
        options: { ...base, asOf: "2026-12-31", basis: "unadjusted" },
        format: "json",
      })).json,
    );
    const adjusted = tb;
    const unadjRent = unadjusted.rows.find((row) => row.code === "5100");
    const adjRent = adjusted.rows.find((row) => row.code === "5100");
    assert.equal(unadjRent.debit, "300.00"); // 200 prior + 100 payable expense; 350 adjustment excluded
    assert.equal(adjRent.debit, "650.00"); // 200 prior + 350 rent + 100 payable expense
    const postClosing = await generateReport({
      type: "trial-balance",
      driver,
      scope,
      options: { ...base, asOf: "2026-12-31", basis: "post-closing" },
      format: "json",
    });
    assert.equal(JSON.parse(postClosing.json).guardStatus, "passed");

    const pnl = parseJson(reports["income-statement"].json);
    assert.equal(pnl.totals.periodNetIncome, "950.00");
    assert.equal(pnl.totals.ytdNetIncome, "950.00");
    assert.equal(pnl.totals.priorNetIncome, "400.00");

    const bs = parseJson(reports["balance-sheet"].json);
    assert.equal(bs.totals.totalAssets, "7,450.00");
    assert.equal(bs.totals.totalLiabilities, "100.00");
    assert.equal(bs.totals.totalEquity, "7,350.00");
    assert.equal(bs.totals.totalLiabilitiesAndEquity, "7,450.00");

    const cf = parseJson(reports["cash-flow"].json);
    assert.equal(cf.totals.beginningCash, "1,400.00");
    assert.equal(cf.totals.endingCash, "6,250.00");
    assert.equal(cf.totals.netChange, "4,850.00");
    assert.equal(cf.totals.operatingCash, "650.00");
    assert.equal(cf.totals.investingCash, "(800.00)");
    assert.equal(cf.totals.financingCash, "5,000.00");

    const gl = parseJson(reports["gl-detail"].json);
    assert.equal(gl.guardStatus, "passed");
    assert.ok(gl.rows.some((row) => row.journal === "OPENING"));
    assert.ok(gl.rows.some((row) => row.account.includes("Cash")));
    const glCash = await generateReport({
      type: "gl-detail",
      driver,
      scope,
      options: { ...base, fromDate: "2026-01-01", toDate: "2026-12-31", account: "1010" },
      format: "json",
    });
    const glCashJson = JSON.parse(glCash.json);
    assert.equal(glCashJson.guardStatus, "passed");
    assert.ok(glCashJson.rows.some((row) => row.balance === "6,250.00"));

    const jr = parseJson(reports["journal-register"].json);
    assert.equal(jr.guardStatus, "passed");
    assert.equal(jr.totals.debit, jr.totals.credit);
    assert.ok(jr.rows.some((row) => row.audit.includes("posted")));

    const cert = parseJson(reports["worm-certificate"].json);
    assert.equal(cert.totals.errors, "0");
    assert.equal(reports["worm-certificate"].rows.length, 0);
    assert.match(htmlReports["worm-certificate"], /WORM Provenance Verification Certificate/);

    // Mixed-currency reports fail closed without an explicit currency filter.
    await assert.rejects(
      () =>
        generateReport({
          type: "trial-balance",
          driver,
          scope,
          options: { ...base, currency: undefined, asOf: "2026-12-31" },
          format: "html",
        }),
      (error) => error.code === "E_CLI_ARGS" && Array.isArray(error.details.currencies) && error.details.currencies.includes("EUR"),
    );
    await assert.rejects(
      () =>
        generateReport({
          type: "journal-register",
          driver,
          scope,
          options: { ...base, currency: undefined, fromDate: "2026-01-01", toDate: "2026-12-31" },
          format: "json",
        }),
      (error) => error.code === "E_CLI_ARGS",
    );
    const eurReport = await generateReport({
      type: "trial-balance",
      driver,
      scope,
      options: { ...base, asOf: "2026-12-31", currency: "EUR" },
      format: "json",
    });
    const eurRows = JSON.parse(eurReport.json).rows;
    assert.ok(eurRows.length > 0);
    assert.ok(eurRows.every((row) => row.code === "1010" || row.code === "4020"));

    // Book/tenant scoping: a second company's book cannot be read through
    // company co-reports, and reports scope strictly to the active book.
    const otherInit = await initCoreBook(driver, {
      companyId: "co-other",
      bookName: "Other Book",
      baseCurrency: "USD",
    });
    const otherStore = new AccountingStore(driver);
    const otherCash = await otherStore.createAccount({
      companyId: otherInit.companyId,
      bookId: otherInit.bookId,
      code: "1010",
      name: "Other Cash",
      accountType: "BANK",
      commodityId: otherInit.baseCurrencyId,
    });
    const otherRevenue = await otherStore.createAccount({
      companyId: otherInit.companyId,
      bookId: otherInit.bookId,
      code: "4020",
      name: "Other Revenue",
      accountType: "INCOME",
      commodityId: otherInit.baseCurrencyId,
    });
    await otherStore.createTransaction({
      companyId: otherInit.companyId,
      bookId: otherInit.bookId,
      currencyId: otherInit.baseCurrencyId,
      postDate: "2026-04-01",
      status: "posted",
      description: "Other company sale",
      splits: [
        { accountId: otherCash.id, valueNum: 77700n, valueDenom: 100n },
        { accountId: otherRevenue.id, valueNum: -77700n, valueDenom: 100n },
      ],
    });
    const scoped = await generateReport({
      type: "trial-balance",
      driver,
      scope,
      options: { ...base, asOf: "2026-12-31", currency: "USD" },
      format: "json",
    });
    const scopedRows = JSON.parse(scoped.json).rows;
    assert.ok(!scopedRows.some((row) => row.account === "Other Cash"));
    await assert.rejects(
      () =>
        generateReport({
          type: "trial-balance",
          driver,
          scope: { companyId: seeded.init.companyId, bookId: otherInit.bookId },
          options: { ...base, asOf: "2026-12-31", currency: "USD" },
          format: "json",
        }),
      (error) => error.code === "E_COMPANY_NOT_FOUND",
    );
    const otherTb = await generateReport({
      type: "trial-balance",
      driver,
      scope: { companyId: otherInit.companyId, bookId: otherInit.bookId },
      options: { ...base, asOf: "2026-12-31", currency: "USD" },
      format: "json",
    });
    assert.equal(JSON.parse(otherTb.json).rows[0].balance, "777.00");

    return { engine, reportsChecked: REPORT_TYPES.length };
  });
}

test("real GL report queries, guards, multi-currency and tenant scoping across SQLite/Turso/PostgreSQL", async (t) => {
  const results = [];
  for (const engine of ENGINES) {
    const result = await runReportsScenario(engine, t);
    if (result) results.push(result);
  }
  if (REQUIRE_ALL) assert.equal(results.length, 3);
  for (const result of results) assert.equal(result.reportsChecked, 11);
});

test("GL detail paginates 100+ rows across multiple sheets with running balances", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-report-pages-"));
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "pages.db") });
  t.after(async () => {
    await driver.close().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  });
  const init = await initCoreBook(driver, { companyId: "co-pages", bookName: "Pages", baseCurrency: "USD" });
  const store = createAccountingStore(driver);
  const cash = await store.createAccount({
    companyId: init.companyId,
    bookId: init.bookId,
    code: "1010",
    name: "Cash",
    accountType: "BANK",
    commodityId: init.baseCurrencyId,
  });
  const revenue = await store.createAccount({
    companyId: init.companyId,
    bookId: init.bookId,
    code: "4020",
    name: "Revenue",
    accountType: "INCOME",
    commodityId: init.baseCurrencyId,
  });
  for (let index = 0; index < 120; index += 1) {
    const date = new Date(Date.UTC(2026, 0, 1 + (index % 28), 12));
    await store.createTransaction({
      companyId: init.companyId,
      bookId: init.bookId,
      currencyId: init.baseCurrencyId,
      postDate: date.toISOString().slice(0, 10),
      status: "posted",
      description: `Entry ${index + 1}`,
      num: `JE-${index + 1}`,
      splits: [
        { accountId: cash.id, valueNum: 100n, valueDenom: 1n },
        { accountId: revenue.id, valueNum: -100n, valueDenom: 1n },
      ],
    });
  }
  const artifact = await generateReport({
    type: "gl-detail",
    driver,
    scope: { companyId: init.companyId, bookId: init.bookId },
    options: { fromDate: "2026-01-01", toDate: "2026-01-31", currency: "USD", generatedAt: "2026-01-31" },
    format: "html",
  });
  assert.ok(artifact.sheetCount >= 3, `expected multi-sheet output, got ${artifact.sheetCount}`);
  assert.match(artifact.html, /<!doctype html>/);
  const jsonArtifact = await generateReport({
    type: "gl-detail",
    driver,
    scope: { companyId: init.companyId, bookId: init.bookId },
    options: { fromDate: "2026-01-01", toDate: "2026-01-31", currency: "USD", generatedAt: "2026-01-31" },
    format: "json",
  });
  assert.ok(jsonArtifact.rows.length >= 242);
  const json = JSON.parse(jsonArtifact.json);
  assert.equal(json.guardStatus, "passed");
  const cashClosing = json.rows.filter((row) => row.account.includes("Cash")).at(-1).balance;
  assert.equal(cashClosing, "12,000.00");
});

test("WORM certificate verifies a real live-chain book and fails closed on tampering", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-report-worm-"));
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "worm.db") });
  t.after(async () => {
    await driver.close().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  });
  const init = await initCoreBook(driver, {
    companyId: "co-worm",
    bookName: "Worm Book",
    baseCurrency: "USD",
    modules: ["multi-company", "worm"],
    wormEnabled: true,
    wormMode: "outbox",
  });
  const store = createAccountingStore(driver, {
    worm: {
      simulator: "fs",
      storeDir: join(dir, "worm-store"),
      keyDir: join(dir, "worm-keys"),
      bucket: "report-test-bucket",
      retentionDays: 30,
    },
  });
  const cash = await store.createAccount({
    companyId: init.companyId,
    bookId: init.bookId,
    code: "1010",
    name: "Cash",
    accountType: "BANK",
    commodityId: init.baseCurrencyId,
  });
  const revenue = await store.createAccount({
    companyId: init.companyId,
    bookId: init.bookId,
    code: "4020",
    name: "Revenue",
    accountType: "INCOME",
    commodityId: init.baseCurrencyId,
  });
  const tx = await store.createTransaction({
    companyId: init.companyId,
    bookId: init.bookId,
    currencyId: init.baseCurrencyId,
    postDate: "2026-05-01",
    status: "posted",
    description: "WORM sale",
    splits: [
      { accountId: cash.id, valueNum: 10000n, valueDenom: 100n },
      { accountId: revenue.id, valueNum: -10000n, valueDenom: 100n },
    ],
  });
  await store.wormSync({ companyId: init.companyId, bookId: init.bookId });
  const scope = { companyId: init.companyId, bookId: init.bookId };
  const artifact = await generateReport({
    type: "worm-certificate",
    driver,
    scope,
    options: {
      generatedAt: "2026-12-31",
      wormVerify: (target) => store.wormVerify(target, { mode: "db-vs-s3", full: true }),
    },
    format: "html",
  });
  const jsonArtifact = await generateReport({
    type: "worm-certificate",
    driver,
    scope,
    options: {
      generatedAt: "2026-12-31",
      wormVerify: (target) => store.wormVerify(target, { mode: "db-vs-s3", full: true }),
    },
    format: "json",
  });
  const json = JSON.parse(jsonArtifact.json);
  assert.equal(artifact.guardStatus, "passed");
  assert.equal(json.parameters && typeof json.parameters, "object");
  const cert = json.rows;
  assert.ok(cert.length >= 1);
  assert.ok(cert.some((row) => row.eventType === "tx.posted" && row.objId === tx.id));
  assert.ok(cert.every((row) => row.entryHash.length === 64));
  assert.ok(cert.every((row) => row.retainUntil !== null && row.retentionMode !== null));
  assert.ok(cert.every((row) => row.signatures.some((sig) => sig.alg === "ed25519")));
  assert.ok(cert.every((row) => row.signatures.some((sig) => sig.alg === "ml-dsa-65")));
  assert.match(artifact.html, /WORM Provenance Verification Certificate/);
  assert.match(artifact.html, /Chain root:/);

  // Tamper the local archive archive entry hash: verification fails closed.
  const ph = (index) => placeholderFor(driver, index);
  const first = cert[0];
  await driver.execute(
    `UPDATE worm_archives SET entry_hash = ${ph(1)} WHERE company_id = ${ph(2)} AND book_id = ${ph(3)} AND seq_no = ${ph(4)}`,
    ["f".repeat(64), init.companyId, init.bookId, first.seqNo],
  );
  await assert.rejects(
    () =>
      generateReport({
        type: "worm-certificate",
        driver,
        scope,
        options: { generatedAt: "2026-12-31" },
        format: "json",
      }),
    (error) => error.code === "E_REPORT_GUARD" && error.guardCode === "E_GUARD",
  );
});
