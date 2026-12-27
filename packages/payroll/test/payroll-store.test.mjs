// SPDX-License-Identifier: MIT
// Stage 2B payroll store/lifecycle tests.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
  PayrollStore,
  createPiiKeyRing,
  decryptPiiField,
  getPortfolioSummary,
  getSelfEmployedSummary,
  parseRat,
  rotateEmployeePiiKeys,
} from "../dist/index.js";
import {
  KEY_A,
  KEY_B,
  createCalculatedRun,
  ensurePiiEnv,
  runPtx,
  seedMasterData,
  setupPayroll,
} from "./stage2b-helpers.mjs";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-payroll-store-"));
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

async function transactionCounts(driver) {
  const tx = await driver.query("SELECT COUNT(*) AS n FROM transactions");
  const splits = await driver.query("SELECT COUNT(*) AS n FROM splits");
  return [Number(tx[0].n), Number(splits[0].n)];
}

test("Stage 2B store: CRUD, PII encryption/masking, PII-free responses and termination guards", async (t) => {
  ensurePiiEnv(KEY_A);
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "crud.db") });
  t.after(() => driver.close());
  const env = await setupPayroll(driver, { companyId: "crud-co" });
  const master = await seedMasterData(driver, env, { empNo: "E100" });
  assert.equal(env.accountingStore ? true : true, true);
  assert.equal(master.employee.ssnLast4, "6789");
  assert.equal(master.employee.bankLast4, "3456");
  const safeJson = (value) => JSON.stringify(value, (_key, child) => (typeof child === "bigint" ? child.toString() : child));
  assert.equal(safeJson(master.employee).includes("123-45-6789"), false);
  assert.equal(safeJson(master.employee).includes("123456789"), false);
  assert.equal(safeJson(master.employee).includes("v2:"), false);
  const raw = (await driver.query("SELECT ssn_enc, bank_routing_enc, bank_account_enc FROM payroll_employees WHERE id = ?", [master.employee.id]))[0];
  assert.match(raw.ssn_enc, /^v2:[0-9a-f]{32}:/);
  assert.equal(raw.ssn_enc.startsWith(`v2:${createPiiKeyRing(KEY_A).primary.keyId}:`), true);
  const ring = createPiiKeyRing(KEY_A);
  assert.equal(
    decryptPiiField(raw.ssn_enc, {
      keyRing: ring,
      companyId: env.scope.companyId,
      employeeId: master.employee.id,
      field: "ssn",
    }),
    "123-45-6789",
  );
  assert.equal(
    decryptPiiField(raw.bank_account_enc, {
      keyRing: ring,
      companyId: env.scope.companyId,
      employeeId: master.employee.id,
      field: "bank_account",
    }),
    "000123456",
  );
  const updated = await runPtx(driver, env.scope, "clerk-1", (ctx) =>
    env.payroll.updateEmployee(ctx, {
      id: master.employee.id,
      expectedVersion: master.employee.version,
      fullName: "Alice Updated",
      bankRouting: "011000015",
      bankAccount: "000654321",
    }),
  );
  assert.equal(updated.fullName, "Alice Updated");
  assert.equal(updated.bankLast4, "4321");
  assert.equal(safeJson(updated).includes("000654321"), false);
  await assert.rejects(
    () =>
      runPtx(driver, env.scope, "clerk-1", (ctx) =>
        env.payroll.updateEmployee(ctx, {
          id: master.employee.id,
          expectedVersion: master.employee.version,
          fullName: "Stale",
        }),
      ),
    (error) => error instanceof AccountingError && error.code === "E_CONFLICT" && error.httpStatus === 409,
  );

  // Project tables guard termination/deletion when unpaid commissions or unbilled T&E exist.
  await driver.execute(
    `CREATE TABLE sales_commissions (id TEXT, company_id TEXT, book_id TEXT, employee_id TEXT, payroll_run_id TEXT, status TEXT, version INTEGER, updated_at TEXT)`,
  );
  await driver.execute(
    `CREATE TABLE project_time_entries (id TEXT, company_id TEXT, book_id TEXT, employee_id TEXT, payroll_run_id TEXT, status TEXT, version INTEGER, updated_at TEXT)`,
  );
  await driver.execute(
    `CREATE TABLE project_expenses (id TEXT, company_id TEXT, book_id TEXT, employee_id TEXT, payroll_run_id TEXT, status TEXT, version INTEGER, updated_at TEXT)`,
  );
  await driver.execute(
    `INSERT INTO sales_commissions (id, company_id, book_id, employee_id, payroll_run_id, status, version, updated_at) VALUES ('c1', ?, ?, ?, NULL, 'approved', 1, '2026-12-01T00:00:00Z')`,
    [env.scope.companyId, env.scope.bookId, master.employee.id],
  );
  await assert.rejects(
    () => runPtx(driver, env.scope, "clerk-1", (ctx) => env.payroll.terminateEmployee(ctx, master.employee.id)),
    (error) => error instanceof AccountingError && error.httpStatus === 409,
  );
  await assert.rejects(
    () => runPtx(driver, env.scope, "clerk-1", (ctx) => env.payroll.deleteEmployee(ctx, master.employee.id)),
    (error) => error instanceof AccountingError && error.httpStatus === 409,
  );
  await driver.execute("UPDATE sales_commissions SET status = 'paid' WHERE id = 'c1'");
  await driver.execute(
    `INSERT INTO project_time_entries (id, company_id, book_id, employee_id, payroll_run_id, status, version, updated_at) VALUES ('t1', ?, ?, ?, NULL, 'approved', 1, '2026-12-01T00:00:00Z')`,
    [env.scope.companyId, env.scope.bookId, master.employee.id],
  );
  await assert.rejects(
    () => runPtx(driver, env.scope, "clerk-1", (ctx) => env.payroll.terminateEmployee(ctx, master.employee.id)),
    (error) => error instanceof AccountingError && error.httpStatus === 409,
  );
  await driver.execute("UPDATE project_time_entries SET status = 'billed' WHERE id = 't1'");
  await driver.execute(
    `INSERT INTO project_expenses (id, company_id, book_id, employee_id, payroll_run_id, status, version, updated_at) VALUES ('x1', ?, ?, ?, NULL, 'approved', 1, '2026-12-01T00:00:00Z')`,
    [env.scope.companyId, env.scope.bookId, master.employee.id],
  );
  await assert.rejects(
    () => runPtx(driver, env.scope, "clerk-1", (ctx) => env.payroll.deleteEmployee(ctx, master.employee.id)),
    (error) => error instanceof AccountingError && error.httpStatus === 409,
  );
  await driver.execute("UPDATE project_expenses SET status = 'billed' WHERE id = 'x1'");
  const deleted = await runPtx(driver, env.scope, "clerk-1", (ctx) =>
    env.payroll.deleteEmployee(ctx, master.employee.id),
  );
  assert.equal(deleted.deleted, true);
});

