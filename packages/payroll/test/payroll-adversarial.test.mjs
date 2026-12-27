// SPDX-License-Identifier: MIT
// Stage 2B adversarial PII-leakage tests: responses/records, thrown errors,
// audit JSON, WORM receipts, reports, and raw DB bytes never contain plaintext
// SSN/routing/account values.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryWormStore } from "@shing.wong/sure-worm/simulator";
import {
  AccountingError,
  createAccountingStore,
  openDriver,
} from "../../host-node/dist/index.js";
import {
  PayrollStore,
  buildPayrollRegisterPayload,
  buildPayrollStubPayload,
  buildPayrollTaxSummaryPayload,
  renderPayrollReport,
  runPayrollTransaction,
} from "../dist/index.js";
import {
  KEY_A,
  createCalculatedRun,
  ensurePiiEnv,
  runPtx,
  seedMasterData,
  setupPayroll,
} from "./stage2b-helpers.mjs";

const SECRETS = ["123-45-6789", "123456789", "021000021", "000123456"];
const SECRET_FULL = ["123-45-6789", "021000021", "000123456"];

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-payroll-leak-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function assertNoSecrets(value, label, secrets = SECRET_FULL) {
  const text =
    typeof value === "string"
      ? value
      : JSON.stringify(value, (_key, child) => (typeof child === "bigint" ? child.toString() : child));
  for (const secret of secrets) {
    assert.equal(text.includes(secret), false, `${label} leaked plaintext ${secret}`);
  }
}

