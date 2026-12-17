// SPDX-License-Identifier: MIT
// RC2 Example Company (Demo & Training) tests: reserved identity/safety,
// non-destructive production data, no WORM/auth module side effects,
// determinism, reset/remove confirmation, rich synthetic dataset, all reports
// and branded invoice document behavior across SQLite, Turso and PostgreSQL.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  AccountingError,
  applySchema,
  createAccountingStore,
  initCoreBook,
} from "../dist/index.js";
import {
  EXAMPLE_COMPANY_ID,
  EXAMPLE_COMPANY_LEGAL_NAME,
  createDemoCompany,
  demoStatus,
  removeDemoCompany,
  resetDemoCompany,
} from "../dist/demo-company.js";
import { clearBrandingLogo, getBranding, setBranding, setBrandingLogo } from "../dist/branding.js";
import { generateInvoiceDocument, generateReport } from "../../reports/dist/index.js";
import { ENGINES, withEngine } from "./engine-helpers.mjs";

const AS_OF = "2026-12-16";
const DEMO_SCOPE = { companyId: EXAMPLE_COMPANY_ID, bookId: "demo-book-example-company" };

function mark(driver, index) {
  return driver.engineName === "postgres" ? `$${index}` : "?";
}

function parseDbJson(value) {
  return typeof value === "string" ? JSON.parse(value) : value;
}

function serializeRow(row) {
  return JSON.stringify(row, (_key, value) => (typeof value === "bigint" ? value.toString() : value));
}

async function tableExists(driver, table) {
  try {
    await driver.query(`SELECT 1 AS ok FROM ${table} LIMIT 0`);
    return true;
  } catch {
    return false;
  }
}

async function productionChecksum(driver) {
  const tables = ["books", "commodities", "accounts", "transactions", "splits", "accounting_periods", "metadata_slots"];
  const hash = createHash("sha256");
  const m = mark(driver, 1);
  for (const table of tables) {
    const rows = await driver.query(`SELECT * FROM ${table} WHERE company_id = ${m} ORDER BY id`, ["prod-co"]);
    hash.update(table);
    for (const row of rows) hash.update(serializeRow(row));
  }
  return hash.digest("hex");
}

async function createProductionBaseline(driver) {
  const init = await initCoreBook(driver, {
    profile: "simple",
    companyId: "prod-co",
    bookName: "Production Books",
    baseCurrency: "USD",
  });
  const store = createAccountingStore(driver);
  const usd = await store.getDefaultCommodity("prod-co");
  const cash = await store.createAccount({
    companyId: "prod-co",
    bookId: init.bookId,
    code: "1010",
    name: "Production Cash",
    accountType: "BANK",
    commodityId: usd.id,
  });
  const equity = await store.createAccount({
    companyId: "prod-co",
    bookId: init.bookId,
    code: "3010",
    name: "Production Equity",
    accountType: "EQUITY",
    commodityId: usd.id,
  });
  await store.createTransaction({
    companyId: "prod-co",
    bookId: init.bookId,
    currencyId: usd.id,
    postDate: "2026-01-05",
    description: "Production opening",
    status: "posted",
    idempotencyKey: "prod:rc2:open",
    createdBy: "owner",
    postedBy: "owner",
    splits: [
      { accountId: cash.id, valueNum: 900000n, valueDenom: 100n, quantityNum: 900000n, quantityDenom: 100n },
      { accountId: equity.id, valueNum: -900000n, valueDenom: 100n, quantityNum: -900000n, quantityDenom: 100n },
    ],
  });
  return { init, store };
}

