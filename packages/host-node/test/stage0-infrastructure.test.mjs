// SPDX-License-Identifier: MIT
// Stage 0 host contracts: transaction-bound subledger helpers, ExecutionContext
// rollback/retry/idempotency, schema migrations on SQLite & Turso, flag
// generation, module policy, is_demo immutability and WORM v2 snapshot metadata.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  AccountingError,
  applyOptionalSchema,
  applySchema,
  assertIdempotencyPayloadConsistency,
  assertModuleDisableAllowed,
  assertModuleDisablePolicy,
  assertTransactionScoped,
  createAccountingAuth,
  createAccountingStore,
  createExecutionContext,
  deriveStepIdempotencyKey,
  initCoreBook,
  openDriver,
  parseCompanyOptionalModules,
  resolveEffectiveModules,
  validateCompanyModulePatch,
} from "../dist/index.js";
import { startAccountingServer } from "../dist/server.js";
import {
  buildOwnerPortfolio,
  readStoredCompanyModules,
  resolveEffectiveModules as resolveEffectiveFromIndex,
} from "../dist/index.js";
import {
  BUILD_FLAGS,
  ENTERPRISE_DEMO_BUILD_ENABLED,
  INVENTORY_BUILD_ENABLED,
  OPTIONAL_MODULE_NAMES,
  PAYROLL_BUILD_ENABLED,
  PROJECTS_BUILD_ENABLED,
  getOptionalReportCatalog,
  getOptionalTableSpecs,
  handleOptionalApiRoute,
  isOptionalReportEnabled,
  loadEnterpriseDemoSuite,
  renderOptionalReport,
} from "../dist/generated/optional-registry.js";
import * as sub from "../dist/subledgers.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..", "..");
const UI_DIR = resolve(REPO_ROOT, "ui", "dist");
if (!process.env.SURE_ACCOUNTING_MFA_KEY) {
  process.env.SURE_ACCOUNTING_MFA_KEY = randomBytes(32).toString("hex");
}

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-stage0-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const OLD_MEMBERSHIPS_SQL = `CREATE TABLE "company_memberships" (
  "id" TEXT NOT NULL,
  "company_id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "role" TEXT NOT NULL,
  "policy_json" TEXT,
  "version" INTEGER NOT NULL DEFAULT 1,
  "created_at" TEXT NOT NULL,
  PRIMARY KEY ("id"),
  CHECK ("role" IN ('system_admin', 'company_owner', 'controller', 'bookkeeper', 'ap_ar_clerk', 'auditor', 'agent_scoped'))
)`;

async function createOldMembershipFixture(driver, { withConflictView = false } = {}) {
  await driver.execute(`CREATE TABLE "membership_audit" ("id" TEXT NOT NULL, "role" TEXT NOT NULL)`);
  await driver.execute(OLD_MEMBERSHIPS_SQL);
  await driver.execute(
    `CREATE TABLE "membership_trigger_log" ("id" TEXT NOT NULL)`,
  );
  await driver.execute(
    `CREATE TRIGGER "company_memberships_audit_trg" AFTER INSERT ON "company_memberships" BEGIN INSERT INTO "membership_audit" ("id", "role") VALUES (NEW."id", NEW."role"); END`,
  );
  await driver.execute(
    `CREATE INDEX "company_memberships_custom_role_idx" ON "company_memberships" ("role")`,
  );
  await driver.execute(
    `CREATE UNIQUE INDEX "company_memberships_company_id_user_id_uniq" ON "company_memberships" ("company_id", "user_id")`,
  );
  const now = "2026-01-01T00:00:00.000Z";
  await driver.execute(
    `INSERT INTO "company_memberships" ("id", "company_id", "user_id", "role", "policy_json", "version", "created_at") VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ["m1", "company-a", "user-1", "bookkeeper", null, 1, now],
  );
  await driver.execute(
    `INSERT INTO "company_memberships" ("id", "company_id", "user_id", "role", "policy_json", "version", "created_at") VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ["m2", "company-a", "user-2", "controller", null, 1, now],
  );
  assert.equal(withConflictView, false);
}