test("Stage 2B leakage: errors, audit JSON, WORM payloads, reports and raw DB bytes contain no plaintext PII", async (t) => {
  ensurePiiEnv(KEY_A);
  const dir = tempDir(t);
  const dbPath = join(dir, "leak.db");
  const keyDir = join(dir, "worm-keys");
  mkdirSync(keyDir, { recursive: true });
  const driver = await openDriver({ engine: "sqlite", path: dbPath });
  t.after(() => driver.close());
  const env = await setupPayroll(driver, {
    companyId: "leak-co",
    modules: ["multi-company", "auth", "worm", "subledgers", "advanced-gl", "payroll"],
    wormEnabled: true,
    wormMode: "outbox",
    worm: { store: createMemoryWormStore(), keyDir },
  });

  // Invalid PII validation errors must not echo the supplied values.
  const invalidSsnSecret = "999-88-7777";
  const invalidRoutingSecret = "021000022";
  const invalidAccountSecret = "00012345@";
  for (const [field, value, secret] of [
    ["ssn", invalidSsnSecret, invalidSsnSecret],
    ["bankRouting", invalidRoutingSecret, invalidRoutingSecret],
    ["bankAccount", invalidAccountSecret, invalidAccountSecret],
  ]) {
    await assert.rejects(
      () =>
        runPtx(driver, env.scope, "clerk-1", (ctx) =>
          env.payroll.createEmployee(ctx, {
            empNo: `BAD-${field}`,
            fullName: "Bad Input",
            roleTitle: "Server",
            locationId: "missing",
            hireDate: "2026-01-01",
            payType: "hourly",
            rate: "20",
            [field]: value,
          }),
        ),
      (error) => {
        assert.ok(error instanceof AccountingError);
        assertNoSecrets(error.message, `error message ${field}`, [secret]);
        assertNoSecrets(error.details ?? null, `error details ${field}`, [secret]);
        assertNoSecrets(error.stack ?? "", `error stack ${field}`, [secret]);
        return true;
      },
    );
  }
  // Invalid SSN on an existing location (so validation is reached).
  const { location, employee } = await seedMasterData(driver, env);
  await assert.rejects(
    () =>
      runPtx(driver, env.scope, "clerk-1", (ctx) =>
        env.payroll.updateEmployee(ctx, { id: employee.id, ssn: invalidSsnSecret }),
      ),
    (error) => {
      assert.ok(error instanceof AccountingError);
      assertNoSecrets(error.message, "update error message", [invalidSsnSecret]);
      assertNoSecrets(error.details ?? null, "update error details", [invalidSsnSecret]);
      return true;
    },
  );
  await assert.rejects(
    () =>
      runPtx(driver, env.scope, "clerk-1", (ctx) =>
        env.payroll.updateEmployee(ctx, { id: employee.id, bankRouting: invalidRoutingSecret }),
      ),
    (error) => {
      assert.ok(error instanceof AccountingError);
      assertNoSecrets(error.message, "routing error message", [invalidRoutingSecret]);
      assertNoSecrets(error.details ?? null, "routing error details", [invalidRoutingSecret]);
      return true;
    },
  );
  await assert.rejects(
    () =>
      runPtx(driver, env.scope, "clerk-1", (ctx) =>
        env.payroll.updateEmployee(ctx, { id: employee.id, bankAccount: invalidAccountSecret }),
      ),
    (error) => {
      assert.ok(error instanceof AccountingError);
      assertNoSecrets(error.message, "account error message", [invalidAccountSecret]);
      assertNoSecrets(error.details ?? null, "account error details", [invalidAccountSecret]);
      return true;
    },
  );

  // Lifecycle with WORM receipts and audit.
  const { run } = await createCalculatedRun(driver, env, { location, employee, schedule: (await env.payroll.listSchedules(env.scope))[0] }, {
    runNumber: "LEAK-1",
    wormSchema: true,
    postOptions: { wormSchema: true },
  });
  const nacha = await runPtx(driver, env.scope, "exporter", (ctx) =>
    env.payroll.exportRunNacha(ctx, run.id, { actorRole: "controller" }),
  );
  assert.equal(nacha.replayed, false);
  // Report payloads + rendered artifacts must never expose plaintext PII, and
  // sure-document output is deterministic across repeated renders.
  const stubPayload = await buildPayrollStubPayload(driver, {
    companyId: env.scope.companyId,
    bookId: env.scope.bookId,
    runId: run.id,
    employeeId: employee.id,
    generatedAt: "2026-12-26T12:00:00.000Z",
  });
  const registerPayload = await buildPayrollRegisterPayload(driver, {
    companyId: env.scope.companyId,
    bookId: env.scope.bookId,
    runId: run.id,
    generatedAt: "2026-12-26T12:00:00.000Z",
  });
  const taxPayload = await buildPayrollTaxSummaryPayload(driver, {
    companyId: env.scope.companyId,
    bookId: env.scope.bookId,
    runId: run.id,
    generatedAt: "2026-12-26T12:00:00.000Z",
  });
  for (const payload of [stubPayload, registerPayload, taxPayload]) {
    assertNoSecrets(payload, `${payload.reportType} payload`, SECRETS);
    for (const format of payload.reportType === "payroll-stub" ? ["html", "json"] : ["html", "json", "csv"]) {
      const artifact = renderPayrollReport(payload, { format });
      assertNoSecrets(artifact.content, `${payload.reportType} ${format}`, SECRETS);
      assert.equal(
        artifact.contentSha256,
        renderPayrollReport(payload, { format }).contentSha256,
        "deterministic report hash",
      );
    }
  }

  const reversed = await runPtx(driver, env.scope, "approver-2", (ctx) =>
    env.payroll.reverseRun(ctx, run.id, {
      confirmPostExportReversal: true,
      wormSchema: true,
      actorRoles: ["controller"],
    }),
  );
  assert.equal(reversed.run.accountingStatus, "reversed");
  const runRecord = await env.payroll.getRun({ ...env.scope, id: run.id });
  assertNoSecrets(runRecord, "run record", SECRETS);
  const employeeRecord = await env.payroll.getEmployee({ ...env.scope, id: employee.id });
  assertNoSecrets(employeeRecord, "employee record", SECRETS);
  assertNoSecrets(employeeRecord, "employee ciphertext envelope", ["v2:"]);

  // Audit events (NACHA export, reversal, cancellation) must be PII-free.
  const auditRows = await driver.query(
    "SELECT event_type, summary_json FROM audit_events WHERE company_id = ?",
    [env.scope.companyId],
  );
  assert.ok(auditRows.some((row) => row.event_type === "payroll.nacha_exported"));
  assert.ok(auditRows.some((row) => row.event_type === "payroll.reversed"));
  for (const row of auditRows) {
    assertNoSecrets(row.summary_json, `audit ${row.event_type}`, SECRETS);
  }
  // WORM entries/receipts must be redacted and PII-free.
  const wormTables = await driver.query(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'worm_%' ORDER BY name",
  );
  for (const { name } of wormTables) {
    const rows = await driver.query(`SELECT * FROM ${name}`);
    assertNoSecrets(rows, `WORM table ${name}`, SECRETS);
  }
  const postReceipt = await driver.query(
    "SELECT entry_json FROM worm_archives WHERE event_type = 'payroll.posted'",
  );
  assert.equal(postReceipt.length >= 1, true);
  assert.equal(String(postReceipt[0].entry_json).includes("\"piiRedacted\":true"), true);
  const reverseReceipt = await driver.query(
    "SELECT entry_json FROM worm_archives WHERE event_type = 'payroll.reversed'",
  );
  assert.equal(reverseReceipt.length >= 1, true);
  assertNoSecrets(reverseReceipt, "reverse WORM receipt", SECRETS);

  // Raw DB bytes on disk contain ciphertext envelopes but no plaintext secrets.
  const rawDb = readFileSync(dbPath);
  for (const secret of SECRET_FULL) {
    assert.equal(rawDb.includes(Buffer.from(secret, "utf8")), false, `raw DB leaked ${secret}`);
  }
  const rawEmployee = (
    await driver.query("SELECT * FROM payroll_employees WHERE id = ?", [employee.id])
  )[0];
  assertNoSecrets(rawEmployee, "raw employee row", SECRETS);
});
