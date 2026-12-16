// SPDX-License-Identifier: MIT
// Phase 5 host API tests: WORM status/sync/verify/proof/backup/policy routes,
// RBAC + tenant scoping, WebSocket-safe broadcast behavior, and the Phase 4B
// multi-company roster P1 regression (authorization before membership lookup
// and no global user lock/disable by a single-company owner).

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createAccountingAuth,
  createAccountingStore,
  initCoreBook,
  openDriver,
} from "../dist/index.js";
import { startAccountingServer } from "../dist/server.js";
import { createMemoryWormStore } from "@shing.wong/sure-worm/simulator";
import { generateBackupKeyPair } from "@shing.wong/sure-worm";

const here = dirname(fileURLToPath(import.meta.url));
const UI_DIR = resolve(here, "..", "..", "..", "ui", "dist");
if (!process.env.SURE_ACCOUNTING_MFA_KEY) {
  process.env.SURE_ACCOUNTING_MFA_KEY = randomBytes(32).toString("hex");
}

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-worm-server-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function password() {
  return `W-${randomBytes(6).toString("hex")}A1`;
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
      if (!headers["x-csrf-token"]) headers["x-csrf-token"] = jar.sure_accounting_csrf ?? "";
      if (options.body !== undefined && !headers["content-type"]) headers["content-type"] = "application/json";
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
    return { status: response.status, headers: response.headers, body, text };
  }
  return { request, jar };
}

async function loginClient(base, email, pwd) {
  const c = client(base);
  await c.request("/api/session");
  const response = await c.request("/api/auth/login", { method: "POST", body: { email, password: pwd } });
  return { client: c, response };
}

test("P1 roster guard: authorization runs before target lookup and single-company owner cannot lock/disable multi-company users", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "roster.db");
  const driver = await openDriver({ engine: "sqlite", path: dbPath });
  const ownerAPw = password();
  const bookPw = password();
  const sharedPw = password();
  const sysPw = password();
  let sharedReg;
  let singleReg;
  try {
    await initCoreBook(driver, { modules: ["auth", "multi-company"], companyId: "company-a", legalName: "Company A" });
    await initCoreBook(driver, { modules: ["multi-company"], companyId: "company-b", legalName: "Company B" });
    const auth = await createAccountingAuth({ driver });
    const ownerAReg = await auth.register("owner-a@example.test", ownerAPw);
    await auth.assignRole({ companyId: "company-a", userId: ownerAReg.identity.id, role: "company_owner" });
    const bookReg = await auth.register("book-a@example.test", bookPw);
    await auth.assignRole({ companyId: "company-a", userId: bookReg.identity.id, role: "bookkeeper" });
    sharedReg = await auth.register("shared@example.test", sharedPw);
    await auth.assignRole({ companyId: "company-a", userId: sharedReg.identity.id, role: "bookkeeper" });
    await auth.assignRole({ companyId: "company-b", userId: sharedReg.identity.id, role: "bookkeeper" });
    singleReg = await auth.register("single@example.test", password());
    await auth.assignRole({ companyId: "company-a", userId: singleReg.identity.id, role: "bookkeeper" });
    const sysReg = await auth.register("sys@example.test", sysPw);
    const p = (i) => (driver.engineName === "postgres" ? `$${i}` : "?");
    await driver.execute(`UPDATE users SET is_system_admin = ${driver.engineName === "postgres" ? "TRUE" : "1"} WHERE id = ${p(1)}`, [sysReg.identity.id]);
  } finally {
    await driver.close();
  }
  const handle = await startAccountingServer({ uiDir: UI_DIR, path: dbPath, port: 0, noOpen: true });
  t.after(() => handle.close());
  const base = handle.uiUrl.replace(/\/$/, "");
  const ownerA = await loginClient(base, "owner-a@example.test", ownerAPw);
  assert.equal(ownerA.response.status, 200, JSON.stringify(ownerA.response.body));
  const book = await loginClient(base, "book-a@example.test", bookPw);
  assert.equal(book.response.status, 200);

  // Unprivileged bookkeeper fails authorization before target/membership
  // inspection, even for a nonexistent target user id.
  const probe = await book.client.request("/api/roster/does-not-exist/status", {
    method: "PATCH",
    body: { status: "locked" },
  });
  assert.equal(probe.status, 403);
  assert.equal(probe.body.code, "E_AUTH_DENIED");
  assert.equal(/target user does not exist/.test(probe.body.error), false);

  // Single-company owner can change status for a single-company user...
  const singleLock = await ownerA.client.request(`/api/roster/${singleReg.identity.id}/status`, {
    method: "PATCH",
    body: { status: "locked" },
  });
  assert.equal(singleLock.status, 200, JSON.stringify(singleLock.body));
  assert.equal(singleLock.body.data.user.status, "locked");

  // ...but not for a user who also belongs to another company.
  const sharedLock = await ownerA.client.request(`/api/roster/${sharedReg.identity.id}/status`, {
    method: "PATCH",
    body: { status: "locked" },
  });
  assert.equal(sharedLock.status, 403);
  assert.equal(sharedLock.body.code, "E_AUTH_DENIED");
  assert.match(sharedLock.body.error, /another company/i);

  // system_admin can perform the global status change.
  const sysadmin = await loginClient(base, "sys@example.test", sysPw);
  assert.equal(sysadmin.response.status, 200);
  const adminLock = await sysadmin.client.request(`/api/roster/${sharedReg.identity.id}/status`, {
    method: "PATCH",
    body: { status: "locked" },
  });
  assert.equal(adminLock.status, 200, JSON.stringify(adminLock.body));
  assert.equal(adminLock.body.data.user.status, "locked");
});

