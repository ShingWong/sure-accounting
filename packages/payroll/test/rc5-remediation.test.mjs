// SPDX-License-Identifier: MIT
// REV-RC5-002 / REV-RC5-003 regressions: constructive-receipt tax-year
// invariant, multi-year registry, official 2027 golden vectors, cap crossing,
// self-employed 2027 and full January 2027 end-to-end payroll run.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDriver } from "../../host-node/dist/index.js";
import {
  AccountingError,
  FEDERAL_GOLDEN_VECTORS_2027,
  FEDERAL_INCOME_TAX_BRACKETS_2027,
  FEDERAL_STANDARD_DEDUCTION_2027,
  FICA_2027,
  FLSA_2027,
  LDR_R1306_2027,
  LOUISIANA_GOLDEN_VECTORS_2027,
  PUB15T_2027,
  PUB15T_2027_SOURCE,
  SUPPORTED_TAX_YEARS,
  TAX_RULE_VERSION_2027,
  TAX_TABLES_2026,
  TAX_TABLES_2027,
  TAX_YEAR_2027,
  ZERO,
  add,
  buildPayrollRegisterPayload,
  buildPayrollTaxSummaryPayload,
  buildSelfEmployedTaxPayload,
  calculateFederalIncomeTax,
  calculateLouisianaWithholding,
  calculatePayrollLine,
  calculateSelfEmployedTax,
  createTaxParamsSnapshot,
  getTaxTablesForYear,
  parseRat,
  renderPayrollReport,
} from "../dist/index.js";
import {
  KEY_A,
  createCalculatedRun,
  ensurePiiEnv,
  runPtx,
  seedMasterData,
  setupPayroll,
} from "./stage2b-helpers.mjs";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-payroll-rc5-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function ratEq(actual, expected) {
  const a = parseRat(actual, "actual");
  const b = parseRat(expected, "expected");
  return a.num * b.denom === b.num * a.denom;
}

function assertRat(actual, expected, message) {
  assert.equal(ratEq(actual, expected), true, message ?? `${String(actual)} != ${expected}`);
}

function taxLine(result, code) {
  const entry = result.taxLines.find((line) => line.taxCode === code);
  assert.ok(entry, `missing tax line ${code}`);
  return entry;
}

