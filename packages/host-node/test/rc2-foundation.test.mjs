// SPDX-License-Identifier: MIT
// RC2 foundation tests: companies.is_demo + company_branding DDL/migrations,
// orphaned-book company backfill, company management, schema idempotency and
// production data non-destructiveness across SQLite, Turso and PostgreSQL.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  AccountingError,
  applySchema,
  createAccountingStore,
  createCompany,
  initCoreBook,
  listCompanies,
  schemaStatus,
} from "../dist/index.js";
import { getBranding, setBranding, upsertBranding } from "../dist/branding.js";
import { ENGINES, withEngine } from "./engine-helpers.mjs";

function serializeRow(row) {
  return JSON.stringify(row, (_key, value) => (typeof value === "bigint" ? value.toString() : value));
}

async function companyChecksum(driver, companyId) {
  const tables = ["books", "commodities", "accounts", "transactions", "splits", "accounting_periods", "metadata_slots"];
  const hash = createHash("sha256");
  const mark = driver.engineName === "postgres" ? "$1" : "?";
  for (const table of tables) {
    const rows = await driver.query(
      `SELECT * FROM ${table} WHERE company_id = ${mark} ORDER BY id`,
      [companyId],
    );
    hash.update(table);
    for (const row of rows) hash.update(serializeRow(row));
  }
  return hash.digest("hex");
}

