// SPDX-License-Identifier: MIT
// Stage 2B review remediation regressions:
// REV-S2B-001 deduction CRUD placeholders across SQLite/Turso/PostgreSQL,
// REV-S2B-002 employer-benefit GL split accounting,
// REV-S2B-003 register deduction totals/guards, posted-only tax summaries,
// posted-only portfolio aggregates, pre-export T&E unlinking and
// REV-S2B-004 createRun idempotent replay payload validation.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withEngine } from "../../host-node/test/engine-helpers.mjs";
import { openDriver, AccountingError } from "../../host-node/dist/index.js";
import {
  buildPayrollRegisterPayload,
  buildPayrollTaxSummaryPayload,
  getPayrollPortfolioSummary,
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
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-payroll-remediation-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function rat(actual, expected, label) {
  const a = parseRat(actual, `${label} actual`);
  const b = parseRat(expected, `${label} expected`);
  if (a.num * b.denom !== b.num * a.denom) {
    const safe = (value) =>
      JSON.stringify(value, (_key, child) => (typeof child === "bigint" ? child.toString() : child));
    assert.fail(`${label}: ${safe(actual)} != ${safe(expected)}`);
  }
}

function isConflict(error) {
  return error instanceof AccountingError && error.code === "E_CONFLICT" && error.httpStatus === 409;
}

for (const engine of ["sqlite", "turso", "postgres"]) {
  test(`REV-S2B-001: employee deduction CRUD/placeholders on ${engine}`, async (t) => {
    ensurePiiEnv(KEY_A);
    await withEngine(engine, t, async (driver) => {
      const env = await setupPayroll(driver, { companyId: `ded-${engine}` });
      const master = await seedMasterData(driver, env, { empNo: `DED-${engine}` });
      const plan = await runPtx(driver, env.scope, "clerk-1", (ctx) =>
        env.payroll.createDeductionPlan(ctx, {
          code: "401K-M",
          name: "401K Match",
          category: "401k_trad",
          priorityOrder: 1,
          exemptFit: true,
          exemptFica: true,
          exemptLa: true,
          employerMatchBps: 5000,
          liabilityAccountId: env.accounts.dedLiab.id,
          expenseAccountId: env.accounts.benefits.id,
        }),
      );
      const enrollment = await runPtx(driver, env.scope, "clerk-1", (ctx) =>
        env.payroll.createEmployeeDeduction(ctx, {
          employeeId: master.employee.id,
          planId: plan.id,
          mode: "fixed",
          value: "75",
        }),
      );
      assert.equal(enrollment.companyId, env.scope.companyId);
      assert.equal(enrollment.mode, "fixed");
      rat(enrollment.value, "75", "created deduction value");
      const filtered = await env.payroll.listEmployeeDeductions({
        ...env.scope,
        employeeId: master.employee.id,
      });
      assert.equal(filtered.length, 1);
      assert.equal(filtered[0].id, enrollment.id);
      const unfiltered = await env.payroll.listEmployeeDeductions(env.scope);
      assert.equal(unfiltered.length, 1);
      assert.equal(unfiltered[0].planId, plan.id);
      const otherEmployee = await env.payroll.listEmployeeDeductions({
        ...env.scope,
        employeeId: "missing-employee",
      });
      assert.equal(otherEmployee.length, 0);
      const updated = await runPtx(driver, env.scope, "clerk-1", (ctx) =>
        env.payroll.updateEmployeeDeduction(ctx, {
          id: enrollment.id,
          expectedVersion: enrollment.version,
          mode: "percent",
          value: "5",
          active: false,
        }),
      );
      assert.equal(updated.mode, "percent");
      rat(updated.value, "5", "updated deduction value");
      assert.equal(updated.active, false);
      const deleted = await runPtx(driver, env.scope, "clerk-1", (ctx) =>
        env.payroll.deleteEmployeeDeduction(ctx, enrollment.id),
      );
      assert.equal(deleted.deleted, true);
      assert.equal(deleted.id, enrollment.id);
      assert.equal((await env.payroll.listEmployeeDeductions(env.scope)).length, 0);
      assert.equal(
        (
          await env.payroll.listEmployeeDeductions({
            ...env.scope,
            employeeId: master.employee.id,
          })
        ).length,
        0,
      );
    });
  });
}

test("REV-S2B-002: employer benefits credit deductions liability and clearing only net", async (t) => {
  ensurePiiEnv(KEY_A);
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "benefits-gl.db") });
  t.after(() => driver.close());
  const env = await setupPayroll(driver, { companyId: "benefits-co" });
  const master = await seedMasterData(driver, env);
  const plan = await runPtx(driver, env.scope, "clerk-1", (ctx) =>
    env.payroll.createDeductionPlan(ctx, {
      code: "401K-MATCH",
      name: "401K with match",
      category: "401k_trad",
      priorityOrder: 1,
      exemptFit: true,
      exemptFica: true,
      exemptLa: true,
      employerMatchBps: 5000,
      liabilityAccountId: env.accounts.dedLiab.id,
      expenseAccountId: env.accounts.benefits.id,
    }),
  );
  await runPtx(driver, env.scope, "clerk-1", (ctx) =>
    env.payroll.createEmployeeDeduction(ctx, {
      employeeId: master.employee.id,
      planId: plan.id,
      mode: "fixed",
      value: "100",
    }),
  );
  const { run, posted } = await createCalculatedRun(driver, env, master, {
    runNumber: "BENEFIT-GL-1",
  });
  const postedRun = posted.run;
  assert.equal(postedRun.accountingStatus, "posted");
  assert.ok(parseRat(postedRun.erBenefits).num > 0n, "expected employer benefits > 0");
  assert.ok(parseRat(postedRun.deductions).num > 0n, "expected employee deductions > 0");
  assert.ok(parseRat(postedRun.net).num > 0n);

  const splitRows = await driver.query(
    "SELECT account_id, value_num, value_denom FROM splits WHERE tx_id = ?",
    [posted.glTransaction.id],
  );
  const actual = new Map();
  let common = 1n;
  for (const split of splitRows) {
    const denom = BigInt(split.value_denom);
    let a = common;
    let b = denom;
    while (b !== 0n) {
      const r = a % b;
      a = b;
      b = r;
    }
    common = (common / a) * denom;
  }
  let sum = 0n;
  for (const split of splitRows) {
    const value = parseRat(
      { num: String(split.value_num), denom: String(split.value_denom) },
      "GL split",
    );
    actual.set(String(split.account_id), value);
    sum += BigInt(split.value_num) * (common / BigInt(split.value_denom));
  }
  assert.equal(sum, 0n, "GL splits must sum to exact zero");
  assert.equal(actual.size, 6, "expected all six payroll GL accounts");

  const expectedWages = parseRat(postedRun.gross).num * 1n;
  void expectedWages;
  const addRat = (left, right) => {
    const a = parseRat(left);
    const b = parseRat(right);
    return parseRat({ num: a.num * b.denom + b.num * a.denom, denom: a.denom * b.denom });
  };
  const negRat = (value) => {
    const r = parseRat(value);
    return parseRat({ num: -r.num, denom: r.denom });
  };
  rat(
    actual.get(env.accounts.wages.id),
    addRat(postedRun.gross, postedRun.reimbursements),
    "wages debit",
  );
  rat(actual.get(env.accounts.erTax.id), postedRun.erTax, "employer tax debit");
  rat(actual.get(env.accounts.benefits.id), postedRun.erBenefits, "benefits debit");
  rat(
    actual.get(env.accounts.taxLiab.id),
    negRat(addRat(postedRun.eeTax, postedRun.erTax)),
    "tax liability credit",
  );
  rat(
    actual.get(env.accounts.dedLiab.id),
    negRat(addRat(postedRun.deductions, postedRun.erBenefits)),
    "deductions + benefits liability credit",
  );
  rat(actual.get(env.accounts.clearing.id), negRat(postedRun.net), "payroll clearing credit");
  // Explicit key regression assertions.
  rat(actual.get(env.accounts.clearing.id), negRat(postedRun.net), "clearing == -run.net");
  rat(
    actual.get(env.accounts.dedLiab.id),
    negRat(addRat(postedRun.deductions, postedRun.erBenefits)),
    "dedLiab == -(deductions + erBenefits)",
  );
  void run;
});

