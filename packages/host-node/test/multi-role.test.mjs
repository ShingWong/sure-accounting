// SPDX-License-Identifier: MIT
// Multi-role company memberships: create/update with roles[], per-role rows,
// system_admin global flag sync, legacy role compatibility and schema upgrade.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  applySchema,
  createAccountingAuth,
  initCoreBook,
  openDriver,
} from "../dist/index.js";
import { startAccountingServer } from "../dist/server.js";

const here = dirname(fileURLToPath(import.meta.url));
const UI_DIR = resolve(here, "..", "..", "..", "ui", "dist");
if (!process.env.SURE_ACCOUNTING_MFA_KEY) {
  process.env.SURE_ACCOUNTING_MFA_KEY = randomBytes(32).toString("hex");
}

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-roles-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function password() {
  return `T-${randomBytes(6).toString("hex")}A1`;
}

function client(base) {
  const jar = {};
  function cookie() {
    return Object.entries(jar).map(([key, value]) => `${key}=${value}`).join("; ");
  }
  function saveCookies(response) {
    const raw =
      typeof response.headers.getSetCookie === "function"
        ? response.headers.getSetCookie()
        : response.headers.get("set-cookie")
          ? [response.headers.get("set-cookie")]
          : [];
    for (const line of raw) {
      const [pair] = line.split(";");
      const at = pair.indexOf("=");
      if (at > 0) jar[pair.slice(0, at)] = pair.slice(at + 1);
    }
  }
  async function request(path, options = {}) {
    const method = options.method ?? "GET";
    const headers = { origin: base, ...(options.headers ?? {}) };
    if (Object.keys(jar).length > 0) headers.cookie = cookie();
    if (method !== "GET") {
      if (options.csrf !== false && !headers["x-csrf-token"]) {
        headers["x-csrf-token"] = jar.sure_accounting_csrf ?? "";
      }
      if (options.body !== undefined && !headers["content-type"]) {
        headers["content-type"] = "application/json";
      }
    }
    const response = await fetch(base + path, {
      method,
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
    saveCookies(response);
    const text = await response.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: response.status, body };
  }
  return { request, jar };
}

async function loginClient(base, email, pwd) {
  const c = client(base);
  await c.request("/api/session");
  const response = await c.request("/api/auth/login", {
    method: "POST",
    body: { email, password: pwd },
  });
  return { client: c, response };
}

test("roster roles API supports multiple roles and system_admin creation", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "roles.db");
  const adminEmail = "roles-admin@example.test";
  const adminPassword = password();

  const driver = await openDriver({ engine: "sqlite", path: dbPath });
  await initCoreBook(driver, {
    modules: ["auth", "multi-company"],
    companyId: "default",
    legalName: "Roles Co",
    now: () => new Date("2026-01-01T00:00:00.000Z"),
  });
  await initCoreBook(driver, {
    modules: ["multi-company"],
    companyId: "company-b",
    legalName: "Company B",
    now: () => new Date("2026-02-01T00:00:00.000Z"),
  });
  const auth = await createAccountingAuth({ driver });
  const reg = await auth.register(adminEmail, adminPassword);
  await auth.assignRole({ companyId: "default", userId: reg.identity.id, role: "company_owner" });
  await auth.setUserSystemAdmin(reg.identity.id, true);
  await driver.close();

  const handle = await startAccountingServer({ uiDir: UI_DIR, path: dbPath, port: 0, noOpen: true });
  t.after(() => handle.close());
  const base = handle.uiUrl.replace(/\/$/, "");
  const admin = await loginClient(base, adminEmail, adminPassword);
  assert.equal(admin.response.status, 200, JSON.stringify(admin.response.body));
  const homeCompanyId = admin.response.body.data.activeCompanyId;
  assert.ok(homeCompanyId);

  const email = "multi-role@example.test";
  const pwd = password();
  const created = await admin.client.request("/api/roster", {
    method: "POST",
    body: {
      email,
      password: pwd,
      displayName: "Multi Role",
      roles: ["bookkeeper", "controller"],
    },
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const userId = created.body.data.user.id;
  assert.deepEqual(created.body.data.user.roles, ["bookkeeper", "controller"]);
  assert.equal(created.body.data.user.isSystemAdmin, false);

  const roster = await admin.client.request("/api/roster");
  assert.equal(roster.status, 200);
  const rosterUser = roster.body.data.users.find((entry) => entry.email === email);
  assert.deepEqual(rosterUser.roles, ["bookkeeper", "controller"]);
  assert.equal(
    roster.body.data.users.filter((entry) => entry.email === email).length,
    1,
    "multi-role user must not be duplicated in the roster",
  );

  const member = await loginClient(base, email, pwd);
  assert.equal(member.response.status, 200, JSON.stringify(member.response.body));
  const memberHome = member.response.body.data.companies.find((entry) => entry.id === homeCompanyId);
  assert.ok(memberHome);
  assert.deepEqual(memberHome.roles, ["bookkeeper", "controller"]);

  const updated = await admin.client.request(`/api/roster/${userId}/role`, {
    method: "PATCH",
    body: { roles: ["auditor", "company_owner"] },
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  assert.deepEqual(updated.body.data.user.roles, ["auditor", "company_owner"]);
  assert.equal(updated.body.data.user.isSystemAdmin, false);

  const promote = await admin.client.request(`/api/roster/${userId}/role`, {
    method: "PATCH",
    body: { roles: ["bookkeeper", "system_admin"] },
  });
  assert.equal(promote.status, 200, JSON.stringify(promote.body));
  assert.deepEqual(promote.body.data.user.roles, ["bookkeeper", "system_admin"]);
  assert.equal(promote.body.data.user.isSystemAdmin, true);

  const promoted = await loginClient(base, email, pwd);
  assert.equal(promoted.response.status, 200);
  const promotedCompanies = promoted.response.body.data.companies;
  assert.ok(promotedCompanies.some((entry) => entry.id === homeCompanyId && entry.roles.includes("system_admin")));
  assert.ok(promotedCompanies.length >= 2);
  assert.ok(promotedCompanies.some((entry) => entry.id !== homeCompanyId && entry.roles.includes("system_admin")));

  const legacy = await admin.client.request(`/api/roster/${userId}/role`, {
    method: "PATCH",
    body: { role: "auditor" },
  });
  assert.equal(legacy.status, 200, JSON.stringify(legacy.body));
  assert.deepEqual(legacy.body.data.user.roles, ["auditor"]);
  assert.equal(legacy.body.data.user.isSystemAdmin, false);

  const empty = await admin.client.request(`/api/roster/${userId}/role`, {
    method: "PATCH",
    body: { roles: [] },
  });
  assert.equal(empty.status, 400);
  assert.equal(empty.body.code, "E_CLI_ARGS");

  const unknown = await admin.client.request(`/api/roster/${userId}/role`, {
    method: "PATCH",
    body: { roles: ["auditor", "bogus"] },
  });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.body.code, "E_CLI_ARGS");

  const directAdminEmail = "direct-sysadmin@example.test";
  const directAdminPwd = password();
  const directAdmin = await admin.client.request("/api/roster", {
    method: "POST",
    body: { email: directAdminEmail, password: directAdminPwd, role: "system_admin" },
  });
  assert.equal(directAdmin.status, 200, JSON.stringify(directAdmin.body));
  assert.equal(directAdmin.body.data.user.isSystemAdmin, true);
  assert.deepEqual(directAdmin.body.data.user.roles, ["system_admin"]);
});

test("schema upgrade drops one-role unique index so multiple roles can coexist", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "legacy-roles.db");
  const driver = await openDriver({ engine: "sqlite", path: dbPath });
  t.after(() => driver.close().catch(() => undefined));
  await driver.execute(
    `CREATE TABLE "company_memberships" (` +
      `"id" TEXT NOT NULL, "company_id" TEXT NOT NULL, "user_id" TEXT NOT NULL, ` +
      `"role" TEXT NOT NULL, "policy_json" TEXT, "version" INTEGER NOT NULL DEFAULT 1, ` +
      `"created_at" TEXT NOT NULL, PRIMARY KEY ("id"), ` +
      `CHECK ("role" IN ('system_admin','company_owner','controller','bookkeeper','ap_ar_clerk','auditor','agent_scoped'))` +
    `)`,
  );
  await driver.execute(
    `CREATE UNIQUE INDEX "company_memberships_company_id_user_id_uniq" ON "company_memberships" ("company_id", "user_id")`,
  );
  await applySchema(driver, { modules: ["auth"] });
  const indexes = await driver.query(
    `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'company_memberships' ORDER BY name`,
  );
  const names = indexes.map((row) => String(row.name));
  assert.equal(names.includes("company_memberships_company_id_user_id_uniq"), false);
  assert.ok(names.includes("company_memberships_company_id_user_id_role_uniq"));

  const auth = await createAccountingAuth({ driver });
  const user = await auth.createUser("legacy-role@example.test", password());
  const result = await auth.setRoles({
    companyId: "default",
    userId: user.id,
    roles: ["bookkeeper", "auditor"],
  });
  assert.deepEqual(result.roles, ["bookkeeper", "auditor"]);
  const memberships = await auth.membershipsForUser(user.id);
  assert.deepEqual(memberships, [{ companyId: "default", roles: ["auditor", "bookkeeper"] }]);
});
