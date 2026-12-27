// SPDX-License-Identifier: MIT
// Stage 4 API/security contract for the 4-company Louisiana demo suite:
// endpoint permissions, demo clerk isolation, cross-company rejection,
// module disable/re-enable, report dispatch, reset/remove cleanup and
// password non-leakage in audit/logs.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openDriver } from "../dist/index.js";
import { startAccountingServer } from "../dist/server.js";
import { ENTERPRISE_DEMO_BUILD_ENABLED } from "../dist/generated/optional-registry.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const UI_DIR = resolve(HERE, "..", "..", "..", "ui", "dist");
const SKIP = !ENTERPRISE_DEMO_BUILD_ENABLED
  ? "requires SURE_ACCOUNTING_ENTERPRISE_DEMO=1 build"
  : false;

function client(base) {
  const jar = {};
  function cookie() {
    return Object.entries(jar).map(([key, value]) => `${key}=${value}`).join("; ");
  }
  async function request(path, options = {}) {
    const method = options.method ?? "GET";
    const headers = { origin: base, ...(options.headers ?? {}) };
    if (Object.keys(jar).length > 0) headers.cookie = cookie();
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
    return { status: response.status, body, headers: response.headers, text };
  }
  async function login(email, password) {
    const boot = await request("/api/session");
    if (boot.body?.data?.csrfToken) jar.sure_accounting_csrf = boot.body.data.csrfToken;
    const res = await request("/api/auth/login", { method: "POST", body: { email, password } });
    if (res.body?.data?.csrfToken) jar.sure_accounting_csrf = res.body.data.csrfToken;
    return res;
  }
  return { request, login };
}

