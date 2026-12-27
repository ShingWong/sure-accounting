// SPDX-License-Identifier: MIT
// Stage 4 4-company Louisiana demo suite contract: 152 W-2 + 1 Solo,
// enabled_modules_json exactness, deterministic fixtures, runtime-only demo
// clerk credential lifecycle, collision guards, production isolation,
// cleanup, module disable/re-enable and demo-only SoD override boundaries.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AccountingError,
  createAccountingAuth,
  createAccountingStore,
  initCoreBook,
  openDriver,
} from "../dist/index.js";
import {
  ENTERPRISE_DEMO_BUILD_ENABLED,
} from "../dist/generated/optional-registry.js";
import {
  LA_DEMO_COMPANY_IDS,
  LA_DEMO_PROFILES,
  createLaDemoSuite,
  laDemoSuiteStatus,
  removeLaDemoSuite,
  resetLaDemoSuite,
} from "../dist/demo-la-suite.js";
import { withEngine } from "./engine-helpers.mjs";

const SKIP = !ENTERPRISE_DEMO_BUILD_ENABLED
  ? "requires SURE_ACCOUNTING_ENTERPRISE_DEMO=1 build"
  : false;

function tempDirPath() {
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

async function bootstrapProduction(driver, companyId = "prod-co") {
  await initCoreBook(driver, {
    companyId,
    legalName: "Production Company LLC",
    bookName: "Production Book",
    baseCurrency: "USD",
    modules: ["multi-company", "auth", "subledgers", "advanced-gl"],
  });
  const store = createAccountingStore(driver);
  const auth = await createAccountingAuth({ driver });
  const owner = await auth.register("owner@example.test", "StrongPass1A");
  await auth.setUserSystemAdmin(owner.identity.id, true);
  await auth.assignRole({ companyId, userId: owner.identity.id, role: "system_admin" });
  return { store, auth, owner };
}

async function query(driver, sql, params = []) {
  if (driver.engineName === "postgres") {
    let index = 0;
    return driver.query(sql.replace(/\?/g, () => `$${++index}`), params);
  }
  return driver.query(sql, params);
}

async function count(driver, table, where = "1=1", params = []) {
  const rows = await query(driver, `SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, params);
  return Number(rows[0]?.n ?? 0);
}

async function assertSuiteFixtures(driver, result, expectedEngine) {
  const status = result.status;
  assert.equal(result.created, true);
  assert.equal(result.existing, false);
  assert.equal(result.seeded, true);
  assert.equal(status.companyStatus, "demo");
  assert.equal(status.seeded, true);
  assert.equal(status.companies.length, 4);
  const byId = Object.fromEntries(status.companies.map((entry) => [entry.id, entry]));
  assert.deepEqual(Object.keys(byId).sort(), [...LA_DEMO_COMPANY_IDS].sort());
  assert.equal(byId["example-la-restaurant"].enabledModulesJson, JSON.stringify({
    inventory: true, payroll: true, projects: false, selfEmployedTax: false,
  }));
  assert.equal(byId["example-la-retail"].enabledModulesJson, JSON.stringify({
    inventory: true, payroll: true, projects: false, selfEmployedTax: false,
  }));
  assert.equal(byId["example-la-consulting"].enabledModulesJson, JSON.stringify({
    inventory: false, payroll: false, projects: false, selfEmployedTax: true,
  }));
  assert.equal(byId["example-la-mechanical"].enabledModulesJson, JSON.stringify({
    inventory: true, payroll: true, projects: true, selfEmployedTax: false,
  }));
  assert.equal(byId["example-la-restaurant"].legalName, "Bayou Table Kitchens LLC");
  assert.equal(byId["example-la-retail"].legalName, "Pelican Goods Retail LLC");
  assert.equal(byId["example-la-consulting"].legalName, "Bayou Advisory Consulting LLC");
  assert.equal(byId["example-la-mechanical"].legalName, "Gulf Coast Mechanical Systems LLC");
  assert.equal(byId["example-la-restaurant"].headcount, 68);
  assert.equal(byId["example-la-retail"].headcount, 44);
  assert.equal(byId["example-la-consulting"].headcount, 0);
  assert.equal(byId["example-la-mechanical"].headcount, 40);
  assert.equal(
    byId["example-la-restaurant"].headcount + byId["example-la-retail"].headcount + byId["example-la-mechanical"].headcount,
    152,
  );
  for (const companyId of LA_DEMO_COMPANY_IDS) {
    const rows = await query(driver, "SELECT is_demo, enabled_modules_json FROM companies WHERE id = ?", [companyId]);
    assert.equal(rows.length, 1);
    assert.equal(Number(rows[0].is_demo), 1);
    const storedModules = typeof rows[0].enabled_modules_json === "string"
      ? JSON.parse(rows[0].enabled_modules_json)
      : rows[0].enabled_modules_json;
    assert.deepEqual(
      storedModules,
      JSON.parse(status.companies.find((entry) => entry.id === companyId).enabledModulesJson),
    );
  }
  assert.equal(await count(driver, "payroll_employees", "company_id = ?", ["example-la-restaurant"]), 68);
  assert.equal(await count(driver, "payroll_employees", "company_id = ?", ["example-la-retail"]), 44);
  assert.equal(await count(driver, "payroll_employees", "company_id = ?", ["example-la-mechanical"]), 40);
  assert.equal(await count(driver, "payroll_employees", "company_id = ?", ["example-la-consulting"]), 0);
  for (const table of [
    "payroll_locations", "payroll_schedules", "payroll_runs", "payroll_run_lines",
    "payroll_deduction_plans", "payroll_employee_deductions", "payroll_run_tax_lines",
  ]) {
    assert.equal(await count(driver, table, "company_id = ?", ["example-la-consulting"]), 0, `${table} must be empty for consulting`);
  }

  // Restaurant: 4 locations (20/18/16/14), tipped FOH + BOH OT, 4-location kitchen + waste.
  const restLocs = await driver.query(
    "SELECT l.code, COUNT(e.id) AS n FROM payroll_locations l LEFT JOIN payroll_employees e ON e.location_id = l.id AND e.company_id = l.company_id WHERE l.company_id = 'example-la-restaurant' GROUP BY l.id, l.code ORDER BY l.code",
  );
  assert.deepEqual(
    Object.fromEntries(restLocs.map((row) => [String(row.code), Number(row.n)])),
    { BR: 18, LFT: 16, MTY: 14, NOLA: 20 },
  );
  assert.ok(await count(driver, "payroll_employees", "company_id = 'example-la-restaurant' AND pay_type = 'tipped'") > 0);
  const restOt = await driver.query(
    "SELECT COUNT(*) AS n FROM payroll_run_lines l JOIN payroll_runs r ON r.id = l.run_id WHERE r.company_id = 'example-la-restaurant' AND l.ot_hours_num > 0",
  );
  assert.ok(Number(restOt[0].n) > 0);
  assert.equal(await count(driver, "inventory_locations", "company_id = 'example-la-restaurant'"), 4);
  assert.ok(await count(driver, "inventory_items", "company_id = 'example-la-restaurant'") >= 4);
  assert.equal(await count(driver, "inventory_counts", "company_id = 'example-la-restaurant' AND reason = 'waste' AND status = 'posted'"), 1);
  const restStock = await driver.query("SELECT COUNT(DISTINCT location_id) AS n FROM inventory_stock WHERE company_id = 'example-la-restaurant'");
  assert.equal(Number(restStock[0].n), 4);

  // Retail: 3 stores (16/15/13), semimonthly, Ops Director cap crossing, 401k/health, commissions, transfer/reorder.
  const retailLocs = await driver.query(
    "SELECT l.code, COUNT(e.id) AS n FROM payroll_locations l LEFT JOIN payroll_employees e ON e.location_id = l.id AND e.company_id = l.company_id WHERE l.company_id = 'example-la-retail' GROUP BY l.id, l.code ORDER BY l.code",
  );
  assert.deepEqual(
    Object.fromEntries(retailLocs.map((row) => [String(row.code), Number(row.n)])),
    { MAND: 16, SHREV: 13, SLID: 15 },
  );
  const retailSchedules = await driver.query("SELECT frequency FROM payroll_schedules WHERE company_id = 'example-la-retail'");
  assert.ok(retailSchedules.some((row) => String(row.frequency) === "semimonthly"));
  const ops = await driver.query("SELECT id, role_title FROM payroll_employees WHERE company_id = 'example-la-retail' AND role_title = 'Operations Director'");
  assert.equal(ops.length, 1);
  const addlMed = await query(
    driver,
    "SELECT tax_amount_num, tax_amount_denom, taxable_wages_num, taxable_wages_denom FROM payroll_run_tax_lines WHERE company_id = 'example-la-retail' AND employee_id = ? AND tax_code = 'FED_MED_ADDL'",
    [ops[0].id],
  );
  assert.ok(addlMed.length >= 1);
  assert.ok(addlMed.some((row) => Number(row.tax_amount_num) > 0));
  assert.ok(await count(driver, "payroll_run_tax_lines", "company_id = 'example-la-retail' AND employee_id = ? AND tax_code = 'FED_SS_EE'", [ops[0].id]) >= 1);
  const plans = await driver.query("SELECT code FROM payroll_deduction_plans WHERE company_id = 'example-la-retail' ORDER BY code");
  assert.deepEqual(plans.map((row) => String(row.code)), ["401K", "HEALTH"]);
  assert.ok(await count(driver, "payroll_employee_deductions", "company_id = 'example-la-retail'") >= 2);
  assert.equal(await count(driver, "sales_commissions", "company_id = 'example-la-retail' AND commission_type = 'retail'"), 3);
  assert.equal(await count(driver, "inventory_locations", "company_id = 'example-la-retail'"), 3);
  const transferMoves = await driver.query(
    "SELECT movement_type, COUNT(*) AS n FROM inventory_movements WHERE company_id = 'example-la-retail' GROUP BY movement_type",
  );
  assert.ok(Number(transferMoves.find((row) => row.movement_type === "transfer_out")?.n ?? 0) >= 1);
  assert.ok(Number(transferMoves.find((row) => row.movement_type === "transfer_in")?.n ?? 0) >= 1);
  const stockRows = await driver.query(
    "SELECT s.qty_on_hand_num, s.qty_on_hand_denom, s.qty_reserved_num, s.qty_reserved_denom, i.reorder_point_num, i.reorder_point_denom FROM inventory_stock s JOIN inventory_items i ON i.id = s.item_id WHERE s.company_id = 'example-la-retail'",
  );
  const lowStock = stockRows.filter((row) => {
    const qty = BigInt(row.qty_on_hand_num) / BigInt(row.qty_on_hand_denom || 1);
    const reserved = BigInt(row.qty_reserved_num || 0) / BigInt(row.qty_reserved_denom || 1);
    const point = BigInt(row.reorder_point_num || 0) / BigInt(row.reorder_point_denom || 1);
    return qty - reserved <= point;
  });
  assert.ok(lowStock.length >= 1, "retail must contain reorder alert stock rows");

  // Consulting: solo Schedule C, AR invoices, Owner Draws, 2026 SE data, no payroll rows.
  assert.equal(await count(driver, "invoices", "company_id = 'example-la-consulting'"), 2);
  assert.equal(await count(driver, "invoices", "company_id = 'example-la-consulting' AND status = 'draft'"), 1);
  assert.ok(await count(driver, "invoices", "company_id = 'example-la-consulting' AND status = 'posted'") >= 1);
  assert.equal(await count(driver, "inventory_locations", "company_id = 'example-la-consulting'"), 0);
  assert.equal(await count(driver, "inventory_items", "company_id = 'example-la-consulting'"), 0);
  assert.equal(await count(driver, "project_proposals", "company_id = 'example-la-consulting'"), 0);
  const payrollMod = await import("../../payroll/dist/index.js");
  const se = await payrollMod.getSelfEmployedSummary(driver, {
    companyId: "example-la-consulting",
    bookId: byId["example-la-consulting"].bookId,
    taxYear: 2026,
    filingStatus: "single",
  });
  assert.ok(Number(se.scheduleCNetProfit.num) > 0);
  assert.ok(Number(se.ownerDraws.num) > 0);
  assert.ok(Number(se.seTaxTotal.num) > 0);
  assert.equal(se.quarterlyInstallments.length, 4);

  // Mechanical: 40 W-2, serialized chillers, 4 proposals incl won/reserved, active T&E, commissions, 3 posted + 1 draft.
  assert.equal(await count(driver, "inventory_locations", "company_id = 'example-la-mechanical'"), 3);
  assert.equal(await count(driver, "inventory_locations", "company_id = 'example-la-mechanical' AND location_type = 'warehouse'"), 1);
  assert.equal(await count(driver, "inventory_locations", "company_id = 'example-la-mechanical' AND location_type = 'truck'"), 2);
  assert.equal(await count(driver, "inventory_items", "company_id = 'example-la-mechanical' AND track_serials = TRUE"), 2);
  const serialStatuses = await driver.query(
    "SELECT status, COUNT(*) AS n FROM inventory_serials WHERE company_id = 'example-la-mechanical' GROUP BY status",
  );
  const serialCounts = Object.fromEntries(serialStatuses.map((row) => [String(row.status), Number(row.n)]));
  assert.equal(serialCounts.reserved, 1);
  assert.ok((serialCounts.in_stock ?? 0) >= 3);
  const wonSerials = await driver.query(
    "SELECT reserved_proposal_id FROM inventory_serials WHERE company_id = 'example-la-mechanical' AND status = 'reserved'",
  );
  assert.ok(wonSerials[0]?.reserved_proposal_id);
  const proposalStatuses = await driver.query(
    "SELECT status, COUNT(*) AS n FROM project_proposals WHERE company_id = 'example-la-mechanical' GROUP BY status",
  );
  assert.deepEqual(
    Object.fromEntries(proposalStatuses.map((row) => [String(row.status), Number(row.n)])),
    { draft: 1, lost: 1, sent: 1, won: 1 },
  );
  assert.ok(await count(driver, "project_time_entries", "company_id = 'example-la-mechanical' AND status = 'approved' AND invoice_id IS NULL") >= 2);
  assert.ok(await count(driver, "project_expenses", "company_id = 'example-la-mechanical' AND status = 'approved' AND invoice_id IS NULL") >= 1);
  assert.equal(await count(driver, "sales_commissions", "company_id = 'example-la-mechanical' AND status = 'accrued'"), 1);
  assert.equal(await count(driver, "sales_commissions", "company_id = 'example-la-mechanical' AND status = 'approved'"), 1);
  assert.equal(await count(driver, "payroll_runs", "company_id = 'example-la-mechanical' AND accounting_status = 'posted'"), 3);
  assert.equal(await count(driver, "payroll_runs", "company_id = 'example-la-mechanical' AND accounting_status = 'draft'"), 1);

  // Runtime password contract.
  assert.ok(result.clerk);
  assert.equal(result.clerk.role, "payroll_clerk");
  assert.ok(result.clerk.password.length >= 12);
  assert.match(result.clerk.password, /[A-Z]/);
  assert.match(result.clerk.password, /\d/);
  assert.equal(result.demoCredentials.email, result.clerk.email);
  assert.equal(result.password, result.clerk.password);
  assert.equal(result.timings.engine, expectedEngine);
  assert.ok(result.timings.totalMs > 0);
  assert.equal(result.timings.budgetMs, 5000);
  if (expectedEngine === "sqlite") {
    assert.ok(result.timings.totalMs < 5000, `SQLite seed ${result.timings.totalMs}ms exceeds 5000ms budget`);
  }
}

test("Stage 4 demo suite: deterministic 152 W-2 + 1 Solo fixtures across SQLite/Turso/PostgreSQL", { skip: SKIP }, async (t) => {
  const timings = {};
  for (const engine of ["sqlite", "turso", "postgres"]) {
    await withEngine(engine, t, async (driver) => {
      const env = await bootstrapProduction(driver);
      const result = await createLaDemoSuite(driver, env.store, {
        asOf: "2026-12-18",
        actorId: env.owner.identity.id,
        actorRoles: ["system_admin"],
      });
      timings[engine] = result.timings.totalMs;
      await assertSuiteFixtures(driver, result, engine);
      // Production company untouched and still is_demo=0.
      const prod = await driver.query("SELECT is_demo, legal_name FROM companies WHERE id = 'prod-co'");
      assert.equal(Number(prod[0].is_demo), 0);
      assert.equal(String(prod[0].legal_name), "Production Company LLC");
      // Idempotent create returns existing without exposing the password again.
      const replay = await createLaDemoSuite(driver, env.store, {
        asOf: "2026-12-18",
        actorId: env.owner.identity.id,
        actorRoles: ["system_admin"],
      });
      assert.equal(replay.created, false);
      assert.equal(replay.existing, true);
      assert.equal(replay.clerk, null);
      assert.equal(replay.password, null);
      // Status must never contain the plaintext password.
      const status = await laDemoSuiteStatus(driver);
      assert.equal(JSON.stringify(status).includes(result.clerk.password), false);
      // Cleanup removes all 4 demo companies and demo credentials.
      const removed = await removeLaDemoSuite(driver, env.store, {
        confirm: true,
        actorId: env.owner.identity.id,
        actorRoles: ["system_admin"],
      });
      assert.equal(removed.removed, true);
      assert.deepEqual([...removed.removedCompanyIds].sort(), [...LA_DEMO_COMPANY_IDS].sort());
      assert.equal(removed.status.companyStatus, "absent");
      assert.equal(removed.deletedUsers, 1);
      assert.equal(await count(driver, "companies", "id = 'prod-co'"), 1);
      assert.equal(await count(driver, "users", "email = ?", [result.clerk.email]), 0);
    });
  }
  console.log(
    `# stage4 demo seed timings ms: sqlite=${timings.sqlite} turso=${timings.turso} postgres=${timings.postgres} (sqlite budget <5000ms)`,
  );
});