test("REV-RC5-003: 2027 official source pins, registry, tables and hand-worked golden vectors", () => {
  assert.deepEqual([...SUPPORTED_TAX_YEARS], [2026, 2027]);
  assert.equal(getTaxTablesForYear(2026), TAX_TABLES_2026);
  assert.equal(getTaxTablesForYear(2027), TAX_TABLES_2027);
  assert.equal(TAX_RULE_VERSION_2027, "2027-us-la-v1");
  assert.equal(TAX_YEAR_2027, 2027);
  assert.equal(TAX_TABLES_2027.taxRuleVersion, "2027-us-la-v1");
  assert.equal(TAX_TABLES_2027.taxYear, 2027);

  // Official primary-source pins.
  assert.equal(PUB15T_2027_SOURCE.url, "https://www.irs.gov/pub/irs-pdf/p15t.pdf");
  assert.match(PUB15T_2027_SOURCE.publication, /Publication 15-T \(2027\)/);
  assert.equal(PUB15T_2027_SOURCE.effective, "2027-01-01");
  assert.equal(PUB15T_2027_SOURCE.retrieved, "2026-12-27");
  assert.match(PUB15T_2027.worksheet1A.noStep2DeductionMarriedJoint, /^12900$/);
  assert.match(PUB15T_2027.worksheet1A.noStep2DeductionOther, /^8600$/);
  assert.match(PUB15T_2027.worksheet1A.step2Deduction, /^0$/);
  assert.equal(
    FEDERAL_INCOME_TAX_BRACKETS_2027.source.url,
    "https://www.irs.gov/pub/irs-drop/rp-26-35.pdf",
  );
  assert.match(FEDERAL_INCOME_TAX_BRACKETS_2027.source.publication, /Revenue Procedure 2026-35/);
  assert.equal(FEDERAL_INCOME_TAX_BRACKETS_2027.source.retrieved, "2026-12-27");
  assert.equal(FICA_2027.socialSecurityWageCap, "192300");
  assert.equal(FICA_2027.socialSecurityRate, "0.062");
  assert.equal(FICA_2027.medicareRate, "0.0145");
  assert.equal(FICA_2027.additionalMedicareRate, "0.009");
  assert.equal(FLSA_2027.default401kTradAnnualLimit, "25500");
  assert.equal(FLSA_2027.federalMinimumWage, "7.25");
  assert.equal(FLSA_2027.fullTipCreditCashWage, "2.13");
  assert.equal(LDR_R1306_2027.provisional, true);
  assert.equal(
    LDR_R1306_2027.provisionalReason,
    "LDR Form R-1306 (2027) not yet published as of 2026-12-27; carrying 2026 R-1306 standard deductions pending LDR release",
  );
  assert.equal(LDR_R1306_2027.employerWithholdingRate, "0.0309");
  assert.equal(LDR_R1306_2027.individualIncomeTaxRate, "0.03");
  assert.deepEqual({ ...LDR_R1306_2027.standardDeductions }, {
    single: "12875",
    married_joint: "25750",
    head_of_household: "25750",
    none: "0",
  });

  // 2027 standard deductions from Rev. Proc. 2026-35.
  assert.equal(FEDERAL_STANDARD_DEDUCTION_2027.single, "16600");
  assert.equal(FEDERAL_STANDARD_DEDUCTION_2027.married_joint, "33200");
  assert.equal(FEDERAL_STANDARD_DEDUCTION_2027.married_separate, "16600");
  assert.equal(FEDERAL_STANDARD_DEDUCTION_2027.head_of_household, "24925");
  assert.equal(FEDERAL_STANDARD_DEDUCTION_2027.none, "0");

  // Every row of the 2027 Pub 15-T tables is pinned per filing status/table.
  assert.deepEqual(
    PUB15T_2027.tables.standard.married_joint.map((row) => [row.atLeast, row.butLess, row.base, row.rate]),
    [
      ["0", "20300", "0", "0"],
      ["20300", "45900", "0", "0.10"],
      ["45900", "124350", "2560", "0.12"],
      ["124350", "238550", "11974", "0.22"],
      ["238550", "436950", "37098", "0.24"],
      ["436950", "549400", "84714", "0.32"],
      ["549400", "813950", "120698", "0.35"],
      ["813950", null, "213290.50", "0.37"],
    ],
  );
  assert.deepEqual(
    PUB15T_2027.tables.standard.single.map((row) => [row.atLeast, row.butLess, row.base, row.rate]),
    [
      ["0", "8000", "0", "0"],
      ["8000", "20800", "0", "0.10"],
      ["20800", "60025", "1280", "0.12"],
      ["60025", "117125", "5987", "0.22"],
      ["117125", "216325", "18549", "0.24"],
      ["216325", "272550", "42357", "0.32"],
      ["272550", "669375", "60349", "0.35"],
      ["669375", null, "199237.75", "0.37"],
    ],
  );
  assert.deepEqual(
    PUB15T_2027.tables.standard.head_of_household.map((row) => [row.atLeast, row.butLess, row.base, row.rate]),
    [
      ["0", "16325", "0", "0"],
      ["16325", "34575", "0", "0.10"],
      ["34575", "85975", "1825", "0.12"],
      ["85975", "125425", "7993", "0.22"],
      ["125425", "224625", "16672", "0.24"],
      ["224625", "280875", "40480", "0.32"],
      ["280875", "677675", "58480", "0.35"],
      ["677675", null, "197360", "0.37"],
    ],
  );
  assert.deepEqual(
    PUB15T_2027.tables.step2.single.map((row) => [row.atLeast, row.butLess, row.base, row.rate]),
    [
      ["0", "8300", "0", "0"],
      ["8300", "14700", "0", "0.10"],
      ["14700", "34313", "640", "0.12"],
      ["34313", "62863", "2993.50", "0.22"],
      ["62863", "112463", "9274.50", "0.24"],
      ["112463", "140575", "21178.50", "0.32"],
      ["140575", "338988", "30174.50", "0.35"],
      ["338988", null, "99618.88", "0.37"],
    ],
  );

  // Hand-worked golden vectors against the official 2027 tables.
  assert.equal(FEDERAL_GOLDEN_VECTORS_2027.length, 5);
  for (const vector of FEDERAL_GOLDEN_VECTORS_2027) {
    const result = calculateFederalIncomeTax({
      wagesPerPeriod: vector.wagesPerPeriod,
      periodsPerYear: vector.periodsPerYear,
      filingStatus: vector.filingStatus,
      step2Higher: vector.step2Higher,
      step3Dependents: vector.step3Dependents,
      step4aOtherIncome: vector.step4aOtherIncome,
      step4bDeductions: vector.step4bDeductions,
      extraWithholding: vector.extraWithholding,
      taxYear: 2027,
    });
    assertRat(result.withholding, vector.expectedWithholding, vector.id);
  }
  for (const vector of LOUISIANA_GOLDEN_VECTORS_2027) {
    const result = calculateLouisianaWithholding({
      wagesPerPeriod: vector.wagesPerPeriod,
      periodsPerYear: vector.periodsPerYear,
      filingStatus: vector.filingStatus,
      taxYear: 2027,
    });
    assertRat(result.withholding, vector.expectedWithholding, vector.id);
  }

  // Snapshot provenance carries provisional Louisiana status for 2027.
  const snapshot2027 = createTaxParamsSnapshot({
    taxYear: 2027,
    generatedAt: "2026-12-27T00:00:00.000Z",
    sutaRateBps: 315,
  });
  assert.equal(snapshot2027.taxRuleVersion, "2027-us-la-v1");
  assert.equal(snapshot2027.taxYear, 2027);
  assert.equal(snapshot2027.louisiana.provisional, true);
  assert.equal(
    snapshot2027.louisiana.provisionalReason,
    "LDR Form R-1306 (2027) not yet published as of 2026-12-27; carrying 2026 R-1306 standard deductions pending LDR release",
  );
  assert.equal(snapshot2027.suta.rateBps, 315);
  assert.equal(Object.isFrozen(snapshot2027), true);
  assert.equal(Object.isFrozen(snapshot2027.federal.tables.standard.single[0]), true);
  assert.equal(createTaxParamsSnapshot().taxYear, 2026);

  // Negative guards for unsupported years.
  for (const badYear of [2025, 2028]) {
    assert.throws(
      () => getTaxTablesForYear(badYear),
      (error) =>
        error instanceof AccountingError &&
        error.code === "E_PAYROLL_UNSUPPORTED_SCENARIO" &&
        error.httpStatus === 422 &&
        error.details?.taxYear === badYear &&
        Array.isArray(error.details?.supported) &&
        error.details.supported.includes(2026) &&
        error.details.supported.includes(2027),
    );
    assert.throws(
      () =>
        calculatePayrollLine({
          payType: "hourly",
          rate: "20",
          regularHours: "40",
          periodsPerYear: 26,
          taxYear: badYear,
        }),
      (error) => error.code === "E_PAYROLL_UNSUPPORTED_SCENARIO" && error.httpStatus === 422,
    );
    assert.throws(
      () =>
        calculateSelfEmployedTax({
          netSelfEmploymentIncome: "100000",
          workState: "LA",
          taxYear: badYear,
        }),
      (error) => error.code === "E_PAYROLL_UNSUPPORTED_SCENARIO" && error.httpStatus === 422,
    );
  }
});

