// SPDX-License-Identifier: MIT
// Phase 5 review remediation tests for HTTP host security/validation:
// cross-tenant backup/restore/policy isolation, disabled HTTP restore gating,
// session/WS invalidation after restore, HTTP input bounds, host-path
// redaction, period authorization order and year-end closingAccountId.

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
import { generateBackupKeyPair } from "@shing.wong/sure-worm";
import { createMemoryWormStore } from "@shing.wong/sure-worm/simulator";

const here = dirname(fileURLToPath(import.meta.url));
const UI_DIR = resolve(here, "..", "..", "..", "ui", "dist");
if (!process.env.SURE_ACCOUNTING_MFA_KEY) {
  process.env.SURE_ACCOUNTING_MFA_KEY = randomBytes(32).toString("hex");
}

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-p5-server-"));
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

async function login(base, email, pwd) {
  const c = client(base);
  await c.request("/api/session");
  const response = await c.request("/api/auth/login", { method: "POST", body: { email, password: pwd } });
  return { client: c, response };
}

test("REV-ACC-5-001/002/006/013/014: cross-tenant WORM policy/backup/restore isolation, gating, validation and redaction", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "server.db");
  const keyDir = join(dir, "keys");
  const memory = createMemoryWormStore();
  const backupKeys = await generateBackupKeyPair();
  const wormOptions = {
    store: memory,
    keyDir,
    defaultMode: "outbox",
    retentionDays: 30,
    backupPublicKey: backupKeys.publicKey,
  };
  const driver = await openDriver({ engine: "sqlite", path: dbPath });
  const users = {
    sysadmin: { email: "sysadmin-p5@example.test", password: password() },
    ownerA: { email: "owner-a-p5@example.test", password: password() },
    ownerB: { email: "owner-b-p5@example.test", password: password() },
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
    for (const user of Object.values(users)) {
      const reg = await auth.register(user.email, user.password);
      user.id = reg.identity.id;
    }
    await auth.assignRole({ companyId: "company-a", userId: users.ownerA.id, role: "company_owner" });
    await auth.assignRole({ companyId: "company-b", userId: users.ownerB.id, role: "company_owner" });
    const p = (i) => (driver.engineName === "postgres" ? `$${i}` : "?");
    await driver.execute(`UPDATE users SET is_system_admin = ${driver.engineName === "postgres" ? "TRUE" : "1"} WHERE id = ${p(1)}`, [users.sysadmin.id]);
    const setupStore = createAccountingStore(driver, { worm: wormOptions });
    const bookA = await setupStore.getBook(undefined, "company-a");
    const curA = await setupStore.getDefaultCommodity("company-a");
    const cashA = await setupStore.createAccount({ companyId: "company-a", bookId: bookA.id, code: "1000", name: "Cash", accountType: "ASSET", commodityId: curA.id });
    const revA = await setupStore.createAccount({ companyId: "company-a", bookId: bookA.id, code: "4000", name: "Revenue", accountType: "INCOME", commodityId: curA.id });
    await setupStore.createTransaction({
      companyId: "company-a",
      bookId: bookA.id,
      currencyId: curA.id,
      postDate: "2026-12-01",
      description: "API sale",
      status: "posted",
      splits: [
        { accountId: cashA.id, valueNum: 100n, valueDenom: 100n },
        { accountId: revA.id, valueNum: -100n, valueDenom: 100n },
      ],
    });
    await setupStore.wormSync({ companyId: "company-a", bookId: bookA.id });
    const bookB = await setupStore.getBook(undefined, "company-b");
    const curB = await setupStore.getDefaultCommodity("company-b");
    await setupStore.createAccount({ companyId: "company-b", bookId: bookB.id, code: "1000", name: "Cash B", accountType: "ASSET", commodityId: curB.id });
    await setupStore.wormSync({ companyId: "company-b", bookId: bookB.id });
  } finally {
    await driver.close();
  }
  const handle = await startAccountingServer({ uiDir: UI_DIR, path: dbPath, port: 0, noOpen: true, worm: wormOptions });
  t.after(() => handle.close());
  const base = handle.uiUrl.replace(/\/$/, "");
  const sysadmin = await login(base, users.sysadmin.email, users.sysadmin.password);
  assert.equal(sysadmin.response.status, 200);
  const ownerA = await login(base, users.ownerA.email, users.ownerA.password);
  assert.equal(ownerA.response.status, 200);
  const ownerB = await login(base, users.ownerB.email, users.ownerB.password);
  assert.equal(ownerB.response.status, 200);

  // Cross-tenant: company owner cannot run global DB backup/restore or change
  // bucket/prefix policy in auth-active multi-company mode.
  for (const request of [
    () => ownerA.client.request("/api/worm/backup", { method: "POST", headers: { "x-company-id": "company-a" }, body: { mode: "full" } }),
    () => ownerA.client.request("/api/worm/restore", { method: "POST", headers: { "x-company-id": "company-a" }, body: { manifestId: "x" } }),
    () => ownerA.client.request("/api/worm/policy", { method: "PATCH", headers: { "x-company-id": "company-a" }, body: { bucket: "other-bucket" } }),
    () => ownerA.client.request("/api/worm/policy", { method: "PATCH", headers: { "x-company-id": "company-a" }, body: { prefix: "tenant-a" } }),
  ]) {
    const response = await request();
    assert.equal(response.status, 403, JSON.stringify(response.body));
    assert.equal(response.body.code, "E_AUTH_DENIED");
  }

  // HTTP input validation bounds.
  const badBackups = [
    { mode: "full", chunkSize: 1 },
    { mode: "full", chunkSize: 64 * 1024 * 1024 + 1 },
    { mode: "full", retentionDays: 1e12 },
    { mode: "full", retentionDays: 0 },
    { mode: "full", retentionDays: "nan" },
    { mode: "full", backupId: "../evil" },
    { mode: "full", backupId: "a/b" },
    { mode: "full", granularity: "yearly" },
    { mode: "full", lockMode: "NONE" },
    { mode: "full", date: "not-a-date" },
    { mode: "weird" },
  ];
  for (const body of badBackups) {
    const response = await sysadmin.client.request("/api/worm/backup", {
      method: "POST",
      headers: { "x-company-id": "company-a" },
      body,
    });
    assert.equal(response.status, 400, JSON.stringify(body) + " -> " + JSON.stringify(response.body));
    assert.equal(response.body.code, "E_CLI_ARGS");
  }
  const badPolicies = [
    { bucket: "Bad_Bucket" },
    { prefix: "../evil" },
    { retentionDays: 0 },
    { retentionDays: 1e12 },
    { lockMode: "NONE" },
    { mode: "weird" },
  ];
  for (const body of badPolicies) {
    const response = await sysadmin.client.request("/api/worm/policy", {
      method: "PATCH",
      headers: { "x-company-id": "company-a" },
      body,
    });
    assert.equal(response.status, 400, JSON.stringify(body) + " -> " + JSON.stringify(response.body));
    assert.equal(response.body.code, "E_CLI_ARGS");
  }

  // HTTP restore is disabled by default even for system_admin; non-admin is
  // denied even when explicitly enabled.
  const backup = await sysadmin.client.request("/api/worm/backup", {
    method: "POST",
    headers: { "x-company-id": "company-a" },
    body: { mode: "full", granularity: "monthly", date: "2026-12-15T00:00:00.000Z", retentionDays: 30, chunkSize: 65536 },
  });
  assert.equal(backup.status, 200, JSON.stringify(backup.body));
  const manifestId = backup.body.data.manifestId;
  const disabledRestore = await sysadmin.client.request("/api/worm/restore", {
    method: "POST",
    headers: { "x-company-id": "company-a" },
    body: { manifestId, secretKey: backupKeys.secretKey },
  });
  assert.equal(disabledRestore.status, 403, JSON.stringify(disabledRestore.body));
  assert.equal(disabledRestore.body.code, "E_AUTH_DENIED");
  process.env.SURE_ACCOUNTING_ALLOW_HTTP_RESTORE = "1";
  t.after(() => delete process.env.SURE_ACCOUNTING_ALLOW_HTTP_RESTORE);
  const ownerRestore = await ownerA.client.request("/api/worm/restore", {
    method: "POST",
    headers: { "x-company-id": "company-a" },
    body: { manifestId, secretKey: backupKeys.secretKey },
  });
  assert.equal(ownerRestore.status, 403, JSON.stringify(ownerRestore.body));
  const missingKey = await sysadmin.client.request("/api/worm/restore", {
    method: "POST",
    headers: { "x-company-id": "company-a" },
    body: { manifestId },
  });
  assert.equal(missingKey.status, 400, JSON.stringify(missingKey.body));
  const restored = await sysadmin.client.request("/api/worm/restore", {
    method: "POST",
    headers: { "x-company-id": "company-a" },
    body: { manifestId, secretKey: backupKeys.secretKey },
  });
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  assert.equal(restored.body.data.restored, true);
  assert.equal(restored.body.data.sessionsInvalidated, true);
  // Every prior session is invalidated after restore.
  const afterRestore = await ownerA.client.request("/api/worm/status", { headers: { "x-company-id": "company-a" } });
  assert.equal(afterRestore.status, 401, JSON.stringify(afterRestore.body));
  // Re-login to test status/path redaction and policy disable gating.
  const ownerA2 = await login(base, users.ownerA.email, users.ownerA.password);
  assert.equal(ownerA2.response.status, 200);
  const status = await ownerA2.client.request("/api/worm/status", { headers: { "x-company-id": "company-a" } });
  assert.equal(status.status, 200, JSON.stringify(status.body));
  assert.equal("keyDir" in status.body.data, false);
  assert.equal(status.text.includes(keyDir), false);
  assert.equal(status.text.includes("/tmp/"), false);
});

