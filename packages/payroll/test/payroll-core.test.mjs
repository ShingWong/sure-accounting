// SPDX-License-Identifier: MIT
// Stage 2A payroll core tests: 8 table specs, pinned 2026 IRS/LDR golden
// vectors, supported W-4 scenarios, unsupported-scenario rejections, snapshot
// immutability, deduction priority/CCPA cap/negative-net, caps, FLSA/§45B and
// Solo SE estimator.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FEDERAL_GOLDEN_VECTORS_2026,
  FLSA_2026,
  LDR_R1306_2026,
  LOUISIANA_GOLDEN_VECTORS_2026,
  PUB15T_2026,
  TAX_GOLDEN_VECTORS_2026,
  TAX_RULE_VERSION,
  TAX_YEAR,
  AccountingError,
  calculateFederalIncomeTax,
  calculateLouisianaWithholding,
  calculatePayrollLine,
  calculatePayrollRun,
  calculateSelfEmployedTax,
  createTaxParamsSnapshot,
  getTableSpecs,
  parseRat,
} from "../dist/index.js";

function ratEq(actual, expected) {
  const a = parseRat(actual, "actual");
  const b = parseRat(expected, "expected");
  return a.num * b.denom === b.num * a.denom;
}

function assertRat(actual, expected, message) {
  assert.equal(ratEq(actual, expected), true, message ?? `${String(actual)} != ${expected}`);
}

function taxAmount(result, code) {
  const entry = result.taxLines.find((line) => line.taxCode === code);
  assert.ok(entry, `missing tax line ${code}`);
  return entry.taxAmount;
}

test("Stage 2A payroll tables: eight tables expose required status/W-4/PII/tax columns", () => {
  const tables = getTableSpecs();
  assert.equal(tables.length, 8);
  const byName = new Map(tables.map((table) => [table.name, table]));
  const employeeCols = byName.get("payroll_employees").columns.map((column) => column.name);
  for (const name of [
    "filing_status",
    "w4_step2_higher",
    "w4_step3_dependents_num",
    "w4_step4a_other_income_num",
    "w4_step4b_deductions_num",
    "extra_withholding_num",
    "la_filing_status",
    "work_state",
    "ssn_enc",
    "ssn_last4",
    "bank_routing_enc",
    "bank_account_enc",
    "bank_last4",
    "bank_account_type",
  ]) {
    assert.ok(employeeCols.includes(name), `missing payroll_employees.${name}`);
  }
  const runCols = byName.get("payroll_runs").columns;
  const runNames = runCols.map((column) => column.name);
  assert.ok(runNames.includes("accounting_status"));
  assert.ok(runNames.includes("payment_status"));
  assert.ok(runNames.includes("tax_rule_version"));
  assert.ok(runNames.includes("tax_params_snapshot_json"));
  assert.ok(runNames.includes("nacha_sha256"));
  const accounting = runCols.find((column) => column.name === "accounting_status");
  assert.deepEqual(accounting.enumValues, [
    "draft",
    "calculated",
    "approved",
    "posted",
    "reversed",
    "cancelled",
  ]);
  const payment = runCols.find((column) => column.name === "payment_status");
  assert.deepEqual(payment.enumValues, [
    "not_generated",
    "generated",
    "exported",
    "submitted",
    "settled",
    "rejected",
    "voided",
  ]);
  const taxLine = byName.get("payroll_run_tax_lines");
  const codes = taxLine.columns.find((column) => column.name === "tax_code").enumValues;
  assert.deepEqual(codes, [
    "FED_FIT",
    "FED_SS_EE",
    "FED_SS_ER",
    "FED_MED_EE",
    "FED_MED_ADDL",
    "FED_MED_ER",
    "FED_FUTA",
    "LA_SIT",
    "LA_SUTA",
  ]);
  assert.ok(byName.get("payroll_schedules").indexes.some((index) => index.unique));
});