async function assertDemoIdPrefixes(driver) {
  const tables = [
    "accounts",
    "transactions",
    "splits",
    "customers",
    "vendors",
    "jobs",
    "cost_centers",
    "invoices",
    "invoice_entries",
    "invoice_payments",
    "payment_batches",
    "bank_statements",
    "bank_statement_lines",
    "bank_rules",
    "reconciliation_sessions",
    "budgets",
    "budget_amounts",
    "scheduled_transactions",
    "recurrences",
    "scheduled_runs",
    "ai_proposals",
    "company_branding",
    "prices",
    "attachments",
    "metadata_slots",
  ];
  const m = mark(driver, 1);
  for (const table of tables) {
    if (!(await tableExists(driver, table))) continue;
    const rows = table === "recurrences"
      ? await driver.query(
          `SELECT r.id AS id FROM recurrences r JOIN scheduled_transactions s ON s.id = r.scheduled_tx_id WHERE s.company_id = ${m}`,
          [EXAMPLE_COMPANY_ID],
        )
      : await driver.query(`SELECT id FROM ${table} WHERE company_id = ${m}`, [EXAMPLE_COMPANY_ID]);
    for (const row of rows) {
      assert.ok(String(row.id).startsWith("demo-"), `${table} id "${String(row.id)}" must be deterministic and demo-prefixed`);
    }
  }
  const bookRows = await driver.query(`SELECT id FROM books WHERE company_id = ${m}`, [EXAMPLE_COMPANY_ID]);
  assert.deepEqual(bookRows.map((row) => String(row.id)), ["demo-book-example-company"]);
  const companyRows = await driver.query(`SELECT id FROM companies WHERE id = ${m}`, [EXAMPLE_COMPANY_ID]);
  assert.equal(companyRows.length, 1);
}

async function snapshotIds(driver) {
  const tables = ["transactions", "accounts", "invoices", "invoice_entries", "splits", "customers", "vendors", "budgets", "scheduled_transactions", "ai_proposals"];
  const m = mark(driver, 1);
  const result = {};
  for (const table of tables) {
    const rows = await driver.query(`SELECT id FROM ${table} WHERE company_id = ${m} ORDER BY id`, [EXAMPLE_COMPANY_ID]);
    result[table] = rows.map((row) => String(row.id));
  }
  return result;
}

