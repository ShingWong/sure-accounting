// SPDX-License-Identifier: MIT
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  openDriver,
  initCoreBook,
  createAccountingStore,
} from "@shing.wong/sure-accounting-host-node";
import * as ai from "@shing.wong/sure-accounting-host-node/ai-workflows";
import * as sub from "@shing.wong/sure-accounting-host-node/subledgers";
import { renderSchemaDdl } from "@shing.wong/sure-accounting-model";
import { COMMAND_SCHEMA } from "../dist/catalog.js";
import { DRY_RUN_INVENTORY, assertInventoryCoversSchema } from "../dist/dry-run-inventory.js";
import {
  createDryRunDriver,
  snapshotLogicalDbState,
  snapshotPgSequences,
  sequenceBearingTablesFromDdl,
  assertRollbackTxEligible,
  DryRunRollbackSentinel,
} from "../dist/dry-run.js";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, "..");
const root = resolve(pkg, "..", "..");
const bin = join(pkg, "bin", "sure-accounting.mjs");
const ENGINES = ["sqlite", "turso", "postgres"];
const REQUIRE_ALL = process.env.SURE_ACCOUNTING_REQUIRE_ALL_ENGINES === "1" || process.env.SURE_DRYRUN_REQUIRE_ALL_ENGINES === "1";
const PG_URL = process.env.SURE_ACCOUNTING_TEST_PGURL ?? process.env.PGURL ?? process.env.DATABASE_URL;
const PG_ENV = process.env.PGHOST && process.env.PGUSER ? {
  host: process.env.PGHOST,
  port: Number(process.env.PGPORT ?? "5432"),
  database: process.env.PGDATABASE ?? "postgres",
  user: process.env.PGUSER,
  ...(process.env.PGPASSWORD ? { password: process.env.PGPASSWORD } : {}),
} : null;

function pgUrlForSchema(schema) {
  const base = PG_URL;
  if (base) {
    const url = new URL(base);
    url.searchParams.set("options", `-c search_path=${schema}`);
    return url.toString();
  }
  if (PG_ENV) {
    const user = encodeURIComponent(PG_ENV.user);
    const pass = PG_ENV.password ? `:${encodeURIComponent(PG_ENV.password)}` : "";
    return `postgres://${user}${pass}@${PG_ENV.host}:${PG_ENV.port}/${PG_ENV.database}?options=${encodeURIComponent(`-c search_path=${schema}`)}`;
  }
  return null;
}