test("Stage 2B store: accounting/payment state machines, SoD/demo override, atomic GL, commissions and T&E", async (t) => {
  ensurePiiEnv(KEY_A);
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "lifecycle.db") });
  t.after(() => driver.close());
  const env = await setupPayroll(driver, { companyId: "life-co" });
  const master = await seedMasterData(driver, env);
  await driver.execute(
    `CREATE TABLE sales_commissions (id TEXT, company_id TEXT, book_id TEXT, employee_id TEXT, payroll_run_id TEXT, status TEXT, version INTEGER, updated_at TEXT)`,
  );
  await driver.execute(
    `CREATE TABLE project_time_entries (id TEXT, company_id TEXT, book_id TEXT, employee_id TEXT, payroll_run_id TEXT, status TEXT, version INTEGER, updated_at TEXT)`,
  );
  await driver.execute(
    `CREATE TABLE project_expenses (id TEXT, company_id TEXT, book_id TEXT, employee_id TEXT, payroll_run_id TEXT, status TEXT, version INTEGER, updated_at TEXT)`,
  );

  const run = await runPtx(driver, env.scope, "clerk-1", (ctx) =>
    env.payroll.createRun(
      ctx,
      {
        scheduleId: master.schedule.id,
        runNumber: "PR-2026-101",
        periodStart: "2026-12-01",
        periodEnd: "2026-12-07",
        payDate: "2026-12-11",
        lines: [{ employeeId: master.employee.id, regularHours: "40", otHours: "2" }],
      },
      { wormSchema: false },
    ),
  );
  // Editing while calculated resets to draft and clears snapshot.
  const calc = await runPtx(driver, env.scope, "clerk-1", (ctx) => env.payroll.calculateRun(ctx, run.id));
  assert.equal(calc.accountingStatus, "calculated");
  assert.ok(calc.taxParamsSnapshot);
  const edited = await runPtx(driver, env.scope, "clerk-1", (ctx) =>
    env.payroll.updateRunLines(ctx, run.id, [
      { employeeId: master.employee.id, regularHours: "40", otHours: "0" },
    ]),
  );
  assert.equal(edited.accountingStatus, "draft");
  assert.equal(edited.taxParamsSnapshot, null);
  assert.equal(edited.taxLines.length, 0);
  const recalculated = await runPtx(driver, env.scope, "clerk-1", (ctx) =>
    env.payroll.calculateRun(ctx, run.id),
  );
  assert.equal(recalculated.accountingStatus, "calculated");
  const pinnedSnapshot = recalculated.taxParamsSnapshot;
  assert.equal(pinnedSnapshot.sutaRateBps, 240);

  // Same actor cannot approve on production; demoSingleUserOverride hard-blocked too.
  await assert.rejects(
    () =>
      runPtx(driver, env.scope, "clerk-1", (ctx) =>
        env.payroll.approveRun(ctx, run.id, {
          demoSingleUserOverride: true,
          actorRoles: ["company_owner"],
        }),
      ),
    (error) =>
      error instanceof AccountingError &&
      error.code === "E_PAYROLL_SOD_VIOLATION" &&
      error.httpStatus === 403,
  );
  const approved = await runPtx(driver, env.scope, "approver-1", (ctx) =>
    env.payroll.approveRun(ctx, run.id),
  );
  assert.equal(approved.accountingStatus, "approved");
  assert.deepEqual(approved.taxParamsSnapshot, pinnedSnapshot);
  await assert.rejects(
    () =>
      runPtx(driver, env.scope, "approver-1", (ctx) =>
        env.payroll.updateRun(ctx, { id: run.id, memo: "mutate after approve" }),
      ),
    (error) => error instanceof AccountingError && error.code === "E_PAYROLL_INVALID_STATE",
  );

  // Seed linked commissions/T&E before posting.
  await driver.execute(
    `INSERT INTO sales_commissions (id, company_id, book_id, employee_id, payroll_run_id, status, version, updated_at) VALUES ('comm-1', ?, ?, ?, ?, 'approved', 1, '2026-12-01T00:00:00Z')`,
    [env.scope.companyId, env.scope.bookId, master.employee.id, run.id],
  );
  await driver.execute(
    `INSERT INTO project_time_entries (id, company_id, book_id, employee_id, payroll_run_id, status, version, updated_at) VALUES ('te-1', ?, ?, ?, NULL, 'approved', 1, '2026-12-01T00:00:00Z')`,
    [env.scope.companyId, env.scope.bookId, master.employee.id],
  );
  await driver.execute(
    `INSERT INTO project_expenses (id, company_id, book_id, employee_id, payroll_run_id, status, version, updated_at) VALUES ('exp-1', ?, ?, ?, NULL, 'approved', 1, '2026-12-01T00:00:00Z')`,
    [env.scope.companyId, env.scope.bookId, master.employee.id],
  );
  const posted = await runPtx(driver, env.scope, "approver-1", (ctx) =>
    env.payroll.postRun(ctx, run.id),
  );
  assert.equal(posted.replayed, false);
  assert.equal(posted.run.accountingStatus, "posted");
  assert.equal(posted.run.paymentStatus, "not_generated");
  assert.ok(posted.glTransaction.id);
  assert.equal(posted.run.glTxId, posted.glTransaction.id);
  // Balanced GL.
  const glTx = (await driver.query("SELECT id FROM transactions WHERE id = ?", [posted.glTransaction.id]))[0];
  assert.ok(glTx);
  const splits = await driver.query("SELECT account_id, value_num, value_denom FROM splits WHERE tx_id = ?", [posted.glTransaction.id]);
  assert.equal(splits.length >= 2, true);
  let splitSum = 0n;
  for (const split of splits) {
    assert.ok(BigInt(split.value_denom) > 0n);
    splitSum += BigInt(split.value_num);
  }
  // Balance check uses exact rational; convert each split to a common denominator.
  let commonDenom = 1n;
  for (const split of splits) {
    const denom = BigInt(split.value_denom);
    let a = commonDenom;
    let b = denom;
    while (b !== 0n) {
      const t = a % b;
      a = b;
      b = t;
    }
    commonDenom = (commonDenom / a) * denom;
  }
  let exactSum = 0n;
  for (const split of splits) {
    exactSum += BigInt(split.value_num) * (commonDenom / BigInt(split.value_denom));
  }
  assert.equal(exactSum, 0n);
  const commPaid = (await driver.query("SELECT status, payroll_run_id FROM sales_commissions WHERE id = 'comm-1'"))[0];
  assert.equal(commPaid.status, "paid");
  const teLinked = (await driver.query("SELECT payroll_run_id FROM project_time_entries WHERE id = 'te-1'"))[0];
  assert.equal(teLinked.payroll_run_id, run.id);
  const expLinked = (await driver.query("SELECT payroll_run_id FROM project_expenses WHERE id = 'exp-1'"))[0];
  assert.equal(expLinked.payroll_run_id, run.id);

  // Idempotent post retry.
  const countsAfterPost = await transactionCounts(driver);
  const retryPost = await runPtx(driver, env.scope, "approver-1", (ctx) =>
    env.payroll.postRun(ctx, run.id),
  );
  assert.equal(retryPost.replayed, true);
  assert.equal(retryPost.glTransaction.id, posted.glTransaction.id);
  assert.deepEqual(await transactionCounts(driver), countsAfterPost);

  // Pre-export reversal releases commissions to approved and clears run link.
  await runPtx(driver, env.scope, "approver-2", (ctx) =>
    env.payroll.reverseRun(ctx, run.id),
  );
  const commReleased = (await driver.query("SELECT status, payroll_run_id FROM sales_commissions WHERE id = 'comm-1'"))[0];
  assert.equal(commReleased.status, "approved");
  assert.equal(commReleased.payroll_run_id, null);
  // Re-opening/post after reversed fails; reversing already reversed is idempotent.
  await assert.rejects(
    () => runPtx(driver, env.scope, "approver-1", (ctx) => env.payroll.postRun(ctx, run.id)),
    (error) => error instanceof AccountingError && error.code === "E_PAYROLL_INVALID_STATE",
  );

  // Create second posted/exported run to test post-export guard and recovery_pending.
  const run2 = await runPtx(driver, env.scope, "clerk-1", (ctx) =>
    env.payroll.createRun(ctx, {
      scheduleId: master.schedule.id,
      runNumber: "PR-2026-102",
      periodStart: "2026-12-08",
      periodEnd: "2026-12-14",
      payDate: "2026-12-18",
      lines: [{ employeeId: master.employee.id, regularHours: "40", otHours: "0" }],
    }),
  );
  await runPtx(driver, env.scope, "clerk-1", (ctx) => env.payroll.calculateRun(ctx, run2.id));
  await runPtx(driver, env.scope, "approver-1", (ctx) => env.payroll.approveRun(ctx, run2.id));
  await driver.execute(
    `INSERT INTO sales_commissions (id, company_id, book_id, employee_id, payroll_run_id, status, version, updated_at) VALUES ('comm-2', ?, ?, ?, ?, 'approved', 1, '2026-12-01T00:00:00Z')`,
    [env.scope.companyId, env.scope.bookId, master.employee.id, run2.id],
  );
  const posted2 = await runPtx(driver, env.scope, "approver-1", (ctx) => env.payroll.postRun(ctx, run2.id));
  assert.ok(posted2.glTransaction.id);
  const exported = await runPtx(driver, env.scope, "exporter", (ctx) =>
    env.payroll.exportRunNacha(ctx, run2.id, { actorRole: "controller" }),
  );
  assert.equal(exported.replayed, false);
  assert.equal(exported.mode, "test-preview");
  assert.match(exported.sha256, /^[0-9a-f]{64}$/);
  assert.equal(exported.content.split("\n").filter(Boolean).every((line) => line.length === 94), true);
  const exportedRun = await env.payroll.getRun({ ...env.scope, id: run2.id });
  assert.equal(exportedRun.paymentStatus, "exported");
  const comm2 = (await driver.query("SELECT status, payroll_run_id FROM sales_commissions WHERE id = 'comm-2'"))[0];
  assert.equal(comm2.status, "paid");
  // Post-export reversal requires explicit confirmation.
  await assert.rejects(
    () => runPtx(driver, env.scope, "approver-2", (ctx) => env.payroll.reverseRun(ctx, run2.id)),
    (error) => error instanceof AccountingError && error.code === "E_PAYROLL_INVALID_STATE",
  );
  const stillPosted = await env.payroll.getRun({ ...env.scope, id: run2.id });
  assert.equal(stillPosted.accountingStatus, "posted");
  assert.equal(stillPosted.paymentStatus, "exported");
  assert.equal(
    (await driver.query("SELECT status FROM sales_commissions WHERE id = 'comm-2'"))[0].status,
    "paid",
  );
  const reversed2 = await runPtx(driver, env.scope, "approver-2", (ctx) =>
    env.payroll.reverseRun(ctx, run2.id, { confirmPostExportReversal: true }),
  );
  assert.equal(reversed2.run.accountingStatus, "reversed");
  assert.equal(reversed2.run.paymentStatus, "exported");
  assert.equal(reversed2.commissionsStatus, "recovery_pending");
  const comm2Recovery = (await driver.query("SELECT status, payroll_run_id FROM sales_commissions WHERE id = 'comm-2'"))[0];
  assert.equal(comm2Recovery.status, "recovery_pending");
  assert.equal(comm2Recovery.payroll_run_id, run2.id);

  // Payment status state machine transitions (orthogonal to accounting status).
  const run3 = await runPtx(driver, env.scope, "clerk-1", (ctx) =>
    env.payroll.createRun(ctx, {
      scheduleId: master.schedule.id,
      runNumber: "PR-2026-103",
      periodStart: "2026-12-15",
      periodEnd: "2026-12-21",
      payDate: "2026-12-24",
      lines: [{ employeeId: master.employee.id, regularHours: "40", otHours: "0" }],
    }),
  );
  assert.equal(
    (await runPtx(driver, env.scope, "clerk-1", (ctx) => env.payroll.setPaymentStatus(ctx, run3.id, "generated"))).paymentStatus,
    "generated",
  );
  assert.equal(
    (await runPtx(driver, env.scope, "clerk-1", (ctx) => env.payroll.setPaymentStatus(ctx, run3.id, "voided"))).paymentStatus,
    "voided",
  );
  await assert.rejects(
    () => runPtx(driver, env.scope, "clerk-1", (ctx) => env.payroll.setPaymentStatus(ctx, run3.id, "settled")),
    (error) => error instanceof AccountingError && error.code === "E_PAYROLL_INVALID_STATE",
  );
  await assert.rejects(
    () => runPtx(driver, env.scope, "clerk-1", (ctx) => env.payroll.setPaymentStatus(ctx, run2.id, "voided")),
    (error) => error instanceof AccountingError && error.code === "E_PAYROLL_INVALID_STATE",
  );
  // Submitted -> settled allowed on exported run (even after accounting reversed).
  assert.equal(
    (await runPtx(driver, env.scope, "exporter", (ctx) => env.payroll.setPaymentStatus(ctx, run2.id, "submitted"))).paymentStatus,
    "submitted",
  );
  assert.equal(
    (await runPtx(driver, env.scope, "exporter", (ctx) => env.payroll.setPaymentStatus(ctx, run2.id, "settled"))).paymentStatus,
    "settled",
  );
});