test("REV-ACC-5-006/017: period auth order, year-end closingAccountId and policy disable blocked while pending", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "periods.db");
  const memory = createMemoryWormStore();
  const backupKeys = await generateBackupKeyPair();
  const wormOptions = { store: memory, keyDir: join(dir, "keys"), defaultMode: "outbox", retentionDays: 30 };
  const driver = await openDriver({ engine: "sqlite", path: dbPath });
  const users = {
    owner: { email: "owner-p5@example.test", password: password() },
    bookkeeper: { email: "bookkeeper-p5@example.test", password: password() },
  };
  let periodId;
  let closingAccountId;
  try {
    await initCoreBook(driver, {
      modules: ["auth", "multi-company", "worm"],
      companyId: "c1",
      legalName: "Company One",
      wormEnabled: true,
      wormMode: "outbox",
    });
    const auth = await createAccountingAuth({ driver });
    for (const user of Object.values(users)) {
      const reg = await auth.register(user.email, user.password);
      user.id = reg.identity.id;
    }
    await auth.assignRole({ companyId: "c1", userId: users.owner.id, role: "company_owner" });
    await auth.assignRole({ companyId: "c1", userId: users.bookkeeper.id, role: "bookkeeper" });
    const setupStore = createAccountingStore(driver, { worm: wormOptions });
    const book = await setupStore.getBook(undefined, "c1");
    const currency = await setupStore.getDefaultCommodity("c1");
    const mk = (code, name, type) =>
      setupStore.createAccount({ companyId: "c1", bookId: book.id, code, name, accountType: type, commodityId: currency.id });
    const cash = await mk("1000", "Cash", "ASSET");
    const revenue = await mk("4000", "Revenue", "INCOME");
    const retained = await mk("3999", "Custom Closing Equity", "EQUITY");
    closingAccountId = retained.id;
    const period = await setupStore.openPeriod({
      companyId: "c1",
      bookId: book.id,
      name: "2026",
      startDate: "2026-01-01",
      endDate: "2026-12-31",
    });
    periodId = period.id;
    await setupStore.createTransaction({
      companyId: "c1",
      bookId: book.id,
      currencyId: currency.id,
      postDate: "2026-06-01",
      description: "Sale",
      status: "posted",
      splits: [
        { accountId: cash.id, valueNum: 10000n, valueDenom: 100n },
        { accountId: revenue.id, valueNum: -10000n, valueDenom: 100n },
      ],
    });
    await setupStore.wormSync({ companyId: "c1", bookId: book.id });
  } finally {
    await driver.close();
  }
  const handle = await startAccountingServer({ uiDir: UI_DIR, path: dbPath, port: 0, noOpen: true, worm: wormOptions });
  t.after(() => handle.close());
  const base = handle.uiUrl.replace(/\/$/, "");
  const owner = await login(base, users.owner.email, users.owner.password);
  const bookkeeper = await login(base, users.bookkeeper.email, users.bookkeeper.password);
  assert.equal(owner.response.status, 200);
  assert.equal(bookkeeper.response.status, 200);

  // Auth error (403) must precede period lookup (404), closing the oracle.
  for (const suffix of ["close", "year-end-close", "reopen"]) {
    const response = await bookkeeper.client.request(`/api/periods/does-not-exist/${suffix}`, {
      method: "POST",
      headers: { "x-company-id": "c1" },
      body: { status: "hard_closed", name: "2026" },
    });
    assert.equal(response.status, 403, JSON.stringify(response.body));
    assert.equal(response.body.code, "E_AUTH_DENIED");
  }

  // Year-end close forwards body.closingAccountId.
  const yearEnd = await owner.client.request(`/api/periods/${periodId}/year-end-close`, {
    method: "POST",
    headers: { "x-company-id": "c1" },
    body: { closingAccountId },
  });
  assert.equal(yearEnd.status, 200, JSON.stringify(yearEnd.body));
  assert.equal(yearEnd.body.data.period.status, "hard_closed");
  assert.ok(yearEnd.body.data.closingTransaction);
  assert.ok(
    yearEnd.body.data.closingTransaction.splits.some((split) => split.accountId === closingAccountId),
  );

  // Policy disable is blocked while pending WORM entries exist.
  const accountRes = await owner.client.request("/api/accounts", {
    method: "POST",
    headers: { "x-company-id": "c1" },
    body: { code: "2000", name: "Pending Account", accountType: "ASSET", commodityId: (await owner.client.request("/api/session", { headers: { "x-company-id": "c1" } })).body.data.baseCurrencyId },
  });
  assert.equal(accountRes.status, 200, JSON.stringify(accountRes.body));
  // Account creation emitted a pending WORM event in outbox mode.
  const disable = await owner.client.request("/api/worm/policy", {
    method: "PATCH",
    headers: { "x-company-id": "c1" },
    body: { enabled: false },
  });
  assert.equal(disable.status, 409, JSON.stringify(disable.body));
  assert.equal(disable.body.code, "E_WORM_PENDING_BLOCKED");
});