test("REV-RC5-003: 2027 OASDI and 401(k) cap crossing does not stop at 2026 caps", () => {
  // 2026 OASDI cap was 184,500; 2027 cap is 192,300. With $184,500 prior YTD
  // and $10,000 current gross, 2027 SS taxable wages are $7,800 -> $483.60.
  const ss = calculatePayrollLine({
    payType: "hourly",
    rate: "20",
    regularHours: "500",
    periodsPerYear: 26,
    taxYear: 2027,
    priorYtd: {
      gross: "184500",
      fitWages: "184500",
      ssWages: "184500",
      medicareWages: "184500",
      additionalMedicareWages: "184500",
      futaWages: "6900",
      sutaWages: "6900",
      laWages: "184500",
    },
  });
  assert.equal(ss.taxYear, 2027);
  assert.equal(ss.taxRuleVersion, "2027-us-la-v1");
  assertRat(taxLine(ss, "FED_SS_EE").taxableWages, "7800");
  assertRat(taxLine(ss, "FED_SS_EE").taxAmount, "483.60");
  assertRat(taxLine(ss, "FED_SS_ER").taxAmount, "483.60");

  // 2026 401(k) limit was 24,500; 2027 limit is 25,500. With $24,500 prior
  // YTD, a $1,000 election is fully allowed (not truncated to $0).
  const k401From2026Cap = calculatePayrollLine({
    payType: "hourly",
    rate: "20",
    regularHours: "100",
    periodsPerYear: 26,
    taxYear: 2027,
    priorYtd: { traditional401k: "24500" },
    deductions: [
      {
        code: "401K",
        category: "401k_trad",
        mode: "fixed",
        value: "1000",
        exemptFit: true,
      },
    ],
  });
  assertRat(k401From2026Cap.deductions[0].amount, "1000");

  const k401Exact = calculatePayrollLine({
    payType: "hourly",
    rate: "20",
    regularHours: "100",
    periodsPerYear: 26,
    taxYear: 2027,
    priorYtd: { traditional401k: "25000" },
    deductions: [
      {
        code: "401K",
        category: "401k_trad",
        mode: "fixed",
        value: "1000",
        exemptFit: true,
      },
    ],
  });
  assertRat(k401Exact.deductions[0].amount, "500");
});