test("REV-S2B-003a: register totals pre/post tax deductions and closed guard", async (t) => {
  ensurePiiEnv(KEY_A);
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "register-ded.db") });
  t.after(() => driver.close());
  const env = await setupPayroll(driver, { companyId: "register-ded-co" });
  const master = await seedMasterData(driver, env);
  const pretaxPlan = await runPtx(driver, env.scope, "clerk-1", (ctx) =>
    env.payroll.createDeductionPlan(ctx, {
      code: "PRE",
      name: "Pre-tax 401k",
      category: "401k_trad",
      priorityOrder: 1,
      exemptFit: true,
      exemptFica: true,
      exemptLa: true,
      liabilityAccountId: env.accounts.dedLiab.id,
    }),
  );
  const posttaxPlan = await runPtx(driver, env.scope, "clerk-1", (ctx) =>
    env.payroll.createDeductionPlan(ctx, {
      code: "POST",
      name: "Roth 401k",
      category: "401k_roth",
      priorityOrder: 40,
      liabilityAccountId: env.accounts.dedLiab.id,
    }),
  );
  await runPtx(driver, env.scope, "clerk-1", (ctx) =>
    env.payroll.createEmployeeDeduction(ctx, {
      employeeId: master.employee.id,
      planId: pretaxPlan.id,
      mode: "fixed",
      value: "50",
    }),
  );
  await runPtx(driver, env.scope, "clerk-1", (ctx) =>
    env.payroll.createEmployeeDeduction(ctx, {
      employeeId: master.employee.id,
      planId: posttaxPlan.id,
      mode: "fixed",
      value: "25",
    }),
  );
  const { run, calculated } = await createCalculatedRun(driver, env, master, {
    runNumber: "REG-DED-1",
    approve: false,
  });
  const line = calculated.lines[0];
  rat(line.pretaxDed, "50", "line pretax deduction");
  rat(line.posttaxDed, "25", "line posttax deduction");
  const payload = await buildPayrollRegisterPayload(driver, {
    companyId: env.scope.companyId,
    bookId: env.scope.bookId,
    runId: run.id,
    generatedAt: "2026-12-26T12:00:00.000Z",
  });
  assert.equal(payload.rows.length, 1);
  rat(payload.rows[0].pretaxDed, "50", "row pretaxDed");
  rat(payload.rows[0].posttaxDed, "25", "row posttaxDed");
  rat(payload.totals.pretaxDed, payload.rows[0].pretaxDed, "totals pretaxDed");
  rat(payload.totals.posttaxDed, payload.rows[0].posttaxDed, "totals posttaxDed");
  rat(payload.totals.deductions, "75", "run deductions total");
  assert.ok(
    payload.guards.some(
      (guard) => guard.includes("pretaxDed") && guard.includes("posttaxDed") && guard.includes("deductions"),
    ),
    "missing deduction split guard metadata",
  );
  const html = renderPayrollReport(payload, { format: "html" });
  assert.match(html.html, /860\.00/);
  const json = renderPayrollReport(payload, { format: "json" });
  const parsedJson = JSON.parse(json.json);
  assert.equal(parsedJson.totals.pretaxDed.num, "50");
  assert.equal(parsedJson.totals.pretaxDed.denom, "1");
  assert.equal(parsedJson.totals.posttaxDed.num, "25");
  assert.equal(parsedJson.totals.posttaxDed.denom, "1");
  const tampered = {
    ...payload,
    totals: { ...payload.totals, posttaxDed: { num: "0", denom: "1" } },
  };
  assert.throws(
    () => renderPayrollReport(tampered, { format: "html" }),
    (error) => error instanceof AccountingError && error.code === "E_REPORT_GUARD",
  );
});

