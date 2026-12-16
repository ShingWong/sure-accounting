// SPDX-License-Identifier: MIT
// Phase 5 CLI tests: worm status/sync/verify/export-proof/backup/restore,
// period year-end-close, --agent parity, human output and lazy-load discipline.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, "..");
const root = resolve(pkg, "..", "..");
const bin = join(pkg, "bin", "sure-accounting.mjs");
const registerHooks = pathToFileURL(join(here, "register-lazy-hooks.mjs")).href;

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-worm-cli-"));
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
  const body = parseAgent(result);
  return { result, body };
}

test("WORM CLI full flow: outbox gate, sync, verify, proof, backup, year-end close, restore + replay", (t) => {
  const dir = tempDir(t);
  const db = join(dir, "ledger.db");
  const restoreDb = join(dir, "restore.db");
  const offlineKeys = join(dir, "offline-keys");
  const env = {
    SURE_ACCOUNTING_WORM_KEY_DIR: join(dir, "keys"),
    SURE_ACCOUNTING_WORM_STORE_DIR: join(dir, "worm-store"),
    SURE_ACCOUNTING_WORM_SIMULATOR: "fs",
    SURE_ACCOUNTING_WORM_RETENTION_DAYS: "30",
    SURE_ACCOUNTING_WORM_BACKUP_PUBLIC_KEY: join(offlineKeys, "backup-public-key.json"),
  };
  const opts = { dataDir: dir, env };
  const keygen = agent(
    { command: "worm.keygen-backup", args: { "out-dir": offlineKeys } },
    opts,
  );
  assert.equal(keygen.result.code, 0, keygen.result.stdout + keygen.result.stderr);
  assert.equal(keygen.body.data.publicKeyPath, join(offlineKeys, "backup-public-key.json"));

  const init = agent(
    { command: "init", args: { db, modules: "multi-company,worm", "base-currency": "USD" } },
    opts,
  );
  assert.equal(init.result.code, 0, init.result.stdout + init.result.stderr);
  assert.ok(init.body.data.tables.includes("worm_archives"));

  // Accounts + period + posted entry leave the outbox pending.
  assert.equal(
    agent({ command: "account.add", args: { db, code: "1000", name: "Cash", type: "ASSET" } }, opts).result.code,
    0,
  );
  assert.equal(
    agent({ command: "account.add", args: { db, code: "4000", name: "Revenue", type: "INCOME" } }, opts).result.code,
    0,
  );
  assert.equal(
    agent(
      {
        command: "period.open",
        args: { db, name: "2026", start: "2026-01-01", end: "2026-12-31" },
      },
      opts,
    ).result.code,
    0,
  );
  const posted = agent(
    {
      command: "journal.post",
      args: {
        db,
        date: "2026-06-01",
        description: "CLI Sale",
        splits: [
          { account: "1000", debit: "100.00" },
          { account: "4000", credit: "100.00" },
        ],
      },
    },
    opts,
  );
  assert.equal(posted.result.code, 0, posted.result.stdout + posted.result.stderr);
  const txId = posted.body.data.transaction.id;

  const status1 = agent({ command: "worm.status", args: { db } }, opts);
  assert.equal(status1.result.code, 0, status1.result.stdout + status1.result.stderr);
  assert.equal(status1.body.data.enabled, true);
  assert.equal(status1.body.data.mode, "outbox");
  assert.ok(status1.body.data.pending > 0);
  assert.equal(status1.body.data.pendingBlocked, true);

  const blocked = agent(
    { command: "period.year-end-close", args: { db, name: "2026" } },
    opts,
  );
  assert.notEqual(blocked.result.code, 0);
  assert.equal(blocked.body.code, "E_WORM_PENDING_BLOCKED");

  const syncHuman = run(["worm", "sync", "--db", db], opts);
  assert.equal(syncHuman.code, 0, syncHuman.stderr);
  assert.match(syncHuman.stdout, /WORM sync:/);

  const verify = agent({ command: "worm.verify", args: { db, full: true } }, opts);
  assert.equal(verify.result.code, 0, verify.result.stdout + verify.result.stderr);
  assert.equal(verify.body.data.ok, true);
  assert.ok(verify.body.data.retentionChecked > 0);
  assert.ok(verify.body.data.ledgerChecked >= 1);

  const proof = agent({ command: "worm.export-proof", args: { db, "tx-guid": txId } }, opts);
  assert.equal(proof.result.code, 0, proof.result.stdout + proof.result.stderr);
  assert.equal(proof.body.data.verified, true);
  assert.equal(proof.body.data.entries.some((entry) => entry.eventType === "tx.posted"), true);

  // Backup before year-end close and the post-backup transaction.
  const backup = agent(
    {
      command: "worm.backup",
      args: {
        db,
        mode: "full",
        granularity: "monthly",
        date: "2026-12-15T00:00:00.000Z",
        "retention-days": 30,
        "chunk-size": 65536,
      },
    },
    opts,
  );
  assert.equal(backup.result.code, 0, backup.result.stdout + backup.result.stderr);
  assert.equal(backup.body.data.mode, "full");
  assert.equal(backup.body.data.epochKey, "epoch-2026-12");
  assert.equal(backup.body.data.retainUntil, "2027-01-31T00:00:00.000Z");
  const manifestId = backup.body.data.manifestId;

  const yearEnd = agent({ command: "period.year-end-close", args: { db, name: "2026" } }, opts);
  assert.equal(yearEnd.result.code, 0, yearEnd.result.stdout + yearEnd.result.stderr);
  assert.equal(yearEnd.body.data.period.status, "hard_closed");
  assert.ok(yearEnd.body.data.closingTransaction?.id);
  assert.equal(agent({ command: "worm.sync", args: { db } }, opts).result.code, 0);

  const post2 = agent(
    {
      command: "journal.post",
      args: {
        db,
        date: "2027-01-05",
        description: "Post Backup Entry",
        splits: [
          { account: "1000", debit: "25.00" },
          { account: "4000", credit: "25.00" },
        ],
      },
    },
    opts,
  );
  assert.equal(post2.result.code, 0, post2.result.stdout + post2.result.stderr);
  assert.equal(agent({ command: "worm.sync", args: { db } }, opts).result.code, 0);

  const restore = agent(
    {
      command: "worm.restore",
      args: {
        db: restoreDb,
        manifestId,
        replay: true,
        "backup-secret-key": join(offlineKeys, "backup-secret-key.json"),
      },
    },
    opts,
  );
  assert.equal(restore.result.code, 0, restore.result.stdout + restore.result.stderr);
  assert.equal(restore.body.data.restored, true);
  assert.equal(restore.body.data.replay.ok, true);
  assert.ok(restore.body.data.replay.replayed >= 1);

  const restoredList = agent({ command: "journal.list", args: { db: restoreDb } }, opts);
  assert.equal(restoredList.result.code, 0, restoredList.result.stdout + restoredList.result.stderr);
  const descriptions = restoredList.body.data.transactions.map((tx) => tx.description);
  assert.ok(descriptions.includes("CLI Sale"));
  assert.ok(descriptions.includes("Post Backup Entry"));
  assert.ok(descriptions.some((description) => String(description).startsWith("Year-end close")));

  // Unknown flags still fail closed on the new verbs.
  const bad = agent({ command: "worm.verify", args: { db, bogus: true } }, opts);
  assert.equal(bad.result.code, 2);
  assert.equal(bad.body.code, "E_CLI_ARGS");
});

