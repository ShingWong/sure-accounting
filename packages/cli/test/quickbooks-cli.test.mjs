// SPDX-License-Identifier: MIT
// Stage Q-B CLI coverage: lazy QuickBooks import/export verbs, deterministic
// dry-run plans, stale-plan guard, missing-DB zero-file guard and .qbo bank
// dry-run extension inference.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { COMMAND_SCHEMA } from "../dist/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, "..");
const root = resolve(pkg, "..", "..");
const bin = join(pkg, "bin", "sure-accounting.mjs");
const fixtures = resolve(root, "packages", "host-node", "test", "fixtures", "quickbooks");
const registerHooks = pathToFileURL(join(here, "register-lazy-hooks.mjs")).href;

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "sure-qb-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function run(args, options = {}) {
  const result = spawnSync(process.execPath, [bin, ...args], {
    encoding: "utf8",
    cwd: root,
    env: {
      ...process.env,
      SURE_ACCOUNTING_DATA_DIR: options.dataDir ?? join(tmpdir(), "sure-qb-cli-data"),
      SURE_ACCOUNTING_WORM_SIMULATOR: "memory",
      SURE_ACCOUNTING_WORM_BUCKET: "qb-cli-test-bucket",
      ...(options.env ?? {}),
    },
    timeout: 120_000,
  });
  return { code: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function agent(envelope, options = {}) {
  const result = run(["--agent", JSON.stringify(envelope)], options);
  const lines = result.stdout.trim().split("\n");
  assert.equal(lines.length, 1, `expected one JSON line, got: ${result.stdout}${result.stderr}`);
  return { result, body: JSON.parse(lines[0]) };
}

function ok(envelope, options, label) {
  const value = agent(envelope, options);
  assert.equal(value.result.code, 0, `${label}: ${value.result.stdout}${value.result.stderr}`);
  assert.equal(value.body.ok, true, `${label}: ${JSON.stringify(value.body)}`);
  return value.body.data;
}

function countRows(db, table) {
  const raw = new DatabaseSync(db, { readOnly: true });
  try {
    return Number(raw.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count);
  } finally {
    raw.close();
  }
}

test("Q3.1: quickbooks.import/export schema flags and deterministic dry-run/live flows", (t) => {
  const dir = tempDir(t);
  const db = join(dir, "qb.db");
  const env = {
    SURE_ACCOUNTING_WORM_SIMULATOR: "memory",
    SURE_ACCOUNTING_WORM_BUCKET: "qb-cli-test-bucket",
    SURE_ACCOUNTING_WORM_KEY_DIR: join(dir, "keys"),
  };
  assert.ok(COMMAND_SCHEMA["quickbooks.import"].flags.includes("source-id"));
  assert.equal(COMMAND_SCHEMA["quickbooks.export"].flags.includes("source-id"), false);
  assert.ok(COMMAND_SCHEMA["quickbooks.import"].flags.includes("expected-plan-hash"));
  assert.ok(COMMAND_SCHEMA["quickbooks.import"].flags.includes("encoding"));

  const init = ok({ command: "init", args: { db, modules: "subledgers" } }, { env }, "init");
  assert.ok(init.bookId);
  const iif = join(fixtures, "bayou-hardware-desktop.iif");

  const dry = ok(
    { command: "quickbooks.import", args: { db, file: iif, "dry-run": true } },
    { env },
    "quickbooks.import --dry-run",
  );
  assert.equal(dry.dryRunMode, "plan_only");
  assert.equal(dry.planPrecision, "deterministic");
  assert.equal(dry.planMechanism, "pure_plan");
  assert.equal(dry.plan.command, "quickbooks.import");
  assert.equal(dry.plan.format, "iif");
  assert.equal(dry.plan.sourceSystem, "quickbooks_desktop");
  assert.equal(dry.plan.reconciliation.journalBalance, "PASS");
  assert.equal(typeof dry.plan.planFingerprint, "string");
  assert.equal(dry.plan.counts.transactionsCreated, 12);
  assert.equal(countRows(db, "transactions"), 0);

  const wrongHash = agent(
    {
      command: "quickbooks.import",
      args: { db, file: iif, "expected-plan-hash": "0".repeat(64) },
    },
    { env },
  );
  assert.notEqual(wrongHash.result.code, 0);
  assert.equal(wrongHash.body.code, "E_CONFLICT");
  assert.equal(countRows(db, "transactions"), 0);

  const live = ok(
    {
      command: "quickbooks.import",
      args: { db, file: iif, "expected-plan-hash": dry.plan.planFingerprint },
    },
    { env },
    "quickbooks.import live",
  );
  assert.equal(live.transactionsCreated, 12);
  assert.equal(live.accountsCreated, 19);
  assert.equal(live.reconciliation.journalBalance, "PASS");
  assert.equal(countRows(db, "transactions"), 12);

  const exportDryPath = join(dir, "dry-export.zip");
  const exportDry = ok(
    {
      command: "quickbooks.export",
      args: { db, file: exportDryPath, format: "qbo-zip", "dry-run": true },
    },
    { env },
    "quickbooks.export --dry-run",
  );
  assert.equal(exportDry.dryRunMode, "plan_only");
  assert.equal(exportDry.planPrecision, "deterministic");
  assert.equal(exportDry.planMechanism, "pure_plan");
  assert.equal(exportDry.plan.compatibilityProfile, "sure_qbo_archive_v1");
  assert.equal(exportDry.plan.counts.transactions, 12);
  assert.equal(existsSync(exportDryPath), false);

  const exportIifPath = join(dir, "export.iif");
  const exportedIif = ok(
    {
      command: "quickbooks.export",
      args: { db, file: exportIifPath, format: "iif", "as-of": "2026-01-31" },
    },
    { env },
    "quickbooks.export iif",
  );
  assert.equal(exportedIif.format, "iif");
  assert.equal(exportedIif.compatibilityProfile, "qb_desktop_iif_v1");
  assert.equal(exportedIif.transactions, 12);
  assert.match(readFileSync(exportIifPath, "utf8"), /^!ACCNT\t/);

  const rejectIif = agent(
    {
      command: "quickbooks.export",
      args: { db, file: join(dir, "bad.iif"), format: "iif", "include-non-posted": true },
    },
    { env },
  );
  assert.equal(rejectIif.result.code, 2);
  assert.equal(rejectIif.body.code, "E_CLI_ARGS");
  assert.equal(existsSync(join(dir, "bad.iif")), false);

  const exportZipPath = join(dir, "export.zip");
  const exportedZip = ok(
    {
      command: "quickbooks.export",
      args: { db, file: exportZipPath, format: "qbo-zip", "as-of": "2026-01-31" },
    },
    { env },
    "quickbooks.export zip",
  );
  assert.equal(exportedZip.compatibilityProfile, "sure_qbo_archive_v1");
  assert.equal(readFileSync(exportZipPath).subarray(0, 2).toString("latin1"), "PK");

  // Missing DB fails closed without creating files.
  const missing = join(dir, "missing-parent", "absent.db");
  const missingImport = agent(
    {
      command: "quickbooks.import",
      args: { db: missing, file: iif, "dry-run": true },
    },
    { env },
  );
  assert.equal(missingImport.result.code, 1);
  assert.equal(missingImport.body.code, "E_DB_NOT_FOUND");
  assert.equal(existsSync(missing), false);
  assert.equal(existsSync(dirname(missing)), false);

  const missingExport = agent(
    {
      command: "quickbooks.export",
      args: { db: join(dir, "missing-export.db"), file: join(dir, "nope.zip"), "dry-run": true },
    },
    { env },
  );
  assert.equal(missingExport.result.code, 1);
  assert.equal(missingExport.body.code, "E_DB_NOT_FOUND");

  // Encoding validation and source-id namespace remain fail-closed.
  const badEncoding = agent(
    {
      command: "quickbooks.import",
      args: { db, file: iif, encoding: "latin-1", "dry-run": true },
    },
    { env },
  );
  assert.equal(badEncoding.result.code, 2);
  assert.equal(badEncoding.body.code, "E_CLI_ARGS");
  const exportSourceId = agent(
    {
      command: "quickbooks.export",
      args: { db, file: join(dir, "x.zip"), "source-id": "nope", "dry-run": true },
    },
    { env },
  );
  assert.equal(exportSourceId.result.code, 2);
  assert.equal(exportSourceId.body.code, "E_CLI_ARGS");
});

test("Q3.1: bank.import --dry-run infers .qbo format from filename", (t) => {
  const dir = tempDir(t);
  const db = join(dir, "bank.db");
  const env = { SURE_ACCOUNTING_DATA_DIR: join(dir, "data") };
  assert.equal(agent({ command: "init", args: { db, modules: "subledgers" } }, { env }).result.code, 0);
  const statement = join(dir, "statement.qbo");
  copyFileSync(join(fixtures, "bayou-bank-webconnect.qbo"), statement);
  const dry = ok(
    { command: "bank.import", args: { db, file: statement, "dry-run": true } },
    { env },
    "bank.import --file statement.qbo --dry-run",
  );
  assert.equal(dry.dryRunMode, "plan_only");
  assert.equal(dry.plan.format, "qbo");
  assert.equal(dry.plan.parsedLineCount, 4);
  assert.equal(dry.plan.filename, "statement.qbo");
  assert.deepEqual(dry.plan.statementStart, "2026-01-11");
  assert.deepEqual(dry.plan.statementEnd, "2026-01-31");
});

test("Q3.1: QuickBooks bridge stays lazy and default boot blocks it", (t) => {
  const dir = tempDir(t);
  const db = join(dir, "lazy.db");
  function runWithBlocker(envelope) {
    const result = spawnSync(process.execPath, ["--import", registerHooks, bin, "--agent", JSON.stringify(envelope)], {
      encoding: "utf8",
      env: { ...process.env, SURE_ACCOUNTING_DATA_DIR: dir },
      timeout: 60_000,
    });
    return { code: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  }
  const initBlocked = runWithBlocker({ command: "init", args: { db } });
  assert.equal(initBlocked.code, 0, initBlocked.stdout + initBlocked.stderr);
  const trialBlocked = runWithBlocker({ command: "trial-balance", args: { db } });
  assert.equal(trialBlocked.code, 0, trialBlocked.stdout + trialBlocked.stderr);
  const qbBlocked = runWithBlocker({
    command: "quickbooks.import",
    args: { db, file: join(fixtures, "bayou-hardware-desktop.iif"), "dry-run": true },
  });
  assert.notEqual(qbBlocked.code, 0);
  assert.match(qbBlocked.stdout + qbBlocked.stderr, /E_LAZY_IMPORT_FORBIDDEN/);
});