for (const engine of ["sqlite", "turso"]) {
  test(`Stage 0: company_memberships 9-role migration preserves data/objects and FK pragma (${engine})`, async (t) => {
    const dir = tempDir(t);
    const driver = await openDriver({ engine, path: join(dir, "old.db") });
    try {
      await createOldMembershipFixture(driver);
      assert.equal(Number(Object.values((await driver.query("PRAGMA foreign_keys"))[0] ?? {})[0]), 1);
      await applySchema(driver, { modules: ["auth"] });
      assert.equal(Number(Object.values((await driver.query("PRAGMA foreign_keys"))[0] ?? {})[0]), 1);
      const rows = await driver.query(
        `SELECT id, user_id, role FROM "company_memberships" ORDER BY id`,
      );
      assert.deepEqual(
        rows.map((row) => [String(row.id), String(row.user_id), String(row.role)]),
        [
          ["m1", "user-1", "bookkeeper"],
          ["m2", "user-2", "controller"],
        ],
      );
      const tableSql = String(
        (await driver.query(`SELECT sql FROM sqlite_master WHERE type='table' AND name='company_memberships'`))[0]?.sql ?? "",
      );
      assert.match(tableSql, /length\s*\(role\) >= 2 AND length\s*\(role\) <= 64/);
      assert.match(tableSql, /"vertical_id" TEXT/);
      assert.match(tableSql, /"revoked_at" TEXT/);
      // New roles are accepted; multiple roles per user are allowed; legacy index removed.
      await driver.execute(
        `INSERT INTO "company_memberships" ("id", "company_id", "user_id", "role", "version", "created_at") VALUES (?, ?, ?, ?, ?, ?)`,
        ["m3", "company-a", "user-1", "payroll_clerk", 1, "2026-01-02T00:00:00.000Z"],
      );
      await driver.execute(
        `INSERT INTO "company_memberships" ("id", "company_id", "user_id", "role", "version", "created_at") VALUES (?, ?, ?, ?, ?, ?)`,
        ["m4", "company-a", "user-1", "payroll_approver", 1, "2026-01-03T00:00:00.000Z"],
      );
      const decision = await createAccountingAuth({ driver });
      await assert.rejects(
        () => decision.assignRole({ companyId: "company-a", userId: "user-3", role: "bogus role!" }),
        (error) => error.code === "E_CLI_ARGS",
      );
      const objectNames = (await driver.query(`SELECT name FROM sqlite_master WHERE type IN ('index','trigger')`)).map((row) =>
        String(row.name),
      );
      assert.ok(objectNames.includes("company_memberships_company_id_user_id_role_uniq"));
      assert.ok(!objectNames.includes("company_memberships_company_id_user_id_uniq"));
      assert.ok(objectNames.includes("company_memberships_custom_role_idx"));
      assert.ok(objectNames.includes("company_memberships_audit_trg"));
      const auditRows = await driver.query(`SELECT id FROM "membership_audit" WHERE id = 'm3'`);
      assert.equal(auditRows.length, 1, "recreated trigger must fire for new inserts");
    } finally {
      await driver.close();
    }
  });

  test(`Stage 0: company_memberships migration restores PRAGMA foreign_keys on error path (${engine})`, async (t) => {
    const dir = tempDir(t);
    const driver = await openDriver({ engine, path: join(dir, "failing.db") });
    try {
      await createOldMembershipFixture(driver);
      await driver.execute(`CREATE VIEW "company_memberships__new" AS SELECT * FROM "company_memberships"`);
      await assert.rejects(
        () => applySchema(driver, { modules: ["auth"] }),
        (error) => error instanceof Error,
      );
      const fkRow = (await driver.query("PRAGMA foreign_keys"))[0];
      assert.equal(Number(Object.values(fkRow ?? {})[0]), 1, "PRAGMA foreign_keys must be restored in finally");
      const rows = await driver.query(`SELECT id FROM "company_memberships" ORDER BY id`);
      assert.deepEqual(rows.map((row) => String(row.id)), ["m1", "m2"]);
    } finally {
      await driver.close();
    }
  });
}

for (const engine of ["sqlite", "turso"]) {
  test(`Stage 0 REV-S0-001: core-only applySchema preserves company_memberships role index (${engine})`, async (t) => {
    const dir = tempDir(t);
    const driver = await openDriver({ engine, path: join(dir, "core-only.db") });
    try {
      await createOldMembershipFixture(driver);
      await applySchema(driver, {});
      const indexes = (await driver.query(
        `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'company_memberships' ORDER BY name`,
      )).map((row) => String(row.name));
      assert.ok(
        indexes.includes("company_memberships_company_id_user_id_role_uniq"),
        `canonical membership role index missing after core-only applySchema on ${engine}`,
      );
      assert.ok(!indexes.includes("company_memberships_company_id_user_id_uniq"));
      // Canonical unique (company_id, user_id, role) must reject duplicates.
      await driver.execute(
        `INSERT INTO "company_memberships" ("id", "company_id", "user_id", "role", "version", "created_at") VALUES (?, ?, ?, ?, ?, ?)`,
        ["dup-1", "company-b", "user-9", "bookkeeper", 1, "2026-01-05T00:00:00.000Z"],
      );
      await assert.rejects(
        () =>
          driver.execute(
            `INSERT INTO "company_memberships" ("id", "company_id", "user_id", "role", "version", "created_at") VALUES (?, ?, ?, ?, ?, ?)`,
            ["dup-2", "company-b", "user-9", "bookkeeper", 1, "2026-01-06T00:00:00.000Z"],
          ),
      );
      const preserved = await driver.query(`SELECT id FROM "company_memberships" WHERE id IN ('m1','m2','dup-1') ORDER BY id`);
      assert.deepEqual(preserved.map((row) => String(row.id)), ["dup-1", "m1", "m2"]);
    } finally {
      await driver.close();
    }
  });
}