async function seedPostingRuns(driver, env, master) {
  const create = async (runNumber, payDate, options = {}) => {
    const run = await runPtx(driver, env.scope, "clerk-1", (ctx) =>
      env.payroll.createRun(
        ctx,
        {
          scheduleId: master.schedule.id,
          runNumber,
          periodStart: payDate,
          periodEnd: payDate,
          payDate,
          lines: [{ employeeId: master.employee.id, regularHours: "40", otHours: "0" }],
        },
        { wormSchema: false },
      ),
    );
    if (options.draftOnly) return run;
    const calculated = await runPtx(driver, env.scope, "clerk-1", (ctx) =>
      env.payroll.calculateRun(ctx, run.id),
    );
    if (options.cancel) {
      const cancelled = await runPtx(driver, env.scope, "clerk-1", (ctx) =>
        env.payroll.cancelRun(ctx, run.id),
      );
      return cancelled;
    }
    if (options.calculatedOnly) return calculated;
    await runPtx(driver, env.scope, "approver-1", (ctx) => env.payroll.approveRun(ctx, run.id));
    const posted = await runPtx(driver, env.scope, "approver-1", (ctx) =>
      env.payroll.postRun(ctx, run.id),
    );
    if (options.reverse) {
      await runPtx(driver, env.scope, "approver-2", (ctx) => env.payroll.reverseRun(ctx, run.id));
    }
    return env.payroll.getRun({ ...env.scope, id: run.id });
  };
  return create;
}