test("Stage 2A authoritative 2026 IRS Pub 15-T and LDR R-1306 golden vectors reconcile", () => {
  assert.equal(TAX_RULE_VERSION, "2026-us-la-v1");
  assert.equal(TAX_YEAR, 2026);
  assert.match(PUB15T_2026.source.publication, /Publication 15-T \(2026\)/);
  assert.match(LDR_R1306_2026.source.publication, /R-1306 \(2026\)/);
  assert.equal(FEDERAL_GOLDEN_VECTORS_2026.length >= 5, true);
  for (const vector of FEDERAL_GOLDEN_VECTORS_2026) {
    const result = calculateFederalIncomeTax({
      wagesPerPeriod: vector.wagesPerPeriod,
      periodsPerYear: vector.periodsPerYear,
      filingStatus: vector.filingStatus,
      step2Higher: vector.step2Higher,
      step3Dependents: vector.step3Dependents,
      step4aOtherIncome: vector.step4aOtherIncome,
      step4bDeductions: vector.step4bDeductions,
      extraWithholding: vector.extraWithholding,
    });
    assertRat(result.withholding, vector.expectedWithholding, vector.id);
    // Full line calculation uses the same federal path for salary per period.
    const full = calculatePayrollLine({
      payType: "salary",
      rate: vector.wagesPerPeriod,
      periodsPerYear: vector.periodsPerYear,
      filingStatus: vector.filingStatus,
      w4Step2Higher: vector.step2Higher,
      ...(vector.step3Dependents !== undefined
        ? { w4Step3Dependents: vector.step3Dependents }
        : {}),
      ...(vector.step4aOtherIncome !== undefined
        ? { w4Step4aOtherIncome: vector.step4aOtherIncome }
        : {}),
      ...(vector.step4bDeductions !== undefined
        ? { w4Step4bDeductions: vector.step4bDeductions }
        : {}),
      ...(vector.extraWithholding !== undefined
        ? { extraWithholding: vector.extraWithholding }
        : {}),
    });
    assertRat(taxAmount(full, "FED_FIT"), vector.expectedWithholding, `${vector.id} full line`);
  }
  for (const vector of LOUISIANA_GOLDEN_VECTORS_2026) {
    const result = calculateLouisianaWithholding({
      wagesPerPeriod: vector.wagesPerPeriod,
      periodsPerYear: vector.periodsPerYear,
      filingStatus: vector.filingStatus,
    });
    assertRat(result.withholding, vector.expectedWithholding, vector.id);
    const full = calculatePayrollLine({
      payType: "salary",
      rate: vector.wagesPerPeriod,
      periodsPerYear: vector.periodsPerYear,
      filingStatus: vector.filingStatus,
      laFilingStatus: vector.filingStatus,
    });
    assertRat(taxAmount(full, "LA_SIT"), vector.expectedWithholding, `${vector.id} full line`);
  }
  assert.ok(TAX_GOLDEN_VECTORS_2026.fica.ss4500Each);
});

test("Stage 2A supported W-4 scenarios and Step 2 / credit / extra withholding combinations", () => {
  const single = calculateFederalIncomeTax({
    wagesPerPeriod: "2000",
    periodsPerYear: 26,
    filingStatus: "single",
  });
  const mfj = calculateFederalIncomeTax({
    wagesPerPeriod: "2000",
    periodsPerYear: 26,
    filingStatus: "married_joint",
  });
  const hoh = calculateFederalIncomeTax({
    wagesPerPeriod: "2000",
    periodsPerYear: 26,
    filingStatus: "head_of_household",
  });
  const none = calculateFederalIncomeTax({
    wagesPerPeriod: "2000",
    periodsPerYear: 26,
    filingStatus: "none",
  });
  assertRat(single.withholding, "156.15");
  assertRat(mfj.withholding, "76.15");
  assertRat(none.withholding, "156.15");
  assertRat(hoh.withholding, "114.92");
  assert.equal(parseRat(hoh.withholding).num < parseRat(single.withholding).num, true);
  const step2 = calculateFederalIncomeTax({
    wagesPerPeriod: "2000",
    periodsPerYear: 26,
    filingStatus: "single",
    step2Higher: true,
  });
  assertRat(step2.withholding, "270.19");
  assert.equal(parseRat(step2.withholding).num > parseRat(single.withholding).num, true);
  const credits = calculateFederalIncomeTax({
    wagesPerPeriod: "2000",
    periodsPerYear: 26,
    filingStatus: "single",
    step3Dependents: "2600",
    extraWithholding: "10",
  });
  assertRat(credits.withholding, "66.15");
});