test("Stage 4 enterprise API: permissions, demo clerk isolation, module policy, reports and cleanup", { skip: SKIP }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sure-stage4-api-"));
  const dbPath = join(dir, "ledger.sqlite");
  const previousPiiKey = process.env.SURE_ACCOUNTING_PII_KEY;
  process.env.SURE_ACCOUNTING_PII_KEY = "11".repeat(32);
  delete process.env.SURE_ACCOUNTING_PII_OLD_KEYS;
  t.after(() => {
    if (previousPiiKey === undefined) delete process.env.SURE_ACCOUNTING_PII_KEY;
    else process.env.SURE_ACCOUNTING_PII_KEY = previousPiiKey;
    rmSync(dir, { recursive: true, force: true });
  });
  const logs = [];
  const handle = await startAccountingServer({
    uiDir: UI_DIR,
    path: dbPath,
    port: 0,
    noOpen: true,
    modules: ["multi-company", "auth", "subledgers", "advanced-gl", "ai"],
    log: (message) => logs.push(String(message)),
  });
  t.after(() => handle.close());
  const base = handle.uiUrl.replace(/\/$/, "");

  const owner = client(base);
  await owner.request("/api/session");
  const registerResponse = await owner.request("/api/auth/register", {
    method: "POST",
    body: { email: "owner@example.test", password: "StrongPass1A", displayName: "Owner" },
  });
  assert.equal(registerResponse.status, 200, registerResponse.text);
  // Promote the bootstrap owner to system_admin (same pattern as E2E).
  const driver = await openDriver({ engine: "sqlite", path: dbPath });
  t.after(() => driver.close());
  await driver.execute("UPDATE users SET is_system_admin = 1 WHERE email = ?", ["owner@example.test"]);
  await owner.login("owner@example.test", "StrongPass1A");
  // Create a non-admin company bookkeeper for permission regression coverage.
  const createdUser = await owner.request("/api/roster", {
    method: "POST",
    body: {
      email: "bookkeeper@example.test",
      password: "StrongPass1B",
      displayName: "Bookkeeper",
      role: "bookkeeper",
    },
  });
  assert.equal(createdUser.status, 200, createdUser.text);
  const bookkeeper = client(base);
  assert.equal((await bookkeeper.login("bookkeeper@example.test", "StrongPass1B")).status, 200);

  // Every demo administration endpoint fails closed for a non-admin.
  const deniedStatus = await bookkeeper.request("/api/demo/status");
  assert.equal(deniedStatus.status, 403, deniedStatus.text);
  assert.equal(deniedStatus.body.code, "E_AUTH_DENIED");
  const deniedCreate = await bookkeeper.request("/api/demo/create", { method: "POST", body: {} });
  assert.equal(deniedCreate.status, 403);
  assert.equal(deniedCreate.body.code, "E_AUTH_DENIED");
  const deniedReset = await bookkeeper.request("/api/demo/reset", { method: "POST", body: { confirm: true } });
  assert.equal(deniedReset.status, 403);
  assert.equal(deniedReset.body.code, "E_AUTH_DENIED");
  const deniedDelete = await bookkeeper.request("/api/demo", { method: "DELETE", body: { confirm: true } });
  assert.equal(deniedDelete.status, 403);
  assert.equal(deniedDelete.body.code, "E_AUTH_DENIED");
  const deniedModules = await bookkeeper.request("/api/companies/default/modules", {
    method: "PATCH",
    body: { inventory: true },
  });
  assert.equal(deniedModules.status, 403);
  assert.equal(deniedModules.body.code, "E_AUTH_DENIED");

  // Create the 4-company suite with the one-time payroll_clerk credential.
  const created = await owner.request("/api/demo/create", { method: "POST", body: {} });
  assert.equal(created.status, 200, created.text);
  assert.equal(created.body.data.created, true);
  assert.equal(created.body.data.isDemo, true);
  assert.equal(created.body.data.status.seeded, true);
  assert.equal(created.body.data.status.companies.length, 4);
  const password = created.body.data.clerk.password;
  assert.ok(password.length >= 12);
  assert.equal(created.body.data.password, password);
  const statusAfterCreate = await owner.request("/api/demo/status");
  assert.equal(statusAfterCreate.status, 200);
  assert.equal(statusAfterCreate.body.data.status.seeded, true);
  assert.equal(statusAfterCreate.text.includes(password), false);
  const replay = await owner.request("/api/demo/create", { method: "POST", body: {} });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.data.existing, true);
  assert.equal(replay.body.data.password, null);
  assert.equal(replay.body.data.clerk, null);
  assert.equal(replay.text.includes(password), false);
  // Audit rows contain no plaintext password; server logs do not either.
  const auditCheck = await driver.query("SELECT summary_json FROM audit_events ORDER BY id");
  const auditText = JSON.stringify(auditCheck, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  assert.equal(auditText.includes(password), false);
  assert.equal(logs.join("\n").includes(password), false);

  // Demo payroll_clerk can log in, sees only the 3 payroll demo companies,
  // cannot access production default, and cannot perform admin actions.
  const clerk = client(base);
  const clerkLogin = await clerk.login(created.body.data.clerk.email, password);
  assert.equal(clerkLogin.status, 200, clerkLogin.text);
  const clerkSession = await clerk.request("/api/session");
  assert.equal(clerkSession.status, 200);
  assert.deepEqual(
    clerkSession.body.data.companies.map((company) => company.id).sort(),
    ["example-la-mechanical", "example-la-restaurant", "example-la-retail"],
  );
  assert.equal(clerkSession.body.data.companies.every((company) => company.isDemo === true), true);
  const clerkProd = await clerk.request("/api/session", { headers: { "x-company-id": "default" } });
  assert.equal(clerkProd.status, 200);
  assert.equal(clerkProd.body.data.companies.some((company) => company.id === "default"), false);
  assert.equal(clerkProd.body.data.companies.every((company) => company.isDemo === true), true);
  const clerkProdPayroll = await clerk.request("/api/payroll/employees", {
    headers: { "x-company-id": "default" },
  });
  assert.equal(clerkProdPayroll.status, 404);
  assert.equal(clerkProdPayroll.body.code, "E_COMPANY_NOT_FOUND");
  const clerkPayroll = await clerk.request("/api/payroll/employees", {
    headers: { "x-company-id": "example-la-retail" },
  });
  assert.equal(clerkPayroll.status, 200, clerkPayroll.text);
  assert.equal(clerkPayroll.body.data.employees.length, 44);
  const clerkInventory = await clerk.request("/api/inventory/items", {
    headers: { "x-company-id": "example-la-retail" },
  });
  assert.equal(clerkInventory.status, 403);
  assert.equal(clerkInventory.body.code, "E_AUTH_DENIED");
  const clerkAdmin = await clerk.request("/api/demo/reset", { method: "POST", body: { confirm: true } });
  assert.equal(clerkAdmin.status, 403);
  assert.equal(clerkAdmin.body.code, "E_AUTH_DENIED");

  // Cross-company ID isolation: valid mechanical inventory item rejected in restaurant.
  const mechItems = await owner.request("/api/inventory/items", {
    headers: { "x-company-id": "example-la-mechanical" },
  });
  assert.equal(mechItems.status, 200, mechItems.text);
  assert.ok(mechItems.body.data.items.length >= 3);
  const itemId = mechItems.body.data.items[0].id;
  const foreignItem = await owner.request(`/api/inventory/items/${encodeURIComponent(itemId)}`, {
    headers: { "x-company-id": "example-la-restaurant" },
  });
  assert.equal(foreignItem.status, 404, foreignItem.text);
  assert.ok(["E_INVENTORY_NOT_FOUND", "E_PROJECT_NOT_FOUND"].includes(foreignItem.body.code));
  const mechProposals = await owner.request("/api/projects/proposals", {
    headers: { "x-company-id": "example-la-mechanical" },
  });
  assert.equal(mechProposals.status, 200, mechProposals.text);
  const proposalId = mechProposals.body.data.proposals[0].id;
  const retailProjects = await owner.request("/api/companies/example-la-retail/modules", {
    method: "PATCH",
    body: { projects: true },
  });
  assert.equal(retailProjects.status, 200, retailProjects.text);
  const foreignProposal = await owner.request(`/api/projects/proposals/${encodeURIComponent(proposalId)}`, {
    headers: { "x-company-id": "example-la-retail" },
  });
  assert.equal(foreignProposal.status, 404, foreignProposal.text);
  assert.equal(foreignProposal.body.code, "E_PROJECT_NOT_FOUND");

  // Module disable/re-enable policy: consulting can toggle inventory; mechanical
  // is blocked while active reservations/draft runs exist.
  const consultingEnable = await owner.request("/api/companies/example-la-consulting/modules", {
    method: "PATCH",
    body: { inventory: true },
  });
  assert.equal(consultingEnable.status, 200, consultingEnable.text);
  assert.equal(consultingEnable.body.data.companyModules.inventory, true);
  assert.equal(consultingEnable.body.data.stored.inventory, true);
  const consultingDisable = await owner.request("/api/companies/example-la-consulting/modules", {
    method: "PATCH",
    body: { inventory: false },
  });
  assert.equal(consultingDisable.status, 200, consultingDisable.text);
  assert.equal(consultingDisable.body.data.companyModules.inventory, false);
  const consultingReenable = await owner.request("/api/companies/example-la-consulting/modules", {
    method: "PATCH",
    body: { inventory: true },
  });
  assert.equal(consultingReenable.status, 200, consultingReenable.text);
  assert.equal(consultingReenable.body.data.companyModules.inventory, true);
  const mechInventoryDisable = await owner.request("/api/companies/example-la-mechanical/modules", {
    method: "PATCH",
    body: { inventory: false },
  });
  assert.equal(mechInventoryDisable.status, 409, mechInventoryDisable.text);
  assert.equal(mechInventoryDisable.body.code, "E_MODULE_DEPENDENCY_BLOCKED");
  const mechPayrollDisable = await owner.request("/api/companies/example-la-mechanical/modules", {
    method: "PATCH",
    body: { payroll: false },
  });
  assert.equal(mechPayrollDisable.status, 409, mechPayrollDisable.text);
  assert.equal(mechPayrollDisable.body.code, "E_MODULE_DEPENDENCY_BLOCKED");

  // Report and entity document dispatch across all optional modules.
  const reports = [
    ["example-la-restaurant", "/api/reports/inventory-valuation?format=json", "inventory-valuation"],
    ["example-la-retail", "/api/reports/inventory-reorder?format=csv", "inventory-reorder"],
    ["example-la-mechanical", "/api/reports/inventory-serials?format=json", "inventory-serials"],
    ["example-la-mechanical", "/api/reports/project-profitability?format=json", "project-profitability"],
    ["example-la-mechanical", "/api/reports/commission-statement?format=csv", "commission-statement"],
    ["example-la-restaurant", "/api/reports/payroll-tax-summary?format=html", "payroll-tax-summary"],
    ["example-la-consulting", "/api/reports/self-employed-tax?format=json", "self-employed-tax"],
  ];
  for (const [companyId, url, type] of reports) {
    const res = await owner.request(url, { headers: { "x-company-id": companyId } });
    assert.equal(res.status, 200, `${type}: ${res.text.slice(0, 300)}`);
    if (url.endsWith("format=csv")) {
      assert.match(res.headers.get("content-type") ?? "", /text\/csv/);
    } else if (url.endsWith("format=html")) {
      assert.match(res.headers.get("content-type") ?? "", /text\/html/);
      assert.match(res.headers.get("content-security-policy") ?? "", /default-src 'none'/);
    }
  }
  const quoteDoc = await owner.request(
    `/api/projects/proposals/${encodeURIComponent(proposalId)}/document?format=html`,
    { headers: { "x-company-id": "example-la-mechanical" } },
  );
  assert.equal(quoteDoc.status, 200, quoteDoc.text);
  assert.match(quoteDoc.text, /Authorized signature/);
  const mechRuns = await owner.request("/api/payroll/runs", {
    headers: { "x-company-id": "example-la-mechanical" },
  });
  assert.equal(mechRuns.status, 200, mechRuns.text);
  const postedRun = mechRuns.body.data.runs.find((run) => run.accountingStatus === "posted");
  assert.ok(postedRun);
  const registerRes = await owner.request(`/api/payroll/runs/${encodeURIComponent(postedRun.id)}/register?format=html`, {
    headers: { "x-company-id": "example-la-mechanical" },
  });
  assert.equal(registerRes.status, 200, registerRes.text);
  assert.match(registerRes.headers.get("content-type") ?? "", /text\/html/);
  const lineEmployeeId = postedRun.lines?.[0]?.employeeId;
  assert.ok(lineEmployeeId);
  const stub = await owner.request(
    `/api/payroll/runs/${encodeURIComponent(postedRun.id)}/stubs/${encodeURIComponent(lineEmployeeId)}?format=html`,
    { headers: { "x-company-id": "example-la-mechanical" } },
  );
  assert.equal(stub.status, 200, stub.text);
  assert.match(stub.headers.get("content-security-policy") ?? "", /default-src 'none'/);
  const nacha = await owner.request(`/api/payroll/runs/${encodeURIComponent(postedRun.id)}/nacha`, {
    headers: { "x-company-id": "example-la-mechanical" },
  });
  assert.equal(nacha.status, 200, nacha.text);
  assert.match(nacha.headers.get("cache-control") ?? "", /no-store/);
  assert.equal(nacha.text.split("\n").length >= 5, true);

  // Reset requires confirm, rotates the demo clerk password once and cleans old sessions/credentials.
  const noConfirm = await owner.request("/api/demo/reset", { method: "POST", body: {} });
  assert.equal(noConfirm.status, 400);
  assert.equal(noConfirm.body.code, "E_CLI_ARGS");
  const reset = await owner.request("/api/demo/reset", { method: "POST", body: { confirm: true } });
  assert.equal(reset.status, 200, reset.text);
  const newPassword = reset.body.data.clerk.password;
  assert.ok(newPassword.length >= 12);
  assert.notEqual(newPassword, password);
  const oldLogin = await client(base).login(created.body.data.clerk.email, password);
  assert.equal(oldLogin.status, 401);
  const newClerk = client(base);
  assert.equal((await newClerk.login(reset.body.data.clerk.email, newPassword)).status, 200);
  const resetAudit = await driver.query("SELECT summary_json FROM audit_events ORDER BY id");
  const resetAuditText = JSON.stringify(resetAudit, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  assert.equal(resetAuditText.includes(newPassword), false);

  // Delete requires confirm and removes all 4 demo companies + credentials, never production.
  const deleteNoConfirm = await owner.request("/api/demo", { method: "DELETE", body: {} });
  assert.equal(deleteNoConfirm.status, 400);
  const removed = await owner.request("/api/demo", { method: "DELETE", body: { confirm: true } });
  assert.equal(removed.status, 200, removed.text);
  assert.equal(removed.body.data.removed, true);
  assert.equal(removed.body.data.removedCompanyIds.length, 4);
  assert.equal(removed.body.data.skippedProductionIds.includes("default"), false);
  const afterRemove = await owner.request("/api/session");
  assert.equal(afterRemove.body.data.companies.some((company) => company.isDemo), false);
  assert.equal(afterRemove.body.data.companies.some((company) => company.id === "default"), true);
  const deletedLogin = await client(base).login(reset.body.data.clerk.email, newPassword);
  assert.equal(deletedLogin.status, 401);

  // Collision guard via API: a production company with a reserved demo ID blocks create.
  const prodRetail = await owner.request("/api/companies", {
    method: "POST",
    body: { id: "example-la-retail", slug: "example-la-retail", legalName: "Real Retail Co" },
  });
  assert.equal(prodRetail.status, 200, prodRetail.text);
  const collision = await owner.request("/api/demo/create", { method: "POST", body: {} });
  assert.equal(collision.status, 409, collision.text);
  assert.equal(collision.body.code, "E_CONFLICT");
  const deleteWithProd = await owner.request("/api/demo", { method: "DELETE", body: { confirm: true } });
  assert.equal(deleteWithProd.status, 200, deleteWithProd.text);
  assert.deepEqual(deleteWithProd.body.data.removedCompanyIds, []);
  assert.equal(deleteWithProd.body.data.skippedProductionIds.includes("example-la-retail"), true);
  const stillProd = await owner.request("/api/companies");
  assert.equal(stillProd.body.data.companies.some((company) => company.id === "example-la-retail"), true);
});