test("REV-S2B-003b: aggregate tax summaries include currently posted runs only with label; explicit runId still works", async (t) => {
  ensurePiiEnv(KEY_A);
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "tax-aggregate.db") });
  t.after(() => driver.close());
  const env = await setupPayroll(driver, { companyId: "tax-agg-co" });
  const master = await seedMasterData(driver, env);
  const create = await seedPostingRuns(driver, env, master);
  const posted = await create("TAX-POSTED", "2026-04-15");
  const reversed = await create("TAX-REVERSED", "2026-05-01", { reverse: true });
  const cancelled = await create("TAX-CANCELLED", "2026-05-15", { cancel: true });
  const calculated = await create("TAX-CALC", "2026-06-01", { calculatedOnly: true });
  const draft = await create("TAX-DRAFT", "2026-06-15", { draftOnly: true });
  assert.equal(posted.accountingStatus, "posted");
  assert.equal(reversed.accountingStatus, "reversed");
  assert.equal(cancelled.accountingStatus, "cancelled");
  assert.equal(calculated.accountingStatus, "calculated");
  assert.equal(draft.accountingStatus, "draft");

  const expectedEmployeeTax = posted.eeTax;
  const expectedEmployerTax = posted.erTax;
  const quarter = await buildPayrollTaxSummaryPayload(driver, {
    companyId: env.scope.companyId,
    bookId: env.scope.bookId,
    taxYear: 2026,
    quarter: 2,
    generatedAt: "2026-12-26T12:00:00.000Z",
  });
  assert.equal(quarter.aggregationBasis, "current_posted_runs");
  assert.equal(quarter.parameters.aggregationBasis, "current_posted_runs");
  rat(quarter.totals.employeeTax, expectedEmployeeTax, "Q2 employee tax");
  rat(quarter.totals.employerTax, expectedEmployerTax, "Q2 employer tax");
  const fullYear = await buildPayrollTaxSummaryPayload(driver, {
    companyId: env.scope.companyId,
    bookId: env.scope.bookId,
    taxYear: 2026,
    generatedAt: "2026-12-26T12:00:00.000Z",
  });
  assert.equal(fullYear.aggregationBasis, "current_posted_runs");
  rat(fullYear.totals.employeeTax, expectedEmployeeTax, "annual employee tax");
  rat(fullYear.totals.employerTax, expectedEmployerTax, "annual employer tax");
  const quarterHtml = renderPayrollReport(quarter, { format: "html" });
  assert.match(quarterHtml.html, /currently posted runs only/i);
  const quarterJson = renderPayrollReport(quarter, { format: "json" });
  assert.equal(JSON.parse(quarterJson.json).aggregationBasis, "current_posted_runs");

  // Explicit runId inspection still reports the selected reversed run.
  const reversedPayload = await buildPayrollTaxSummaryPayload(driver, {
    companyId: env.scope.companyId,
    bookId: env.scope.bookId,
    runId: reversed.id,
    taxYear: 2026,
    generatedAt: "2026-12-26T12:00:00.000Z",
  });
  assert.equal(reversedPayload.aggregationBasis, "single_run");
  rat(reversedPayload.totals.employeeTax, reversed.eeTax, "explicit reversed run employee tax");
  rat(reversedPayload.totals.employerTax, reversed.erTax, "explicit reversed run employer tax");
  const reversedHtml = renderPayrollReport(reversedPayload, { format: "html" });
  assert.match(reversedHtml.html, /single-run inspection/i);
});