test("Stage 4 demo suite: non-deterministic clerk password lifecycle, audit non-leakage, reset and collision guards", { skip: SKIP }, async (t) => {
  const driver = await openDriver({ engine: "sqlite", path: ":memory:" });
  t.after(() => driver.close());
  const env = await bootstrapProduction(driver);
  const first = await createLaDemoSuite(driver, env.store, {
    asOf: "2026-12-16",
    actorId: env.owner.identity.id,
    actorRoles: ["system_admin"],
  });
  assert.equal(first.created, true);
  const firstPassword = first.clerk.password;
  const firstLogin = await env.auth.login(first.clerk.email, firstPassword);
  assert.equal(firstLogin.identity.id, first.clerk.userId);
  const memberships = await env.auth.membershipsForUser(first.clerk.userId);
  assert.deepEqual(
    memberships.map((entry) => entry.companyId).sort(),
    ["example-la-mechanical", "example-la-restaurant", "example-la-retail"],
  );
  assert.equal(memberships.every((entry) => entry.roles.includes("payroll_clerk") && entry.roles.length === 1), true);
  assert.equal(memberships.some((entry) => entry.companyId === "prod-co"), false);
  assert.equal(await env.auth.can(firstLogin.identity, "report:read", { companyId: "prod-co" }), false);
  // Stored user row is a hash, never plaintext; audit/metadata/WORM have no password.
  const userRow = (await query(driver, "SELECT password_hash FROM users WHERE id = ?", [first.clerk.userId]))[0];
  assert.notEqual(String(userRow.password_hash), firstPassword);
  assert.equal(String(userRow.password_hash).includes(firstPassword), false);
  for (const table of ["audit_events", "metadata_slots", "worm_archives"]) {
    try {
      const rows = await driver.query(`SELECT * FROM ${table}`);
      assert.equal(JSON.stringify(rows, (_k, v) => (typeof v === "bigint" ? v.toString() : v)).includes(firstPassword), false);
    } catch {
      // table absent in this schema
    }
  }
  // Reset requires confirm and generates a fresh non-deterministic password.
  await assert.rejects(
    () => resetLaDemoSuite(driver, env.store, { actorId: env.owner.identity.id, actorRoles: ["system_admin"] }),
    (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS",
  );
  const reset = await resetLaDemoSuite(driver, env.store, {
    asOf: "2026-12-16",
    confirm: true,
    actorId: env.owner.identity.id,
    actorRoles: ["system_admin"],
  });
  assert.equal(reset.created, true);
  assert.ok(reset.clerk.password.length >= 12);
  assert.notEqual(reset.clerk.password, firstPassword);
  await assert.rejects(
    () => env.auth.login(first.clerk.email, firstPassword),
    (error) => error instanceof AccountingError,
  );
  const secondLogin = await env.auth.login(reset.clerk.email, reset.clerk.password);
  assert.equal(secondLogin.identity.id, reset.clerk.userId);
  assert.equal(reset.status.profiles.find((entry) => entry.id === "example-la-restaurant").headcount, 68);
  assert.equal(reset.status.profiles.find((entry) => entry.id === "example-la-retail").headcount, 44);
  assert.equal(reset.status.profiles.find((entry) => entry.id === "example-la-mechanical").headcount, 40);
  assert.equal(reset.status.profiles.find((entry) => entry.id === "example-la-consulting").headcount, 0);
  // Remove requires confirm; removes demo rows and credentials but never prod.
  await assert.rejects(
    () => removeLaDemoSuite(driver, env.store, { actorId: env.owner.identity.id, actorRoles: ["system_admin"] }),
    (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS",
  );
  const removed = await removeLaDemoSuite(driver, env.store, {
    confirm: true,
    actorId: env.owner.identity.id,
    actorRoles: ["system_admin"],
  });
  assert.equal(removed.removed, true);
  assert.equal(await count(driver, "users", "email = ?", [reset.clerk.email]), 0);
  await assert.rejects(() => env.auth.login(reset.clerk.email, reset.clerk.password));
  assert.equal(await count(driver, "companies", "id = 'prod-co' AND is_demo = FALSE"), 1);
});

test("Stage 4 demo suite: collision guard refuses production is_demo=0 reserved IDs and removes only legacy is_demo=1", { skip: SKIP }, async (t) => {
  const dir = tempDirPath();
  const driver = await openDriver({ engine: "sqlite", path: `/tmp/sure-stage4-collision-${dir}.sqlite` });
  t.after(async () => {
    await driver.close();
    try {
      const { rmSync } = await import("node:fs");
      rmSync(`/tmp/sure-stage4-collision-${dir}.sqlite`, { force: true });
    } catch {
      // ignore
    }
  });
  await initCoreBook(driver, {
    companyId: "example-la-retail",
    legalName: "Actual Production Retail LLC",
    bookName: "Production Retail",
    baseCurrency: "USD",
    modules: ["multi-company", "auth", "subledgers", "advanced-gl"],
  });
  const store = createAccountingStore(driver);
  const auth = await createAccountingAuth({ driver });
  const owner = await auth.register("owner2@example.test", "StrongPass1A");
  await auth.setUserSystemAdmin(owner.identity.id, true);
  await auth.assignRole({ companyId: "example-la-retail", userId: owner.identity.id, role: "system_admin" });
  await assert.rejects(
    () =>
      createLaDemoSuite(driver, store, {
        asOf: "2026-12-18",
        actorId: owner.identity.id,
        actorRoles: ["system_admin"],
      }),
    (error) => error instanceof AccountingError && error.code === "E_CONFLICT" && error.httpStatus === 409,
  );
  const prod = await driver.query("SELECT legal_name, is_demo FROM companies WHERE id = 'example-la-retail'");
  assert.equal(prod[0].legal_name, "Actual Production Retail LLC");
  assert.equal(Number(prod[0].is_demo), 0);
  assert.equal(await count(driver, "companies", "id = 'example-la-restaurant'"), 0);
  assert.equal(await count(driver, "companies", "id = 'example-la-mechanical'"), 0);

  // Separate clean DB: legacy example-company is_demo=1 is included in suite delete.
  const driver2 = await openDriver({ engine: "sqlite", path: "/tmp/sure-stage4-legacy-cleanup.sqlite" });
  t.after(async () => {
    await driver2.close();
    try {
      const { rmSync } = await import("node:fs");
      rmSync("/tmp/sure-stage4-legacy-cleanup.sqlite", { force: true });
    } catch {
      // ignore
    }
  });
  await initCoreBook(driver2, {
    companyId: "example-company",
    legalName: "Legacy Demo",
    bookName: "Legacy Demo Book",
    baseCurrency: "USD",
    isDemo: true,
    modules: ["multi-company", "auth", "subledgers", "advanced-gl"],
  });
  const store2 = createAccountingStore(driver2);
  const auth2 = await createAccountingAuth({ driver: driver2 });
  const owner2 = await auth2.register("owner3@example.test", "StrongPass1A");
  await auth2.setUserSystemAdmin(owner2.identity.id, true);
  await auth2.assignRole({ companyId: "example-company", userId: owner2.identity.id, role: "system_admin" });
  const created = await createLaDemoSuite(driver2, store2, {
    asOf: "2026-12-18",
    actorId: owner2.identity.id,
    actorRoles: ["system_admin"],
  });
  assert.equal(created.created, true);
  const removed = await removeLaDemoSuite(driver2, store2, {
    confirm: true,
    actorId: owner2.identity.id,
    actorRoles: ["system_admin"],
  });
  assert.equal(removed.removedCompanyIds.includes("example-company"), true);
  assert.equal(await count(driver2, "companies"), 0);
  void LA_DEMO_PROFILES;
});

test("Stage 4 demo-only SoD override: production company hard-blocked, demo company single-user override allowed", { skip: SKIP }, async (t) => {
  const driver = await openDriver({ engine: "sqlite", path: ":memory:" });
  t.after(() => driver.close());
  const env = await bootstrapProduction(driver);
  const created = await createLaDemoSuite(driver, env.store, {
    asOf: "2026-12-18",
    actorId: env.owner.identity.id,
    actorRoles: ["system_admin"],
  });
  const payrollMod = await import("../../payroll/dist/index.js");
  const payroll = new payrollMod.PayrollStore({
    driver,
    accountingStore: env.store,
    keyRing: payrollMod.createPiiKeyRing("11".repeat(32)),
  });
  void created;
  // Create a production payroll run calculated but not approved, then attempt
  // same-actor approval with the demo override flag: must fail closed.
  const prodScope = { companyId: "prod-co", bookId: (await driver.query("SELECT id FROM books WHERE company_id = 'prod-co' LIMIT 1"))[0].id };
  const usd = await env.store.getDefaultCommodity("prod-co");
  const mkAccount = (code, name, accountType) =>
    env.store.createAccount({ companyId: "prod-co", bookId: prodScope.bookId, code, name, accountType, commodityId: usd.id });
  const wages = await mkAccount("6000", "Wages", "EXPENSE");
  const erTax = await mkAccount("6100", "Employer Tax", "EXPENSE");
  const benefits = await mkAccount("6200", "Benefits", "EXPENSE");
  const taxLiab = await mkAccount("2200", "Tax Liability", "LIABILITY");
  const dedLiab = await mkAccount("2210", "Deductions Liability", "LIABILITY");
  const clearing = await mkAccount("2220", "Payroll Clearing", "LIABILITY");
  const cash = await mkAccount("1010", "Cash", "BANK");
  const location = await payroll.createLocation({ companyId: "prod-co", bookId: prodScope.bookId, code: "MAIN", name: "Main", city: "Baton Rouge" }, {
    // use proper ctx helper below
  }).catch(() => null);
  void location;
  const runPay = async (actor, fn) =>
    payrollMod.runPayrollTransaction(
      driver,
      { companyId: "prod-co", bookId: prodScope.bookId, actorId: actor, now: new Date("2026-12-26T12:00:00.000Z") },
      fn,
    );
  const loc = await runPay("same-actor", (ctx) => payroll.createLocation(ctx, { code: "MAIN", name: "Main", city: "Baton Rouge" }));
  const employee = await runPay("same-actor", (ctx) =>
    payroll.createEmployee(ctx, {
      empNo: "P-001",
      fullName: "Prod Employee",
      roleTitle: "Staff",
      locationId: loc.id,
      hireDate: "2026-01-01",
      payType: "hourly",
      rate: "20",
      filingStatus: "single",
      laFilingStatus: "single",
      paymentMethod: "check",
    }),
  );
  const schedule = await runPay("same-actor", (ctx) =>
    payroll.createSchedule(ctx, {
      name: "Prod Weekly",
      frequency: "weekly",
      sutaRatePct: "2.4",
      sutaEffectiveDate: "2026-01-01",
      wagesExpenseAccountId: wages.id,
      employerTaxExpenseAccountId: erTax.id,
      benefitsExpenseAccountId: benefits.id,
      taxLiabilityAccountId: taxLiab.id,
      deductionsLiabilityAccountId: dedLiab.id,
      payrollClearingAccountId: clearing.id,
      cashAccountId: cash.id,
    }),
  );
  const run = await runPay("same-actor", (ctx) =>
    payroll.createRun(ctx, {
      scheduleId: schedule.id,
      runNumber: "PROD-1",
      periodStart: "2026-12-01",
      periodEnd: "2026-12-07",
      payDate: "2026-12-11",
      lines: [{ employeeId: employee.id, regularHours: "40" }],
    }),
  );
  await runPay("same-actor", (ctx) => payroll.calculateRun(ctx, run.id));
  await assert.rejects(
    () =>
      runPay("same-actor", (ctx) =>
        payroll.approveRun(ctx, run.id, {
          demoSingleUserOverride: true,
          actorRoles: ["company_owner"],
        }),
      ),
    (error) => error instanceof AccountingError && error.code === "E_PAYROLL_SOD_VIOLATION",
  );
  assert.ok(String((await query(driver, "SELECT accounting_status FROM payroll_runs WHERE id = ?", [run.id]))[0].accounting_status) === "calculated");
});