test("Stage 0: enabled_modules_json additive migration preserves existing company rows", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "companies.db") });
  t.after(() => driver.close());
  const { TABLES, renderCreateTable } = await import("@shing.wong/sure-accounting-model");
  const companiesSpec = TABLES.find((table) => table.name === "companies");
  assert.ok(companiesSpec);
  const oldSpec = {
    ...companiesSpec,
    columns: companiesSpec.columns.filter((column) => column.name !== "enabled_modules_json"),
  };
  await driver.execute(renderCreateTable("sqlite", oldSpec));
  await driver.execute(
    `INSERT INTO "companies" ("id", "slug", "legal_name", "base_currency_code", "fiscal_year_start_month", "mfa_policy", "sod_threshold_num", "sod_threshold_denom", "worm_enabled", "worm_mode", "status", "is_demo", "version", "created_at", "updated_at") VALUES ('legacy-co', 'legacy-co', 'Legacy Co', 'USD', 1, 'off', 0, 1, 0, 'outbox', 'active', 0, 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
  );
  await applySchema(driver, { modules: ["multi-company"] });
  const columns = (await driver.query(`PRAGMA table_info("companies")`)).map((row) => String(row.name));
  assert.ok(columns.includes("enabled_modules_json"));
  const rows = await driver.query(`SELECT id, enabled_modules_json FROM "companies" WHERE id = 'legacy-co'`);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].enabled_modules_json, null);
  assert.deepEqual(parseCompanyOptionalModules(rows[0].enabled_modules_json), {
    inventory: false,
    payroll: false,
    projects: false,
    selfEmployedTax: false,
    verticals: {},
  });
});

test("Stage 0: ExecutionContext rollback across two stores and non-transaction rejection", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "tx.db") });
  t.after(() => driver.close());
  await driver.execute(`CREATE TABLE "stage0_a" ("id" TEXT PRIMARY KEY)`);
  await driver.execute(`CREATE TABLE "stage0_b" ("id" TEXT PRIMARY KEY)`);
  const { runInExecutionContext, runWithSerializationRetry } = await import("../dist/tx-context.js");

  assert.throws(
    () => createExecutionContext(driver, { companyId: "c", bookId: "b" }),
    (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS",
  );
  assert.throws(() => assertTransactionScoped(driver), (error) => error instanceof AccountingError);

  await assert.rejects(
    () =>
      runInExecutionContext(
        driver,
        { companyId: "c1", bookId: "b1", actorId: "u1", idempotencyKey: "stable-1" },
        async (ctx) => {
          assert.equal(ctx.idempotencyKey, "stable-1");
          assert.ok(ctx.operationId.length > 0);
          assert.notEqual(ctx.operationId, ctx.idempotencyKey);
          await ctx.tx.execute(`INSERT INTO "stage0_a" ("id") VALUES ('a1')`);
          throw new AccountingError("E_CLI_ARGS", "store B failed");
        },
      ),
    (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS",
  );
  assert.equal((await driver.query(`SELECT COUNT(*) AS n FROM "stage0_a"`))[0].n, 0n);

  const operationIds = [];
  for (let index = 0; index < 2; index += 1) {
    const opId = await runInExecutionContext(
      driver,
      { companyId: "c1", bookId: "b1", idempotencyKey: `stable-ok-${index}` },
      async (ctx) => {
        await ctx.tx.execute(`INSERT INTO "stage0_a" ("id") VALUES (?)`, [`a-ok-${index}`]);
        await ctx.tx.execute(`INSERT INTO "stage0_b" ("id") VALUES (?)`, [`b-ok-${index}`]);
        return ctx.operationId;
      },
    );
    operationIds.push(opId);
  }
  assert.equal(new Set(operationIds).size, 2, "per-call operationId differs across calls");
  assert.equal((await driver.query(`SELECT COUNT(*) AS n FROM "stage0_a"`))[0].n, 2n);
  assert.equal((await driver.query(`SELECT COUNT(*) AS n FROM "stage0_b"`))[0].n, 2n);

  const explicit = await runInExecutionContext(
    driver,
    { companyId: "c1", bookId: "b1", idempotencyKey: "stable-explicit", operationId: "trace-explicit" },
    async (ctx) => ctx,
  );
  assert.equal(explicit.operationId, "trace-explicit");
  assert.equal(explicit.idempotencyKey, "stable-explicit");
  assert.equal(deriveStepIdempotencyKey("order-1", "invoice"), "order-1:invoice");
  assert.equal(deriveStepIdempotencyKey("order-1", "stock-issue:0"), "order-1:stock-issue:0");
  assert.equal(deriveStepIdempotencyKey(undefined, "invoice"), undefined);
  assert.equal(deriveStepIdempotencyKey("order-1", "invoice"), deriveStepIdempotencyKey("order-1", "invoice"));

  assert.doesNotThrow(() =>
    assertIdempotencyPayloadConsistency(
      "key-1",
      { amount: { num: "100", denom: "1" }, lines: [{ id: "a", qty: 2 }] },
      { lines: [{ qty: 2, id: "a" }], amount: { num: "100", denom: "1" } },
    ),
  );
  assert.throws(
    () =>
      assertIdempotencyPayloadConsistency(
        "key-1",
        { amount: "100", lines: [{ id: "a", qty: 2 }] },
        { amount: "101", lines: [{ id: "a", qty: 2 }] },
      ),
    (error) => error instanceof AccountingError && error.code === "E_CONFLICT" && error.httpStatus === 409,
  );

  let busyAttempts = 0;
  const retried = await runWithSerializationRetry(
    async () => {
      busyAttempts += 1;
      if (busyAttempts < 3) {
        const error = new Error("database is locked");
        error.code = "SQLITE_BUSY";
        throw error;
      }
      return "ok";
    },
    { sleep: async () => {} },
  );
  assert.equal(retried, "ok");
  assert.equal(busyAttempts, 3);

  let businessAttempts = 0;
  await assert.rejects(
    () =>
      runWithSerializationRetry(
        async () => {
          businessAttempts += 1;
          throw new AccountingError("E_CONFLICT", "business rule conflict");
        },
        { sleep: async () => {} },
      ),
    (error) => error instanceof AccountingError && error.code === "E_CONFLICT",
  );
  assert.equal(businessAttempts, 1, "business conflicts must never be retried");

  let uniqueAttempts = 0;
  await assert.rejects(
    () =>
      runWithSerializationRetry(
        async () => {
          uniqueAttempts += 1;
          const error = new Error("duplicate key value violates unique constraint");
          error.code = "23505";
          throw error;
        },
        { sleep: async () => {} },
      ),
    (error) => error.code === "23505",
  );
  assert.equal(uniqueAttempts, 1, "non-transient DB errors must not be retried");
});

async function seedSubledgerFixture(driver) {
  const init = await initCoreBook(driver, {
    companyId: "stage0-sub",
    bookName: "Stage0 Subledger Book",
    baseCurrency: "USD",
    modules: ["subledgers"],
  });
  const store = createAccountingStore(driver);
  const usd = await store.getDefaultCommodity("stage0-sub");
  const revenue = await store.createAccount({
    companyId: "stage0-sub",
    bookId: init.bookId,
    code: "4020",
    name: "Service Revenue",
    accountType: "INCOME",
    commodityId: usd.id,
  });
  const customer = await sub.createCustomer(driver, store, {
    companyId: "stage0-sub",
    bookId: init.bookId,
    name: "Stage0 Customer",
  });
  return { init, store, usd, revenue, customer, scope: { companyId: "stage0-sub", bookId: init.bookId } };
}

test("Stage 0: createInvoice/createJob wrappers delegate to atomic InTransaction helpers", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "sub.db") });
  t.after(() => driver.close());
  const { init, store, usd, revenue, customer, scope } = await seedSubledgerFixture(driver);

  // Transaction-bound helpers reject the root StoreDriver at runtime (E_CLI_ARGS).
  await assert.rejects(
    () =>
      sub.createJobInTransaction(driver, {
        ...scope,
        id: "root-job",
        code: "JOB-ROOT",
        name: "Root driver rejected",
      }),
    (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS",
  );
  await assert.rejects(
    () =>
      sub.createInvoiceInTransaction(
        driver,
        store,
        {
          ...scope,
          docType: "invoice",
          number: "INV-ROOT",
          contactId: customer.id,
          issueDate: "2026-01-09",
          currencyId: usd.id,
          lines: [{ description: "Root driver rejected", accountId: revenue.id, amount: "1.00" }],
          createdBy: "stage0-user",
        },
        { wormSchema: false },
      ),
    (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS",
  );
  assert.equal(Number((await driver.query(`SELECT COUNT(*) AS n FROM invoices`))[0].n), 0);
  assert.equal(Number((await driver.query(`SELECT COUNT(*) AS n FROM jobs`))[0].n), 0);

  // Atomic rollback within a caller-owned transaction.
  await assert.rejects(
    () =>
      driver.withTransaction(async (tx) => {
        await sub.createJobInTransaction(tx, {
          ...scope,
          id: "rolled-back-job",
          code: "JOB-RB",
          name: "Rolled back job",
        });
        await sub.createInvoiceInTransaction(
          tx,
          store,
          {
            ...scope,
            docType: "invoice",
            number: "INV-RB",
            contactId: customer.id,
            issueDate: "2026-01-10",
            currencyId: usd.id,
            lines: [{ description: "Rollback line", accountId: revenue.id, amount: "10.00" }],
            createdBy: "stage0-user",
          },
          { wormSchema: false },
        );
        throw new AccountingError("E_CLI_ARGS", "force outer rollback");
      }),
    (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS",
  );
  assert.equal(Number((await driver.query(`SELECT COUNT(*) AS n FROM invoices`))[0].n), 0);
  assert.equal(Number((await driver.query(`SELECT COUNT(*) AS n FROM invoice_entries`))[0].n), 0);
  assert.equal(Number((await driver.query(`SELECT COUNT(*) AS n FROM jobs`))[0].n), 0);

  // Thin transaction-opening wrappers work normally.
  const job = await sub.createJob(driver, { ...scope, id: "job-1", code: "JOB-1", name: "Visible job" });
  assert.equal(job.id, "job-1");
  const created = await sub.createInvoice(driver, store, {
    ...scope,
    docType: "invoice",
    number: "INV-1",
    contactId: customer.id,
    issueDate: "2026-01-11",
    currencyId: usd.id,
    memo: "Stage 0",
    lines: [{ description: "Service", accountId: revenue.id, quantity: "2", unitPrice: "50.00" }],
    createdBy: "stage0-user",
    idempotencyKey: "stage0-inv-1",
  });
  assert.equal(created.replayed, false);
  assert.equal(created.invoice.number, "INV-1");
  // Exact replay returns the original invoice.
  const replayed = await sub.createInvoice(driver, store, {
    ...scope,
    docType: "invoice",
    number: "INV-1",
    contactId: customer.id,
    issueDate: "2026-01-11",
    currencyId: usd.id,
    memo: "Stage 0",
    lines: [{ description: "Service", accountId: revenue.id, quantity: "2", unitPrice: "50.00" }],
    createdBy: "stage0-user",
    idempotencyKey: "stage0-inv-1",
  });
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.invoice.id, created.invoice.id);
  // Reusing the key with mismatched financial inputs is 409 E_CONFLICT.
  await assert.rejects(
    () =>
      sub.createInvoice(driver, store, {
        ...scope,
        docType: "invoice",
        number: "INV-1",
        contactId: customer.id,
        issueDate: "2026-01-11",
        currencyId: usd.id,
        memo: "Stage 0",
        lines: [{ description: "Service", accountId: revenue.id, quantity: "3", unitPrice: "50.00" }],
        createdBy: "stage0-user",
        idempotencyKey: "stage0-inv-1",
      }),
    (error) => error instanceof AccountingError && error.code === "E_CONFLICT" && error.httpStatus === 409,
  );
  void init;
});

test("Stage 0: module policy pure + DB evidence and optional schema flag gating", async (t) => {
  if (INVENTORY_BUILD_ENABLED) {
    assert.ok(OPTIONAL_MODULE_NAMES.includes("inventory"));
    assert.equal(BUILD_FLAGS.inventory, true);
  } else {
    assert.ok(!OPTIONAL_MODULE_NAMES.includes("inventory"));
    assert.equal(BUILD_FLAGS.inventory, false);
  }
  if (PAYROLL_BUILD_ENABLED) {
    assert.ok(OPTIONAL_MODULE_NAMES.includes("payroll"));
    assert.equal(BUILD_FLAGS.payroll, true);
  } else {
    assert.ok(!OPTIONAL_MODULE_NAMES.includes("payroll"));
    assert.equal(BUILD_FLAGS.payroll, false);
  }
  assert.equal(typeof BUILD_FLAGS.projects, "boolean");
  assert.equal(typeof BUILD_FLAGS.enterpriseDemo, "boolean");
  if (!INVENTORY_BUILD_ENABLED && !PAYROLL_BUILD_ENABLED && !PROJECTS_BUILD_ENABLED) {
    assert.deepEqual(OPTIONAL_MODULE_NAMES, []);
  }
  const optionalTables = await getOptionalTableSpecs();
  if (INVENTORY_BUILD_ENABLED) {
    assert.ok(optionalTables.some((table) => table.name === "inventory_items"));
  } else {
    assert.ok(!optionalTables.some((table) => table.name.startsWith("inventory_")));
  }
  if (PAYROLL_BUILD_ENABLED) {
    assert.ok(optionalTables.some((table) => table.name === "payroll_employees"));
  } else {
    assert.ok(!optionalTables.some((table) => table.name.startsWith("payroll_")));
  }
  if (!INVENTORY_BUILD_ENABLED && !PAYROLL_BUILD_ENABLED && !PROJECTS_BUILD_ENABLED) {
    assert.deepEqual(optionalTables, []);
  }
  assert.deepEqual(await getOptionalReportCatalog({
    inventory: false,
    payroll: false,
    projects: false,
    selfEmployedTax: false,
  }), []);
  assert.equal(await renderOptionalReport("not-a-report", {}, {}), null);
  assert.equal(
    isOptionalReportEnabled("inventory-valuation", {
      inventory: false,
      payroll: false,
      projects: false,
      selfEmployedTax: false,
    }),
    false,
  );
  assert.equal(await handleOptionalApiRoute({ method: "GET", path: "/api/not-inventory", url: new URL("http://x"), scope: { companyId: "c", bookId: "b", roles: [] }, companyModules: { inventory: false, payroll: false, projects: false, selfEmployedTax: false } }), false);
  if (INVENTORY_BUILD_ENABLED) {
    await assert.rejects(
      () =>
        handleOptionalApiRoute({
          method: "GET",
          path: "/api/inventory/stock",
          url: new URL("http://x"),
          scope: { companyId: "c", bookId: "b", roles: [] },
          companyModules: { inventory: false, payroll: false, projects: false, selfEmployedTax: false },
        }),
      (error) => error instanceof AccountingError && error.code === "E_MODULE_DISABLED",
    );
  }
  if (ENTERPRISE_DEMO_BUILD_ENABLED) {
    assert.ok(await loadEnterpriseDemoSuite());
  } else {
    assert.equal(await loadEnterpriseDemoSuite(), null);
  }

  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "policy.db") });
  t.after(() => driver.close());
  await driver.execute(`CREATE TABLE "inventory_counts" ("id" TEXT, "company_id" TEXT, "status" TEXT)`);
  await driver.execute(`CREATE TABLE "inventory_serials" ("id" TEXT, "company_id" TEXT, "status" TEXT, "reserved_proposal_id" TEXT)`);
  await driver.execute(`CREATE TABLE "payroll_runs" ("id" TEXT, "company_id" TEXT, "accounting_status" TEXT)`);
  await driver.execute(`CREATE TABLE "project_proposals" ("id" TEXT, "company_id" TEXT, "status" TEXT, "converted_invoice_id" TEXT)`);
  await driver.execute(`INSERT INTO "payroll_runs" VALUES ('r1', 'c1', 'calculated')`);
  await driver.execute(`INSERT INTO "project_proposals" VALUES ('p1', 'c1', 'won', NULL)`);
  await driver.execute(`INSERT INTO "inventory_serials" VALUES ('s1', 'c1', 'reserved', NULL)`);
  await driver.execute(`INSERT INTO "inventory_serials" VALUES ('s2', 'c2', 'reserved', NULL)`);
  await driver.execute(`INSERT INTO "inventory_serials" VALUES ('s3', 'c3', 'reserved', 'prop-1')`);

  const enabledAll = { inventory: true, payroll: true, projects: true, selfEmployedTax: true };
  const disabled = { inventory: false, payroll: false, projects: false, selfEmployedTax: false };
  const enabledNoPayroll = { inventory: true, payroll: false, projects: true, selfEmployedTax: true };
  const enabledNoProjects = { inventory: true, payroll: true, projects: false, selfEmployedTax: true };
  const enabledNoInventory = { inventory: false, payroll: true, projects: true, selfEmployedTax: true };

  // Pure policy checks.
  assert.doesNotThrow(
    () => assertModuleDisablePolicy(enabledAll, enabledNoProjects, { activeInventoryReservations: true }),
  );
  assert.throws(
    () =>
      assertModuleDisablePolicy(enabledAll, enabledNoInventory, { activeInventoryReservations: true }),
    (error) => error instanceof AccountingError && error.code === "E_MODULE_DEPENDENCY_BLOCKED",
  );
  assert.throws(
    () =>
      assertModuleDisablePolicy(enabledAll, enabledNoPayroll, { inFlightPayrollRuns: true }),
    (error) =>
      error instanceof AccountingError &&
      error.code === "E_MODULE_DEPENDENCY_BLOCKED" &&
      error.httpStatus === 409,
  );
  assert.throws(
    () =>
      assertModuleDisablePolicy(enabledAll, enabledNoProjects, { activeProjectReservations: true }),
    (error) => error instanceof AccountingError && error.code === "E_MODULE_DEPENDENCY_BLOCKED",
  );

  // DB evidence scoping: non-proposal reserved serials block inventory disable
  // but must not falsely block disabling projects.
  await assert.rejects(
    () => assertModuleDisableAllowed(driver, "c1", enabledAll, enabledNoInventory),
    (error) => error instanceof AccountingError && error.code === "E_MODULE_DEPENDENCY_BLOCKED",
  );
  await assert.doesNotReject(() =>
    assertModuleDisableAllowed(driver, "c2", enabledAll, enabledNoProjects),
  );
  await assert.rejects(
    () => assertModuleDisableAllowed(driver, "c3", enabledAll, enabledNoProjects),
    (error) => error instanceof AccountingError && error.code === "E_MODULE_DEPENDENCY_BLOCKED",
  );
  await assert.rejects(
    () => assertModuleDisableAllowed(driver, "c1", enabledAll, enabledNoPayroll),
    (error) => error instanceof AccountingError && error.code === "E_MODULE_DEPENDENCY_BLOCKED",
  );
  await assert.rejects(
    () => assertModuleDisableAllowed(driver, "c1", enabledAll, enabledNoProjects),
    (error) => error instanceof AccountingError && error.code === "E_MODULE_DEPENDENCY_BLOCKED",
  );
  if (!INVENTORY_BUILD_ENABLED) {
    await assert.rejects(
      () => applyOptionalSchema(driver, ["inventory"]),
      (error) =>
        error instanceof AccountingError &&
        error.code === "E_MODULE_DISABLED" &&
        error.httpStatus === 503,
    );
  }
  assert.throws(
    () => validateCompanyModulePatch({ inventory: true, is_demo: true }),
    (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS",
  );
});

test("Stage 0: build flags precedence, generated registry reproducibility and flag-flip zero-import", async (t) => {
  const flagsModule = await import(pathToFileURL(resolve(REPO_ROOT, "scripts/build-flags.mjs")).href);
  const fileText = [
    "SURE_ACCOUNTING_INVENTORY=1",
    "SURE_ACCOUNTING_PAYROLL=0",
    "SURE_ACCOUNTING_PROJECTS=false",
    "SURE_ACCOUNTING_ENTERPRISE_DEMO=0",
  ].join("\n");
  const fromFile = flagsModule.resolveBuildFlags({ env: {}, envLocalText: fileText });
  assert.deepEqual(fromFile, { inventory: true, payroll: false, projects: false, enterpriseDemo: false });
  const envOverrides = flagsModule.resolveBuildFlags({
    env: { SURE_ACCOUNTING_INVENTORY: "0", SURE_ACCOUNTING_PROJECTS: "true" },
    envLocalText: fileText,
  });
  assert.deepEqual(envOverrides, { inventory: false, payroll: false, projects: true, enterpriseDemo: false });
  const shorthand = flagsModule.resolveBuildFlags({
    env: {},
    envLocalText: "SURE_ACCOUNTING_ENTERPRISE_DEMO=1",
  });
  assert.deepEqual(shorthand, { inventory: true, payroll: true, projects: true, enterpriseDemo: true });

  const dir = tempDir(t);
  mkdirSync(resolve(dir, "packages/host-node/src/generated"), { recursive: true });
  mkdirSync(resolve(dir, "ui/src/generated"), { recursive: true });
  const off = flagsModule.resolveBuildFlags({ env: {}, envLocalText: "" });
  const pathsOff = flagsModule.writeGeneratedArtifacts(off, dir);
  const hostOff = readFileSync(pathsOff.hostRegistry, "utf8");
  const uiOff = readFileSync(pathsOff.uiRegistry, "utf8");
  assert.match(hostOff, /INVENTORY_BUILD_ENABLED = false/);
  assert.match(hostOff, /export function isOptionalReportEnabled/);
  assert.ok(!hostOff.includes("inventory-valuation"));
  assert.ok(!hostOff.includes("inventory-reorder"));
  assert.ok(!hostOff.includes("payroll-tax-summary"));
  assert.ok(!hostOff.includes("self-employed-tax"));
  assert.ok(!hostOff.includes("@shing.wong/sure-accounting-inventory"));
  assert.ok(!hostOff.includes("@shing.wong/sure-accounting-payroll"));
  assert.ok(!hostOff.includes("@shing.wong/sure-accounting-projects"));
  assert.ok(!uiOff.includes("../optional/"));
  const on = flagsModule.resolveBuildFlags({ env: { SURE_ACCOUNTING_ENTERPRISE_DEMO: "1" }, envLocalText: "" });
  const pathsOn = flagsModule.writeGeneratedArtifacts(on, dir);
  const hostOn = readFileSync(pathsOn.hostRegistry, "utf8");
  assert.match(hostOn, /INVENTORY_BUILD_ENABLED = true/);
  assert.match(hostOn, /import\("@shing\.wong\/sure-accounting-inventory"\)/);
  assert.match(hostOn, /inventory-valuation/);
  const pathsOffAgain = flagsModule.writeGeneratedArtifacts(off, dir);
  assert.equal(readFileSync(pathsOffAgain.hostRegistry, "utf8"), hostOff);
  assert.equal(readFileSync(pathsOffAgain.uiRegistry, "utf8"), uiOff);
  // The checked-in tree generated files follow the active build flags.
  const realHost = readFileSync(resolve(REPO_ROOT, "packages/host-node/src/generated/optional-registry.ts"), "utf8");
  if (INVENTORY_BUILD_ENABLED) {
    assert.ok(realHost.includes('import("@shing.wong/sure-accounting-inventory")'));
  } else {
    assert.ok(!realHost.includes("@shing.wong/sure-accounting-inventory"));
  }
});

test("Stage 4 REV-S4-001: SEA-safe optional imports delegate through generated registry", () => {
  const server = readFileSync(resolve(REPO_ROOT, "packages/host-node/src/server.ts"), "utf8");
  assert.equal(server.includes('import("./demo-la-suite.js")'), false);
  assert.match(server, /loadEnterpriseDemoSuite\(\)/);
  assert.match(server, /from "\.\/generated\/optional-registry\.js"/);
  const suite = readFileSync(resolve(REPO_ROOT, "packages/host-node/src/demo-la-suite.ts"), "utf8");
  assert.equal(suite.includes("@shing.wong/sure-accounting-inventory"), false);
  assert.equal(suite.includes("@shing.wong/sure-accounting-payroll"), false);
  assert.equal(suite.includes("@shing.wong/sure-accounting-projects"), false);
  assert.equal(/import\s*\(\s*(?:inventorySpecifier|payrollSpecifier|projectsSpecifier)/.test(suite), false);
  assert.match(suite, /loadInventoryPackage\(\)/);
  assert.match(suite, /loadPayrollPackage\(\)/);
  assert.match(suite, /loadProjectsPackage\(\)/);
  assert.match(suite, /from "\.\/generated\/optional-registry\.js"/);
});

test("Stage 0: is_demo immutability, session buildFlags/companyModules and PATCH modules API (Flag OFF)", async (t) => {
  const dir = tempDir(t);
  const handle = await startAccountingServer({
    uiDir: UI_DIR,
    path: join(dir, "server.db"),
    port: 0,
    noOpen: true,
  });
  t.after(() => handle.close());
  const base = handle.uiUrl.replace(/\/$/, "");
  const jar = {};
  async function request(path, options = {}) {
    const method = options.method ?? "GET";
    const headers = { origin: base, ...(options.headers ?? {}) };
    if (Object.keys(jar).length > 0) headers.cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; ");
    if (method !== "GET") {
      headers["x-csrf-token"] = jar.sure_accounting_csrf ?? "";
      if (options.body !== undefined) headers["content-type"] = "application/json";
    }
    const response = await fetch(base + path, {
      method,
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
    for (const line of response.headers.getSetCookie?.() ?? []) {
      const [pair] = line.split(";");
      const at = pair.indexOf("=");
      if (at > 0) jar[pair.slice(0, at)] = pair.slice(at + 1);
    }
    const text = await response.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: response.status, body };
  }
  const session = await request("/api/session");
  assert.equal(session.status, 200);
  assert.deepEqual(session.body.data.buildFlags, {
    inventory: BUILD_FLAGS.inventory,
    payroll: BUILD_FLAGS.payroll,
    projects: BUILD_FLAGS.projects,
    enterpriseDemo: BUILD_FLAGS.enterpriseDemo,
  });
  assert.deepEqual(session.body.data.companyModules, {
    inventory: false,
    payroll: false,
    projects: false,
    selfEmployedTax: false,
    verticals: {},
  });
  const rejectedDemo = await request("/api/companies", {
    method: "POST",
    body: { id: "demo-attempt", slug: "demo-attempt", legalName: "Demo Attempt", isDemo: true },
  });
  assert.equal(rejectedDemo.status, 400);
  assert.equal(rejectedDemo.body.code, "E_CLI_ARGS");
  const rejectedDemoSnake = await request("/api/companies", {
    method: "POST",
    body: { id: "demo-attempt2", slug: "demo-attempt2", legalName: "Demo Attempt", is_demo: true },
  });
  assert.equal(rejectedDemoSnake.status, 400);
  assert.equal(rejectedDemoSnake.body.code, "E_CLI_ARGS");
  const created = await request("/api/companies", {
    method: "POST",
    body: { id: "real-co", slug: "real-co", legalName: "Real Co" },
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.data.company.isDemo, false);
  const patchDemo = await request("/api/companies/real-co", {
    method: "PATCH",
    body: { isDemo: true },
  });
  assert.equal(patchDemo.status, 400);
  assert.equal(patchDemo.body.code, "E_CLI_ARGS");
  const enableRejected = await request("/api/companies/real-co/modules", {
    method: "PATCH",
    body: { inventory: true },
  });
  assert.equal(enableRejected.status, 503);
  assert.equal(enableRejected.body.code, "E_MODULE_DISABLED");
  const badKey = await request("/api/companies/real-co/modules", {
    method: "PATCH",
    body: { is_demo: true },
  });
  assert.equal(badKey.status, 400);
  assert.equal(badKey.body.code, "E_CLI_ARGS");
  const portfolio = await request("/api/portfolio");
  assert.equal(portfolio.status, 200);
  assert.ok(Array.isArray(portfolio.body.data.companies));
});

test("Stage 0: WORM snapshot v2 metadata and fail-closed restore checks", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "worm.db") });
  t.after(() => driver.close());
  await initCoreBook(driver, {
    bookName: "WORM v2 Book",
    modules: ["multi-company", "subledgers", "advanced-gl"],
  });
  const worm = await import("../dist/worm.js");
  const runtime = { driver };
  const snapshot = await worm.snapshotDatabase(runtime, { createdAt: "2026-12-26T00:00:00.000Z" });
  const parsed = JSON.parse(new TextDecoder().decode(snapshot.bytes));
  assert.equal(parsed.snapshotVersion, 2);
  assert.equal(parsed.schemaVersion, 1);
  assert.equal(parsed.moduleSchemaVersions.core, 1);
  assert.ok(Array.isArray(parsed.requiredModules));
  assert.ok(parsed.requiredModules.includes("core"));
  assert.ok(Array.isArray(parsed.piiKeyIds));
  assert.equal(typeof parsed.appVersion, "string");
  assert.ok(parsed.migrationProvenance && typeof parsed.migrationProvenance === "object");
  const restored = await worm.restoreDatabaseSnapshot(runtime, snapshot.bytes);
  assert.ok(restored.tables.includes("accounts"));

  const optionalFake = {
    ...parsed,
    modules: [...new Set([...parsed.modules, "inventory"])],
    requiredModules: [...new Set([...parsed.requiredModules, "inventory"])],
    moduleSchemaVersions: { ...parsed.moduleSchemaVersions, inventory: 1 },
  };
  if (INVENTORY_BUILD_ENABLED) {
    const restoredOptional = await worm.restoreDatabaseSnapshot(
      runtime,
      new TextEncoder().encode(JSON.stringify(optionalFake)),
    );
    assert.ok(restoredOptional.modules.includes("inventory"));
  } else {
    await assert.rejects(
      () =>
        worm.restoreDatabaseSnapshot(
          runtime,
          new TextEncoder().encode(JSON.stringify(optionalFake)),
        ),
      (error) => error instanceof AccountingError && error.code === "E_MODULE_DISABLED",
    );
  }
  const incompatible = {
    ...parsed,
    moduleSchemaVersions: { core: 2 },
    tables: [],
  };
  await assert.rejects(
    () =>
      worm.restoreDatabaseSnapshot(
        runtime,
        new TextEncoder().encode(JSON.stringify(incompatible)),
      ),
    (error) => error instanceof AccountingError && error.code === "E_WORM_BACKUP_FAILED",
  );
});

test("Stage 0: payroll roles and SoD policy are additive and accepted by auth", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "auth.db") });
  t.after(() => driver.close());
  await applySchema(driver, { modules: ["auth"] });
  const auth = await createAccountingAuth({ driver });
  const clerk = await auth.register("payroll-clerk@example.test", "StrongPass1");
  await auth.assignRole({ companyId: "default", userId: clerk.identity.id, role: "payroll_clerk" });
  await auth.authorize({ id: clerk.identity.id }, "payroll:prepare", { companyId: "default" });
  await assert.rejects(
    () => auth.authorize({ id: clerk.identity.id }, "payroll:approve", { companyId: "default" }),
    (error) => error instanceof AccountingError && error.code === "E_AUTH_DENIED",
  );
  const summary = await auth.getUser(clerk.identity.id);
  assert.ok(summary?.roles.includes("payroll_clerk"));
});

test("Stage 0: module policy reads stored company modules and effective gating", async () => {
  assert.deepEqual(parseCompanyOptionalModules(null), {
    inventory: false,
    payroll: false,
    projects: false,
    selfEmployedTax: false,
    verticals: {},
  });
  assert.deepEqual(parseCompanyOptionalModules('{"inventory":true,"bogus":true}'), {
    inventory: true,
    payroll: false,
    projects: false,
    selfEmployedTax: false,
    verticals: {},
  });
  const effective = resolveEffectiveModules({
    buildFlags: { inventory: true, payroll: true, projects: true },
    companyModules: { inventory: true, payroll: true, projects: true, selfEmployedTax: true },
    installedModules: { subledgers: true },
  });
  assert.deepEqual(effective, {
    inventory: true,
    payroll: true,
    projects: true,
    selfEmployedTax: true,
    verticals: {},
  });
  const noPrereq = resolveEffectiveFromIndex({
    buildFlags: { inventory: true, payroll: true, projects: true },
    companyModules: { inventory: true, payroll: true, projects: true, selfEmployedTax: true },
    installedModules: { subledgers: false },
  });
  assert.deepEqual(noPrereq, {
    inventory: false,
    payroll: false,
    projects: false,
    selfEmployedTax: true,
    verticals: {},
  });
});
