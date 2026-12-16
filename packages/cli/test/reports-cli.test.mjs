// SPDX-License-Identifier: MIT
// Phase 6A CLI report tests: human + --agent report export, all report types,
// deterministic HTML/JSON/CSV, fail-closed guards/flags and lazy loading.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { generateTotp } from "@shing.wong/sure-state";
import { createAccountingAuth, initCoreBook, openDriver } from "@shing.wong/sure-accounting-host-node";

if (!process.env.SURE_ACCOUNTING_MFA_KEY) {
  process.env.SURE_ACCOUNTING_MFA_KEY = randomBytes(32).toString("hex");
}

const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, "..");
const root = resolve(pkg, "..", "..");
const bin = join(pkg, "bin", "sure-accounting.mjs");

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-reports-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function run(args, options = {}) {
  const result = spawnSync(process.execPath, [bin, ...args], {
    encoding: "utf8",
    input: options.input,
    env: {
      ...process.env,
      SURE_ACCOUNTING_DATA_DIR: options.dataDir ?? join(tmpdir(), "sure-accounting-no-data"),
      ...(options.env ?? {}),
    },
    cwd: options.cwd ?? root,
    timeout: 120_000,
  });
  return { code: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function parseAgent(result) {
  const lines = result.stdout.trim().split("\n");
  assert.equal(lines.length, 1, `expected one JSON line, got: ${result.stdout}${result.stderr}`);
  return JSON.parse(lines[0]);
}

function agent(envelope, options = {}) {
  const result = run(["--agent", JSON.stringify(envelope)], options);
  return { result, body: parseAgent(result) };
}

function seedBook(dir) {
  const db = join(dir, "ledger.db");
  const opts = { dataDir: dir };
  const init = agent({ command: "init", args: { db } }, opts);
  assert.equal(init.result.code, 0, init.result.stdout + init.result.stderr);
  const coa = agent({ command: "coa.apply", args: { db, template: "us-small-business-gaap" } }, opts);
  assert.equal(coa.result.code, 0, coa.result.stdout + coa.result.stderr);
  const post = (date, description, splits) => {
    const posted = agent({ command: "journal.post", args: { db, date, description, splits } }, opts);
    assert.equal(posted.result.code, 0, posted.result.stdout + posted.result.stderr);
    return posted.body.data.transaction.id;
  };
  post("2026-01-02", "Owner capital", [
    { account: "1010", debit: "5000.00" },
    { account: "3010", credit: "5000.00" },
  ]);
  post("2026-01-15", "Service sale", [
    { account: "1010", debit: "1200.00" },
    { account: "4020", credit: "1200.00" },
  ]);
  post("2026-01-20", "Rent", [
    { account: "5600", debit: "300.00" },
    { account: "1010", credit: "300.00" },
  ]);
  post("2026-02-01", "Equipment", [
    { account: "1500", debit: "800.00" },
    { account: "1010", credit: "800.00" },
  ]);
  return db;
}

test("report CLI: human + --agent export all seven report types in html/json/csv", (t) => {
  const dir = tempDir(t);
  const db = seedBook(dir);
  const outDir = join(dir, "out");
  const baseArgs = { db, currency: "USD" };

  // Human mode: point-accurate HTML file with @page.
  const tbFile = join(outDir, "trial-balance.html");
  const humanTb = run([
    "report",
    "trial-balance",
    "--db",
    db,
    "--as-of",
    "2026-12-31",
    "--currency",
    "USD",
    "--comparative",
    "--format",
    "html",
    "--out",
    tbFile,
  ]);
  assert.equal(humanTb.code, 0, humanTb.stderr);
  assert.match(humanTb.stdout, /trial-balance/);
  const tbHtml = readFileSync(tbFile, "utf8");
  assert.match(tbHtml, /@page \{ size: [0-9.]+pt [0-9.]+pt; margin: /);
  assert.match(tbHtml, /Trial Balance/);
  assert.match(tbHtml, /5,100\.00/);
  assert.ok(statSync(tbFile).size > 10000);

  const humanCsv = run([
    "report",
    "gl-detail",
    "--db",
    db,
    "--from",
    "2026-01-01",
    "--to",
    "2026-02-28",
    "--currency",
    "USD",
    "--format",
    "csv",
    "--out",
    join(outDir, "gl.csv"),
  ]);
  assert.equal(humanCsv.code, 0, humanCsv.stderr);
  const glCsv = readFileSync(join(outDir, "gl.csv"), "utf8");
  assert.match(glCsv, /^Date,Account,Journal,Description,Memo,Debit,Credit,Running Balance/m);
  assert.match(glCsv, /Service sale/);

  const types = {
    "trial-balance": { asOf: "2026-12-31", comparative: true },
    "gl-detail": { fromDate: "2026-01-01", toDate: "2026-12-31" },
    "income-statement": { fromDate: "2026-01-01", toDate: "2026-12-31", comparative: true },
    "balance-sheet": { asOf: "2026-12-31", comparative: true },
    "cash-flow": { fromDate: "2026-01-01", toDate: "2026-12-31", comparative: true },
    "journal-register": { fromDate: "2026-01-01", toDate: "2026-12-31" },
    "worm-certificate": {},
  };
  for (const [type, dates] of Object.entries(types)) {
    const out = join(outDir, `${type}.json`);
    const { result, body } = agent({
      command: "report",
      args: { ...baseArgs, ...dates, type, format: "json", out },
    });
    assert.equal(result.code, 0, `${type}: ${result.stdout}${result.stderr}`);
    assert.equal(body.ok, true);
    assert.equal(body.command, "report");
    assert.equal(body.data.reportType, type);
    assert.equal(body.data.format, "json");
    assert.equal(body.data.guardStatus, "passed");
    assert.ok(body.data.guardCount > 0);
    assert.ok(body.data.sha256.length === 64);
    assert.ok(existsSync(out), `${type}: output file missing`);
    const parsed = JSON.parse(readFileSync(out, "utf8"));
    assert.equal(parsed.reportType, type);
    assert.equal(parsed.guardStatus, "passed");
    if (type !== "worm-certificate") {
      assert.ok(parsed.rows.length > 0, `${type}: no rows`);
    }
  }
  const balance = JSON.parse(readFileSync(join(outDir, "balance-sheet.json"), "utf8"));
  assert.equal(balance.totals.totalAssets, "5,900.00");
  assert.equal(balance.totals.totalLiabilitiesAndEquity, "5,900.00");
  const pnl = JSON.parse(readFileSync(join(outDir, "income-statement.json"), "utf8"));
  assert.equal(pnl.totals.periodNetIncome, "900.00");
  const cashFlow = JSON.parse(readFileSync(join(outDir, "cash-flow.json"), "utf8"));
  assert.equal(cashFlow.totals.netChange, "5,100.00");
  assert.equal(cashFlow.totals.endingCash, "5,100.00");
  assert.equal(cashFlow.totals.operatingCash, "900.00");
  assert.equal(cashFlow.totals.investingCash, "(800.00)");
  assert.equal(cashFlow.totals.financingCash, "5,000.00");

  // --agent without --out returns deterministic content inline.
  const inline = agent({
    command: "report",
    args: { ...baseArgs, type: "cash-flow", fromDate: "2026-01-01", toDate: "2026-12-31", format: "csv" },
  });
  assert.equal(inline.result.code, 0, inline.result.stdout + inline.result.stderr);
  assert.match(inline.body.data.content, /^Section,Line,Amount/);
  assert.match(inline.body.data.content, /Ending cash/);

  // Human mode without --out prints artifact to stdout.
  const humanStdout = run([
    "report",
    "balance-sheet",
    "--db",
    db,
    "--as-of",
    "2026-12-31",
    "--currency",
    "USD",
    "--format",
    "csv",
  ]);
  assert.equal(humanStdout.code, 0, humanStdout.stderr);
  assert.match(humanStdout.stdout, /^Section,Account/);
  assert.match(humanStdout.stdout, /Current earnings,,,900\.00/);

  // Deterministic: two renders produce identical bytes and hashes.
  const a = agent({
    command: "report",
    args: { ...baseArgs, type: "trial-balance", asOf: "2026-12-31", format: "html", generatedAt: "2026-12-31" },
  });
  const b = agent({
    command: "report",
    args: { ...baseArgs, type: "trial-balance", asOf: "2026-12-31", format: "html", generatedAt: "2026-12-31" },
  });
  assert.equal(a.body.data.sha256, b.body.data.sha256);
  assert.equal(a.body.data.content, b.body.data.content);
});

test("report CLI: fail-closed flags, output path guard and E_GUARD on tampered ledger", (t) => {
  const dir = tempDir(t);
  const db = seedBook(dir);
  const opts = { dataDir: dir };
  const badType = agent({ command: "report", args: { db, type: "not-a-report" } }, opts);
  assert.equal(badType.result.code, 2);
  assert.equal(badType.body.code, "E_CLI_ARGS");
  const missingType = agent({ command: "report", args: { db } }, opts);
  assert.equal(missingType.result.code, 2);
  assert.equal(missingType.body.code, "E_CLI_ARGS");
  const badFormat = agent({ command: "report", args: { db, type: "trial-balance", format: "pdf" } }, opts);
  assert.equal(badFormat.result.code, 2);
  assert.equal(badFormat.body.code, "E_CLI_ARGS");
  const badFlag = agent(
    { command: "report", args: { db, type: "trial-balance", unknownFlag: "x" } },
    opts,
  );
  assert.equal(badFlag.result.code, 2);
  assert.equal(badFlag.body.code, "E_CLI_ARGS");
  const dbOverwrite = agent(
    { command: "report", args: { db, type: "trial-balance", format: "json", out: db } },
    opts,
  );
  assert.equal(dbOverwrite.result.code, 2);
  assert.equal(dbOverwrite.body.code, "E_CLI_ARGS");
  const badBasis = agent(
    { command: "report", args: { db, type: "trial-balance", basis: "wrong" } },
    opts,
  );
  assert.equal(badBasis.result.code, 2);
  assert.equal(badBasis.body.code, "E_CLI_ARGS");

  // Corrupt one split directly in SQLite; trial balance must fail E_GUARD.
  const database = new DatabaseSync(db);
  try {
    const row = database.prepare("SELECT id, value_num, value_denom FROM splits ORDER BY id LIMIT 1").get();
    database
      .prepare("UPDATE splits SET value_num = ? WHERE id = ?")
      .run(BigInt(row.value_num) + 1n, row.id);
  } finally {
    database.close();
  }
  const imbalanced = agent(
    {
      command: "report",
      args: { db, type: "trial-balance", asOf: "2026-12-31", currency: "USD", format: "html" },
    },
    opts,
  );
  assert.equal(imbalanced.result.code, 1, imbalanced.result.stdout);
  assert.equal(imbalanced.body.ok, false);
  assert.equal(imbalanced.body.code, "E_REPORT_GUARD");
  assert.equal(imbalanced.body.details.guard, "E_GUARD");
  assert.match(imbalanced.body.error, /E_GUARD/);
});

test("report CLI: WORM certificate over a real outbox chain and RBAC on report reads", (t) => {
  const dir = tempDir(t);
  const db = join(dir, "worm.db");
  const env = {
    SURE_ACCOUNTING_WORM_KEY_DIR: join(dir, "keys"),
    SURE_ACCOUNTING_WORM_STORE_DIR: join(dir, "worm-store"),
    SURE_ACCOUNTING_WORM_SIMULATOR: "fs",
    SURE_ACCOUNTING_WORM_BUCKET: "reports-cli-test-bucket",
    SURE_ACCOUNTING_WORM_RETENTION_DAYS: "30",
  };
  const opts = { dataDir: dir, env };
  const init = agent(
    { command: "init", args: { db, modules: "multi-company,worm", "base-currency": "USD" } },
    opts,
  );
  assert.equal(init.result.code, 0, init.result.stdout + init.result.stderr);
  assert.equal(
    agent({ command: "account.add", args: { db, code: "1010", name: "Cash", type: "BANK" } }, opts).result.code,
    0,
  );
  assert.equal(
    agent({ command: "account.add", args: { db, code: "4020", name: "Revenue", type: "INCOME" } }, opts).result.code,
    0,
  );
  const posted = agent(
    {
      command: "journal.post",
      args: {
        db,
        date: "2026-05-01",
        description: "WORM sale",
        splits: [
          { account: "1010", debit: "100.00" },
          { account: "4020", credit: "100.00" },
        ],
      },
    },
    opts,
  );
  assert.equal(posted.result.code, 0, posted.result.stdout + posted.result.stderr);
  assert.equal(agent({ command: "worm.sync", args: { db } }, opts).result.code, 0);
  const out = join(dir, "worm-certificate.html");
  const cert = agent(
    {
      command: "report",
      args: { db, type: "worm-certificate", format: "html", out, generatedAt: "2026-12-31" },
    },
    opts,
  );
  assert.equal(cert.result.code, 0, cert.result.stdout + cert.result.stderr);
  assert.equal(cert.body.data.guardStatus, "passed");
  const html = readFileSync(out, "utf8");
  assert.match(html, /WORM Provenance Verification Certificate/);
  assert.match(html, /Chain root:/);
  const jsonOut = join(dir, "worm-certificate.json");
  const certJson = agent(
    {
      command: "report",
      args: { db, type: "worm-certificate", format: "json", out: jsonOut, generatedAt: "2026-12-31" },
    },
    opts,
  );
  assert.equal(certJson.result.code, 0, certJson.result.stdout + certJson.result.stderr);
  const report = JSON.parse(readFileSync(jsonOut, "utf8"));
  assert.equal(report.status, "enabled");
  assert.ok(report.rows.length >= 1);
  assert.ok(report.rows.some((row) => row.eventType === "tx.posted"));
  assert.ok(report.rows.every((row) => row.entryHash.length === 64));
  assert.ok(report.rows.every((row) => row.retentionMode && row.retainUntil));
});


test("REV-ACC-6A-011/012: report --out rejects symlinks and SQLite sidecars and writes atomically; strict bounds", (t) => {
  const dir = tempDir(t);
  const db = seedBook(dir);
  const opts = { dataDir: dir };
  const outDir = join(dir, "out");
  const target = seedBook(join(dir, "target"));
  const linkPath = join(dir, "db-link.html");
  symlinkSync(db, linkPath);
  for (const [label, out] of [
    ["symlink-to-db", linkPath],
    ["sidecar-wal", `${db}-wal`],
    ["sidecar-shm", `${db}-shm`],
    ["sidecar-journal", `${db}-journal`],
  ]) {
    const res = agent(
      { command: "report", args: { db, type: "trial-balance", format: "html", out } },
      opts,
    );
    assert.equal(res.result.code, 2, `${label}: ${res.result.stdout}${res.result.stderr}`);
    assert.equal(res.body.code, "E_CLI_ARGS", label);
  }
  // Atomic sibling temp + rename replaces an existing file and leaves no temp.
  mkdirSync(outDir, { recursive: true });
  const outFile = join(outDir, "trial.html");
  writeFileSync(outFile, "stale-content", "utf8");
  const ok = agent(
    { command: "report", args: { db, type: "trial-balance", format: "html", out: outFile } },
    opts,
  );
  assert.equal(ok.result.code, 0, ok.result.stdout + ok.result.stderr);
  assert.match(readFileSync(outFile, "utf8"), /^<!doctype html>/);
  assert.ok(!readdirSync(outDir).some((name) => name.includes(".tmp-")), "temporary file left behind");
  // Strict generatedAt/title/accounts bounds fail closed as E_CLI_ARGS (exit 2).
  const badGeneratedAt = agent(
    { command: "report", args: { db, type: "trial-balance", generatedAt: "December 31, 2026" } },
    opts,
  );
  assert.equal(badGeneratedAt.result.code, 2);
  assert.equal(badGeneratedAt.body.code, "E_CLI_ARGS");
  const longTitle = agent(
    { command: "report", args: { db, type: "trial-balance", title: "t".repeat(201) } },
    opts,
  );
  assert.equal(longTitle.result.code, 2);
  assert.equal(longTitle.body.code, "E_CLI_ARGS");
  const tooManyAccounts = agent(
    {
      command: "report",
      args: { db, type: "gl-detail", accounts: Array.from({ length: 101 }, () => "1010").join(",") },
    },
    opts,
  );
  assert.equal(tooManyAccounts.result.code, 2);
  assert.equal(tooManyAccounts.body.code, "E_CLI_ARGS");
  // Doctor exposes report packages as lazy opt-in modules.
  const doctor = agent({ command: "doctor" }, opts);
  assert.equal(doctor.result.code, 0);
  for (const moduleName of ["sure-accounting-reports", "sure-document", "sure-factor", "sure-ui"]) {
    assert.ok(doctor.body.data.lazyOptionalModules.includes(moduleName), `doctor missing ${moduleName}`);
  }
  void target;
});

test("REV-ACC-6A-015/016: auth-active CLI report RBAC/MFA and pre-disclosure company authorization", async (t) => {
  const dir = tempDir(t);
  const db = join(dir, "auth-reports.db");
  const env = { SURE_ACCOUNTING_MFA_KEY: process.env.SURE_ACCOUNTING_MFA_KEY };
  const driver = await openDriver({ engine: "sqlite", path: db });
  let agentToken;
  let pendingToken;
  let ownerToken;
  let bookB;
  try {
    await initCoreBook(driver, {
      modules: ["auth", "multi-company", "worm"],
      companyId: "company-a",
      legalName: "Company A",
      wormEnabled: true,
      wormMode: "outbox",
    });
    await initCoreBook(driver, {
      modules: ["multi-company"],
      companyId: "company-b",
      legalName: "Company B",
    });
    const auth = await createAccountingAuth({ driver });
    const agentPw = `Agent-${secretsToken()}-A1`;
    const ownerPw = `Owner-${secretsToken()}-B2`;
    const agentReg = await auth.register("agent-report@example.test", agentPw);
    await auth.assignRole({ companyId: "company-a", userId: agentReg.identity.id, role: "agent_scoped" });
    agentToken = (await auth.login("agent-report@example.test", agentPw)).token;
    const owner = await auth.register("owner-report@example.test", ownerPw);
    await auth.assignRole({ companyId: "company-a", userId: owner.identity.id, role: "auditor" });
    ownerToken = (await auth.login("owner-report@example.test", ownerPw)).token;
    // Enable MFA for owner; login without a code yields a pre-MFA session.
    const enroll = await auth.enrollMfa(owner.token);
    const confirmCode = generateTotp(enroll.secret, { time: Date.now() });
    await auth.confirmMfa(owner.token, confirmCode);
    pendingToken = (await auth.login("owner-report@example.test", ownerPw)).token;
    ownerToken = (
      await auth.login("owner-report@example.test", ownerPw, {
        code: generateTotp(enroll.secret, { time: Date.now() + 30_000 }),
      })
    ).token;
    const book = await driver.query("SELECT id, company_id FROM books ORDER BY created_at");
    bookB = book.find((row) => String(row.company_id) === "company-b");
  } finally {
    await driver.close();
  }
  const baseArgs = { db, currency: "USD" };
  const unauth = agent({ command: "report", args: { ...baseArgs, type: "trial-balance" } }, { dataDir: dir, env });
  assert.equal(unauth.result.code, 3);
  assert.equal(unauth.body.code, "E_AUTH_UNAUTHENTICATED");

  const preMfa = agent(
    { command: "report", args: { ...baseArgs, type: "trial-balance" } },
    { dataDir: dir, env: { ...env, SURE_ACCOUNTING_SESSION_TOKEN: pendingToken } },
  );
  assert.equal(preMfa.result.code, 3, preMfa.result.stdout);
  assert.equal(preMfa.body.code, "E_MFA_REQUIRED");

  const agentRead = agent(
    { command: "report", args: { ...baseArgs, type: "trial-balance", format: "json" } },
    { dataDir: dir, env: { ...env, SURE_ACCOUNTING_SESSION_TOKEN: agentToken } },
  );
  assert.equal(agentRead.result.code, 0, agentRead.result.stdout + agentRead.result.stderr);
  assert.equal(agentRead.body.ok, true);

  // agent_scoped has report:read but not worm:verify -> worm-certificate denied.
  const agentWorm = agent(
    { command: "report", args: { ...baseArgs, type: "worm-certificate", format: "json" } },
    { dataDir: dir, env: { ...env, SURE_ACCOUNTING_SESSION_TOKEN: agentToken } },
  );
  assert.equal(agentWorm.result.code, 3, agentWorm.result.stdout);
  assert.equal(agentWorm.body.code, "E_AUTH_DENIED");

  // Auditor has report:read + worm:verify, passes authz.
  const auditorReport = agent(
    { command: "report", args: { ...baseArgs, type: "trial-balance", format: "json" } },
    { dataDir: dir, env: { ...env, SURE_ACCOUNTING_SESSION_TOKEN: ownerToken } },
  );
  assert.equal(auditorReport.result.code, 0, auditorReport.result.stdout + auditorReport.result.stderr);

  // Requested-company book lookup is authorized before disclosing existence.
  const crossCompany = agent(
    {
      command: "report",
      args: { ...baseArgs, type: "trial-balance", "company-id": "company-b", "book-id": String(bookB.id) },
    },
    { dataDir: dir, env: { ...env, SURE_ACCOUNTING_SESSION_TOKEN: agentToken } },
  );
  assert.equal(crossCompany.result.code, 3, crossCompany.result.stdout);
  assert.equal(crossCompany.body.code, "E_AUTH_DENIED");

  // Single/multi-company schema module presence requires system_admin for backup:run.
  const backupDenied = agent(
    { command: "worm.backup", args: { db, mode: "full" } },
    { dataDir: dir, env: { ...env, SURE_ACCOUNTING_SESSION_TOKEN: ownerToken } },
  );
  assert.equal(backupDenied.result.code, 3, backupDenied.result.stdout);
  assert.equal(backupDenied.body.code, "E_AUTH_DENIED");
});

function secretsToken() {
  return Math.random().toString(16).slice(2, 12);
}