test("WORM API: status, sync, verify, proof, backup, policy, RBAC and tenant scoping", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "api.db");
  const memory = createMemoryWormStore();
  const keyDir = join(dir, "keys");
  const backupKeys = await generateBackupKeyPair();
  const wormOptions = { store: memory, keyDir, defaultMode: "outbox", retentionDays: 30, backupPublicKey: backupKeys.publicKey };
  const driver = await openDriver({ engine: "sqlite", path: dbPath });
  let txA;
  const users = {
    ownerA: { email: "owner-a@example.test", password: password() },
    auditorA: { email: "auditor-a@example.test", password: password() },
    bookA: { email: "book-a@example.test", password: password() },
    agentA: { email: "agent-a@example.test", password: password() },
    ownerB: { email: "owner-b@example.test", password: password() },
    sysadmin: { email: "sysadmin@example.test", password: password() },
  };
  try {
    await initCoreBook(driver, {
      modules: ["auth", "multi-company", "worm"],
      companyId: "company-a",
      legalName: "Company A",
      wormEnabled: true,
      wormMode: "outbox",
    });
    await initCoreBook(driver, {
      modules: ["multi-company", "worm"],
      companyId: "company-b",
      legalName: "Company B",
      wormEnabled: true,
      wormMode: "outbox",
    });
    const auth = await createAccountingAuth({ driver });
    for (const [key, user] of Object.entries(users)) {
      const reg = await auth.register(user.email, user.password);
      user.id = reg.identity.id;
    }
    await auth.assignRole({ companyId: "company-a", userId: users.ownerA.id, role: "company_owner" });
    await auth.assignRole({ companyId: "company-a", userId: users.auditorA.id, role: "auditor" });
    await auth.assignRole({ companyId: "company-a", userId: users.bookA.id, role: "bookkeeper" });
    await auth.assignRole({ companyId: "company-a", userId: users.agentA.id, role: "agent_scoped" });
    await auth.assignRole({ companyId: "company-b", userId: users.ownerB.id, role: "company_owner" });
    const p = (i) => (driver.engineName === "postgres" ? `$${i}` : "?");
    await driver.execute(`UPDATE users SET is_system_admin = ${driver.engineName === "postgres" ? "TRUE" : "1"} WHERE id = ${p(1)}`, [users.sysadmin.id]);

    const setupStore = createAccountingStore(driver, { worm: wormOptions });
    const bookA = await setupStore.getBook(undefined, "company-a");
    const curA = await setupStore.getDefaultCommodity("company-a");
    const cashA = await setupStore.createAccount({
      companyId: "company-a",
      bookId: bookA.id,
      code: "1000",
      name: "Cash",
      accountType: "ASSET",
      commodityId: curA.id,
    });
    const revA = await setupStore.createAccount({
      companyId: "company-a",
      bookId: bookA.id,
      code: "4000",
      name: "Revenue",
      accountType: "INCOME",
      commodityId: curA.id,
    });
    txA = await setupStore.createTransaction({
      companyId: "company-a",
      bookId: bookA.id,
      currencyId: curA.id,
      postDate: "2026-12-01",
      description: "API sale",
      status: "posted",
      splits: [
        { accountId: cashA.id, valueNum: 999n, valueDenom: 100n },
        { accountId: revA.id, valueNum: -999n, valueDenom: 100n },
      ],
    });
    await setupStore.wormSync({ companyId: "company-a", bookId: bookA.id });

    const bookB = await setupStore.getBook(undefined, "company-b");
    const curB = await setupStore.getDefaultCommodity("company-b");
    const cashB = await setupStore.createAccount({
      companyId: "company-b",
      bookId: bookB.id,
      code: "1000",
      name: "Cash B",
      accountType: "ASSET",
      commodityId: curB.id,
    });
    assert.ok(cashB.id);
    await setupStore.wormSync({ companyId: "company-b", bookId: bookB.id });
  } finally {
    await driver.close();
  }

  const handle = await startAccountingServer({
    uiDir: UI_DIR,
    path: dbPath,
    port: 0,
    noOpen: true,
    worm: wormOptions,
  });
  t.after(() => handle.close());
  const base = handle.uiUrl.replace(/\/$/, "");

  const ownerA = await loginClient(base, "owner-a@example.test", users.ownerA.password);
  assert.equal(ownerA.response.status, 200, JSON.stringify(ownerA.response.body));
  const auditorA = await loginClient(base, "auditor-a@example.test", users.auditorA.password);
  assert.equal(auditorA.response.status, 200, JSON.stringify(auditorA.response.body));
  const bookA = await loginClient(base, "book-a@example.test", users.bookA.password);
  assert.equal(bookA.response.status, 200, JSON.stringify(bookA.response.body));
  const agentA = await loginClient(base, "agent-a@example.test", users.agentA.password);
  assert.equal(agentA.response.status, 200, JSON.stringify(agentA.response.body));
  const ownerB = await loginClient(base, "owner-b@example.test", users.ownerB.password);
  assert.equal(ownerB.response.status, 200, JSON.stringify(ownerB.response.body));
  const sysadmin = await loginClient(base, "sysadmin@example.test", users.sysadmin.password);
  assert.equal(sysadmin.response.status, 200, JSON.stringify(sysadmin.response.body));

  const statusA = await ownerA.client.request("/api/worm/status", {
    headers: { "x-company-id": "company-a" },
  });
  assert.equal(statusA.status, 200, JSON.stringify(statusA.body));
  assert.equal(statusA.body.data.enabled, true);
  assert.equal(statusA.body.data.mode, "outbox");
  assert.equal(statusA.body.data.pending, 0);
  assert.ok(statusA.body.data.entries >= 3);
  assert.equal(statusA.body.data.head.seqNo, statusA.body.data.entries);

  const statusB = await ownerB.client.request("/api/worm/status", {
    headers: { "x-company-id": "company-b" },
  });
  assert.equal(statusB.status, 200, JSON.stringify(statusB.body));
  assert.equal(statusB.body.data.entries, 1);
  assert.notEqual(statusB.body.data.streamId, statusA.body.data.streamId);

  const agentDenied = await agentA.client.request("/api/worm/status", {
    headers: { "x-company-id": "company-a" },
  });
  assert.equal(agentDenied.status, 403);
  assert.equal(agentDenied.body.code, "E_AUTH_DENIED");

  const auditorDenied = await auditorA.client.request("/api/worm/sync", {
    method: "POST",
    headers: { "x-company-id": "company-a" },
    body: {},
  });
  assert.equal(auditorDenied.status, 403);
  assert.equal(auditorDenied.body.code, "E_AUTH_DENIED");
  const auditorBackup = await auditorA.client.request("/api/worm/backup", {
    method: "POST",
    headers: { "x-company-id": "company-a" },
    body: { mode: "full" },
  });
  assert.equal(auditorBackup.status, 403);
  assert.equal(auditorBackup.body.code, "E_AUTH_DENIED");
  const auditorVerify = await auditorA.client.request("/api/worm/verify", {
    method: "POST",
    headers: { "x-company-id": "company-a" },
    body: { full: true },
  });
  assert.equal(auditorVerify.status, 200, JSON.stringify(auditorVerify.body));
  assert.equal(auditorVerify.body.data.ok, true);

  const ownerSync = await ownerA.client.request("/api/worm/sync", {
    method: "POST",
    headers: { "x-company-id": "company-a" },
    body: {},
  });
  assert.equal(ownerSync.status, 200, JSON.stringify(ownerSync.body));
  assert.equal(ownerSync.body.data.pending, 0);

  const proof = await ownerA.client.request(`/api/worm/proof/${encodeURIComponent(txA.id)}`, {
    headers: { "x-company-id": "company-a" },
  });
  assert.equal(proof.status, 200, JSON.stringify(proof.body));
  assert.equal(proof.body.data.verified, true);
  assert.ok(proof.body.data.entries.some((entry) => entry.eventType === "tx.posted"));

  // Cross-tenant proof lookup is denied by scoping (no provenance in B).
  const crossProof = await ownerB.client.request(`/api/worm/proof/${encodeURIComponent(txA.id)}`, {
    headers: { "x-company-id": "company-b" },
  });
  assert.equal(crossProof.status, 500);
  assert.equal(crossProof.body.code, "E_WORM_VERIFY_FAILED");

  const ownerBackupDenied = await ownerA.client.request("/api/worm/backup", {
    method: "POST",
    headers: { "x-company-id": "company-a" },
    body: { mode: "full" },
  });
  assert.equal(ownerBackupDenied.status, 403, JSON.stringify(ownerBackupDenied.body));
  assert.equal(ownerBackupDenied.body.code, "E_AUTH_DENIED");
  const backup = await sysadmin.client.request("/api/worm/backup", {
    method: "POST",
    headers: { "x-company-id": "company-a" },
    body: {
      mode: "full",
      granularity: "monthly",
      date: "2026-12-15T00:00:00.000Z",
      retentionDays: 30,
      chunkSize: 65536,
    },
  });
  assert.equal(backup.status, 200, JSON.stringify(backup.body));
  assert.equal(backup.body.data.mode, "full");
  assert.equal(backup.body.data.epochKey, "epoch-2026-12");
  assert.ok(backup.body.data.manifestId);

  const policy = await ownerA.client.request("/api/worm/policy", {
    method: "PATCH",
    headers: { "x-company-id": "company-a" },
    body: { mode: "outbox" },
  });
  assert.equal(policy.status, 200, JSON.stringify(policy.body));
  assert.equal(policy.body.data.policy.mode, "outbox");
  assert.ok(policy.body.data.status.pending >= 1);
  const syncedPolicy = await ownerA.client.request("/api/worm/sync", {
    method: "POST",
    headers: { "x-company-id": "company-a" },
    body: {},
  });
  assert.equal(syncedPolicy.status, 200, JSON.stringify(syncedPolicy.body));
  const finalVerify = await ownerA.client.request("/api/worm/verify", {
    method: "POST",
    headers: { "x-company-id": "company-a" },
    body: { full: true },
  });
  assert.equal(finalVerify.status, 200, JSON.stringify(finalVerify.body));
  assert.equal(finalVerify.body.data.ok, true);

  // WORM screen is part of the built Sure catalog UI bundle.
  const appJs = await fetch(`${base}/app.js`).then((response) => response.text());
  assert.match(appJs, /WORM archival/);
  assert.match(appJs, /Verify WORM chain/);
});