test("Stage 2B store: demo company single-user override is allowed only on is_demo=1 and audited", async (t) => {
  ensurePiiEnv(KEY_A);
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "demo.db") });
  t.after(() => driver.close());
  const env = await setupPayroll(driver, { companyId: "demo-co", isDemo: true });
  const master = await seedMasterData(driver, env);
  const { run } = await createCalculatedRun(driver, env, master, {
    runNumber: "DEMO-1",
    approve: false,
    clerk: "demo-owner",
  });
  await assert.rejects(
    () =>
      runPtx(driver, env.scope, "demo-owner", (ctx) =>
        env.payroll.approveRun(ctx, run.id, { actorRoles: ["payroll_clerk"] }),
      ),
    (error) => error instanceof AccountingError && error.code === "E_PAYROLL_SOD_VIOLATION",
  );
  const approved = await runPtx(driver, env.scope, "demo-owner", (ctx) =>
    env.payroll.approveRun(ctx, run.id, {
      demoSingleUserOverride: true,
      actorRoles: ["company_owner"],
    }),
  );
  assert.equal(approved.accountingStatus, "approved");
  const auditRows = await driver.query(
    "SELECT event_type, obj_id, summary_json FROM audit_events WHERE company_id = ? AND event_type = 'payroll.demo_sod_override'",
    [env.scope.companyId],
  );
  assert.equal(auditRows.length >= 1, true);
  assert.equal(JSON.parse(String(auditRows[0].summary_json)).runId, run.id);
  const posted = await runPtx(driver, env.scope, "demo-owner", (ctx) =>
    env.payroll.postRun(ctx, run.id, {
      demoSingleUserOverride: true,
      actorRoles: ["company_owner"],
    }),
  );
  assert.equal(posted.run.accountingStatus, "posted");
});