test("REV-S2B-003c: portfolio totals and lastPayDate only include posted runs", async (t) => {
  ensurePiiEnv(KEY_A);
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "portfolio-posted.db") });
  t.after(() => driver.close());
  const env = await setupPayroll(driver, { companyId: "portfolio-posted-co" });
  const master = await seedMasterData(driver, env);
  const create = await seedPostingRuns(driver, env, master);
  const posted = await create("PORT-POSTED", "2026-04-15");
  const reversed = await create("PORT-REVERSED", "2026-06-01", { reverse: true });
  const cancelled = await create("PORT-CANCELLED", "2026-06-15", { cancel: true });
  const calculated = await create("PORT-CALC", "2026-07-01", { calculatedOnly: true });
  const draft = await create("PORT-DRAFT", "2026-07-15", { draftOnly: true });
  assert.equal(posted.accountingStatus, "posted");
  assert.equal(reversed.accountingStatus, "reversed");
  assert.equal(cancelled.accountingStatus, "cancelled");
  assert.equal(calculated.accountingStatus, "calculated");
  assert.equal(draft.accountingStatus, "draft");
  const summary = await getPayrollPortfolioSummary({
    driver,
    companyId: env.scope.companyId,
    bookId: env.scope.bookId,
    effective: { payroll: true },
  });
  assert.ok(summary);
  assert.equal(summary.runCount, 5);
  assert.equal(summary.postedRunCount, 1);
  rat(summary.totalGross, posted.gross, "portfolio posted gross");
  rat(summary.totalNet, posted.net, "portfolio posted net");
  assert.equal(summary.lastPayDate, posted.payDate);
});

