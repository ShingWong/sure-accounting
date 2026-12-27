// SPDX-License-Identifier: MIT
// Stage 2B payroll report tests: four sure-document reports, masked PII,
// banners/watermarks, closed-grammar guards, optional dispatch and pure
// render < 10 ms benchmark (SQL excluded).

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AccountingError,
  createAccountingStore,
  initCoreBook,
  openDriver,
} from "../../host-node/dist/index.js";
import {
  PAYROLL_REPORT_CATALOG,
  buildPayrollRegisterPayload,
  buildPayrollStubPayload,
  buildPayrollTaxSummaryPayload,
  buildSelfEmployedTaxPayload,
  getReportCatalog,
  parseRat,
  renderOptionalReport,
  renderPayrollReport,
} from "../dist/index.js";
import {
  ensurePiiEnv,
  seedMasterData,
  createCalculatedRun,
  setupPayroll,
} from "./stage2b-helpers.mjs";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-payroll-docs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function assertNoPlainPii(value, secrets = ["123-45-6789", "021000021", "000123456"]) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  for (const secret of secrets) {
    assert.equal(text.includes(secret), false, `plaintext PII leaked: ${secret}`);
  }
}

test("Stage 2B reports: catalog exposes 4 payroll reports and expected formats", () => {
  const catalog = getReportCatalog();
  assert.equal(catalog.length, 4);
  assert.equal(PAYROLL_REPORT_CATALOG.length, 4);
  assert.deepEqual(catalog.map((entry) => entry.type), [
    "payroll-stub",
    "payroll-register",
    "payroll-tax-summary",
    "self-employed-tax",
  ]);
  assert.deepEqual(catalog[0].formats, ["html", "json"]);
  for (const entry of catalog.slice(1)) {
    assert.deepEqual(entry.formats, ["html", "json", "csv"]);
    assert.equal(entry.requiresWorm, false);
  }
});

test("Stage 2B reports: stub masked PII, watermark/banner, guards and tamper rejection", async (t) => {
  ensurePiiEnv("11".repeat(32));
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "stub.db") });
  t.after(() => driver.close());
  const env = await setupPayroll(driver, { companyId: "stub-co" });
  const master = await seedMasterData(driver, env);
  const { run } = await createCalculatedRun(driver, env, master, { runNumber: "STUB-1" });
  const payload = await buildPayrollStubPayload(driver, {
    companyId: "stub-co",
    bookId: env.scope.bookId,
    runId: run.id,
    employeeId: master.employee.id,
    generatedAt: "2026-12-26T12:00:00.000Z",
  });
  assert.equal(payload.reportType, "payroll-stub");
  assert.equal(payload.employee.maskedSsn, "***-**-6789");
  assert.equal(payload.employee.maskedBank, "****3456");
  assert.equal(payload.banner, "CONTROLLED PREVIEW — NOT FOR OFFICIAL FILING");
  assert.equal(payload.watermark, "CONTROLLED PREVIEW");
  assertNoPlainPii(JSON.stringify(payload));
  const artifact = renderPayrollReport(payload, { format: "html" });
  assert.match(artifact.html, /Payroll Stub/i);
  assert.match(artifact.html, /\*\*\*-\*\*-6789/);
  assert.match(artifact.html, /\*\*\*\*3456/);
  assert.equal(artifact.content, artifact.html);
  assertNoPlainPii(artifact.html);
  const jsonArtifact = renderPayrollReport(payload, { format: "json" });
  const parsed = JSON.parse(jsonArtifact.json);
  assert.equal(parsed.reportType, "payroll-stub");
  assert.equal(parsed.guardStatus, "passed");
  assertNoPlainPii(jsonArtifact.json);
  assert.throws(
    () => renderPayrollReport(payload, { format: "csv" }),
    (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS",
  );
  const tampered = {
    ...payload,
    totals: { ...payload.totals, net: { num: "1", denom: "1" } },
  };
  assert.throws(
    () => renderPayrollReport(tampered, { format: "html" }),
    (error) => error instanceof AccountingError && error.code === "E_REPORT_GUARD",
  );
});