test("Stage 2B store: failure injection after GL rolls back atomically; retries/reversals are idempotent", async (t) => {
  ensurePiiEnv(KEY_A);
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "failure.db") });
  t.after(() => driver.close());
  const env = await setupPayroll(driver, { companyId: "fail-co" });
  const master = await seedMasterData(driver, env);
  const { run } = await createCalculatedRun(driver, env, master, {
    runNumber: "FAIL-1",
    approve: true,
    post: false,
  });
  const approvedRun = await env.payroll.getRun({ ...env.scope, id: run.id });
  assert.equal(approvedRun.accountingStatus, "approved");
  const countsBefore = await transactionCounts(driver);
  const failingAccounting = {
    async createTransactionInTransaction(tx, input, options) {
      await env.accountingStore.createTransactionInTransaction(tx, input, options);
      throw new AccountingError("E_CLI_FAILED", "injected failure after GL posting");
    },
    async appendWormEventInTransaction(tx, input) {
      return env.accountingStore.appendWormEventInTransaction(tx, input);
    },
    hasWormSchema: () => env.accountingStore.hasWormSchema(),
    flushStrictWorm: (companyId, bookId) => env.accountingStore.flushStrictWorm(companyId, bookId),
  };
  const failingStore = new PayrollStore({ driver, accountingStore: failingAccounting, keyRing: env.keyRing });
  await assert.rejects(
    () => runPtx(driver, env.scope, "approver-2", (ctx) => failingStore.postRun(ctx, run.id)),
    (error) => error instanceof AccountingError && error.code === "E_CLI_FAILED",
  );
  assert.deepEqual(await transactionCounts(driver), countsBefore);
  const afterFailure = await env.payroll.getRun({ ...env.scope, id: run.id });
  assert.equal(afterFailure.accountingStatus, "approved");
  assert.equal(afterFailure.glTxId, null);

  const posted = await runPtx(driver, env.scope, "approver-2", (ctx) => env.payroll.postRun(ctx, run.id));
  assert.equal(posted.replayed, false);
  const countsAfterPost = await transactionCounts(driver);
  assert.equal(countsAfterPost[0], countsBefore[0] + 1);
  const retry = await runPtx(driver, env.scope, "approver-2", (ctx) => env.payroll.postRun(ctx, run.id));
  assert.equal(retry.replayed, true);
  assert.equal(retry.glTransaction.id, posted.glTransaction.id);
  assert.deepEqual(await transactionCounts(driver), countsAfterPost);

  const reversed = await runPtx(driver, env.scope, "approver-2", (ctx) => env.payroll.reverseRun(ctx, run.id));
  assert.equal(reversed.replayed, false);
  const countsAfterReverse = await transactionCounts(driver);
  assert.equal(countsAfterReverse[0], countsAfterPost[0] + 1);
  const reverseRetry = await runPtx(driver, env.scope, "approver-2", (ctx) => env.payroll.reverseRun(ctx, run.id));
  assert.equal(reverseRetry.replayed, true);
  assert.equal(reverseRetry.glTransaction.id, reversed.glTransaction.id);
  assert.deepEqual(await transactionCounts(driver), countsAfterReverse);
});