test("Stage 2A unsupported scenarios fail closed with 422 E_PAYROLL_UNSUPPORTED_SCENARIO", () => {
  const base = {
    payType: "hourly",
    rate: "20",
    regularHours: "40",
    periodsPerYear: 26,
    filingStatus: "single",
  };
  const cases = [
    [{ ...base, workState: "TX" }, "non-LA work state"],
    [{ ...base, localWageTax: true }, "local wage tax"],
    [{ ...base, nonResidentAlien: true }, "NRA"],
    [{ ...base, filingStatus: "nonresident_alien" }, "NRA filing status"],
    [{ ...base, statutoryEmployee: true }, "statutory employee"],
    [{ ...base, multiState: true }, "multi-state"],
    [{ ...base, workStates: ["LA", "TX"] }, "multi-state list"],
    [{ ...base, amendedPayroll: true }, "941-X amendment"],
    [{ ...base, taxYear: 2025 }, "wrong tax year"],
    [{ ...base, taxRuleVersion: "2025-us-la-v1" }, "wrong tax rule version"],
    [{ ...base, currency: "EUR" }, "non-USD"],
    [{ ...base, payType: "tipped", otHours: "2", multiRateBlended: true }, "blended tipped OT"],
    [{ ...base, childSupport: true }, "child support top-level"],
  ];
  for (const [input, label] of cases) {
    assert.throws(
      () => calculatePayrollLine(input),
      (error) =>
        error instanceof AccountingError &&
        error.code === "E_PAYROLL_UNSUPPORTED_SCENARIO" &&
        error.httpStatus === 422,
      label,
    );
  }
  assert.throws(
    () =>
      calculatePayrollLine({
        ...base,
        deductions: [
          {
            code: "CHILD_SUPPORT",
            category: "garnishment",
            mode: "fixed",
            value: "100",
          },
        ],
      }),
    (error) =>
      error instanceof AccountingError &&
      error.code === "E_PAYROLL_UNSUPPORTED_SCENARIO" &&
      error.httpStatus === 422,
  );
  assert.throws(
    () => calculatePayrollLine({ ...base, workStates: ["LA", "TX"] }),
    (error) => error.code === "E_PAYROLL_UNSUPPORTED_SCENARIO" && error.httpStatus === 422,
  );
  assert.throws(
    () => calculateSelfEmployedTax({ netSelfEmploymentIncome: "100000", workState: "TX" }),
    (error) => error.code === "E_PAYROLL_UNSUPPORTED_SCENARIO" && error.httpStatus === 422,
  );
});