test("Stage 2B reports: register grouped by location, tip credit summary, CSV/JSON/guards and pure <10ms render", async (t) => {
  ensurePiiEnv("11".repeat(32));
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "register.db") });
  t.after(() => driver.close());
  const env = await setupPayroll(driver, { companyId: "reg-co" });
  const master = await seedMasterData(driver, env, { locationCode: "BTR", locationName: "Baton Rouge" });
  const { run } = await createCalculatedRun(driver, env, master, { runNumber: "REG-1" });
  const payload = await buildPayrollRegisterPayload(driver, {
    companyId: "reg-co",
    bookId: env.scope.bookId,
    runId: run.id,
    generatedAt: "2026-12-26T12:00:00.000Z",
  });
  assert.equal(payload.rows.length, 1);
  assert.equal(payload.groups.length, 1);
  assert.equal(payload.groups[0].locationCode, "BTR");
  assert.equal(payload.tipCreditSummary.note.includes("IRC §45B"), true);
  assert.equal(payload.banner, "CONTROLLED PREVIEW — NOT FOR OFFICIAL FILING");
  assertNoPlainPii(JSON.stringify(payload));
  const html = renderPayrollReport(payload, { format: "html" });
  assert.match(html.html, /Baton Rouge/);
  assert.match(html.html, /IRC §45B/);
  const csv = renderPayrollReport(payload, { format: "csv" });
  assert.match(csv.csv, /BTR/);
  assert.match(csv.csv, /E-001/);
  const json = renderPayrollReport(payload, { format: "json" });
  assert.equal(JSON.parse(json.json).groups.length, 1);
  assertNoPlainPii(json.json);
  const tampered = {
    ...payload,
    rows: [{ ...payload.rows[0], gross: { num: "1", denom: "1" } }],
  };
  assert.throws(
    () => renderPayrollReport(tampered, { format: "csv" }),
    (error) => error instanceof AccountingError && error.code === "E_REPORT_GUARD",
  );

  // Synthetic 100-row pure register render benchmark (no SQL in loop).
  const syntheticRows = Array.from({ length: 100 }, (_, index) => {
    const base = payload.rows[0];
    return {
      ...base,
      employeeId: `emp-${index}`,
      empNo: `E-${String(index).padStart(3, "0")}`,
      fullName: `Employee ${index}`,
      gross: { num: "860", denom: "1" },
      net: { num: "700", denom: "1" },
      eeTax: { num: "39", denom: "1" },
      grossDisplay: "860.00",
      netDisplay: "700.00",
      ytdGross: { num: "8600", denom: "1" },
    };
  });
  const syntheticPayload = {
    ...payload,
    rows: syntheticRows,
    groups: [
      {
        ...payload.groups[0],
        rows: syntheticRows,
        gross: { num: "86000", denom: "1" },
        net: { num: "70000", denom: "1" },
        eeTax: { num: "3900", denom: "1" },
      },
    ],
    totals: {
      ...payload.totals,
      gross: { num: "86000", denom: "1" },
      net: { num: "70000", denom: "1" },
      eeTax: { num: "3900", denom: "1" },
    },
  };
  const timings = [];
  let rendered;
  for (let runIndex = 0; runIndex < 5; runIndex += 1) {
    const start = process.hrtime.bigint();
    rendered = renderPayrollReport(syntheticPayload, { format: "html" });
    timings.push(Number(process.hrtime.bigint() - start) / 1e6);
  }
  timings.sort((a, b) => a - b);
  const median = timings[2];
  assert.ok(median < 10, `pure payroll register render median ${median.toFixed(2)}ms >= 10ms`);
  assert.match(rendered.html, /E-099/);
  t.diagnostic(`payroll register pure render median=${median.toFixed(3)}ms`);
});

test("Stage 2B reports: tax summary Form 941/LDR L-1/LWC SUTA/FUTA with preview banner", async (t) => {
  ensurePiiEnv("11".repeat(32));
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "tax-summary.db") });
  t.after(() => driver.close());
  const env = await setupPayroll(driver, { companyId: "taxsum-co" });
  const master = await seedMasterData(driver, env);
  const { run } = await createCalculatedRun(driver, env, master, { runNumber: "TAX-1" });
  const payload = await buildPayrollTaxSummaryPayload(driver, {
    companyId: "taxsum-co",
    bookId: env.scope.bookId,
    runId: run.id,
    generatedAt: "2026-12-26T12:00:00.000Z",
  });
  assert.equal(payload.banner, "PREVIEW WORKSHEET — NOT FOR OFFICIAL FILING");
  assert.equal(payload.rows.length, 9);
  assert.equal(payload.forms.FORM_941.length, 6);
  assert.equal(payload.forms.LDR_L1.length, 1);
  assert.equal(payload.forms.LWC_SUTA.length, 1);
  assert.equal(payload.forms.FUTA.length, 1);
  assert.equal(parseRat(payload.totals.employeeTax).num > 0n, true);
  assert.equal(parseRat(payload.totals.employerTax).num > 0n, true);
  assertNoPlainPii(JSON.stringify(payload));
  const html = renderPayrollReport(payload, { format: "html" });
  assert.match(html.html, /PREVIEW WORKSHEET — NOT FOR OFFICIAL FILING/);
  assert.match(html.html, /FORM_941|Form 941/i);
  const csv = renderPayrollReport(payload, { format: "csv" });
  assert.match(csv.csv, /FED_SS_EE/);
  assert.match(csv.csv, /LA_SUTA/);
  const json = renderPayrollReport(payload, { format: "json" });
  assert.equal(JSON.parse(json.json).reportType, "payroll-tax-summary");
  assertNoPlainPii(json.json);
  const tampered = {
    ...payload,
    totals: { ...payload.totals, employeeTax: { num: "1", denom: "1" } },
  };
  assert.throws(
    () => renderPayrollReport(tampered, { format: "json" }),
    (error) => error instanceof AccountingError && error.code === "E_REPORT_GUARD",
  );
});