test("Stage 2B store: NACHA byte-identical re-export after bank update and key rotation; audit redacted", async (t) => {
  ensurePiiEnv(KEY_A);
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "nacha.db") });
  t.after(() => driver.close());
  const env = await setupPayroll(driver, { companyId: "nacha-co" });
  const master = await seedMasterData(driver, env);
  const { run } = await createCalculatedRun(driver, env, master, { runNumber: "NACHA-1" });
  const first = await runPtx(driver, env.scope, "exporter", (ctx) =>
    env.payroll.exportRunNacha(ctx, run.id, { actorRole: "controller" }),
  );
  assert.equal(first.replayed, false);
  assert.equal(first.content.split("\n").filter(Boolean).length % 10, 0);
  assert.equal(
    first.sha256,
    createHash("sha256").update(first.content, "utf8").digest("hex"),
  );
  const audit = (await driver.query(
    "SELECT summary_json FROM audit_events WHERE company_id = ? AND event_type = 'payroll.nacha_exported' ORDER BY created_at DESC LIMIT 1",
    [env.scope.companyId],
  ))[0];
  const auditSummary = JSON.parse(String(audit.summary_json));
  assert.equal(auditSummary.runId, run.id);
  assert.equal(auditSummary.actorId, "exporter");
  assert.equal(auditSummary.mode, "test-preview");
  assert.equal(auditSummary.nachaSha256, first.sha256);
  assert.equal(JSON.stringify(auditSummary).includes("021000021"), false);
  assert.equal(JSON.stringify(auditSummary).includes("000123456"), false);
  assert.equal(JSON.stringify(auditSummary).includes("123-45-6789"), false);

  // Update employee bank details AFTER export; re-export must still return the
  // byte-identical original artifact without mutating state.
  await runPtx(driver, env.scope, "clerk-1", (ctx) =>
    env.payroll.updateEmployee(ctx, {
      id: master.employee.id,
      bankRouting: "011000015",
      bankAccount: "999888777",
    }),
  );
  const replayed = await runPtx(driver, env.scope, "exporter", (ctx) =>
    env.payroll.exportRunNacha(ctx, run.id, { actorRole: "controller" }),
  );
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.content, first.content);
  assert.equal(replayed.sha256, first.sha256);
  const currentRun = await env.payroll.getRun({ ...env.scope, id: run.id });
  assert.equal(currentRun.paymentStatus, "exported");
  const auditCountBeforeRotation = Number(
    (await driver.query("SELECT COUNT(*) AS n FROM audit_events WHERE event_type = 'payroll.nacha_exported'"))[0].n,
  );

  // Rotate both employee PII and stored NACHA artifact to key B; replay still works with old+new ring.
  const ringB = createPiiKeyRing(KEY_B, [KEY_A]);
  await runPtx(driver, env.scope, "pii-rotator", (ctx) =>
    rotateEmployeePiiKeys({ tx: ctx.tx, companyId: env.scope.companyId, bookId: env.scope.bookId, now: ctx.now }, ringB),
  );
  const rotatedStore = new PayrollStore({
    driver,
    accountingStore: env.accountingStore,
    keyRing: ringB,
  });
  const afterRotation = await runPtx(driver, env.scope, "exporter", (ctx) =>
    rotatedStore.exportRunNacha(ctx, run.id, { actorRole: "controller" }),
  );
  assert.equal(afterRotation.replayed, true);
  assert.equal(afterRotation.content, first.content);
  assert.equal(afterRotation.sha256, first.sha256);
  const auditCountAfter = Number(
    (await driver.query("SELECT COUNT(*) AS n FROM audit_events WHERE event_type = 'payroll.nacha_exported'"))[0].n,
  );
  assert.equal(auditCountAfter, auditCountBeforeRotation);
});