test("REV-RC5-003: 2027 self-employed tax uses 2027 deductions, brackets, SS cap and Q1-Q4 dates", () => {
  const se = calculateSelfEmployedTax({
    netSelfEmploymentIncome: "200000",
    filingStatus: "single",
    workState: "LA",
    taxYear: 2027,
  });
  assert.equal(se.taxYear, 2027);
  assert.equal(se.taxRuleVersion, "2027-us-la-v1");
  assert.equal(se.louisianaProvisional, true);
  assert.match(se.louisianaProvisionalReason, /LDR Form R-1306 \(2027\) not yet published as of 2026-12-27/);
  assertRat(se.rate, "0.03");
  assertRat(se.standardDeduction, "12875");
  assertRat(se.taxableIncome, "187125");
  assertRat(se.louisianaIncomeTax, "5613.75");
  assertRat(se.estimatedTax, "5613.75");
  assertRat(se.seBase, "184700");
  // seBase 184,700 is above the 2026 cap (184,500) and below the 2027 cap
  // (192,300): 184,700 * 12.4% = 22,902.80.
  assertRat(se.ssTax, "22902.80");
  assertRat(se.medicareTax, "5356.30");
  assertRat(se.additionalMedicareTax, "0");
  assertRat(se.seTaxTotal, "28259.10");
  assertRat(se.halfSeDeduction, "14129.55");
  assertRat(se.federalAgi, "185870.45");
  assertRat(se.federalStandardDeduction, "16600");
  assertRat(se.federalTaxableIncome, "169270.45");
  // 18,549 + 24% * (169,270.45 - 109,125) = 32,983.908 -> 32,983.91.
  assertRat(se.federalIncomeTax, "32983.91");
  assertRat(se.totalEstimatedTax, "66856.76");
  assert.deepEqual(
    se.quarterlyInstallments.map((item) => [item.quarter, item.dueDate]),
    [
      ["Q1", "2027-04-15"],
      ["Q2", "2027-06-15"],
      ["Q3", "2027-09-15"],
      ["Q4", "2028-01-15"],
    ],
  );
  for (const installment of se.quarterlyInstallments) {
    assertRat(installment.amount, "16714.19");
  }

  const married = calculateSelfEmployedTax({
    netSelfEmploymentIncome: "100000",
    filingStatus: "married_joint",
    taxYear: 2027,
  });
  assertRat(married.standardDeduction, "25750");
  assertRat(married.federalStandardDeduction, "33200");
  assert.equal(married.louisianaProvisional, true);

  const hoh = calculateSelfEmployedTax({
    netSelfEmploymentIncome: "100000",
    filingStatus: "head_of_household",
    taxYear: 2027,
  });
  assertRat(hoh.federalStandardDeduction, "24925");
});