test("Stage 2A tax_rule_version and tax params snapshot are immutable and pinned", () => {
  const snapshot = createTaxParamsSnapshot({ generatedAt: "2026-12-26T00:00:00.000Z" });
  assert.equal(snapshot.schema, "sure-accounting-payroll-tax-snapshot/1");
  assert.equal(snapshot.taxRuleVersion, "2026-us-la-v1");
  assert.equal(snapshot.taxYear, 2026);
  assert.equal(snapshot.generatedAt, "2026-12-26T00:00:00.000Z");
  assert.equal(Object.isFrozen(snapshot), true);
  assert.equal(Object.isFrozen(snapshot.federal), true);
  assert.equal(Object.isFrozen(snapshot.federal.tables.standard.single), true);
  assert.equal(Object.isFrozen(snapshot.federal.tables.standard.single[0]), true);
  assert.throws(() => {
    snapshot.taxRuleVersion = "other";
  }, TypeError);
  assert.throws(() => {
    snapshot.federal.tables.standard.single[0].rate = "0.99";
  }, TypeError);
  const roundTrip = JSON.parse(JSON.stringify(snapshot));
  assert.equal(roundTrip.taxRuleVersion, TAX_RULE_VERSION);
  assert.equal(roundTrip.taxYear, TAX_YEAR);
  assert.equal(roundTrip.federal.tables.step2.married_joint[0].butLess, "16100");
  assert.equal(roundTrip.louisiana.standardDeductions.married_joint, "25750");
  const line = calculatePayrollLine({
    payType: "hourly",
    rate: "20",
    regularHours: "40",
    periodsPerYear: 26,
  });
  assert.equal(line.taxRuleVersion, "2026-us-la-v1");
  assert.equal(line.taxYear, 2026);
  assert.throws(
    () =>
      calculatePayrollLine({
        payType: "hourly",
        rate: "20",
        regularHours: "40",
        taxRuleVersion: "2026-us-la-v2",
      }),
    (error) => error.code === "E_PAYROLL_UNSUPPORTED_SCENARIO" && error.httpStatus === 422,
  );
  const run = calculatePayrollRun({
    lines: [{ employee: { id: "e1", payType: "salary", rate: "2000" }, periodsPerYear: 26 }],
  });
  assert.equal(run.taxRuleVersion, "2026-us-la-v1");
  assert.equal(Object.isFrozen(run.taxParamsSnapshot), true);
  assert.equal(run.taxParamsSnapshot.taxRuleVersion, "2026-us-la-v1");
  const sutaSnapshot = createTaxParamsSnapshot({
    generatedAt: "2026-12-26T00:00:00.000Z",
    sutaRateBps: 315,
  });
  assert.equal(sutaSnapshot.sutaRateBps, 315);
  assert.equal(sutaSnapshot.suta.defaultRateBps, 315);
  assert.equal(sutaSnapshot.suta.rateBps, 315);
  assert.equal(Object.isFrozen(sutaSnapshot), true);
  assert.equal(Object.isFrozen(sutaSnapshot.suta), true);
  assert.throws(() => {
    sutaSnapshot.suta.defaultRateBps = 100;
  }, TypeError);
  assert.throws(
    () => createTaxParamsSnapshot({ sutaRateBps: -1 }),
    (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS",
  );
  assert.throws(
    () => createTaxParamsSnapshot({ sutaRateBps: 10001 }),
    (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS",
  );
});

test("Stage 2A deduction priority, 401k cap, CCPA garnishment cap and negative-net guard", () => {
  const result = calculatePayrollLine({
    payType: "hourly",
    rate: "20",
    regularHours: "40",
    periodsPerYear: 52,
    filingStatus: "single",
    laFilingStatus: "none",
    deductions: [
      {
        code: "ROTH",
        category: "401k_roth",
        priorityOrder: 1,
        mode: "fixed",
        value: "30",
      },
      {
        code: "GARN",
        category: "garnishment",
        priorityOrder: 1,
        mode: "fixed",
        value: "1000",
      },
      {
        code: "HEALTH",
        category: "sec125_health",
        priorityOrder: 20,
        mode: "fixed",
        value: "50",
        exemptFit: true,
        exemptFica: true,
        exemptLa: true,
      },
      {
        code: "HSA",
        category: "hsa",
        priorityOrder: 10,
        mode: "fixed",
        value: "25",
        exemptFit: true,
        exemptFica: true,
        exemptLa: true,
      },
      {
        code: "401K",
        category: "401k_trad",
        priorityOrder: 5,
        mode: "fixed",
        value: "100",
        exemptFit: true,
        annualLimit: "150",
        ytdContribution: "100",
      },
    ],
  });
  assert.deepEqual(result.withholdingOrder, [
    "hsa:HSA",
    "sec125_health:HEALTH",
    "401k_trad:401K",
    "employee_taxes",
    "401k_roth:ROTH",
    "garnishment:GARN",
  ]);
  const byCode = new Map(result.deductions.map((entry) => [entry.code, entry]));
  assertRat(byCode.get("HSA").amount, "25");
  assertRat(byCode.get("HEALTH").amount, "50");
  assertRat(byCode.get("401K").amount, "50"); // annual cap 150 - YTD 100 = 50
  assertRat(byCode.get("ROTH").amount, "30");
  assertRat(result.pretaxDed, "125");
  assertRat(result.gross, "800");
  assertRat(taxAmount(result, "FED_FIT"), "39.08");
  assertRat(taxAmount(result, "FED_SS_EE"), "44.95");
  assertRat(taxAmount(result, "FED_MED_EE"), "10.51");
  assertRat(taxAmount(result, "LA_SIT"), "22.40");
  assertRat(result.eeTax, "116.94");
  // CCPA: min(25% of 683.06 disposable, 683.06 - 217.50) = 170.765 -> 170.76.
  assertRat(byCode.get("GARN").amount, "170.76");
  assertRat(result.posttaxDed, "200.76");
  assertRat(result.net, "357.30");

  assert.throws(
    () =>
      calculatePayrollLine({
        payType: "hourly",
        rate: "20",
        regularHours: "40",
        periodsPerYear: 26,
        deductions: [
          { code: "BIG", category: "other", mode: "fixed", value: "2000" },
        ],
      }),
    (error) =>
      error instanceof AccountingError &&
      error.code === "E_PAYROLL_NEGATIVE_NET" &&
      error.httpStatus === 422,
  );
  assert.throws(
    () =>
      calculatePayrollLine({
        payType: "hourly",
        rate: "20",
        regularHours: "40",
        deductions: [
          {
            code: "LEVY",
            name: "IRS Levy",
            category: "garnishment",
            mode: "fixed",
            value: "100",
          },
        ],
      }),
    (error) => error.code === "E_PAYROLL_UNSUPPORTED_SCENARIO",
  );
});

test("Stage 2A mid-run SS/FUTA/SUTA/Addl-Med caps and employer/employee reconciliation", () => {
  const run = calculatePayrollRun({
    periodsPerYear: 26,
    sutaRateBps: 240,
    lines: [
      {
        employee: { id: "cap-1", payType: "hourly", rate: "20" },
        regularHours: "500", // gross 10,000
        priorYtd: {
          gross: "180000",
          ssWages: "180000",
          medicareWages: "195000",
          additionalMedicareWages: "195000",
          futaWages: "5000",
          sutaWages: "6000",
          laWages: "100000",
          fitWages: "170000",
        },
      },
      {
        employee: { id: "cap-1", payType: "hourly", rate: "20" },
        regularHours: "50", // gross 1,000, uses mid-run accumulated YTD
      },
    ],
  });
  assert.equal(run.lines.length, 2);
  const first = run.lines[0];
  const second = run.lines[1];
  assertRat(taxAmount(first, "FED_SS_EE"), "279.00");
  assertRat(taxAmount(first, "FED_SS_ER"), "279.00");
  assertRat(taxAmount(first, "FED_MED_EE"), "145.00");
  assertRat(taxAmount(first, "FED_MED_ER"), "145.00");
  assertRat(taxAmount(first, "FED_MED_ADDL"), "45.00");
  assertRat(taxAmount(first, "FED_FUTA"), "12.00");
  assertRat(taxAmount(first, "LA_SUTA"), "24.00");
  // Caps reached mid-run: second line has zero SS/FUTA/SUTA taxable wages.
  assertRat(taxAmount(second, "FED_SS_EE"), "0");
  assertRat(taxAmount(second, "FED_SS_ER"), "0");
  assertRat(taxAmount(second, "FED_FUTA"), "0");
  assertRat(taxAmount(second, "LA_SUTA"), "0");
  assertRat(taxAmount(second, "FED_MED_EE"), "14.50");
  assertRat(taxAmount(second, "FED_MED_ADDL"), "9.00");
  assert.equal(second.ytdGross.num > first.ytdGross.num, true);
  assert.equal(TaxLinePrior(run, "FED_SS_EE", 0), "180000");
  assert.equal(TaxLinePrior(run, "FED_SS_EE", 1), "184500");
  assertRat(run.totals.gross, "11000");
  assertRat(run.totals.erTax, "474.50");
});

function TaxLinePrior(run, code, lineIndex) {
  const line = run.taxLines.find((entry) => entry.lineIndex === lineIndex && entry.taxCode === code);
  return parseRat(line.priorYtdWages).num.toString();
}

test("Stage 2A FLSA tipped make-up, tipped OT $5.76 floor and separate IRC §45B tip credit", () => {
  const makeup = calculatePayrollLine({
    payType: "tipped",
    rate: "2.13",
    regularHours: "10",
    cashTips: "10",
    periodsPerYear: 26,
  });
  assertRat(makeup.tipMakeup, "41.20");
  assertRat(makeup.gross, "72.50");
  assertRat(makeup.ficaTipCredit, "0");
  assert.match(makeup.ficaTipCreditNote, /Informational IRC §45B/i);
  assert.match(makeup.ficaTipCreditNote, /Form 8846/);

  const fullCredit = calculatePayrollLine({
    payType: "tipped",
    rate: FLSA_2026.fullTipCreditCashWage,
    regularHours: "40",
    cashTips: "300",
    periodsPerYear: 26,
  });
  assertRat(fullCredit.tipMakeup, "0");
  assertRat(fullCredit.ficaTipCredit, TAX_GOLDEN_VECTORS_2026.flsa.irc45bTipCreditRegularHours40Rate213Tips300);
  assertRat(fullCredit.ficaTipCredit, "13.71");
  assertRat(fullCredit.gross, "385.20");

  const tippedOt = calculatePayrollLine({
    payType: "tipped",
    rate: "2.13",
    regularHours: "40",
    otHours: "10",
    cashTips: "300",
    periodsPerYear: 52,
  });
  assertRat(tippedOt.tippedOvertimeRate, "5.76");
  assertRat(tippedOt.tippedDoubleTimeRate, "9.38");
  assertRat(tippedOt.overtimePay, "57.60");
  assertRat(tippedOt.gross, "442.80");
  assertRat(tippedOt.ficaTipCredit, "13.71");

  // Dynamic FLSA tip credit tiers with ceiling-to-cents (never underpay).
  const tier500 = calculatePayrollLine({
    payType: "tipped",
    rate: "5.00",
    regularHours: "1",
    otHours: "1",
    dtHours: "1",
    periodsPerYear: 52,
  });
  assertRat(tier500.tippedOvertimeRate, "8.63");
  assertRat(tier500.tippedDoubleTimeRate, "12.25");
  const tier725 = calculatePayrollLine({
    payType: "tipped",
    rate: "7.25",
    regularHours: "1",
    otHours: "1",
    periodsPerYear: 52,
  });
  assertRat(tier725.tippedOvertimeRate, "10.88");
  assertRat(tier725.tippedDoubleTimeRate, "14.50");
  const tier1000 = calculatePayrollLine({
    payType: "tipped",
    rate: "10.00",
    regularHours: "1",
    otHours: "1",
    dtHours: "1",
    periodsPerYear: 52,
  });
  assertRat(tier1000.tippedOvertimeRate, "15.00");
  assertRat(tier1000.tippedDoubleTimeRate, "20.00");
  assertRat(tier1000.overtimePay, "15.00");
  assertRat(tier1000.doubleTimePay, "20.00");
  assert.throws(
    () =>
      calculatePayrollLine({
        payType: "tipped",
        rate: "2.13",
        regularHours: "40",
        otHours: "10",
        cashTips: "300",
        multiRateBlended: true,
      }),
    (error) =>
      error instanceof AccountingError &&
      error.code === "E_PAYROLL_UNSUPPORTED_SCENARIO" &&
      error.httpStatus === 422,
  );
  const regularOt = calculatePayrollLine({
    payType: "hourly",
    rate: "20",
    regularHours: "40",
    otHours: "5",
    periodsPerYear: 26,
  });
  assertRat(regularOt.overtimePay, "150");
  assertRat(regularOt.gross, "950");
});

test("Stage 2A Solo SE 3.00% Louisiana flat estimator", () => {
  const single = calculateSelfEmployedTax({
    netSelfEmploymentIncome: "100000",
    filingStatus: "single",
  });
  assertRat(single.rate, "0.03");
  assertRat(single.standardDeduction, "12875");
  assertRat(single.taxableIncome, "87125");
  assertRat(single.estimatedTax, "2613.75");
  const married = calculateSelfEmployedTax({
    netSelfEmploymentIncome: "100000",
    filingStatus: "married_joint",
  });
  assertRat(married.standardDeduction, "25750");
  assertRat(married.taxableIncome, "74250");
  assertRat(married.estimatedTax, "2227.50");
  const none = calculateSelfEmployedTax({
    netSelfEmploymentIncome: "50000",
    filingStatus: "none",
  });
  assertRat(none.standardDeduction, "0");
  assertRat(none.estimatedTax, "1500");
});

test("Stage 2A calculation accepts snake_case persisted payroll row fields and deduction plan flags", () => {
  const result = calculatePayrollLine({
    pay_type: "hourly",
    rate: "20",
    regular_hours: "40",
    periods_per_year: 52,
    filing_status: "single",
    la_filing_status: "none",
    w4_step2_higher: false,
    deductions: [
      {
        code: "HSA",
        category: "hsa",
        mode: "fixed",
        value: "25",
        exempt_fit: true,
        exempt_fica: true,
        exempt_la: true,
      },
    ],
  });
  assertRat(result.gross, "800");
  assertRat(result.pretaxDed, "25");
  assertRat(result.deductions[0].amount, "25");
  assertRat(result.taxableFit, "775");
  assert.equal(result.taxRuleVersion, "2026-us-la-v1");
});


test("REV-S2A-002: 401k_trad cap uses max(enrollment YTD, priorYtd) and same-paycheck cumulative", () => {
  const singlePaycheck = calculatePayrollLine({
    payType: "hourly",
    rate: "20",
    regularHours: "40",
    periodsPerYear: 26,
    priorYtd: { traditional401k: "24400" },
    deductions: [
      {
        code: "401K",
        category: "401k_trad",
        mode: "fixed",
        value: "500",
        exemptFit: true,
      },
    ],
  });
  assertRat(singlePaycheck.deductions[0].amount, "100");
  assertRat(singlePaycheck.pretaxDed, "100");

  const enrollmentHigher = calculatePayrollLine({
    payType: "hourly",
    rate: "20",
    regularHours: "40",
    periodsPerYear: 26,
    priorYtd: { traditional401k: "10000" },
    deductions: [
      {
        code: "401K",
        category: "401k_trad",
        mode: "fixed",
        value: "1000",
        exemptFit: true,
        ytdContribution: "24450",
      },
    ],
  });
  assertRat(enrollmentHigher.deductions[0].amount, "50");

  const samePaycheck = calculatePayrollLine({
    payType: "hourly",
    rate: "20",
    regularHours: "40",
    periodsPerYear: 26,
    priorYtd: { traditional401k: "24000" },
    deductions: [
      {
        code: "401K-A",
        category: "401k_trad",
        priorityOrder: 1,
        mode: "fixed",
        value: "300",
        exemptFit: true,
      },
      {
        code: "401K-B",
        category: "401k_trad",
        priorityOrder: 2,
        mode: "fixed",
        value: "300",
        exemptFit: true,
      },
    ],
  });
  assertRat(samePaycheck.deductions[0].amount, "300");
  assertRat(samePaycheck.deductions[1].amount, "200");

  const run = calculatePayrollRun({
    periodsPerYear: 26,
    lines: [
      {
        employee: { id: "k401", payType: "hourly", rate: "20" },
        regularHours: "40",
        priorYtd: { traditional401k: "24000" },
        deductions: [
          { code: "401K", category: "401k_trad", mode: "fixed", value: "300", exemptFit: true },
        ],
      },
      {
        employee: { id: "k401", payType: "hourly", rate: "20" },
        regularHours: "40",
        deductions: [
          { code: "401K", category: "401k_trad", mode: "fixed", value: "300", exemptFit: true },
        ],
      },
      {
        employee: { id: "k401", payType: "hourly", rate: "20" },
        regularHours: "40",
        deductions: [
          { code: "401K", category: "401k_trad", mode: "fixed", value: "300", exemptFit: true },
        ],
      },
    ],
  });
  assertRat(run.lines[0].deductions[0].amount, "300");
  assertRat(run.lines[1].deductions[0].amount, "200");
  assertRat(run.lines[2].deductions[0].amount, "0");
});

test("REV-S2A-003: Solo SE full 2026 federal SE + federal income + LA + quarterly estimator", () => {
  const single = calculateSelfEmployedTax({
    netSelfEmploymentIncome: "200000",
    filingStatus: "single",
  });
  // Hand-verified 2026 Schedule SE / federal bracket / LA 3% figures.
  assertRat(single.seBase, "184700");
  assertRat(single.ssTax, "22878.00"); // 184,500 cap * 12.4%
  assertRat(single.medicareTax, "5356.30"); // 184,700 * 2.9%
  assertRat(single.additionalMedicareTax, "0");
  assertRat(single.seTaxTotal, "28234.30");
  assertRat(single.halfSeDeduction, "14117.15");
  assertRat(single.federalAgi, "185882.85");
  assertRat(single.federalStandardDeduction, "16100");
  assertRat(single.federalTaxableIncome, "169782.85");
  assertRat(single.federalIncomeTax, "33345.88");
  assertRat(single.louisianaIncomeTax, "5613.75");
  assertRat(single.estimatedTax, "5613.75");
  assertRat(single.rate, "0.03");
  assertRat(single.standardDeduction, "12875");
  assertRat(single.taxableIncome, "187125");
  assertRat(single.totalEstimatedTax, "67193.93");
  assert.equal(single.disclaimer, "ESTIMATE ONLY — CONSULT CPA");
  assert.equal(single.quarterlyInstallments.length, 4);
  assert.deepEqual(
    single.quarterlyInstallments.map((item) => [item.quarter, item.dueDate]),
    [
      ["Q1", "2026-04-15"],
      ["Q2", "2026-06-15"],
      ["Q3", "2026-09-15"],
      ["Q4", "2027-01-15"],
    ],
  );
  assert.deepEqual(
    single.quarterlyInstallments.map((item) => item.dueDateLabel),
    ["Apr 15", "Jun 15", "Sep 15", "Jan 15"],
  );
  assertRat(single.quarterlyInstallments[0].amount, "16798.48");
  assertRat(single.quarterlyInstallments[1].amount, "16798.48");
  assertRat(single.quarterlyInstallments[2].amount, "16798.48");
  assertRat(single.quarterlyInstallments[3].amount, "16798.49");
  const singleSum = single.quarterlyInstallments.reduce(
    (acc, item) => {
      const value = parseRat(item.amount);
      return {
        num: acc.num * value.denom + value.num * acc.denom,
        denom: acc.denom * value.denom,
      };
    },
    { num: 0n, denom: 1n },
  );
  assertRat(singleSum, "67193.93");
  assertRat(singleSum, single.totalEstimatedTax);

  const mfj = calculateSelfEmployedTax({
    netSelfEmploymentIncome: "300000",
    filingStatus: "married_joint",
  });
  assertRat(mfj.seBase, "277050");
  assertRat(mfj.ssTax, "22878.00");
  assertRat(mfj.medicareTax, "8034.45");
  assertRat(mfj.additionalMedicareTax, "243.45");
  assertRat(mfj.seTaxTotal, "31155.90");
  assertRat(mfj.halfSeDeduction, "15456.22");
  assertRat(mfj.federalAgi, "284543.78");
  assertRat(mfj.federalStandardDeduction, "32200");
  assertRat(mfj.federalTaxableIncome, "252343.78");
  assertRat(mfj.federalIncomeTax, "45758.51");
  assertRat(mfj.louisianaIncomeTax, "8227.50");
  assertRat(mfj.totalEstimatedTax, "85141.91");
  assertRat(mfj.quarterlyInstallments[0].amount, "21285.47");
  assertRat(mfj.quarterlyInstallments[3].amount, "21285.50");
  const mfjSum = mfj.quarterlyInstallments.reduce(
    (acc, item) => {
      const value = parseRat(item.amount);
      return {
        num: acc.num * value.denom + value.num * acc.denom,
        denom: acc.denom * value.denom,
      };
    },
    { num: 0n, denom: 1n },
  );
  assertRat(mfjSum, mfj.totalEstimatedTax);
});

test("REV-S2A-004b: CCPA lesser-of garnishment cap across all four frequencies and floor-binding low pay", () => {
  const scenarios = [
    // [periodsPerYear, grossPerPeriod, expectedCap, regime]
    [52, "300", "50.28", "floor"],
    [26, "500", "11.30", "floor"],
    [24, "550", "19.67", "floor"],
    [12, "1100", "39.36", "floor"],
    [52, "800", "165.00", "25%"],
    [26, "1600", "330.00", "25%"],
    [24, "2400", "486.27", "25%"],
    [12, "3000", "624.87", "25%"],
  ];
  for (const [periods, gross, expected, regime] of scenarios) {
    const result = calculatePayrollLine({
      payType: "salary",
      rate: gross,
      periodsPerYear: periods,
      filingStatus: "single",
      laFilingStatus: "none",
      deductions: [
        {
          code: "GARN",
          category: "garnishment",
          mode: "fixed",
          value: "10000",
        },
      ],
    });
    assertRat(
      result.deductions[0].amount,
      expected,
      `${regime} cap at ${periods} periods (${gross})`,
    );
  }
});