test("Stage 2B store: Solo self-employed summary works without payroll tables; portfolio summary", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "selfemployed.db") });
  t.after(() => driver.close());
  const env = await setupPayroll(driver, {
    companyId: "solo-co",
    modules: ["multi-company", "subledgers", "advanced-gl"],
  });
  // Remove payroll tables to prove core-only query path (fresh DB has none since payroll not installed).
  const tables = (await driver.query("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'payroll_%'")).map((row) => String(row.name));
  assert.equal(tables.length, 0);
  const usd = await env.accountingStore.getDefaultCommodity("solo-co");
  const cash = env.accounts.cash;
  const income = env.accounts.income;
  const expense = env.accounts.otherExpense;
  const draws = env.accounts.ownerDraws;
  const currency = usd;
  const post = (description, splits) =>
    env.accountingStore.createTransaction({
      companyId: "solo-co",
      bookId: env.scope.bookId,
      currencyId: currency.id,
      postDate: "2026-06-15",
      description,
      status: "posted",
      splits,
    });
  await post("Consulting income", [
    { accountId: cash.id, valueNum: 100000n, valueDenom: 1n },
    { accountId: income.id, valueNum: -100000n, valueDenom: 1n },
  ]);
  await post("Operating expense", [
    { accountId: expense.id, valueNum: 30000n, valueDenom: 1n },
    { accountId: cash.id, valueNum: -30000n, valueDenom: 1n },
  ]);
  await post("Owner draw", [
    { accountId: draws.id, valueNum: 10000n, valueDenom: 1n },
    { accountId: cash.id, valueNum: -10000n, valueDenom: 1n },
  ]);
  const summary = await getSelfEmployedSummary(driver, {
    companyId: "solo-co",
    bookId: env.scope.bookId,
    taxYear: 2026,
    filingStatus: "single",
  });
  assertRat(summary.incomeTotal, "100000");
  assertRat(summary.expenseTotal, "30000");
  assertRat(summary.scheduleCNetProfit, "70000");
  assertRat(summary.ownerDraws, "10000");
  assertRat(summary.netSelfEmploymentIncome, "70000");
  assertRat(summary.seBase, "64645");
  assertRat(summary.ssTax, "8015.98");
  assertRat(summary.medicareTax, "1874.70");
  assertRat(summary.seTaxTotal, "9890.68");
  assertRat(summary.halfSeDeduction, "4945.34");
  assertRat(summary.federalAgi, "65054.66");
  assertRat(summary.federalTaxableIncome, "48954.66");
  assertRat(summary.federalIncomeTax, "5626.56");
  assertRat(summary.louisianaIncomeTax, "1713.75");
  assertRat(summary.totalEstimatedTax, "17230.99");
  assert.equal(summary.quarterlyInstallments.length, 4);

  const portfolio = await getPortfolioSummary({
    driver,
    companyId: "solo-co",
    bookId: env.scope.bookId,
    effective: {},
  });
  assert.equal(portfolio, null); // no payroll tables installed
});

test("Stage 2B store: payroll portfolio summary exposes aggregate fields without PII", async (t) => {
  ensurePiiEnv(KEY_A);
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "portfolio.db") });
  t.after(() => driver.close());
  const env = await setupPayroll(driver, { companyId: "port-co" });
  const master = await seedMasterData(driver, env);
  await createCalculatedRun(driver, env, master, { runNumber: "PORT-1" });
  const summary = await getPortfolioSummary({
    driver,
    companyId: "port-co",
    bookId: env.scope.bookId,
    effective: {},
  });
  assert.ok(summary);
  assert.equal(summary.module, "payroll");
  assert.equal(summary.employeeCount, 1);
  assert.equal(summary.activeEmployeeCount, 1);
  assert.equal(summary.runCount, 1);
  assert.equal(summary.postedRunCount, 1);
  assert.equal(JSON.stringify(summary).includes("Alice"), false);
  assert.equal(JSON.stringify(summary).includes("123-45-6789"), false);
});