async function createTarget(engine, t) {
  const dir = mkdtempSync(join(tmpdir(), `sure-acc-dryrun-${engine}-`));
  process.env.SURE_ACCOUNTING_WORM_SIMULATOR = "memory";
  process.env.SURE_ACCOUNTING_WORM_BUCKET = "dry-run-test-bucket";
  process.env.SURE_ACCOUNTING_WORM_KEY_DIR = join(dir, "keys");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let admin;
  let schema;
  let dbPath;
  let cliUrl;
  if (engine === "postgres") {
    const cfg = PG_URL ? { connectionString: PG_URL } : PG_ENV ? { pg: PG_ENV } : null;
    if (!cfg) {
      if (REQUIRE_ALL) throw new Error("PostgreSQL required but no PG URL/env configured");
      t.skip("PostgreSQL connection environment not set");
      return null;
    }
    schema = `sure_dry_${process.pid}_${randomBytes(4).toString("hex")}`;
    try {
      admin = await openDriver({ engine: "postgres", ...cfg });
      await admin.execute(`CREATE SCHEMA "${schema}"`);
    } catch (error) {
      if (admin) await admin.close().catch(() => {});
      if (!REQUIRE_ALL) {
        t.skip(`PostgreSQL unavailable: ${error instanceof Error ? error.message : String(error)}`);
        return null;
      }
      throw error;
    }
    cliUrl = pgUrlForSchema(schema);
    t.after(async () => {
      await admin.execute(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
      await admin.close().catch(() => {});
    });
  } else {
    dbPath = join(dir, "test.db");
  }
  const open = async () => {
    if (engine === "postgres") {
      if (PG_URL) {
        return openDriver({ engine: "postgres", connectionString: PG_URL, pg: { options: `-c search_path=${schema}` } });
      }
      return openDriver({ engine: "postgres", pg: { ...PG_ENV, options: `-c search_path=${schema}` } });
    }
    return openDriver({ engine, path: dbPath });
  };
  const cliArgs = engine === "postgres"
    ? { engine: "postgres" }
    : { engine, db: dbPath };
  const envBase = {
    SURE_ACCOUNTING_DATA_DIR: join(dir, "data"),
    ...(engine === "postgres" ? { SURE_ACCOUNTING_DB_URL: cliUrl } : {}),
    SURE_ACCOUNTING_WORM_SIMULATOR: "memory",
    SURE_ACCOUNTING_WORM_BUCKET: "dry-run-test-bucket",
    SURE_ACCOUNTING_WORM_KEY_DIR: join(dir, "keys"),
  };
  return { engine, dir, dbPath, schema, cliUrl, open, cliArgs, envBase, admin };
}

function runAgent(target, command, args = {}, envExtra = {}) {
  const envelope = { command, args: { ...target.cliArgs, ...args } };
  const result = spawnSync(process.execPath, [bin, "--agent", JSON.stringify(envelope)], {
    encoding: "utf8",
    cwd: root,
    env: { ...process.env, ...target.envBase, ...envExtra },
    timeout: 120_000,
  });
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  let body = null;
  try { body = JSON.parse(stdout.trim().split("\n").pop() ?? "null"); } catch { /* leave null */ }
  return { result: { code: result.status, stdout, stderr }, body };
}

function ok(agentResult, label) {
  assert.equal(agentResult.result.code, 0, `${label}: ${agentResult.result.stdout}${agentResult.result.stderr}`);
  assert.equal(agentResult.body?.ok, true, `${label}: ${JSON.stringify(agentResult.body)}`);
  return agentResult.body.data;
}

async function withDriverOpened(target, fn) {
  const driver = await target.open();
  try { return await fn(driver); } finally { await driver.close().catch(() => {}); }
}

async function seedInitialized(target, options = {}) {
  return withDriverOpened(target, async (driver) => {
    const init = await initCoreBook(driver, {
      bookName: "Dry Run Book",
      baseCurrency: "USD",
      modules: ["multi-company", "subledgers", "advanced-gl", "worm"],
      wormEnabled: options.wormEnabled ?? true,
      wormMode: options.wormMode ?? "strict",
    });
    const store = createAccountingStore(driver);
    const cash = await store.createAccount({ bookId: init.bookId, companyId: init.companyId, code: "1010", name: "Cash", accountType: "BANK", commodityId: init.baseCurrencyId });
    const revenue = await store.createAccount({ bookId: init.bookId, companyId: init.companyId, code: "4020", name: "Revenue", accountType: "INCOME", commodityId: init.baseCurrencyId });
    return { init, cashId: cash.id, revenueId: revenue.id };
  });
}

async function snapshot(target) {
  return withDriverOpened(target, async (driver) => ({
    state: await snapshotLogicalDbState(driver),
    sequences: await snapshotPgSequences(driver),
  }));
}

test("D0 inventory synchronizes COMMAND_SCHEMA, TypeScript inventory, and markdown table", () => {
  const schemaKeys = Object.keys(COMMAND_SCHEMA);
  assert.equal(schemaKeys.length, 118);
  assert.deepEqual(assertInventoryCoversSchema(schemaKeys), []);
  assert.equal(Object.keys(DRY_RUN_INVENTORY).length, 118);
  for (const [command, entry] of Object.entries(DRY_RUN_INVENTORY)) {
    assert.equal(entry.command, command);
    assert.ok(["rollback_tx", "plan_only", "read_noop", "preflight"].includes(entry.dryRunMode), command);
    if (entry.dryRunMode === "plan_only") {
      assert.ok(["deterministic", "estimated"].includes(entry.planPrecision), command);
      assert.ok(["pure_plan", "suppressed_exec"].includes(entry.planMechanism), command);
    }
    assert.ok(Array.isArray(entry.declaredSideEffects), command);
  }
  const md = readFileSync(resolve(root, "docs", "CLI-DRY-RUN-INVENTORY.md"), "utf8");
  const accountingSection = md.split("## sure-premium-finance")[0];
  const parsed = new Map();
  for (const line of accountingSection.split("\n")) {
    const match = /^\| `([^`]+)` \| ([a-z_]+) \| ([^|]+) \| ([^|]+) \| ([^|]*) \|$/.exec(line.trim());
    if (!match) continue;
    const [, command, mode, precision, mechanism, effects] = match;
    if (!schemaKeys.includes(command)) continue;
    parsed.set(command, {
      mode,
      precision: precision.trim() === "—" ? undefined : precision.trim(),
      mechanism: mechanism.trim() === "—" ? undefined : mechanism.trim(),
      effects: effects.trim() === "—" ? "" : effects.trim(),
    });
  }
  assert.equal(parsed.size, 118);
  for (const command of schemaKeys) {
    const row = parsed.get(command);
    const entry = DRY_RUN_INVENTORY[command];
    assert.ok(row, `missing markdown row for ${command}`);
    assert.equal(row.mode, entry.dryRunMode, command);
    assert.equal(row.precision, entry.planPrecision, command);
    assert.equal(row.mechanism, entry.planMechanism, command);
    assert.equal(row.effects, entry.declaredSideEffects.join(", "), command);
  }
});

test("sequence guard detects synthetic sequence tables and rejects rollback_tx", () => {
  const ddl = "CREATE TABLE safe_t (id TEXT PRIMARY KEY); CREATE TABLE seq_t (id SERIAL PRIMARY KEY); CREATE TABLE ident_t (id BIGINT GENERATED ALWAYS AS IDENTITY);";
  const detected = sequenceBearingTablesFromDdl(ddl);
  assert.ok(detected.has("seq_t"));
  assert.ok(detected.has("ident_t"));
  assert.ok(!detected.has("safe_t"));
  const tableDetected = sequenceBearingTablesFromDdl([{ name: "seq_table", columns: [{ name: "id", type: "BIGSERIAL" }] }]);
  assert.ok(tableDetected.has("seq_table"));
  const blocked = assertRollbackTxEligible({ dryRunMode: "rollback_tx", targetTables: ["seq_table"] }, tableDetected);
  assert.equal(blocked.eligible, false);
  assert.equal(blocked.effectiveMode, "plan_only");
  assert.match(blocked.reason ?? "", /seq_table/);
  const allowed = assertRollbackTxEligible({ dryRunMode: "rollback_tx", targetTables: ["safe_table"] }, tableDetected);
  assert.equal(allowed.eligible, true);
  assert.equal(allowed.effectiveMode, "rollback_tx");
  for (const engine of ["sqlite", "turso", "postgres"]) {
    assert.equal(sequenceBearingTablesFromDdl(renderSchemaDdl(engine, { profile: "all" }).statements.join("\n")).size, 0, engine);
  }
});

test("createDryRunDriver fails closed outside transactions and when outer rollback is swallowed", async (t) => {
  const target = await createTarget("sqlite", t);
  const driver = await target.open();
  try {
    await driver.execute("CREATE TABLE dry_guard (id TEXT PRIMARY KEY)");
    const dry = createDryRunDriver(driver);
    const before = await snapshotLogicalDbState(driver);
    await assert.rejects(
      () => dry.execute("INSERT INTO dry_guard (id) VALUES ('forbidden')"),
      (error) => error?.code === "E_CLI_FAILED",
    );
    await assert.rejects(
      () => dry.schemaVersion(99),
      (error) => error?.code === "E_CLI_FAILED",
    );
    assert.equal(typeof (await dry.schemaVersion()), "number");
    assert.deepEqual(await snapshotLogicalDbState(driver), before);
  } finally {
    await driver.close().catch(() => {});
  }
  let positional = 0;
  const fakeBase = {
    engineName: "sqlite",
    bindingName: "fake-swallow",
    async query() { return []; },
    async execute() { return { affectedRows: 0, insertId: null }; },
    async withTransaction(fn) {
      const tx = {
        engineName: "sqlite",
        bindingName: "fake-swallow",
        async query() { return []; },
        async execute() { return { affectedRows: 0, insertId: null }; },
      };
      try { await fn(tx); } catch { /* deliberately swallow rollback sentinel */ }
      positional += 1;
    },
    async schemaVersion() { return 0; },
    async close() { /* no-op */ },
  };
  const swallowed = createDryRunDriver(fakeBase);
  await assert.rejects(
    () => swallowed.withTransaction(async () => "preview"),
    (error) => error?.code === "E_CLI_FAILED",
  );
  assert.equal(positional, 1);
});

for (const engine of ENGINES) {
  test(`${engine}: createDryRunDriver nested savepoints roll back outer transaction and preserve logical state/sequences`, async (t) => {
    const target = await createTarget(engine, t);
    if (!target) return;
    const driver = await target.open();
    try {
      await driver.execute("CREATE TABLE dry_tmp (id TEXT PRIMARY KEY)");
      await driver.execute("INSERT INTO dry_tmp (id) VALUES ('seed')");
      const before = { state: await snapshotLogicalDbState(driver), seq: await snapshotPgSequences(driver) };
      const dry = createDryRunDriver(driver);
      const preview = await dry.withTransaction(async (tx) => {
        await tx.execute("INSERT INTO dry_tmp (id) VALUES ('outer')");
        await dry.withTransaction(async (inner) => {
          await inner.execute("INSERT INTO dry_tmp (id) VALUES ('inner')");
          throw new Error("inner failure");
        }).catch(() => undefined);
        const inside = await tx.query("SELECT id FROM dry_tmp ORDER BY id");
        assert.deepEqual(inside.map((row) => row.id), ["outer", "seed"]);
        return { rows: inside.length };
      });
      assert.deepEqual(preview, { rows: 2 });
      const after = { state: await snapshotLogicalDbState(driver), seq: await snapshotPgSequences(driver) };
      assert.deepEqual(after, before);
      const rows = await driver.query("SELECT id FROM dry_tmp ORDER BY id");
      assert.deepEqual(rows.map((row) => row.id), ["seed"]);
    } finally {
      await driver.close().catch(() => {});
    }
  });

  test(`${engine}: journal.post --dry-run rolls back, suppresses WORM, and preserves logical state`, async (t) => {
    const target = await createTarget(engine, t);
    if (!target) return;
    const seed = await seedInitialized(target);
    const draft = await withDriverOpened(target, async (driver) => {
      const store = createAccountingStore(driver);
      return store.createTransaction({
        bookId: seed.init.bookId,
        companyId: seed.init.companyId,
        currencyId: seed.init.baseCurrencyId,
        postDate: "2026-01-15",
        description: "Dry-run draft",
        status: "draft",
        createdBy: "maker",
        splits: [
          { accountId: seed.cashId, valueNum: 100n, valueDenom: 100n },
          { accountId: seed.revenueId, valueNum: -100n, valueDenom: 100n },
        ],
      });
    });
    const before = await snapshot(target);
    const dry = ok(runAgent(target, "journal.post", { id: draft.id, "dry-run": true }), "journal.post --dry-run");
    assert.equal(dry.dryRun, true);
    assert.equal(dry.dryRunMode, "rollback_tx");
    assert.equal(dry.rolledBack, true);
    assert.ok(Array.isArray(dry.sideEffectsSuppressed));
    assert.ok(dry.sideEffectsSuppressed.some((entry) => entry.kind === "worm" && entry.action === "archive_suppressed"));
    assert.equal(dry.preview?.transaction?.id, draft.id);
    assert.ok(dry.preview?.transaction?.status === "posted" || dry.preview?.transaction?.status === "posting_pending_worm");
    const after = await snapshot(target);
    assert.deepEqual(after, before);

    // Error parity: SoD violation (same actor as creator) fails identically live and dry.
    const liveErr = runAgent(target, "journal.post", { id: draft.id, role: "controller", "posted-by": "maker" });
    const dryErr = runAgent(target, "journal.post", { id: draft.id, role: "controller", "posted-by": "maker", "dry-run": true });
    assert.notEqual(liveErr.result.code, 0);
    assert.equal(dryErr.result.code, liveErr.result.code);
    assert.equal(dryErr.body.code, liveErr.body.code);
    assert.equal(dryErr.body.code, "E_AUTH_DENIED");

    // Error parity: unbalanced inline splits.
    const unbalanced = { date: "2026-01-15", splits: [{ account: "1010", debit: "10.00" }, { account: "4020", credit: "9.00" }] };
    const liveUnbalanced = runAgent(target, "journal.post", unbalanced);
    const dryUnbalanced = runAgent(target, "journal.post", { ...unbalanced, "dry-run": true });
    assert.notEqual(liveUnbalanced.result.code, 0);
    assert.equal(dryUnbalanced.result.code, liveUnbalanced.result.code);
    assert.equal(dryUnbalanced.body.code, liveUnbalanced.body.code);
    assert.equal(dryUnbalanced.body.code, "E_UNBALANCED_TX");

    // Error parity: closed period.
    const closedPrep = await withDriverOpened(target, async (driver) => {
      const store = createAccountingStore(driver);
      const period = await store.openPeriod({ companyId: seed.init.companyId, bookId: seed.init.bookId, name: "2026-01", startDate: "2026-01-01", endDate: "2026-01-31" });
      await store.closePeriod({ companyId: seed.init.companyId, bookId: seed.init.bookId, periodId: period.id, status: "soft_closed", actor: "controller", actorRoles: ["controller"] });
      return period.id;
    });
    assert.ok(closedPrep);
    const closedArgs = { date: "2026-01-15", splits: [{ account: "1010", debit: "10.00" }, { account: "4020", credit: "10.00" }] };
    const liveClosed = runAgent(target, "journal.post", closedArgs);
    const dryClosed = runAgent(target, "journal.post", { ...closedArgs, "dry-run": true });
    assert.notEqual(liveClosed.result.code, 0);
    assert.equal(dryClosed.result.code, liveClosed.result.code);
    assert.equal(dryClosed.body.code, liveClosed.body.code);
    assert.equal(dryClosed.body.code, "E_PERIOD_CLOSED");
  });

  test(`${engine}: invoice.email --dry-run is pure_plan, never invokes stubs, preserves state`, async (t) => {
    const target = await createTarget(engine, t);
    if (!target) return;
    const seed = await seedInitialized(target, { wormEnabled: true });
    const setup = await withDriverOpened(target, async (driver) => {
      const store = createAccountingStore(driver);
      const ar = await store.createAccount({ bookId: seed.init.bookId, companyId: seed.init.companyId, code: "1100", name: "AR", accountType: "RECEIVABLE", commodityId: seed.init.baseCurrencyId });
      const tax = await store.createAccount({ bookId: seed.init.bookId, companyId: seed.init.companyId, code: "2100", name: "Tax", accountType: "LIABILITY", commodityId: seed.init.baseCurrencyId });
      const customer = await sub.createCustomer(driver, store, { companyId: seed.init.companyId, bookId: seed.init.bookId, name: "Mail Customer", email: "billing@customer.test" });
      const invoice = await sub.createInvoice(driver, store, {
        companyId: seed.init.companyId,
        bookId: seed.init.bookId,
        docType: "invoice",
        number: "INV-DRY-1",
        contactId: customer.id,
        issueDate: "2026-01-10",
        currencyId: seed.init.baseCurrencyId,
        lines: [{ description: "Service", accountId: seed.revenueId, amount: "10.00" }],
        createdBy: "maker",
      });
      const draft = await sub.createInvoice(driver, store, {
        companyId: seed.init.companyId,
        bookId: seed.init.bookId,
        docType: "invoice",
        number: "INV-DRY-DRAFT",
        contactId: customer.id,
        issueDate: "2026-01-10",
        currencyId: seed.init.baseCurrencyId,
        lines: [{ description: "Draft service", accountId: seed.revenueId, amount: "5.00" }],
        createdBy: "maker",
      });
      await sub.approveInvoice(driver, store, { companyId: seed.init.companyId, bookId: seed.init.bookId, id: invoice.invoice.id, approvedBy: "approver" });
      await sub.postInvoice(driver, store, { companyId: seed.init.companyId, bookId: seed.init.bookId, id: invoice.invoice.id, postedBy: "poster", actorRoles: ["controller"] });
      void ar; void tax;
      return { postedId: invoice.invoice.id, draftId: draft.invoice.id };
    });
    const outbox = join(target.dir, "outbox-should-not-exist");
    const env = { SURE_ACCOUNTING_MAIL_ENABLED: "1", SURE_ACCOUNTING_MAIL_OUTBOX_DIR: outbox };
    const before = await snapshot(target);
    const dry = ok(runAgent(target, "invoice.email", { id: setup.postedId, from: "billing@example.test", to: "billing@customer.test", "dry-run": true }, env), "invoice.email --dry-run");
    assert.equal(dry.dryRunMode, "plan_only");
    assert.equal(dry.planPrecision, "estimated");
    assert.equal(dry.planMechanism, "pure_plan");
    assert.equal(dry.plan.command, "invoice.email");
    assert.ok(Array.isArray(dry.plan.actions) && dry.plan.actions.length > 0);
    assert.equal(dry.plan.invoiceStatus, "posted");
    assert.equal(dry.plan.to, "billing@customer.test");
    assert.equal(existsSync(outbox), false, "dry-run must not create outbox directory/files");
    const after = await snapshot(target);
    assert.deepEqual(after, before);

    // Direct proof injected throwing SMTP and WORM stubs are never invoked.
    await withDriverOpened(target, async (driver) => {
      let stubInvoked = false;
      const throwingMail = {
        async send() { stubInvoked = true; throw new Error("throwing mail stub invoked"); },
        async ingest() { stubInvoked = true; throw new Error("throwing mail stub invoked"); },
      };
      const throwingStore = createAccountingStore(driver, {
        dryRunCollector: () => { stubInvoked = true; throw new Error("throwing WORM stub invoked"); },
      });
      const plan = await ai.planEmailInvoice(throwingStore, {
        companyId: seed.init.companyId,
        bookId: seed.init.bookId,
        invoiceId: setup.postedId,
        from: "billing@example.test",
        to: "billing@customer.test",
        mailPort: throwingMail,
      });
      assert.equal(plan.to, "billing@customer.test");
      assert.equal(stubInvoked, false);
    });

    // Error parity: draft invoice rejection.
    const liveErr = runAgent(target, "invoice.email", { id: setup.draftId, from: "billing@example.test", to: "billing@customer.test" }, env);
    const dryErr = runAgent(target, "invoice.email", { id: setup.draftId, from: "billing@example.test", to: "billing@customer.test", "dry-run": true }, env);
    assert.notEqual(liveErr.result.code, 0);
    assert.equal(dryErr.result.code, liveErr.result.code);
    assert.equal(dryErr.body.code, liveErr.body.code);
    assert.equal(dryErr.body.code, "E_CLI_ARGS");
  });

  test(`${engine}: db.migrate --dry-run plans without creating or mutating database state`, async (t) => {
    const target = await createTarget(engine, t);
    if (!target) return;
    if (engine !== "postgres") {
      // Missing parent directory and existing parent/missing file: zero files/dirs created.
      for (const missingPath of [join(target.dir, "missing-parent", "x.db"), join(target.dir, "missing-file.db")]) {
        const beforeNames = readdirSafe(target.dir);
        const dry = runAgent({ ...target, cliArgs: { engine, db: missingPath } }, "db.migrate", { "dry-run": true });
        const data = ok(dry, "db.migrate --dry-run missing");
        assert.equal(data.dryRunMode, "plan_only");
        assert.equal(data.planPrecision, "estimated");
        assert.equal(data.planMechanism, "pure_plan");
        assert.equal(data.plan.dbExists, false);
        assert.ok(Array.isArray(data.plan.pendingTables) && data.plan.pendingTables.length >= 7);
        assert.equal(existsSync(missingPath), false);
        assert.equal(existsSync(dirname(missingPath)), missingPath.includes("missing-parent") ? false : true);
        assert.deepEqual(readdirSafe(target.dir), beforeNames);
      }
    }
    // Existing initialised DB returns a pending plan with zero schema mutation.
    const seed = await seedInitialized(target);
    const before = await snapshot(target);
    const dry = ok(runAgent(target, "db.migrate", { "dry-run": true, profile: "simple" }), "db.migrate --dry-run existing");
    assert.equal(dry.dryRunMode, "plan_only");
    assert.equal(dry.plan.dbExists, true);
    assert.ok(Array.isArray(dry.plan.pendingTables));
    assert.ok(dry.plan.currentSchemaVersion >= 1 || dry.plan.currentSchemaVersion === 0);
    void seed;
    const after = await snapshot(target);
    assert.deepEqual(after, before);
  });

  test(`${engine}: gnucash.import --dry-run fails closed on missing DB and returns deterministic plan for initialized DB`, async (t) => {
    const target = await createTarget(engine, t);
    if (!target) return;
    // Minimal valid GnuCash XML fixture.
    const file = join(target.dir, "fixture.gnucash");
    writeFileSync(file, `<?xml version="1.0" encoding="utf-8"?>
<gnc-v2 xmlns:gnc="http://www.gnucash.org/XML/gnc" xmlns:act="http://www.gnucash.org/XML/act" xmlns:book="http://www.gnucash.org/XML/book" xmlns:cd="http://www.gnucash.org/XML/cd" xmlns:cmdty="http://www.gnucash.org/XML/cmdty" xmlns:split="http://www.gnucash.org/XML/split" xmlns:trn="http://www.gnucash.org/XML/trn" xmlns:ts="http://www.gnucash.org/XML/ts">
  <gnc:count-data cd:type="book">1</gnc:count-data>
  <gnc:book version="2.0.0">
    <book:id type="guid">11111111111111111111111111111111</book:id>
    <gnc:commodity version="2.0.0"><cmdty:space>CURRENCY</cmdty:space><cmdty:id>USD</cmdty:id><cmdty:name>US Dollar</cmdty:name><cmdty:fraction>100</cmdty:fraction></gnc:commodity>
    <gnc:account version="2.0.0"><act:name>Cash</act:name><act:id type="guid">aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa</act:id><act:type>BANK</act:type><act:commodity><cmdty:space>CURRENCY</cmdty:space><cmdty:id>USD</cmdty:id></act:commodity><act:commodity-scu>100</act:commodity-scu><act:code>1010</act:code></gnc:account>
    <gnc:account version="2.0.0"><act:name>Revenue</act:name><act:id type="guid">bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb</act:id><act:type>INCOME</act:type><act:commodity><cmdty:space>CURRENCY</cmdty:space><cmdty:id>USD</cmdty:id></act:commodity><act:commodity-scu>100</act:commodity-scu><act:code>4020</act:code></gnc:account>
    <gnc:transaction version="2.0.0"><trn:id type="guid">cccccccccccccccccccccccccccccccc</trn:id><trn:currency><cmdty:space>CURRENCY</cmdty:space><cmdty:id>USD</cmdty:id></trn:currency><trn:num>FIX-1</trn:num><trn:date-posted><ts:date>2026-02-01 12:00:00 +0000</ts:date></trn:date-posted><trn:date-entered><ts:date>2026-02-01 12:00:00 +0000</ts:date></trn:date-entered><trn:description>Fixture sale</trn:description><trn:splits>
      <trn:split><split:id type="guid">dddddddddddddddddddddddddddddddd</split:id><split:memo>cash</split:memo><split:reconciled-state>n</split:reconciled-state><split:value>2500/100</split:value><split:quantity>2500/100</split:quantity><split:account type="guid">aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa</split:account></trn:split>
      <trn:split><split:id type="guid">eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee</split:id><split:reconciled-state>n</split:reconciled-state><split:value>-25/1</split:value><split:quantity>-25/1</split:quantity><split:account type="guid">bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb</split:account></trn:split>
    </trn:splits></gnc:transaction>
  </gnc:book>
</gnc-v2>`, "utf8");

    if (engine !== "postgres") {
      for (const missingPath of [join(target.dir, "no-parent", "x.db"), join(target.dir, "absent.db")]) {
        const missingTarget = { ...target, cliArgs: { engine, db: missingPath } };
        const res = runAgent(missingTarget, "gnucash.import", { file, format: "xml", "dry-run": true });
        assert.equal(res.result.code, 1, res.result.stdout + res.result.stderr);
        assert.equal(res.body?.code, "E_DB_NOT_FOUND");
        assert.equal(existsSync(missingPath), false);
        if (missingPath.includes("no-parent")) assert.equal(existsSync(dirname(missingPath)), false);
      }
    }
    await seedInitialized(target);
    const before = await snapshot(target);
    const dry = ok(runAgent(target, "gnucash.import", { file, format: "xml", "dry-run": true }), "gnucash.import --dry-run");
    assert.equal(dry.dryRunMode, "plan_only");
    assert.equal(dry.planPrecision, "deterministic");
    assert.equal(dry.planMechanism, "pure_plan");
    assert.equal(dry.plan.command, "gnucash.import");
    assert.ok(Array.isArray(dry.plan.actions) && dry.plan.actions.length > 0);
    assert.equal(dry.plan.format, "xml");
    const after = await snapshot(target);
    assert.deepEqual(after, before);
  });

  test(`${engine}: quickbooks.import/export --dry-run fails closed on missing DB and preserves state`, async (t) => {
    const target = await createTarget(engine, t);
    if (!target) return;
    const fixture = resolve(root, "packages/host-node/test/fixtures/quickbooks/bayou-hardware-desktop.iif");
    if (engine !== "postgres") {
      for (const missingPath of [join(target.dir, "no-qb-parent", "x.db"), join(target.dir, "absent-qb.db")]) {
        const missingTarget = { ...target, cliArgs: { engine, db: missingPath } };
        const res = runAgent(missingTarget, "quickbooks.import", { file: fixture, "dry-run": true });
        assert.equal(res.result.code, 1, res.result.stdout + res.result.stderr);
        assert.equal(res.body?.code, "E_DB_NOT_FOUND");
        assert.equal(existsSync(missingPath), false);
        if (missingPath.includes("no-qb-parent")) assert.equal(existsSync(dirname(missingPath)), false);
        const exp = runAgent(missingTarget, "quickbooks.export", { file: join(target.dir, "missing-export.zip"), "dry-run": true });
        assert.equal(exp.result.code, 1, exp.result.stdout + exp.result.stderr);
        assert.equal(exp.body?.code, "E_DB_NOT_FOUND");
        assert.equal(existsSync(join(target.dir, "missing-export.zip")), false);
      }
    }
    await seedInitialized(target);
    const before = await snapshot(target);
    const dry = ok(runAgent(target, "quickbooks.import", { file: fixture, "dry-run": true }), "quickbooks.import --dry-run");
    assert.equal(dry.dryRunMode, "plan_only");
    assert.equal(dry.planPrecision, "deterministic");
    assert.equal(dry.planMechanism, "pure_plan");
    assert.equal(dry.plan.command, "quickbooks.import");
    assert.equal(dry.plan.format, "iif");
    assert.equal(dry.plan.reconciliation.journalBalance, "PASS");
    assert.equal(typeof dry.plan.planFingerprint, "string");
    assert.equal(dry.plan.counts.transactionsCreated, 12);
    const exportDir = join(target.dir, "qb-export-dry-out");
    const exportDry = ok(
      runAgent(target, "quickbooks.export", { file: join(exportDir, "export.zip"), format: "qbo-zip", "dry-run": true }),
      "quickbooks.export --dry-run",
    );
    assert.equal(exportDry.dryRunMode, "plan_only");
    assert.equal(exportDry.planPrecision, "deterministic");
    assert.equal(exportDry.planMechanism, "pure_plan");
    assert.equal(exportDry.plan.command, "quickbooks.export");
    assert.equal(exportDry.plan.compatibilityProfile, "sure_qbo_archive_v1");
    assert.equal(existsSync(exportDir), false);
    const after = await snapshot(target);
    assert.deepEqual(after, before);
  });
}

for (const engine of ENGINES) {
  test(`${engine}: journal.post --dry-run works on profile simple with no WORM false positive`, async (t) => {
    const target = await createTarget(engine, t);
    if (!target) return;
    const seeded = await withDriverOpened(target, async (driver) => {
      const init = await initCoreBook(driver, { bookName: "Simple Dry Run", baseCurrency: "USD" });
      const store = createAccountingStore(driver);
      const cash = await store.createAccount({ bookId: init.bookId, companyId: init.companyId, code: "1010", name: "Cash", accountType: "BANK", commodityId: init.baseCurrencyId });
      const revenue = await store.createAccount({ bookId: init.bookId, companyId: init.companyId, code: "4020", name: "Revenue", accountType: "INCOME", commodityId: init.baseCurrencyId });
      const draft = await store.createTransaction({
        bookId: init.bookId,
        companyId: init.companyId,
        currencyId: init.baseCurrencyId,
        postDate: "2026-01-15",
        description: "Simple dry-run draft",
        status: "draft",
        createdBy: "maker",
        splits: [
          { accountId: cash.id, valueNum: 100n, valueDenom: 100n },
          { accountId: revenue.id, valueNum: -100n, valueDenom: 100n },
        ],
      });
      return { draftId: draft.id };
    });
    const before = await snapshot(target);
    const dry = ok(runAgent(target, "journal.post", { id: seeded.draftId, "dry-run": true }), "simple journal.post --dry-run");
    assert.equal(dry.dryRun, true);
    assert.equal(dry.dryRunMode, "rollback_tx");
    assert.equal(dry.rolledBack, true);
    assert.equal(dry.preview?.transaction?.id, seeded.draftId);
    assert.ok(!dry.sideEffectsSuppressed.some((entry) => entry.kind === "worm"));
    const after = await snapshot(target);
    assert.deepEqual(after, before);
  });
}

function readdirSafe(path) {
  try { return spawnSync("ls", ["-A", path], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean).sort(); } catch { return []; }
}
