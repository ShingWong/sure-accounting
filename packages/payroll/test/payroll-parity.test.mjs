// SPDX-License-Identifier: MIT
// Stage 2B multi-engine store parity: SQLite, Turso and PostgreSQL when
// configured. Exercises store CRUD, payroll lifecycle, GL post/reverse,
// NACHA artifact persistence and reporting on one shared scenario.

import { test } from "node:test";
import assert from "node:assert/strict";
import { withEngine } from "../../host-node/test/engine-helpers.mjs";
import {
  PayrollStore,
  parseRat,
  wireRat,
  getPortfolioSummary,
  getReportCatalog,
} from "../dist/index.js";
import {
  KEY_A,
  ensurePiiEnv,
  runPtx,
  seedMasterData,
  setupPayroll,
  createCalculatedRun,
} from "./stage2b-helpers.mjs";

function sameRat(actual, expected) {
  const a = parseRat(actual, "actual");
  const b = parseRat(expected, "expected");
  return a.num * b.denom === b.num * a.denom;
}

for (const engine of ["sqlite", "turso", "postgres"]) {
  test(`Stage 2B parity: payroll store/lifecycles on ${engine}`, async (t) => {
    ensurePiiEnv(KEY_A);
    await withEngine(engine, t, async (driver) => {
      const companyId = `parity-${engine}`;
      const env = await setupPayroll(driver, { companyId });
      // All 8 payroll tables are queryable via the shared SQL surface.
      for (const table of [
        "payroll_locations",
        "payroll_employees",
        "payroll_deduction_plans",
        "payroll_employee_deductions",
        "payroll_schedules",
        "payroll_runs",
        "payroll_run_lines",
        "payroll_run_tax_lines",
      ]) {
        const rows = await driver.query(`SELECT COUNT(*) AS n FROM ${table}`);
        assert.equal(Number(rows[0].n), 0, `${engine} empty ${table}`);
      }
      const master = await seedMasterData(driver, env, {
        empNo: `E-${engine}`,
        fullName: `Parity ${engine}`,
      });
      assert.equal(master.employee.ssnLast4, "6789");
      assert.equal(master.employee.bankLast4, "3456");

      // Idempotent run creation under a shared key.
      const run = await runPtx(
        driver,
        env.scope,
        "clerk-1",
        (ctx) =>
          env.payroll.createRun(
            ctx,
            {
              scheduleId: master.schedule.id,
              runNumber: `PR-${engine}`,
              periodStart: "2026-12-01",
              periodEnd: "2026-12-07",
              payDate: "2026-12-11",
              lines: [{ employeeId: master.employee.id, regularHours: "40", otHours: "2" }],
            },
            { wormSchema: false },
          ),
        { idempotencyKey: `parity-run-${engine}` },
      );
      const runReplay = await runPtx(
        driver,
        env.scope,
        "clerk-1",
        (ctx) =>
          env.payroll.createRun(
            ctx,
            {
              scheduleId: master.schedule.id,
              runNumber: `PR-${engine}`,
              periodStart: "2026-12-01",
              periodEnd: "2026-12-07",
              payDate: "2026-12-11",
              lines: [{ employeeId: master.employee.id, regularHours: "40", otHours: "2" }],
            },
            { wormSchema: false },
          ),
        { idempotencyKey: `parity-run-${engine}` },
      );
      assert.equal(runReplay.id, run.id);

      const calculated = await runPtx(driver, env.scope, "clerk-1", (ctx) =>
        env.payroll.calculateRun(ctx, run.id),
      );
      assert.equal(calculated.accountingStatus, "calculated");
      assert.equal(calculated.taxParamsSnapshot.sutaRateBps, 240);
      assert.equal(calculated.taxLines.length >= 6, true);
      assert.equal(sameRat(calculated.net, "706.36"), true);

      const approved = await runPtx(driver, env.scope, "approver-1", (ctx) =>
        env.payroll.approveRun(ctx, run.id),
      );
      assert.equal(approved.accountingStatus, "approved");
      assert.equal(approved.approvedBy, "approver-1");

      const posted = await runPtx(driver, env.scope, "approver-1", (ctx) =>
        env.payroll.postRun(ctx, run.id),
      );
      assert.equal(posted.run.accountingStatus, "posted");
      assert.equal(posted.glTransaction.status, "posted");
      const splits = await driver.query(
        "SELECT value_num, value_denom FROM splits WHERE tx_id = ?".replace("?", driver.engineName === "postgres" ? "$1" : "?"),
        [posted.glTransaction.id],
      );
      assert.equal(splits.length >= 2, true);
      let common = 1n;
      for (const split of splits) {
        const d = BigInt(split.value_denom);
        let a = common;
        let b = d;
        while (b !== 0n) {
          const r = a % b;
          a = b;
          b = r;
        }
        common = (common / a) * d;
      }
      let sum = 0n;
      for (const split of splits) {
        sum += BigInt(split.value_num) * (common / BigInt(split.value_denom));
      }
      assert.equal(sum, 0n, `${engine} balanced GL`);

      const nacha = await runPtx(driver, env.scope, "exporter", (ctx) =>
        env.payroll.exportRunNacha(ctx, run.id, { actorRole: "controller" }),
      );
      assert.equal(nacha.replayed, false);
      assert.equal(nacha.sha256.length, 64);
      assert.equal(nacha.content.split("\n").filter(Boolean).every((line) => line.length === 94), true);
      const replayed = await runPtx(driver, env.scope, "exporter", (ctx) =>
        env.payroll.exportRunNacha(ctx, run.id, { actorRole: "controller" }),
      );
      assert.equal(replayed.replayed, true);
      assert.equal(replayed.content, nacha.content);
      assert.equal(replayed.sha256, nacha.sha256);
      assert.equal(replayed.entryCount, nacha.entryCount);
      assert.equal(sameRat(replayed.totalCredits, wireRat(nacha.totalCredits)), true);

      const reversed = await runPtx(driver, env.scope, "approver-2", (ctx) =>
        env.payroll.reverseRun(ctx, run.id, { confirmPostExportReversal: true }),
      );
      assert.equal(reversed.run.accountingStatus, "reversed");
      assert.equal(reversed.run.paymentStatus, "exported");
      assert.equal(reversed.glTransaction.status, "posted");

      const report = await env.payroll.getRun({ ...env.scope, id: run.id });
      assert.equal(report.accountingStatus, "reversed");
      assert.equal(getReportCatalog({ payroll: true }).length, 4);
      assert.equal(getReportCatalog({ payroll: false, selfEmployedTax: true }).length, 1);
      const portfolio = await getPortfolioSummary({
        driver,
        companyId,
        bookId: env.scope.bookId,
        effective: {},
      });
      assert.equal(portfolio.employeeCount, 1);
      assert.equal(portfolio.runCount, 1);
      assert.equal(portfolio.postedRunCount, 0);
    });
  });
}
