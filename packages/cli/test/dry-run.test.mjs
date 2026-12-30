// SPDX-License-Identifier: MIT
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { initCoreBook, createAccountingStore, createAccountingAuth, openDriver } from "@shing.wong/sure-accounting-host-node";
import { generateTotp } from "@shing.wong/sure-state";
import { COMMAND_SCHEMA } from "../dist/index.js";
import { DRY_RUN_INVENTORY, assertInventoryCoversSchema } from "../dist/dry-run-inventory.js";
import { snapshotLogicalDbState, snapshotPgSequences } from "../dist/dry-run.js";
import { ENGINES, withEngine } from "../../host-node/test/engine-helpers.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, "..");
const root = resolve(pkg, "..", "..");
const bin = join(pkg, "bin", "sure-accounting.mjs");

function runCli(args, env = {}) {
  const result = spawnSync(process.execPath, [bin, ...args], {
    encoding: "utf8",
    cwd: root,
    env: {
      ...process.env,
      SURE_ACCOUNTING_WORM_SIMULATOR: "memory",
      SURE_ACCOUNTING_WORM_BUCKET: "dry-run-test-bucket",
      ...env,
    },
    timeout: 120_000,
  });
  return { code: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function agentCli(envelope, env = {}) {
  const res = runCli(["--agent", JSON.stringify(envelope)], env);
  let body = null;
  try { body = JSON.parse(res.stdout.trim().split("\n").pop() ?? "null"); } catch { /* ignore */ }
  return { ...res, body };
}

function cliTarget(engine, pathOrSchema) {
  if (engine === "postgres") {
    const base = process.env.SURE_ACCOUNTING_TEST_PGURL ?? process.env.PGURL ?? process.env.DATABASE_URL;
    let url;
    if (base) {
      url = new URL(base);
    } else {
      const host = process.env.PGHOST ?? "localhost";
      const port = process.env.PGPORT ?? "5432";
      const db = process.env.PGDATABASE ?? "postgres";
      const user = process.env.PGUSER ? encodeURIComponent(process.env.PGUSER) : "";
      const pass = process.env.PGPASSWORD ? `:${encodeURIComponent(process.env.PGPASSWORD)}` : "";
      const auth = user ? `${user}${pass}@` : "";
      url = new URL(`postgres://${auth}${host}:${port}/${encodeURIComponent(db)}`);
    }
    url.searchParams.set("options", `-c search_path=${pathOrSchema}`);
    return { args: { engine: "postgres" }, env: { SURE_ACCOUNTING_DB_URL: url.toString() } };
  }
  return { args: { engine, db: pathOrSchema }, env: {} };
}

test("all 116 COMMAND_SCHEMA entries expose dry-run flag and inventory metadata", () => {
  const keys = Object.keys(COMMAND_SCHEMA);
  assert.equal(keys.length, 116);
  assert.deepEqual(assertInventoryCoversSchema(keys), []);
  for (const key of keys) {
    const cmd = COMMAND_SCHEMA[key];
    const inv = DRY_RUN_INVENTORY[key];
    assert.ok(cmd.flags.includes("dry-run"), `${key} missing dry-run flag`);
    assert.equal(cmd.dryRunMode, inv.dryRunMode, key);
    assert.equal(cmd.planPrecision, inv.planPrecision, key);
    assert.equal(cmd.planMechanism, inv.planMechanism, key);
    assert.deepEqual(cmd.declaredSideEffects, inv.declaredSideEffects, key);
  }
});

test("human mode prefixes dry-run output, help.schema exposes envelope metadata, init/serve preflight zero-file", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sure-acc-dryrun-d1-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const missing = join(dir, "missing-parent", "new.db");
  const init = agentCli({ command: "init", args: { db: missing, "dry-run": true } }, { SURE_ACCOUNTING_DATA_DIR: join(dir, "data") });
  assert.equal(init.code, 0, init.stdout + init.stderr);
  assert.equal(init.body.data.dryRunMode, "plan_only");
  assert.equal(init.body.data.planPrecision, "estimated");
  assert.equal(init.body.data.planMechanism, "pure_plan");
  assert.equal(existsSync(missing), false);
  assert.equal(existsSync(dirname(missing)), false);

  const human = runCli(["help.schema", "--dry-run"], { SURE_ACCOUNTING_DATA_DIR: join(dir, "data") });
  assert.equal(human.code, 0, human.stdout + human.stderr);
  assert.match(human.stdout, /\[DRY RUN — no changes written\]/);

  const schema = agentCli({ command: "help.schema", args: { "dry-run": true } });
  assert.equal(schema.code, 0, schema.stdout + schema.stderr);
  assert.equal(schema.body.data.dryRun, true);
  assert.equal(schema.body.data.dryRunMode, "read_noop");
  const first = schema.body.data.commands["journal.post"];
  assert.equal(first.dryRunMode, "rollback_tx");
  assert.ok(first.flags.includes("dry-run"));
  assert.ok(first.declaredSideEffects.includes("worm.archive"));

  const db = join(dir, "serve.db");
  const initLive = agentCli({ command: "init", args: { db } }, { SURE_ACCOUNTING_DATA_DIR: join(dir, "data") });
  assert.equal(initLive.code, 0, initLive.stdout + initLive.stderr);
  const preflight = agentCli({ command: "serve", args: { db, "dry-run": true, port: "0" } }, { SURE_ACCOUNTING_DATA_DIR: join(dir, "data") });
  assert.equal(preflight.code, 0, preflight.stdout + preflight.stderr);
  assert.equal(preflight.body.data.dryRunMode, "preflight");
  assert.equal(preflight.body.data.ready, true);
  assert.equal(preflight.body.data.bound, false);

  const missingServe = agentCli({ command: "serve", args: { db: join(dir, "absent.db"), "dry-run": true } }, { SURE_ACCOUNTING_DATA_DIR: join(dir, "data") });
  assert.equal(missingServe.code, 1);
  assert.equal(missingServe.body.code, "E_DB_NOT_FOUND");
  assert.equal(existsSync(join(dir, "absent.db")), false);
});

for (const engine of ENGINES) {
  test(`${engine}: representative read_noop, rollback_tx, plan_only commands preserve logical state`, async (t) => {
    await withEngine(engine, t, async (driver, ctx) => {
      const target = cliTarget(engine, ctx.path ?? ctx.schema);
      const env = { ...target.env, SURE_ACCOUNTING_DATA_DIR: join(dirname(ctx.path ?? "/tmp/x"), "data") };
      const init = await initCoreBook(driver, {
        bookName: "D1 Dry Run",
        baseCurrency: "USD",
        modules: ["multi-company", "subledgers", "advanced-gl", "worm", "ai"],
        wormEnabled: true,
        wormMode: "outbox",
      });
      const store = createAccountingStore(driver);
      const cash = await store.createAccount({ companyId: init.companyId, bookId: init.bookId, code: "1010", name: "Cash", accountType: "BANK", commodityId: init.baseCurrencyId });
      const revenue = await store.createAccount({ companyId: init.companyId, bookId: init.bookId, code: "4020", name: "Revenue", accountType: "INCOME", commodityId: init.baseCurrencyId });
      const snapBefore = async () => {
        const active = engine === "turso" ? await openDriver({ engine: "turso", path: ctx.path }) : driver;
        try {
          return { state: await snapshotLogicalDbState(active), seq: await snapshotPgSequences(active) };
        } finally {
          if (engine === "turso") await active.close().catch(() => {});
        }
      };
      if (engine === "turso") await driver.close().catch(() => {});
      const before = await snapBefore();
      const run = (command, args, extraEnv = {}) => agentCli({ command, args: { ...target.args, ...args } }, { ...env, ...extraEnv });

      // read_noop
      const list = run("account.list", { "dry-run": true });
      assert.equal(list.code, 0, list.stdout + list.stderr);
      assert.equal(list.body.data.dryRunMode, "read_noop");
      assert.equal(list.body.data.wouldMutate, false);
      const tb = run("trial-balance", { "dry-run": true });
      assert.equal(tb.code, 0, tb.stdout + tb.stderr);
      assert.equal(tb.body.data.dryRunMode, "read_noop");
      const dbStatus = run("db.status", { "dry-run": true });
      assert.equal(dbStatus.code, 0, dbStatus.stdout + dbStatus.stderr);
      assert.equal(dbStatus.body.data.dryRunMode, "read_noop");

      // rollback_tx: account.add, branding.set, journal.post
      const added = run("account.add", { code: "1990", name: "Petty Cash", type: "CASH", "dry-run": true });
      assert.equal(added.code, 0, added.stdout + added.stderr);
      assert.equal(added.body.data.dryRunMode, "rollback_tx");
      assert.equal(added.body.data.rolledBack, true);
      assert.ok(added.body.data.preview?.account?.id);
      const brand = run("branding.set", { "display-name": "Dry Brand", "dry-run": true });
      assert.equal(brand.code, 0, brand.stdout + brand.stderr);
      assert.equal(brand.body.data.dryRunMode, "rollback_tx");
      const post = run("journal.post", { date: "2026-01-15", splits: [{ account: "1010", debit: "10.00" }, { account: "4020", credit: "10.00" }], "dry-run": true });
      assert.equal(post.code, 0, post.stdout + post.stderr);
      assert.equal(post.body.data.dryRunMode, "rollback_tx");

      // plan_only: report --out, gnucash.export, worm backup/sync, ai plan commands, demo.create
      const outDir = join(dirname(ctx.path ?? "/tmp/x"), "reports-out");
      const report = run("report", { type: "trial-balance", format: "html", out: join(outDir, "tb.html"), "dry-run": true });
      assert.equal(report.code, 0, report.stdout + report.stderr);
      assert.equal(report.body.data.dryRunMode, "plan_only");
      assert.equal(report.body.data.planMechanism, "pure_plan");
      assert.equal(existsSync(outDir), false);
      const gncOut = join(outDir, "export.gnucash");
      const gnc = run("gnucash.export", { file: gncOut, format: "xml", "dry-run": true });
      assert.equal(gnc.code, 0, gnc.stdout + gnc.stderr);
      assert.equal(gnc.body.data.dryRunMode, "plan_only");
      assert.equal(existsSync(outDir), false);
      const keyOut = join(dirname(ctx.path ?? "/tmp/x"), "offline-keys");
      const keygen = agentCli({ command: "worm.keygen-backup", args: { "out-dir": keyOut, "dry-run": true } }, env);
      assert.equal(keygen.code, 0, keygen.stdout + keygen.stderr);
      assert.equal(keygen.body.data.dryRunMode, "plan_only");
      assert.equal(existsSync(keyOut), false);
      const wormSync = run("worm.sync", { "dry-run": true });
      assert.equal(wormSync.code, 0, wormSync.stdout + wormSync.stderr);
      assert.equal(wormSync.body.data.dryRunMode, "plan_only");
      const aiCat = run("ai.categorize", { description: "Office supplies", "dry-run": true });
      assert.equal(aiCat.code, 0, aiCat.stdout + aiCat.stderr);
      assert.equal(aiCat.body.data.dryRunMode, "plan_only");
      const aiQa = run("ai.qa", { question: "What is cash?", "dry-run": true });
      assert.equal(aiQa.code, 0, aiQa.stdout + aiQa.stderr);
      assert.equal(aiQa.body.data.dryRunMode, "plan_only");
      const demo = run("demo.create", { "dry-run": true });
      assert.equal(demo.code, 0, demo.stdout + demo.stderr);
      assert.equal(demo.body.data.dryRunMode, "plan_only");
      assert.equal(demo.body.data.planMechanism, "suppressed_exec");

      // Error parity: invalid account type.
      const badLive = run("account.add", { code: "1991", name: "Bad", type: "NOT_A_TYPE" });
      const badDry = run("account.add", { code: "1991", name: "Bad", type: "NOT_A_TYPE", "dry-run": true });
      assert.notEqual(badLive.code, 0);
      assert.equal(badDry.code, badLive.code);
      assert.equal(badDry.body.code, badLive.body.code);

      const after = await snapBefore();
      assert.deepEqual(after, before);
      void cash; void revenue;
    });
  });
}

test("auth-enabled plan_only paths enforce session, RBAC, company scope and MFA parity", async (t) => {
  if (!process.env.SURE_ACCOUNTING_MFA_KEY) process.env.SURE_ACCOUNTING_MFA_KEY = randomBytes(32).toString("hex");
  const dir = mkdtempSync(join(tmpdir(), "sure-acc-dryrun-auth-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, "auth.db");
  const envBase = { SURE_ACCOUNTING_DATA_DIR: join(dir, "data"), SURE_ACCOUNTING_MFA_KEY: process.env.SURE_ACCOUNTING_MFA_KEY };
  const setupDriver = await openDriver({ engine: "sqlite", path: db });
  let adminToken;
  let viewerToken;
  try {
    await initCoreBook(setupDriver, {
      modules: ["auth", "multi-company", "worm", "subledgers", "advanced-gl", "ai"],
      companyId: "auth-co",
      legalName: "Auth Co",
      wormEnabled: true,
      wormMode: "outbox",
    });
    const auth = await createAccountingAuth({ driver: setupDriver });
    const admin = await auth.register("admin-dry@example.test", "C-AdminPass1");
    const viewer = await auth.register("viewer-dry@example.test", "C-ViewerPass1");
    await setupDriver.execute("UPDATE users SET is_system_admin = 1 WHERE id = ?", [admin.identity.id]);
    const enroll = await auth.enrollMfa(admin.token);
    await auth.confirmMfa(admin.token, generateTotp(enroll.secret, { time: Date.now() }));
    adminToken = (await auth.login("admin-dry@example.test", "C-AdminPass1", { code: generateTotp(enroll.secret, { time: Date.now() + 30_000 }) })).token;
    await auth.assignRole({ companyId: "auth-co", userId: viewer.identity.id, role: "auditor" });
    viewerToken = (await auth.login("viewer-dry@example.test", "C-ViewerPass1")).token;
  } finally {
    await setupDriver.close().catch(() => {});
  }
  const reads = async () => {
    const d = await openDriver({ engine: "sqlite", path: db });
    try { return { state: await snapshotLogicalDbState(d), seq: await snapshotPgSequences(d) }; }
    finally { await d.close().catch(() => {}); }
  };
  const before = await reads();
  const cases = [
    { command: "demo.create", args: { db, "company-id": "auth-co" } },
    { command: "worm.backup", args: { db, "company-id": "auth-co", mode: "full" } },
    { command: "ai.categorize", args: { db, "company-id": "auth-co", description: "test" } },
  ];
  for (const entry of cases) {
    // Unauthenticated live/dry parity.
    const unauthDry = agentCli({ command: entry.command, args: { ...entry.args, "dry-run": true } }, envBase);
    const unauthLive = agentCli({ command: entry.command, args: entry.args }, envBase);
    assert.equal(unauthDry.code, 3, `${entry.command} unauth dry ${unauthDry.stdout}${unauthDry.stderr}`);
    assert.equal(unauthDry.body.code, "E_AUTH_UNAUTHENTICATED");
    assert.equal(unauthDry.code, unauthLive.code);
    assert.equal(unauthDry.body.code, unauthLive.body.code);
    // Viewer unauthorized live/dry parity.
    const viewerEnv = { ...envBase, SURE_ACCOUNTING_SESSION_TOKEN: viewerToken };
    const viewerDry = agentCli({ command: entry.command, args: { ...entry.args, "dry-run": true } }, viewerEnv);
    const viewerLive = agentCli({ command: entry.command, args: entry.args }, viewerEnv);
    assert.equal(viewerDry.code, 3, `${entry.command} viewer dry ${viewerDry.stdout}${viewerDry.stderr}`);
    assert.equal(viewerDry.body.code, "E_AUTH_DENIED");
    assert.equal(viewerDry.code, viewerLive.code);
    assert.equal(viewerDry.body.code, viewerLive.body.code);
    // Authorized system_admin with MFA succeeds dry-run.
    const adminEnv = { ...envBase, SURE_ACCOUNTING_SESSION_TOKEN: adminToken };
    const adminDry = agentCli({ command: entry.command, args: { ...entry.args, "dry-run": true } }, adminEnv);
    assert.equal(adminDry.code, 0, `${entry.command} admin dry ${adminDry.stdout}${adminDry.stderr}`);
    assert.equal(adminDry.body.data.dryRun, true);
    assert.equal(adminDry.body.data.dryRunMode, "plan_only");
  }
  const after = await reads();
  assert.deepEqual(after, before);
});