test("REV-S2B-003d: pre-export reversal unlinks T&E; post-export reversal preserves links", async (t) => {
  ensurePiiEnv(KEY_A);
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "te-unlink.db") });
  t.after(() => driver.close());
  const env = await setupPayroll(driver, { companyId: "te-unlink-co" });
  const master = await seedMasterData(driver, env);
  for (const table of ["sales_commissions", "project_time_entries", "project_expenses"]) {
    await driver.execute(
      `CREATE TABLE ${table} (id TEXT, company_id TEXT, book_id TEXT, employee_id TEXT, payroll_run_id TEXT, status TEXT, version INTEGER, updated_at TEXT)`,
    );
  }
  const createEmployee = (empNo) =>
    runPtx(driver, env.scope, "clerk-1", (ctx) =>
      env.payroll.createEmployee(ctx, {
        empNo,
        fullName: `Employee ${empNo}`,
        roleTitle: "Technician",
        locationId: master.location.id,
        hireDate: "2026-01-01",
        payType: "hourly",
        rate: "25",
        filingStatus: "single",
        laFilingStatus: "none",
        paymentMethod: "ach",
        ssn: "123-45-6789",
        bankRouting: "021000021",
        bankAccount: "000123456",
      }),
    );
  const emp1 = master.employee;
  const emp2 = await createEmployee("E-TE-2");
  const makeRun = async (runNumber, payDate, employeeId) => {
    const run = await runPtx(driver, env.scope, "clerk-1", (ctx) =>
      env.payroll.createRun(
        ctx,
        {
          scheduleId: master.schedule.id,
          runNumber,
          periodStart: payDate,
          periodEnd: payDate,
          payDate,
          lines: [{ employeeId, regularHours: "40", otHours: "0" }],
        },
        { wormSchema: false },
      ),
    );
    await runPtx(driver, env.scope, "clerk-1", (ctx) => env.payroll.calculateRun(ctx, run.id));
    await runPtx(driver, env.scope, "approver-1", (ctx) => env.payroll.approveRun(ctx, run.id));
    return run;
  };
  const seedLinks = async (suffix, employeeId, runId) => {
    await driver.execute(
      "INSERT INTO sales_commissions (id, company_id, book_id, employee_id, payroll_run_id, status, version, updated_at) VALUES (?, ?, ?, ?, ?, 'approved', 1, '2026-01-01T00:00:00Z')",
      [`comm-${suffix}`, env.scope.companyId, env.scope.bookId, employeeId, runId],
    );
    await driver.execute(
      "INSERT INTO project_time_entries (id, company_id, book_id, employee_id, payroll_run_id, status, version, updated_at) VALUES (?, ?, ?, ?, NULL, 'approved', 1, '2026-01-01T00:00:00Z')",
      [`te-${suffix}`, env.scope.companyId, env.scope.bookId, employeeId],
    );
    await driver.execute(
      "INSERT INTO project_expenses (id, company_id, book_id, employee_id, payroll_run_id, status, version, updated_at) VALUES (?, ?, ?, ?, NULL, 'approved', 1, '2026-01-01T00:00:00Z')",
      [`exp-${suffix}`, env.scope.companyId, env.scope.bookId, employeeId],
    );
  };

  // Pre-export reversal: commissions released, T&E links cleared.
  const run1 = await makeRun("TE-PRE", "2026-12-11", emp1.id);
  await seedLinks("pre", emp1.id, run1.id);
  const posted1 = await runPtx(driver, env.scope, "approver-1", (ctx) =>
    env.payroll.postRun(ctx, run1.id),
  );
  assert.equal(posted1.run.accountingStatus, "posted");
  assert.equal(
    (await driver.query("SELECT payroll_run_id FROM project_time_entries WHERE id = 'te-pre'"))[0]
      .payroll_run_id,
    run1.id,
  );
  const reversed1 = await runPtx(driver, env.scope, "approver-2", (ctx) =>
    env.payroll.reverseRun(ctx, run1.id),
  );
  assert.equal(reversed1.run.accountingStatus, "reversed");
  assert.equal(reversed1.commissionsStatus, "released_approved");
  assert.equal(
    (await driver.query("SELECT status, payroll_run_id FROM sales_commissions WHERE id = 'comm-pre'"))[0]
      .payroll_run_id,
    null,
  );
  assert.equal(
    (await driver.query("SELECT payroll_run_id FROM project_time_entries WHERE id = 'te-pre'"))[0]
      .payroll_run_id,
    null,
  );
  assert.equal(
    (await driver.query("SELECT payroll_run_id FROM project_expenses WHERE id = 'exp-pre'"))[0]
      .payroll_run_id,
    null,
  );

  // Post-export reversal: commissions recovery_pending, T&E links untouched.
  const run2 = await makeRun("TE-POST", "2026-12-18", emp2.id);
  await seedLinks("post", emp2.id, run2.id);
  await runPtx(driver, env.scope, "approver-1", (ctx) => env.payroll.postRun(ctx, run2.id));
  await runPtx(driver, env.scope, "exporter", (ctx) =>
    env.payroll.exportRunNacha(ctx, run2.id, { actorRole: "controller" }),
  );
  const reversed2 = await runPtx(driver, env.scope, "approver-2", (ctx) =>
    env.payroll.reverseRun(ctx, run2.id, { confirmPostExportReversal: true }),
  );
  assert.equal(reversed2.run.accountingStatus, "reversed");
  assert.equal(reversed2.run.paymentStatus, "exported");
  assert.equal(reversed2.commissionsStatus, "recovery_pending");
  const commPost = (
    await driver.query("SELECT status, payroll_run_id FROM sales_commissions WHERE id = 'comm-post'")
  )[0];
  assert.equal(commPost.status, "recovery_pending");
  assert.equal(commPost.payroll_run_id, run2.id);
  assert.equal(
    (await driver.query("SELECT payroll_run_id FROM project_time_entries WHERE id = 'te-post'"))[0]
      .payroll_run_id,
    run2.id,
  );
  assert.equal(
    (await driver.query("SELECT payroll_run_id FROM project_expenses WHERE id = 'exp-post'"))[0]
      .payroll_run_id,
    run2.id,
  );
});