test("REV-RC5-002: createRun/updateRun enforce taxYear === year(payDate) and calculate/post guards fail closed", async (t) => {
  ensurePiiEnv(KEY_A);
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "tax-year-guard.db") });
  t.after(() => driver.close());
  const env = await setupPayroll(driver, { companyId: "guard-co" });
  const master = await seedMasterData(driver, env, { empNo: "E-GUARD" });
  const line = { employeeId: master.employee.id, regularHours: "40", otHours: "0" };

  // createRun mismatch rejected 400 E_CLI_ARGS.
  await assert.rejects(
    () =>
      runPtx(driver, env.scope, "clerk-1", (ctx) =>
        env.payroll.createRun(ctx, {
          scheduleId: master.schedule.id,
          runNumber: "GUARD-CREATE-BAD",
          periodStart: "2026-12-28",
          periodEnd: "2027-01-10",
          payDate: "2027-01-08",
          taxYear: 2026,
          lines: [line],
        }),
      ),
    (error) =>
      error instanceof AccountingError &&
      error.code === "E_CLI_ARGS" &&
      /taxYear must match payDate calendar year/.test(error.message),
  );

  const created = await runPtx(driver, env.scope, "clerk-1", (ctx) =>
    env.payroll.createRun(ctx, {
      scheduleId: master.schedule.id,
      runNumber: "GUARD-ROLL",
      periodStart: "2026-12-21",
      periodEnd: "2026-12-27",
      payDate: "2026-12-31",
      lines: [line],
    }),
  );
  assert.equal(created.taxYear, 2026);
  assert.equal(created.taxRuleVersion, "2026-us-la-v1");

  // updateRun explicit mismatch rejected.
  await assert.rejects(
    () =>
      runPtx(driver, env.scope, "clerk-1", (ctx) =>
        env.payroll.updateRun(ctx, {
          id: created.id,
          payDate: "2027-01-08",
          taxYear: 2026,
        }),
      ),
    (error) =>
      error instanceof AccountingError &&
      error.code === "E_CLI_ARGS" &&
      /taxYear must match payDate calendar year/.test(error.message),
  );
  const still2026 = await env.payroll.getRun({ ...env.scope, id: created.id });
  assert.equal(still2026.payDate, "2026-12-31");
  assert.equal(still2026.taxYear, 2026);

  // updateRun payDate-only auto-updates taxYear and rule version.
  const rolled = await runPtx(driver, env.scope, "clerk-1", (ctx) =>
    env.payroll.updateRun(ctx, { id: created.id, payDate: "2027-01-08" }),
  );
  assert.equal(rolled.payDate, "2027-01-08");
  assert.equal(rolled.taxYear, 2027);
  assert.equal(rolled.taxRuleVersion, "2027-us-la-v1");

  // Defense-in-depth: tampered calculated path fails before YTD/tax writes.
  const draft = await runPtx(driver, env.scope, "clerk-1", (ctx) =>
    env.payroll.createRun(ctx, {
      scheduleId: master.schedule.id,
      runNumber: "GUARD-CALC-TAMPER",
      periodStart: "2026-12-21",
      periodEnd: "2026-12-27",
      payDate: "2026-12-31",
      lines: [line],
    }),
  );
  const txBeforeCalc = Number((await driver.query("SELECT COUNT(*) AS n FROM transactions"))[0].n);
  await driver.execute("UPDATE payroll_runs SET pay_date = ? WHERE id = ?", [
    "2027-01-08",
    draft.id,
  ]);
  await assert.rejects(
    () => runPtx(driver, env.scope, "clerk-1", (ctx) => env.payroll.calculateRun(ctx, draft.id)),
    (error) =>
      error instanceof AccountingError &&
      error.code === "E_CLI_ARGS" &&
      /taxYear must match payDate calendar year/.test(error.message),
  );
  assert.equal(Number((await driver.query("SELECT COUNT(*) AS n FROM transactions"))[0].n), txBeforeCalc);
  assert.equal(
    Number(
      (await driver.query("SELECT COUNT(*) AS n FROM payroll_run_tax_lines WHERE run_id = ?", [
        draft.id,
      ]))[0].n,
    ),
    0,
  );

  // Defense-in-depth: tampered approved path fails before GL posting.
  const tamperPost = await runPtx(driver, env.scope, "clerk-1", (ctx) =>
    env.payroll.createRun(ctx, {
      scheduleId: master.schedule.id,
      runNumber: "GUARD-POST-TAMPER",
      periodStart: "2026-12-21",
      periodEnd: "2026-12-27",
      payDate: "2026-12-31",
      lines: [line],
    }),
  );
  await runPtx(driver, env.scope, "clerk-1", (ctx) => env.payroll.calculateRun(ctx, tamperPost.id));
  await driver.execute("UPDATE payroll_runs SET pay_date = ? WHERE id = ?", [
    "2027-01-08",
    tamperPost.id,
  ]);
  await assert.rejects(
    () => runPtx(driver, env.scope, "approver-1", (ctx) => env.payroll.approveRun(ctx, tamperPost.id)),
    (error) =>
      error instanceof AccountingError &&
      error.code === "E_CLI_ARGS" &&
      /taxYear must match payDate calendar year/.test(error.message),
  );
  await driver.execute("UPDATE payroll_runs SET pay_date = ? WHERE id = ?", [
    "2026-12-31",
    tamperPost.id,
  ]);
  await runPtx(driver, env.scope, "approver-1", (ctx) => env.payroll.approveRun(ctx, tamperPost.id));
  await driver.execute("UPDATE payroll_runs SET pay_date = ? WHERE id = ?", [
    "2027-01-08",
    tamperPost.id,
  ]);
  const txBeforePost = Number((await driver.query("SELECT COUNT(*) AS n FROM transactions"))[0].n);
  await assert.rejects(
    () => runPtx(driver, env.scope, "approver-1", (ctx) => env.payroll.postRun(ctx, tamperPost.id)),
    (error) =>
      error instanceof AccountingError &&
      error.code === "E_CLI_ARGS" &&
      /taxYear must match payDate calendar year/.test(error.message),
  );
  assert.equal(Number((await driver.query("SELECT COUNT(*) AS n FROM transactions"))[0].n), txBeforePost);
  const postRow = (await driver.query("SELECT accounting_status FROM payroll_runs WHERE id = ?", [
    tamperPost.id,
  ]))[0];
  assert.equal(String(postRow.accounting_status), "approved");
});