async function runFoundationScenario(engine, t) {
  return withEngine(engine, t, async (driver) => {
    // Existing simple-profile production book (core 7 tables, no companies table).
    const init = await initCoreBook(driver, {
      profile: "simple",
      companyId: "prod-co",
      bookName: "Prod Books",
      baseCurrency: "EUR",
      legalName: "Prod Legal",
    });
    assert.equal(init.tables.length, 7);
    assert.equal(init.companiesModuleEnabled, false);
    const store = createAccountingStore(driver);
    const eur = await store.getDefaultCommodity("prod-co");
    const cash = await store.createAccount({
      companyId: "prod-co",
      bookId: init.bookId,
      code: "1010",
      name: "Cash",
      accountType: "BANK",
      commodityId: eur.id,
    });
    const equity = await store.createAccount({
      companyId: "prod-co",
      bookId: init.bookId,
      code: "3010",
      name: "Equity",
      accountType: "EQUITY",
      commodityId: eur.id,
    });
    await store.createTransaction({
      companyId: "prod-co",
      bookId: init.bookId,
      currencyId: eur.id,
      postDate: "2026-01-02",
      description: "Production opening entry",
      status: "posted",
      idempotencyKey: "prod:open:1",
      createdBy: "owner",
      postedBy: "owner",
      splits: [
        { accountId: cash.id, valueNum: 500000n, valueDenom: 100n, quantityNum: 500000n, quantityDenom: 100n },
        { accountId: equity.id, valueNum: -500000n, valueDenom: 100n, quantityNum: -500000n, quantityDenom: 100n },
      ],
    });
    const before = await companyChecksum(driver, "prod-co");

    // Applying additive modules creates companies/company_branding and backfills
    // the orphaned books.company_id row without touching ledger rows.
    const rendered = await applySchema(driver, { modules: ["multi-company", "subledgers", "advanced-gl", "ai"] });
    assert.equal(rendered.tables.length, 29);
    assert.ok(rendered.tables.includes("company_branding"));
    assert.ok(!rendered.tables.includes("users"));
    assert.ok(!rendered.tables.includes("worm_archives"));
    const companies = await listCompanies(driver);
    const prod = companies.find((entry) => entry.id === "prod-co");
    assert.ok(prod, "orphaned books.company_id must be backfilled into companies");
    assert.equal(prod.name, "Prod Books");
    assert.equal(prod.baseCurrency, "EUR");
    assert.equal(prod.isDemo, false);
    assert.equal(prod.fiscalYearStartMonth, 1);
    const status = await schemaStatus(driver, { profile: "all" });
    assert.ok(status.actualTables.length >= 29);
    assert.ok(status.actualTables.includes("company_branding"));
    const after = await companyChecksum(driver, "prod-co");
    assert.equal(after, before);

    // Idempotent re-apply does not duplicate companies or alter production rows.
    await applySchema(driver, { modules: ["multi-company", "subledgers", "advanced-gl", "ai"] });
    assert.equal((await listCompanies(driver)).filter((entry) => entry.id === "prod-co").length, 1);
    assert.equal(await companyChecksum(driver, "prod-co"), before);
    const columns = await driver.query(
      driver.engineName === "postgres"
        ? "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'companies' ORDER BY column_name"
        : 'PRAGMA table_info("companies")',
    );
    assert.ok(columns.some((row) => String(row.column_name ?? row.name) === "is_demo"));

    // Company management: validated id/slug/fiscal month, no overwrite.
    const created = await createCompany(driver, {
      id: "second-co",
      slug: "second-co",
      legalName: "Second Company",
      baseCurrency: "GBP",
      fiscalYearStartMonth: 4,
      bookName: "Second Book",
    });
    assert.equal(created.company.id, "second-co");
    assert.equal(created.company.baseCurrency, "GBP");
    assert.equal(created.company.fiscalYearStartMonth, 4);
    assert.equal(created.company.isDemo, false);
    assert.ok(created.bookId);
    assert.ok((await listCompanies(driver)).some((entry) => entry.id === "second-co"));
    await assert.rejects(
      () => createCompany(driver, { id: "second-co", slug: "second-co", legalName: "Overwrite" }),
      (error) => error instanceof AccountingError && error.code === "E_CONFLICT",
    );
    await assert.rejects(
      () => createCompany(driver, { id: "prod-co", slug: "prod-co-2", legalName: "Overwrite" }),
      (error) => error instanceof AccountingError && error.code === "E_CONFLICT",
    );
    await assert.rejects(
      () => createCompany(driver, { id: "Bad Slug", slug: "bad slug", legalName: "Bad" }),
      (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS",
    );
    await assert.rejects(
      () => createCompany(driver, { id: "fiscal-bad", slug: "fiscal-bad", legalName: "Bad", fiscalYearStartMonth: 13 }),
      (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS",
    );
    assert.equal(await companyChecksum(driver, "prod-co"), before);

    // company_branding: one row per company, defaults/fallbacks and optimistic versions.
    const defaults = await setBranding(driver, { companyId: "prod-co", displayName: "Prod Display" });
    assert.equal(defaults.legalName, "Prod Books");
    assert.equal(defaults.version, 1);
    const updated = await upsertBranding(driver, {
      companyId: "prod-co",
      expectedVersion: 1,
      accentColor: "#AABBCC",
      invoiceFooter: "Synthetic footer",
    });
    assert.equal(updated.version, 2);
    assert.equal(updated.accentColor, "#aabbcc");
    assert.equal(updated.invoiceFooter, "Synthetic footer");
    const brandingRows = await driver.query(
      `SELECT COUNT(*) AS count FROM company_branding WHERE company_id = ${driver.engineName === "postgres" ? "$1" : "?"}`,
      ["prod-co"],
    );
    assert.equal(Number(brandingRows[0].count), 1);
    await assert.rejects(
      () => setBranding(driver, { companyId: "prod-co", expectedVersion: 1, displayName: "Stale" }),
      (error) => error instanceof AccountingError && error.code === "E_CONFLICT",
    );
    await assert.rejects(
      () => setBranding(driver, { companyId: "prod-co", accentColor: "red" }),
      (error) => error instanceof AccountingError && error.code === "E_BRANDING_INVALID",
    );
    const read = await getBranding(driver, { companyId: "prod-co" });
    assert.equal(read.displayName, "Prod Display");
    assert.equal(read.legalName, "Prod Books");
  });
}

for (const engine of ENGINES) {
  test(`RC2 schema backfill, company management and branding foundation (${engine})`, async (t) => {
    await runFoundationScenario(engine, t);
  });
}