test("REV-S2B-004: createRun idempotent replay compares normalized lines and explicit runNumber", async (t) => {
  ensurePiiEnv(KEY_A);
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "idem-lines.db") });
  t.after(() => driver.close());
  const env = await setupPayroll(driver, { companyId: "idem-lines-co" });
  const master = await seedMasterData(driver, env);
  const baseInput = {
    scheduleId: master.schedule.id,
    runNumber: "IDEM-LINES-1",
    periodStart: "2026-12-01",
    periodEnd: "2026-12-07",
    payDate: "2026-12-11",
    memo: "idempotent payload",
    lines: [
      {
        employeeId: master.employee.id,
        regularHours: "40",
        otHours: "2",
        dtHours: "0",
        cashTips: "5",
        chargedTips: "3",
        bonus: "10",
        commission: "20",
        reimbursement: "15",
      },
    ],
  };
  const create = (input, key = "idem-lines-key") =>
    runPtx(
      driver,
      env.scope,
      "clerk-1",
      (ctx) => env.payroll.createRun(ctx, input, { wormSchema: false }),
      { idempotencyKey: key },
    );
  const first = await create(baseInput);
  assert.equal(first.runNumber, "IDEM-LINES-1");
  const replay = await create(baseInput);
  assert.equal(replay.id, first.id);
  assert.equal(replay.version, first.version);
  assert.equal(
    Number((await driver.query("SELECT COUNT(*) AS n FROM payroll_runs"))[0].n),
    1,
    "identical replay must not create a second run",
  );
  // Explicit runNumber supplied with a different value must conflict.
  await assert.rejects(
    () => create({ ...baseInput, runNumber: "IDEM-LINES-2" }),
    isConflict,
  );
  // Each normalized line field participates in the payload check.
  const mutations = [
    { regularHours: "41" },
    { otHours: "3" },
    { dtHours: "1" },
    { cashTips: "6" },
    { chargedTips: "4" },
    { bonus: "11" },
    { commission: "21" },
    { reimbursement: "16" },
    { employeeId: "other-employee" },
  ];
  for (const mutation of mutations) {
    await assert.rejects(
      () =>
        create({
          ...baseInput,
          lines: [{ ...baseInput.lines[0], ...mutation }],
        }),
      isConflict,
      `expected conflict for line mutation ${JSON.stringify(mutation)}`,
    );
  }
  assert.equal(Number((await driver.query("SELECT COUNT(*) AS n FROM payroll_runs"))[0].n), 1);
});