test("REV-RC5-003: full January 2027 payroll run isolates prior YTD, posts balanced GL, NACHA and reports", async (t) => {
  ensurePiiEnv(KEY_A);
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "jan-2027.db") });
  t.after(() => driver.close());
  const env = await setupPayroll(driver, { companyId: "jan27-co" });
  const master = await seedMasterData(driver, env, {
    empNo: "E-JAN27",
    hireDate: "2026-01-01",
    rate: "20",
    filingStatus: "single",
    laFilingStatus: "single",
  });

  // Post a December 2026 run first.
  const dec = await createCalculatedRun(driver, env, master, {
    clerk: "clerk-1",
    approver: "approver-1",
    runNumber: "PR-2026-DEC",
    periodStart: "2026-12-21",
    periodEnd: "2026-12-27",
    payDate: "2026-12-31",
    lines: [{ employeeId: master.employee.id, regularHours: "40", otHours: "0" }],
  });
  assert.equal(dec.posted.run.taxYear, 2026);
  assert.equal(dec.posted.run.taxRuleVersion, "2026-us-la-v1");
  assert.equal(dec.posted.run.accountingStatus, "posted");

  // Create/calculate/approve/post January 2027 run.
  const janDraft = await runPtx(driver, env.scope, "clerk-1", (ctx) =>
    env.payroll.createRun(ctx, {
      scheduleId: master.schedule.id,
      runNumber: "PR-2027-JAN",
      periodStart: "2026-12-28",
      periodEnd: "2027-01-10",
      payDate: "2027-01-15",
      lines: [{ employeeId: master.employee.id, regularHours: "80", otHours: "0" }],
    }),
  );
  assert.equal(janDraft.taxYear, 2027);
  assert.equal(janDraft.taxRuleVersion, "2027-us-la-v1");

  const calculated = await runPtx(driver, env.scope, "clerk-1", (ctx) =>
    env.payroll.calculateRun(ctx, janDraft.id),
  );
  assert.equal(calculated.accountingStatus, "calculated");
  assert.equal(calculated.taxYear, 2027);
  assert.equal(calculated.taxRuleVersion, "2027-us-la-v1");
  assert.equal(calculated.taxParamsSnapshot.taxYear, 2027);
  assert.equal(calculated.taxParamsSnapshot.taxRuleVersion, "2027-us-la-v1");
  assert.equal(calculated.taxParamsSnapshot.louisiana.provisional, true);
  assert.equal(
    calculated.taxParamsSnapshot.louisiana.provisionalReason,
    "LDR Form R-1306 (2027) not yet published as of 2026-12-27; carrying 2026 R-1306 standard deductions pending LDR release",
  );
  assert.ok(calculated.taxLines.length > 0);
  for (const line of calculated.taxLines) {
    assertRat(line.priorYtdWages, "0", `priorYtd for ${line.taxCode}`);
  }
  assert.equal(calculated.lines.length, 1);
  assertRat(calculated.lines[0].ytdGross, calculated.lines[0].gross);

  const approved = await runPtx(driver, env.scope, "approver-1", (ctx) =>
    env.payroll.approveRun(ctx, janDraft.id),
  );
  assert.equal(approved.accountingStatus, "approved");
  const posted = await runPtx(driver, env.scope, "approver-1", (ctx) =>
    env.payroll.postRun(ctx, janDraft.id),
  );
  assert.equal(posted.run.accountingStatus, "posted");
  assert.equal(posted.glTransaction.status, "posted");

  // Balanced GL splits equal zero.
  const splitRows = await driver.query(
    "SELECT value_num, value_denom FROM splits WHERE tx_id = ?",
    [posted.glTransaction.id],
  );
  assert.ok(splitRows.length >= 2);
  let splitSum = ZERO;
  for (const row of splitRows) {
    splitSum = add(splitSum, parseRat({ num: row.value_num, denom: row.value_denom }, "split"), "split sum");
  }
  assertRat(splitSum, "0");

  // NACHA preview export succeeds on posted 2027 run.
  const nacha = await runPtx(driver, env.scope, "approver-1", (ctx) =>
    env.payroll.exportRunNacha(ctx, janDraft.id, { actorRole: "controller" }),
  );
  assert.equal(nacha.mode, "test-preview");
  assert.ok(nacha.content.length > 0);
  assert.equal(nacha.content.split("\n").filter(Boolean).length % 10, 0);

  // Payroll register and tax summary render cleanly with 2027 provenance.
  const registerPayload = await buildPayrollRegisterPayload(driver, {
    companyId: env.scope.companyId,
    bookId: env.scope.bookId,
    runId: janDraft.id,
    generatedAt: "2027-01-15T12:00:00.000Z",
  });
  const registerHtml = renderPayrollReport(registerPayload, { format: "html" });
  assert.match(registerHtml.html, /E-JAN27/);

  const summaryPayload = await buildPayrollTaxSummaryPayload(driver, {
    companyId: env.scope.companyId,
    bookId: env.scope.bookId,
    runId: janDraft.id,
    generatedAt: "2027-01-15T12:00:00.000Z",
  });
  assert.equal(summaryPayload.taxYear, 2027);
  assert.equal(summaryPayload.taxRuleVersion, "2027-us-la-v1");
  assert.equal(summaryPayload.louisianaProvisional, true);
  assert.equal(
    summaryPayload.louisianaProvisionalReason,
    "LDR Form R-1306 (2027) not yet published as of 2026-12-27; carrying 2026 R-1306 standard deductions pending LDR release",
  );
  const summaryHtml = renderPayrollReport(summaryPayload, { format: "html" });
  assert.match(summaryHtml.html, /Tax year 2027/);
  assert.match(summaryHtml.html, /Louisiana withholding provisional/);
  assert.match(summaryHtml.html, /PREVIEW WORKSHEET/);

  // 2027 self-employed tax summary also surfaces provisional provenance.
  const sePayload = await buildSelfEmployedTaxPayload(driver, {
    companyId: env.scope.companyId,
    bookId: env.scope.bookId,
    taxYear: 2027,
    filingStatus: "single",
    generatedAt: "2027-01-15T12:00:00.000Z",
  });
  assert.equal(sePayload.taxYear, 2027);
  assert.equal(sePayload.summary.taxRuleVersion, "2027-us-la-v1");
  assert.equal(sePayload.louisianaProvisional, true);
  assert.equal(sePayload.summary.louisianaProvisional, true);
  assert.equal(
    sePayload.louisianaProvisionalReason,
    "LDR Form R-1306 (2027) not yet published as of 2026-12-27; carrying 2026 R-1306 standard deductions pending LDR release",
  );
  assert.ok(
    sePayload.breakdownRows.some((row) =>
      row.item.includes("2027 Federal Income Tax"),
    ),
  );
  assert.ok(
    sePayload.breakdownRows.some((row) => row.item.includes("$192,300")),
  );
  const seHtml = renderPayrollReport(sePayload, { format: "html" });
  assert.match(seHtml.html, /Louisiana withholding provisional/);
  assert.match(seHtml.html, /2027/);
});