test("lazy-import discipline: default boot and worm_enabled=false load zero sure-worm code", (t) => {
  const dir = tempDir(t);
  const simpleDb = join(dir, "simple.db");
  const disabledDb = join(dir, "disabled.db");
  const env = {
    SURE_ACCOUNTING_WORM_KEY_DIR: join(dir, "keys"),
    SURE_ACCOUNTING_WORM_STORE_DIR: join(dir, "worm-store"),
    SURE_ACCOUNTING_WORM_SIMULATOR: "fs",
  };
  function runWithBlocker(args) {
    const result = spawnSync(process.execPath, ["--import", registerHooks, bin, ...args], {
      encoding: "utf8",
      env: { ...process.env, SURE_ACCOUNTING_DATA_DIR: dir, ...env },
      timeout: 60_000,
    });
    return { code: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  }
  for (const args of [
    ["--agent", JSON.stringify({ command: "init", args: { db: simpleDb } })],
    ["--agent", JSON.stringify({ command: "coa.apply", args: { db: simpleDb, template: "us-small-business-gaap" } })],
    [
      "--agent",
      JSON.stringify({
        command: "journal.post",
        args: {
          db: simpleDb,
          date: "2026-01-01",
          description: "Lazy simple",
          splits: [
            { account: "1010", debit: "10.00" },
            { account: "4020", credit: "10.00" },
          ],
        },
      }),
    ],
  ]) {
    const result = runWithBlocker(args);
    assert.equal(result.code, 0, result.stderr + result.stdout);
    assert.equal(parseAgent(result).ok, true);
  }

  const initWorm = runWithBlocker([
    "--agent",
    JSON.stringify({ command: "init", args: { db: disabledDb, modules: "multi-company,worm" } }),
  ]);
  assert.equal(initWorm.code, 0, initWorm.stderr + initWorm.stdout);
  // Force worm_enabled=false after creating the tables; GL operations must
  // still not import sure-worm lazily.
  const db = new DatabaseSync(disabledDb);
  try {
    db.exec("UPDATE companies SET worm_enabled = 0");
  } finally {
    db.close();
  }
  for (const args of [
    ["--agent", JSON.stringify({ command: "account.add", args: { db: disabledDb, code: "1000", name: "Cash", type: "ASSET" } })],
    [
      "--agent",
      JSON.stringify({
        command: "journal.post",
        args: {
          db: disabledDb,
          date: "2026-01-01",
          description: "Disabled worm",
          splits: [
            { account: "1000", debit: "10.00" },
            { account: "1000", credit: "10.00" },
          ],
        },
      }),
    ],
  ]) {
    const result = runWithBlocker(args);
    if (args[1].includes("journal.post")) {
      // balanced entry with same account is valid (net zero)
      assert.equal(result.code, 0, result.stderr + result.stdout);
    } else {
      assert.equal(result.code, 0, result.stderr + result.stdout);
    }
  }
  const status = runWithBlocker(["--agent", JSON.stringify({ command: "worm.status", args: { db: disabledDb } })]);
  assert.equal(status.code, 0, status.stderr + status.stdout);
  const statusBody = parseAgent(status);
  assert.equal(statusBody.data.enabled, false);
  assert.equal(statusBody.data.entries, 0);
  // Prove the blocker fires when sure-worm is actually imported.
  const blocked = spawnSync(
    process.execPath,
    ["--import", registerHooks, "--input-type=module", "-e", 'await import("@shing.wong/sure-worm")'],
    { encoding: "utf8", timeout: 30_000 },
  );
  assert.notEqual(blocked.status, 0);
  assert.match(`${blocked.stderr}${blocked.stdout}`, /E_LAZY_IMPORT_FORBIDDEN/);
});