test("Stage 2B reports: self-employed-tax works without payroll tables, Q1-Q4 and optional dispatch", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "se-report.db") });
  t.after(() => driver.close());
  const init = await initCoreBook(driver, {
    companyId: "se-only",
    legalName: "Solo Consulting LLC",
    bookName: "Solo Book",
    baseCurrency: "USD",
    modules: ["multi-company", "auth", "subledgers", "advanced-gl"],
  });
  const store = createAccountingStore(driver);
  const usd = await store.getDefaultCommodity("se-only");
  const mk = (code, name, accountType) =>
    store.createAccount({
      companyId: "se-only",
      bookId: init.bookId,
      code,
      name,
      accountType,
      commodityId: usd.id,
    });
  const cash = await mk("1000", "Cash", "ASSET");
  const income = await mk("4000", "Consulting Income", "INCOME");
  const expense = await mk("5000", "Operating Expense", "EXPENSE");
  const draws = await mk("3100", "Owner Draws", "EQUITY");
  const post = (description, splits) =>
    store.createTransaction({
      companyId: "se-only",
      bookId: init.bookId,
      currencyId: usd.id,
      postDate: "2026-06-15",
      description,
      status: "posted",
      splits,
    });
  await post("Income", [
    { accountId: cash.id, valueNum: 100000n, valueDenom: 1n },
    { accountId: income.id, valueNum: -100000n, valueDenom: 1n },
  ]);
  await post("Expense", [
    { accountId: expense.id, valueNum: 30000n, valueDenom: 1n },
    { accountId: cash.id, valueNum: -30000n, valueDenom: 1n },
  ]);
  await post("Draw", [
    { accountId: draws.id, valueNum: 10000n, valueDenom: 1n },
    { accountId: cash.id, valueNum: -10000n, valueDenom: 1n },
  ]);
  const payload = await buildSelfEmployedTaxPayload(driver, {
    companyId: "se-only",
    bookId: init.bookId,
    taxYear: 2026,
    filingStatus: "single",
    generatedAt: "2026-12-26T12:00:00.000Z",
  });
  assert.equal(payload.banner, "ESTIMATE ONLY — CONSULT CPA");
  assert.equal(payload.disclaimer, "ESTIMATE ONLY — CONSULT CPA");
  assert.equal(payload.quarterlyRows.length, 4);
  assert.equal(payload.summary.scheduleCNetProfit.num, "70000");
  assert.equal(payload.summary.ownerDraws.num, "10000");
  const html = renderPayrollReport(payload, { format: "html" });
  assert.match(html.html, /ESTIMATE ONLY — CONSULT CPA/);
  assert.match(html.html, /Schedule C Net Profit/);
  assert.match(html.html, /Q1/);
  const csv = renderPayrollReport(payload, { format: "csv" });
  assert.match(csv.csv, /Q4/);
  const json = renderPayrollReport(payload, { format: "json" });
  assert.equal(JSON.parse(json.json).quarterlyRows.length, 4);
  const tampered = {
    ...payload,
    quarterlyRows: [
      ...payload.quarterlyRows.slice(0, 3),
      { ...payload.quarterlyRows[3], amount: { num: "1", denom: "1" } },
    ],
  };
  assert.throws(
    () => renderPayrollReport(tampered, { format: "html" }),
    (error) => error instanceof AccountingError && error.code === "E_REPORT_GUARD",
  );

  const optional = await renderOptionalReport(
    "self-employed-tax",
    { taxYear: "2026", filingStatus: "single" },
    { companyId: "se-only", bookId: init.bookId, driver, format: "json" },
  );
  assert.ok(optional);
  assert.equal(optional.format, "json");
  assert.equal(optional.jsonData.quarterlyRows.length, 4);
  const missing = await renderOptionalReport("unknown-report", {}, {
    companyId: "se-only",
    bookId: init.bookId,
    driver,
    format: "json",
  });
  assert.equal(missing, null);
});