async function runDemoScenario(engine, t) {
  return withEngine(engine, t, async (driver) => {
    const { store } = await createProductionBaseline(driver);
    const before = await productionChecksum(driver);
    const createResult = await createDemoCompany(driver, store, {
      asOf: AS_OF,
      validateReports: engine === "sqlite",
    });
    assert.equal(createResult.created, true);
    assert.equal(createResult.existing, false);
    assert.equal(createResult.seeded, true);
    assert.equal(createResult.reportsValidated, engine === "sqlite" ? 10 : 0);
    assert.equal(createResult.invoiceId, "demo-inv-01");
    if (engine === "sqlite") {
      assert.ok(createResult.invoiceDocument);
      assert.equal(createResult.invoiceDocument.invoiceNumber, "DEMO-INV-1001");
      assert.equal(createResult.invoiceDocument.guardStatus, "passed");
    }
    const status = await demoStatus(driver);
    assert.equal(status.companyStatus, "demo");
    assert.equal(status.exists, true);
    assert.equal(status.isDemo, true);
    assert.equal(status.seeded, true);
    assert.equal(status.wormEnabled, false);
    assert.equal(status.wormCertificate, "not-enabled");
    assert.equal(status.legalName, EXAMPLE_COMPANY_LEGAL_NAME);
    assert.equal(status.baseCurrency, "USD");
    assert.equal(status.bookId, "demo-book-example-company");
    assert.equal(status.asOf, AS_OF);
    assert.equal(status.modules.auth, false);
    assert.equal(status.modules.worm, false);
    assert.ok(status.counts.accounts >= 40);
    assert.ok(status.counts.transactions >= 60);
    assert.ok(status.counts.customers >= 6 && status.counts.customers <= 8);
    assert.ok(status.counts.vendors >= 6 && status.counts.vendors <= 8);
    assert.equal(status.counts.budgets, 1);
    assert.equal(status.counts.scheduledTransactions, 2);
    assert.equal(status.counts.aiProposals, 2);
    assert.equal(status.counts.bankStatements, 2);
    assert.equal(status.counts.reconciliationSessions, 2);
    assert.equal(status.counts.accountsPeriods, 2);
    // Never adds auth or worm tables to a simple-profile DB.
    assert.equal(await tableExists(driver, "users"), false);
    assert.equal(await tableExists(driver, "worm_archives"), false);
    // Production data is byte-for-byte untouched.
    assert.equal(await productionChecksum(driver), before);
    const prodCompany = await driver.query(`SELECT is_demo, legal_name FROM companies WHERE id = ${mark(driver, 1)}`, ["prod-co"]);
    assert.equal(Number(prodCompany[0].is_demo), 0);
    assert.equal(prodCompany[0].legal_name, "Production Books");
    // Both the existing production/default company and the demo company discover.
    const statusAll = await import("../dist/schema.js").then((mod) => mod.listCompanies(driver));
    assert.ok(statusAll.some((entry) => entry.id === "prod-co" && entry.isDemo === false));
    assert.ok(statusAll.some((entry) => entry.id === EXAMPLE_COMPANY_ID && entry.isDemo === true));

    const m = (index) => mark(driver, index);
    // Periods: prior closed, current open.
    const periods = await driver.query(
      `SELECT name, status, start_date, end_date FROM accounting_periods WHERE company_id = ${m(1)} ORDER BY start_date`,
      [EXAMPLE_COMPANY_ID],
    );
    assert.equal(periods.length, 2);
    assert.equal(periods[0].name, "FY2025");
    assert.equal(periods[0].status, "hard_closed");
    assert.equal(periods[1].name, "FY2026");
    assert.equal(periods[1].status, "open");
    // 12+ months of posted journals.
    const monthRows = await driver.query(
      `SELECT DISTINCT substr(post_date, 1, 7) AS month FROM transactions WHERE company_id = ${m(1)} AND status = 'posted' ORDER BY month`,
      [EXAMPLE_COMPANY_ID],
    );
    assert.ok(monthRows.length >= 12, `expected 12+ active months, got ${monthRows.length}`);
    const postedCount = await driver.query(
      `SELECT COUNT(*) AS count FROM transactions WHERE company_id = ${m(1)} AND status = 'posted'`,
      [EXAMPLE_COMPANY_ID],
    );
    assert.ok(Number(postedCount[0].count) >= 60);
    const reversal = await driver.query(
      `SELECT COUNT(*) AS count FROM transactions WHERE company_id = ${m(1)} AND reverses_tx_id IS NOT NULL AND status = 'posted'`,
      [EXAMPLE_COMPANY_ID],
    );
    assert.ok(Number(reversal[0].count) >= 1);
    const voided = await driver.query(
      `SELECT COUNT(*) AS count FROM transactions WHERE company_id = ${m(1)} AND status = 'voided'`,
      [EXAMPLE_COMPANY_ID],
    );
    assert.ok(Number(voided[0].count) >= 1);
    const draft = await driver.query(
      `SELECT COUNT(*) AS count FROM transactions WHERE company_id = ${m(1)} AND status = 'draft'`,
      [EXAMPLE_COMPANY_ID],
    );
    assert.ok(Number(draft[0].count) >= 1);

    // AR/AP documents, aging buckets, payments, credit notes and drafts.
    const docs = await driver.query(
      `SELECT doc_type, status, COUNT(*) AS count FROM invoices WHERE company_id = ${m(1)} GROUP BY doc_type, status`,
      [EXAMPLE_COMPANY_ID],
    );
    const docCount = (type, status) => Number(docs.find((row) => row.doc_type === type && row.status === status)?.count ?? 0);
    assert.ok(docCount("invoice", "posted") + docCount("invoice", "paid") >= 12);
    assert.ok(docCount("bill", "posted") + docCount("bill", "paid") >= 10);
    assert.equal(docCount("credit_note", "posted"), 1);
    assert.equal(docCount("bill_credit", "posted"), 1);
    assert.equal(docCount("invoice", "draft"), 1);
    assert.equal(docCount("invoice", "approved"), 1);
    assert.equal(docCount("bill", "draft"), 1);
    const agingRows = await driver.query(
      `SELECT status, COUNT(*) AS count FROM reconciliation_sessions WHERE company_id = ${m(1)} GROUP BY status`,
      [EXAMPLE_COMPANY_ID],
    );
    assert.equal(Number(agingRows.find((row) => row.status === "completed")?.count ?? 0), 1);
    assert.equal(Number(agingRows.find((row) => row.status === "open")?.count ?? 0), 1);
    const matchedLines = await driver.query(
      `SELECT reconcile_state, COUNT(*) AS count FROM bank_statement_lines WHERE company_id = ${m(1)} GROUP BY reconcile_state`,
      [EXAMPLE_COMPANY_ID],
    );
    assert.ok(Number(matchedLines.find((row) => row.reconcile_state === "matched")?.count ?? 0) >= 2);
    assert.ok(Number(matchedLines.find((row) => row.reconcile_state === "unmatched")?.count ?? 0) >= 1);
    const arAging = JSON.parse((await generateReport({
      type: "ar-aging",
      driver,
      scope: DEMO_SCOPE,
      options: { asOf: AS_OF, currency: "USD", generatedAt: AS_OF },
      format: "json",
    })).json);
    assert.ok(Object.values(arAging.totals).every((value) => value !== "0.00"));
    assert.deepEqual(arAging.totals.outstanding, "10,955.28");
    const apAging = JSON.parse((await generateReport({
      type: "ap-aging",
      driver,
      scope: DEMO_SCOPE,
      options: { asOf: AS_OF, currency: "USD", generatedAt: AS_OF },
      format: "json",
    })).json);
    assert.deepEqual(apAging.totals.outstanding, "7,621.90");
    // Aging ties to GL AR/AP control accounts exactly.
    const trial = JSON.parse((await generateReport({
      type: "trial-balance",
      driver,
      scope: DEMO_SCOPE,
      options: { asOf: AS_OF, currency: "USD", generatedAt: AS_OF },
      format: "json",
    })).json);
    const arControl = trial.accounts.find((account) => account.code === "1100");
    const apControl = trial.accounts.find((account) => account.code === "2010");
    assert.equal(Number(arControl.balance.num) / Number(arControl.balance.denom), 10955.28);
    assert.equal(-Number(apControl.balance.num) / Number(apControl.balance.denom), 7621.9);
    assert.equal(trial.totals.balance, "0.00");

    const vendorTax = JSON.parse((await generateReport({
      type: "vendor-tax",
      driver,
      scope: DEMO_SCOPE,
      options: { year: 2026, currency: "USD", generatedAt: AS_OF },
      format: "json",
    })).json);
    assert.equal(vendorTax.rows.length, 2);
    assert.notEqual(vendorTax.totals.totalPaid, "0.00");

    const budget = JSON.parse((await generateReport({
      type: "budget-variance",
      driver,
      scope: DEMO_SCOPE,
      options: { budgetId: "demo-budget-current", currency: "USD", generatedAt: AS_OF },
      format: "json",
    })).json);
    assert.ok(budget.rows.length >= 48);
    // Schedules: one due and one with history.
    const schedules = await driver.query(
      `SELECT id, next_date, status FROM scheduled_transactions WHERE company_id = ${m(1)} ORDER BY id`,
      [EXAMPLE_COMPANY_ID],
    );
    assert.equal(schedules.length, 2);
    const dueSchedule = schedules.find((row) => String(row.id) === "demo-schedule-due");
    const historySchedule = schedules.find((row) => String(row.id) === "demo-schedule-history");
    assert.ok(dueSchedule && String(dueSchedule.next_date) <= AS_OF);
    assert.ok(historySchedule && String(historySchedule.next_date) > AS_OF);
    const runs = await driver.query(
      `SELECT COUNT(*) AS count FROM scheduled_runs WHERE company_id = ${m(1)}`,
      [EXAMPLE_COMPANY_ID],
    );
    assert.ok(Number(runs[0].count) >= 1);
    // FX rate history, realized + revaluation transactions and consolidation.
    const prices = await driver.query(`SELECT COUNT(*) AS count FROM prices WHERE company_id = ${m(1)}`, [EXAMPLE_COMPANY_ID]);
    assert.ok(Number(prices[0].count) >= 12);
    const fxRows = await driver.query(
      `SELECT idempotency_key FROM transactions WHERE company_id = ${m(1)}`,
      [EXAMPLE_COMPANY_ID],
    );
    const fxKeys = fxRows.map((row) => String(row.idempotency_key));
    assert.ok(fxKeys.some((key) => key.includes("fx-realized")));
    assert.ok(fxKeys.some((key) => key.includes("fx-revaluation")));
    const eurDocs = await driver.query(
      `SELECT doc_type, COUNT(*) AS count FROM invoices WHERE company_id = ${m(1)} AND currency_id = ${m(2)} GROUP BY doc_type`,
      [EXAMPLE_COMPANY_ID, "demo-commodity-EUR"],
    );
    assert.ok(eurDocs.some((row) => row.doc_type === "invoice" && Number(row.count) >= 1));
    assert.ok(eurDocs.some((row) => row.doc_type === "bill" && Number(row.count) >= 1));

    // AI proposals, metadata attachment hash, branding and logo.
    const aiRows = await driver.query(
      `SELECT id, status, skill_name, proposed_payload_json FROM ai_proposals WHERE company_id = ${m(1)} ORDER BY id`,
      [EXAMPLE_COMPANY_ID],
    );
    assert.equal(aiRows.length, 2);
    assert.ok(aiRows.every((row) => row.status === "pending"));
    const payload = parseDbJson(aiRows.find((row) => row.id === "demo-ai-proposal-doc").proposed_payload_json);
    assert.equal(payload.sourceSha256.length, 64);
    const metaRows = await driver.query(
      `SELECT json_val FROM metadata_slots WHERE company_id = ${m(1)} AND slot_key = 'attachment.metadata'`,
      [EXAMPLE_COMPANY_ID],
    );
    assert.equal(parseDbJson(metaRows[0].json_val).sha256.length, 64);
    const branding = await getBranding(driver, { companyId: EXAMPLE_COMPANY_ID });
    assert.equal(branding.displayName, "Example Company");
    assert.equal(branding.legalName, EXAMPLE_COMPANY_LEGAL_NAME);
    assert.equal(branding.logoSha256.length, 64);
    assert.match(branding.logoSvg, /^<svg /);
    assert.ok(!/<script|onload=/i.test(branding.logoSvg));
    assert.ok(branding.addressLines.length >= 2);
    assert.ok(branding.invoiceFooter && branding.invoiceTerms && branding.paymentInstructions);

    // All 11 report paths succeed; WORM certificate reports not-enabled for demo.
    for (const type of [
      "trial-balance",
      "gl-detail",
      "income-statement",
      "balance-sheet",
      "cash-flow",
      "journal-register",
      "worm-certificate",
      "ar-aging",
      "ap-aging",
      "vendor-tax",
      "budget-variance",
    ]) {
      const options = { generatedAt: AS_OF, currency: "USD", asOf: AS_OF, year: 2026, budgetId: "demo-budget-current" };
      if (type === "gl-detail" || type === "income-statement" || type === "cash-flow") {
        options.fromDate = "2026-01-01";
        options.toDate = AS_OF;
      }
      if (type === "worm-certificate") delete options.currency;
      const artifact = await generateReport({ type, driver, scope: DEMO_SCOPE, options, format: "json" });
      const json = JSON.parse(artifact.json);
      assert.equal(artifact.guardStatus, "passed", `${type} guards must pass`);
      if (type === "worm-certificate") assert.equal(json.status, "not-enabled");
    }
    // Deterministic branded invoice document with inline SVG logo and no external references.
    const invoiceA = await generateInvoiceDocument({ driver, scope: DEMO_SCOPE, invoiceId: "demo-inv-01", format: "html", generatedAt: AS_OF });
    const invoiceB = await generateInvoiceDocument({ driver, scope: DEMO_SCOPE, invoiceId: "demo-inv-01", format: "html", generatedAt: AS_OF });
    assert.equal(invoiceA.html, invoiceB.html);
    assert.equal(invoiceA.guardStatus, "passed");
    assert.match(invoiceA.html, /<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    assert.match(invoiceA.html, /Example Company/);
    assert.match(invoiceA.html, /DEMO-INV-1001/);
    assert.match(invoiceA.html, /Balance Due/);
    assert.doesNotMatch(invoiceA.html, /<img\b|<script\b|<link\b|@import/i);

    await assertDemoIdPrefixes(driver);
    // Refuse reserved identity if it is not marked demo.
    // (covered separately below)

    // Malicious branding attempts fail closed.
    await assert.rejects(
      () => setBrandingLogo(driver, {
        companyId: EXAMPLE_COMPANY_ID,
        svg: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      }),
      (error) => error instanceof AccountingError && error.code === "E_SVG",
    );
    await assert.rejects(
      () => setBrandingLogo(driver, {
        companyId: EXAMPLE_COMPANY_ID,
        svg: '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.example/x.png"/></svg>',
      }),
      (error) => error instanceof AccountingError && error.code === "E_SVG",
    );
    await assert.rejects(
      () => setBrandingLogo(driver, { companyId: EXAMPLE_COMPANY_ID, svg: "https://evil.example/logo.svg" }),
      (error) => error instanceof AccountingError && error.code === "E_BRANDING_INVALID",
    );
    await assert.rejects(
      () => setBrandingLogo(driver, { companyId: EXAMPLE_COMPANY_ID, svg: `<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/>${" ".repeat(33000)}</svg>` }),
      (error) => error instanceof AccountingError && error.code === "E_SVG",
    );
    await assert.rejects(
      () => setBranding(driver, { companyId: EXAMPLE_COMPANY_ID, accentColor: "blue" }),
      (error) => error instanceof AccountingError && error.code === "E_BRANDING_INVALID",
    );
    await assert.rejects(
      () => setBranding(driver, { companyId: EXAMPLE_COMPANY_ID, invoicePrefix: "bad prefix!" }),
      (error) => error instanceof AccountingError && error.code === "E_BRANDING_INVALID",
    );
    // Clearing the logo uses the wordmark fallback in the invoice document.
    await clearBrandingLogo(driver, { companyId: EXAMPLE_COMPANY_ID });
    const fallback = await generateInvoiceDocument({ driver, scope: DEMO_SCOPE, invoiceId: "demo-inv-01", format: "html", generatedAt: AS_OF });
    assert.match(fallback.html, /Example Company/);
    assert.doesNotMatch(fallback.html, /<svg\b|<img\b/i);

    // Idempotent create returns existing without modifying production.
    const again = await createDemoCompany(driver, store, { asOf: AS_OF, validateReports: false });
    assert.equal(again.created, false);
    assert.equal(again.existing, true);
    assert.equal(await productionChecksum(driver), before);

    // Reset/remove require confirmation.
    await assert.rejects(
      () => resetDemoCompany(driver, store, { asOf: AS_OF }),
      (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS",
    );
    await assert.rejects(
      () => removeDemoCompany(driver, store, {}),
      (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS",
    );
    // Reset is deterministic and only touches demo rows.
    const beforeReset = await snapshotIds(driver);
    const reset = await resetDemoCompany(driver, store, { asOf: AS_OF, confirm: true, validateReports: false });
    assert.equal(reset.created, true);
    assert.equal(reset.status.seeded, true);
    const afterReset = await snapshotIds(driver);
    assert.deepEqual(afterReset, beforeReset);
    assert.equal(await productionChecksum(driver), before);
    const restoredBranding = await getBranding(driver, { companyId: EXAMPLE_COMPANY_ID });
    assert.equal(restoredBranding.logoSha256, branding.logoSha256);
    await assertDemoIdPrefixes(driver);

    // Remove deletes only demo rows.
    const removed = await removeDemoCompany(driver, store, { confirm: true });
    assert.equal(removed.removed, true);
    assert.ok(removed.deletedRows > 500);
    assert.equal(removed.status.companyStatus, "absent");
    assert.equal(await productionChecksum(driver), before);
    const prodAfter = await driver.query(`SELECT legal_name FROM companies WHERE id = ${mark(driver, 1)}`, ["prod-co"]);
    assert.equal(prodAfter[0].legal_name, "Production Books");
    const demoRemaining = await driver.query(`SELECT COUNT(*) AS count FROM accounts WHERE company_id = ${mark(driver, 1)}`, [EXAMPLE_COMPANY_ID]);
    assert.equal(Number(demoRemaining[0].count), 0);
  });
}

for (const engine of ENGINES) {
  test(`RC2 Example Company demo dataset, safety and determinism (${engine})`, async (t) => {
    await runDemoScenario(engine, t);
  });
}

test("RC2 demo refuses reserved identity without is_demo and creates no WORM rows when worm schema exists", async (t) => {
  await withEngine("sqlite", t, async (driver) => {
    // Production database that already has auth/worm/other modules enabled.
    await initCoreBook(driver, {
      modules: ["multi-company", "auth", "worm", "subledgers", "advanced-gl", "ai"],
      companyId: "prod-co",
      bookName: "Production Books",
      baseCurrency: "USD",
      legalName: "Production Corp",
    });
    const store = createAccountingStore(driver);
    const beforeWorm = Number((await driver.query("SELECT COUNT(*) AS count FROM worm_archives"))[0].count);
    const result = await createDemoCompany(driver, store, {
      asOf: AS_OF,
      validateReports: false,
      actorId: "demo-tester",
      actorRoles: ["system_admin"],
    });
    assert.equal(result.created, true);
    assert.equal(result.status.modules.auth, true);
    assert.equal(result.status.modules.worm, true);
    const wormRows = await driver.query("SELECT COUNT(*) AS count FROM worm_archives WHERE company_id = ?", [EXAMPLE_COMPANY_ID]);
    assert.equal(Number(wormRows[0].count), 0);
    assert.equal(Number((await driver.query("SELECT COUNT(*) AS count FROM worm_archives"))[0].count), beforeWorm);
    const companyRows = await driver.query("SELECT id, is_demo, worm_enabled FROM companies ORDER BY id");
    const demo = companyRows.find((row) => row.id === EXAMPLE_COMPANY_ID);
    assert.equal(Number(demo.is_demo), 1);
    assert.equal(Number(demo.worm_enabled), 0);
    const prod = companyRows.find((row) => row.id === "prod-co");
    assert.equal(Number(prod.is_demo), 0);
    assert.equal(prod !== undefined, true);
  });

  await withEngine("sqlite", t, async (driver) => {
    // Reserved identity already exists as a production company: must refuse.
    await initCoreBook(driver, {
      modules: ["multi-company", "subledgers"],
      companyId: EXAMPLE_COMPANY_ID,
      legalName: "Actual Production Company",
      bookName: "Actual Production Books",
      baseCurrency: "USD",
    });
    const store = createAccountingStore(driver);
    const before = await driver.query("SELECT id, legal_name, is_demo FROM companies WHERE id = ?", [EXAMPLE_COMPANY_ID]);
    await assert.rejects(
      () => createDemoCompany(driver, store, { asOf: AS_OF, validateReports: false }),
      (error) => error instanceof AccountingError && error.code === "E_CONFLICT",
    );
    await assert.rejects(
      () => resetDemoCompany(driver, store, { confirm: true, asOf: AS_OF }),
      (error) => error instanceof AccountingError && error.code === "E_CONFLICT",
    );
    await assert.rejects(
      () => removeDemoCompany(driver, store, { confirm: true }),
      (error) => error instanceof AccountingError && error.code === "E_CONFLICT",
    );
    const after = await driver.query("SELECT id, legal_name, is_demo FROM companies WHERE id = ?", [EXAMPLE_COMPANY_ID]);
    assert.deepEqual(after, before);
    const books = await driver.query("SELECT COUNT(*) AS count FROM books WHERE company_id = ?", [EXAMPLE_COMPANY_ID]);
    assert.equal(Number(books[0].count), 1);
  });
});

const OWNER_PASSWORD = ["Owner", "Pass", "123"].join("");
const OWNER_EMAIL = "owner@example.example";
const MISSING_EMAIL = "missing@example.example";

test("RC2 demo create rolls back failed auth-active seeding and retries cleanly", async (t) => {
  await withEngine("sqlite", t, async (driver) => {
    await initCoreBook(driver, {
      modules: ["multi-company", "auth"],
      companyId: "default",
      bookName: "Auth Books",
      legalName: "Auth Company",
      baseCurrency: "USD",
    });
    const auth = await (await import("../dist/auth.js")).createAccountingAuth({ driver });
    const owner = await auth.bootstrapOwner({
      email: OWNER_EMAIL,
      password: OWNER_PASSWORD,
      companyId: "default",
    });
    const store = createAccountingStore(driver);
    // Seeding completes, then membership assignment fails for an unknown email:
    // the whole demo company must be rolled back without touching auth/prod data.
    await assert.rejects(
      () => createDemoCompany(driver, store, {
        asOf: AS_OF,
        validateReports: false,
        actorId: owner.identity.id,
        actorRoles: ["company_owner"],
      }),
      (error) => error instanceof AccountingError && error.code === "E_AUTH_DENIED",
    );
    await assert.rejects(
      () => createDemoCompany(driver, store, {
        asOf: AS_OF,
        validateReports: false,
        actorId: owner.identity.id,
        actorRoles: ["system_admin"],
        assignEmail: MISSING_EMAIL,
      }),
      (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS",
    );
    const status = await demoStatus(driver);
    assert.equal(status.companyStatus, "absent");
    assert.equal(status.exists, false);
    for (const table of ["companies", "books", "accounts", "transactions", "invoices", "customers", "ai_proposals"]) {
      if (table === "companies") {
        const rows = await driver.query("SELECT COUNT(*) AS count FROM companies WHERE id = ?", [EXAMPLE_COMPANY_ID]);
        assert.equal(Number(rows[0].count), 0);
      } else {
        const rows = await driver.query(`SELECT COUNT(*) AS count FROM ${table} WHERE company_id = ?`, [EXAMPLE_COMPANY_ID]);
        assert.equal(Number(rows[0].count), 0);
      }
    }
    assert.equal((await driver.query("SELECT COUNT(*) AS count FROM users"))[0].count !== undefined, true);
    // Retry succeeds cleanly and grants the creator membership.
    const retry = await createDemoCompany(driver, store, {
      asOf: AS_OF,
      validateReports: false,
      actorId: owner.identity.id,
      actorRoles: ["system_admin"],
    });
    assert.equal(retry.created, true);
    assert.equal(retry.status.seeded, true);
    const memberships = await auth.membershipsForUser(owner.identity.id);
    assert.ok(memberships.some((entry) => entry.companyId === EXAMPLE_COMPANY_ID && entry.roles.includes("company_owner")));
    assert.equal(Number((await driver.query("SELECT COUNT(*) AS count FROM users"))[0].count), 1);
  });
});
