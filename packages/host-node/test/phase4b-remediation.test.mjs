// SPDX-License-Identifier: MIT
// Phase 4B review remediation regressions (REV-ACC-4B-001..025) covering
// server auth/MFA/RBAC tenancy, DNS-rebinding/trust-proxy, bootstrap races,
// WebSocket lifecycle, locks scoping, GnuCash import authorization, DB parity
// and hardening behavior.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import {
  AccountingError,
  AccountingStore,
  createAccountingAuth,
  initCoreBook,
  openDriver,
} from "../dist/index.js";
import { startAccountingServer } from "../dist/server.js";
import { exportGnuCashFile } from "../dist/gnucash/index.js";
import { generateTotp } from "@shing.wong/sure-state";
import { ENGINES, withEngine } from "./engine-helpers.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const UI_DIR = resolve(here, "..", "..", "..", "ui", "dist");
if (!process.env.SURE_ACCOUNTING_MFA_KEY) {
  process.env.SURE_ACCOUNTING_MFA_KEY = randomBytes(32).toString("hex");
}

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-p4b-"));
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
      if (options.csrf !== false && !headers["x-csrf-token"]) headers["x-csrf-token"] = jar.sure_accounting_csrf ?? "";
      if (options.body !== undefined && !headers["content-type"]) headers["content-type"] = "application/json";
    }
    const response = await fetch(base + path, {
      method,
      headers,
      ...(options.rawBody !== undefined
        ? { body: options.rawBody }
        : options.body !== undefined
          ? { body: JSON.stringify(options.body) }
          : {}),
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

async function setupTwoCompanies(dbPath) {
  const driver = await openDriver({ engine: "sqlite", path: dbPath });
  await initCoreBook(driver, {
    modules: ["auth", "multi-company"],
    companyId: "company-a",
    legalName: "Company A",
  });
  await initCoreBook(driver, {
    modules: ["multi-company"],
    companyId: "company-b",
    legalName: "Company B",
  });
  const auth = await createAccountingAuth({ driver });
  const ownerAPw = password();
  const ownerBPw = password();
  const bookPw = password();
  const sysPw = password();
  const ownerAReg = await auth.register("owner-a@example.test", ownerAPw);
  const ownerBReg = await auth.register("owner-b@example.test", ownerBPw);
  const bookReg = await auth.register("book-a@example.test", bookPw);
  const sysReg = await auth.register("sysadmin@example.test", sysPw);
  await auth.assignRole({ companyId: "company-a", userId: ownerAReg.identity.id, role: "company_owner" });
  await auth.assignRole({ companyId: "company-b", userId: ownerBReg.identity.id, role: "company_owner" });
  await auth.assignRole({ companyId: "company-a", userId: bookReg.identity.id, role: "bookkeeper" });
  const p = (i) => (driver.engineName === "postgres" ? `$${i}` : "?");
  await driver.execute(`UPDATE users SET is_system_admin = ${driver.engineName === "postgres" ? "TRUE" : "1"} WHERE id = ${p(1)}`, [sysReg.identity.id]);
  await driver.close();
  return {
    ownerA: { email: "owner-a@example.test", password: ownerAPw, id: ownerAReg.identity.id },
    ownerB: { email: "owner-b@example.test", password: ownerBPw, id: ownerBReg.identity.id },
    book: { email: "book-a@example.test", password: bookPw, id: bookReg.identity.id },
    sysadmin: { email: "sysadmin@example.test", password: sysPw, id: sysReg.identity.id },
  };
}

async function loginClient(base, email, pwd) {
  const c = client(base);
  await c.request("/api/session");
  const response = await c.request("/api/auth/login", { method: "POST", body: { email, password: pwd } });
  return { client: c, response };
}

test("REV-ACC-4B-001/002: roster role grants are company-scoped and system_admin is protected", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "roster.db");
  const users = await setupTwoCompanies(dbPath);
  const handle = await startAccountingServer({ uiDir: UI_DIR, path: dbPath, port: 0, noOpen: true });
  t.after(() => handle.close());
  const base = handle.uiUrl.replace(/\/$/, "");
  const ownerA = await loginClient(base, users.ownerA.email, users.ownerA.password);
  assert.equal(ownerA.response.status, 200, JSON.stringify(ownerA.response.body));

  // Listing is scoped to company-a (no company-b owner/system admin leak).
  const roster = await ownerA.client.request("/api/roster");
  assert.equal(roster.status, 200);
  const listedEmails = roster.body.data.users.map((entry) => entry.email).sort();
  assert.deepEqual(listedEmails, ["book-a@example.test", "owner-a@example.test"]);
  assert.equal(roster.body.data.users.some((entry) => entry.email === users.ownerB.email), false);
  const listedBook = roster.body.data.users.find((entry) => entry.email === users.book.email);
  assert.equal(listedBook.roles.includes("system_admin"), false);

  // Company owner cannot grant system_admin or act in company-b.
  const escalate = await ownerA.client.request("/api/roster", {
    method: "POST",
    body: { email: "new-owner@example.test", password: password(), role: "system_admin" },
  });
  assert.equal(escalate.status, 403);
  assert.equal(escalate.body.code, "E_AUTH_DENIED");
  const crossCreate = await ownerA.client.request("/api/roster", {
    method: "POST",
    body: { email: "cross@example.test", password: password(), role: "bookkeeper", companyId: "company-b" },
  });
  assert.equal(crossCreate.status, 403);
  assert.equal(crossCreate.body.code, "E_AUTH_DENIED");
  const crossRole = await ownerA.client.request(`/api/roster/${users.ownerB.id}/role`, {
    method: "PATCH",
    body: { role: "company_owner", companyId: "company-b" },
  });
  assert.equal(crossRole.status, 403);
  assert.equal(crossRole.body.code, "E_AUTH_DENIED");
  const grantSystemAdmin = await ownerA.client.request(`/api/roster/${users.book.id}/role`, {
    method: "PATCH",
    body: { role: "system_admin" },
  });
  assert.equal(grantSystemAdmin.status, 403);
  assert.equal(grantSystemAdmin.body.code, "E_AUTH_DENIED");
  const modifySystemAdmin = await ownerA.client.request(`/api/roster/${users.sysadmin.id}/status`, {
    method: "PATCH",
    body: { status: "locked" },
  });
  assert.equal(modifySystemAdmin.status, 403);
  assert.equal(modifySystemAdmin.body.code, "E_AUTH_DENIED");
  const lockForeign = await ownerA.client.request(`/api/roster/${users.ownerB.id}/status`, {
    method: "PATCH",
    body: { status: "locked" },
  });
  assert.equal(lockForeign.status, 403);
  assert.equal(lockForeign.body.code, "E_AUTH_DENIED");

  // system_admin can see the global roster and grant system_admin.
  const sysadmin = await loginClient(base, users.sysadmin.email, users.sysadmin.password);
  const globalRoster = await sysadmin.client.request("/api/roster");
  assert.equal(globalRoster.status, 200);
  assert.ok(globalRoster.body.data.users.some((entry) => entry.email === users.ownerB.email));
  const grantByAdmin = await sysadmin.client.request(`/api/roster/${users.book.id}/role`, {
    method: "PATCH",
    body: { role: "system_admin" },
  });
  assert.equal(grantByAdmin.status, 200, JSON.stringify(grantByAdmin.body));
});

test("REV-ACC-4B-003/004: session revocation, TOTP encryption, fail-closed key and rotation", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "auth.db");
  const driver = await openDriver({ engine: "sqlite", path: dbPath });
  t.after(() => driver.close().catch(() => undefined));
  await initCoreBook(driver, { modules: ["auth", "multi-company"], companyId: "company-a" });
  const auth = await createAccountingAuth({ driver });
  const pwd = password();
  const reg = await auth.register("lockme@example.test", pwd);
  await auth.assignRole({ companyId: "company-a", userId: reg.identity.id, role: "bookkeeper" });
  const first = await auth.login("lockme@example.test", pwd);
  const second = await auth.login("lockme@example.test", pwd);
  assert.equal(reg.identity.roles.includes("system_admin"), false);
  assert.equal(first.identity.roles.includes("system_admin"), false);

  await auth.setUserStatus(reg.identity.id, "locked");
  assert.equal(await auth.getSession(first.token), null);
  assert.equal(await auth.getSession(second.token), null);
  await assert.rejects(
    () => auth.login("lockme@example.test", pwd),
    (error) => error instanceof AccountingError && error.code === "E_AUTH_UNAUTHENTICATED",
  );
  await auth.setUserStatus(reg.identity.id, "active");

  // system_admin is never cached in the session roles and demotion is live.
  await driver.execute(`UPDATE users SET is_system_admin = ${driver.engineName === "postgres" ? "TRUE" : "1"} WHERE id = ?`, [reg.identity.id]);
  const adminLogin = await auth.login("lockme@example.test", pwd);
  assert.equal(adminLogin.identity.roles.includes("system_admin"), false);
  const adminSession = await auth.getSession(adminLogin.token);
  assert.equal(adminSession.identity.roles.includes("system_admin"), false);
  await auth.authorize(adminSession.identity, "user:manage", { companyId: "company-a" });
  await driver.execute(`UPDATE users SET is_system_admin = ${driver.engineName === "postgres" ? "FALSE" : "0"} WHERE id = ?`, [reg.identity.id]);
  await auth.assignRole({ companyId: "company-a", userId: reg.identity.id, role: "auditor" });
  await assert.rejects(
    () => auth.authorize(adminSession.identity, "user:manage", { companyId: "company-a" }),
    (error) => error instanceof AccountingError && error.code === "E_AUTH_DENIED",
  );

  // MFA encryption at rest (AES-256-GCM, v1 envelope, no plaintext secret).
  await auth.assignRole({ companyId: "company-a", userId: reg.identity.id, role: "company_owner" });
  const enrollToken = (await auth.login("lockme@example.test", pwd)).token;
  const siblingToken = (await auth.login("lockme@example.test", pwd)).token;
  const enrollment = await auth.enrollMfa(enrollToken);
  const rows = await driver.query("SELECT totp_secret_encrypted FROM user_mfa WHERE user_id = ?", [reg.identity.id]);
  const stored = String(rows[0].totp_secret_encrypted);
  assert.match(stored, /^v1:[^:]+:[^:]+:[^:]+$/);
  assert.equal(stored.includes(enrollment.secret), false);
  assert.equal(stored.includes(JSON.stringify(enrollment.secret).slice(1, 10)), false);

  // confirmMfa revokes sibling sessions.
  const now = Date.now();
  const code = generateTotp(enrollment.secret, { time: now });
  await auth.confirmMfa(enrollToken, code);
  assert.equal(await auth.getSession(siblingToken), null);
  assert.ok(await auth.getSession(enrollToken));

  // Legacy plaintext rows are rejected fail-closed.
  await driver.execute("UPDATE user_mfa SET totp_secret_encrypted = ? WHERE user_id = ?", [
    JSON.stringify({ secret: enrollment.secret, lastCounter: 0 }),
    reg.identity.id,
  ]);
  await assert.rejects(
    () =>
      auth.login("lockme@example.test", pwd, {
        code: generateTotp(enrollment.secret, { time: now + 60_000 }),
      }),
    (error) => error instanceof AccountingError && error.code === "E_MFA_CONFIG",
  );

  // Key rotation: new primary key with old key in the decrypt-only ring.
  const oldKey = process.env.SURE_ACCOUNTING_MFA_KEY;
  const newKey = randomBytes(32).toString("hex");
  await driver.execute("DELETE FROM user_mfa WHERE user_id = ?", [reg.identity.id]);
  const auth2 = await createAccountingAuth({ driver });
  const freshLogin = await auth2.login("lockme@example.test", pwd);
  const enroll2 = await auth2.enrollMfa(freshLogin.token);
  await auth2.confirmMfa(freshLogin.token, generateTotp(enroll2.secret, { time: Date.now() }));
  process.env.SURE_ACCOUNTING_MFA_KEY = newKey;
  process.env.SURE_ACCOUNTING_MFA_OLD_KEYS = oldKey;
  const auth3 = await createAccountingAuth({ driver });
  const rotatedLogin = await auth3.login("lockme@example.test", pwd, {
    recoveryCode: enroll2.recoveryCodes[0],
  });
  assert.equal(rotatedLogin.mfaVerified, true);
  process.env.SURE_ACCOUNTING_MFA_KEY = oldKey;
  delete process.env.SURE_ACCOUNTING_MFA_OLD_KEYS;

  // Missing key fails closed for enrollment/read.
  await driver.execute("DELETE FROM user_mfa WHERE user_id = ?", [reg.identity.id]);
  delete process.env.SURE_ACCOUNTING_MFA_KEY;
  const authNoKey = await createAccountingAuth({ driver });
  await assert.rejects(
    () => authNoKey.enrollMfa(freshLogin.token),
    (error) => error instanceof AccountingError && error.code === "E_MFA_CONFIG",
  );
  process.env.SURE_ACCOUNTING_MFA_KEY = oldKey;
});

test("REV-ACC-4B-005/023: GnuCash HTTP import enforces RBAC, SoD/period rules, omits temp path and caps decimals", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "gnc.db");
  const users = await setupTwoCompanies(dbPath);
  const handle = await startAccountingServer({ uiDir: UI_DIR, path: dbPath, port: 0, noOpen: true });
  t.after(() => handle.close());
  const base = handle.uiUrl.replace(/\/$/, "");
  const owner = await loginClient(base, users.ownerA.email, users.ownerA.password);
  const book = await loginClient(base, users.book.email, users.book.password);
  assert.equal(owner.response.status, 200);
  assert.equal(book.response.status, 200);
  const headers = { "x-company-id": "company-a" };
  for (const [code, name, type] of [
    ["1010", "Cash", "BANK"],
    ["4020", "Revenue", "INCOME"],
  ]) {
    const created = await owner.client.request("/api/accounts", {
      method: "POST",
      headers,
      body: { code, name, accountType: type },
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
  }

  async function buildXml(postDate, txId) {
    const sourceDb = join(dir, `source-${txId}.db`);
    const sourceDriver = await openDriver({ engine: "sqlite", path: sourceDb });
    try {
      const init = await initCoreBook(sourceDriver, {
        modules: ["advanced-gl"],
        companyId: "source",
        baseCurrency: "USD",
      });
      const sourceStore = new AccountingStore(sourceDriver);
      const cash = await sourceStore.createAccount({
        bookId: init.bookId,
        companyId: "source",
        code: "1010",
        name: "Cash",
        accountType: "BANK",
        commodityId: init.baseCurrencyId,
      });
      const revenue = await sourceStore.createAccount({
        bookId: init.bookId,
        companyId: "source",
        code: "4020",
        name: "Revenue",
        accountType: "INCOME",
        commodityId: init.baseCurrencyId,
      });
      await sourceStore.createTransaction({
        id: txId,
        companyId: "source",
        bookId: init.bookId,
        currencyId: init.baseCurrencyId,
        postDate,
        description: "GnuCash import auth test",
        status: "posted",
        splits: [
          { accountId: cash.id, valueNum: 1234n, valueDenom: 100n },
          { accountId: revenue.id, valueNum: -1234n, valueDenom: 100n },
        ],
      });
      const xmlPath = join(dir, `${txId}.gnucash`);
      await exportGnuCashFile(sourceStore, {
        path: xmlPath,
        format: "xml",
        bookId: init.bookId,
        companyId: "source",
      });
      return readFileSync(xmlPath);
    } finally {
      await sourceDriver.close();
    }
  }

  const xmlOpen = await buildXml("2026-03-10", "tx-gnc-open-0000000000000000000001");
  const uploadHeaders = {
    ...headers,
    "content-type": "application/octet-stream",
    "x-gnucash-format": "xml",
    "x-gnucash-filename": "import.gnucash",
  };

  // Bookkeeper (bank:import holder) must be denied account:manage + journal:post.
  const denied = await book.client.request("/api/gnucash/import", {
    method: "POST",
    headers: uploadHeaders,
    rawBody: new Uint8Array(xmlOpen),
  });
  assert.equal(denied.status, 403, JSON.stringify(denied.body));
  assert.equal(denied.body.code, "E_AUTH_DENIED");

  // Controller/owner import succeeds and exposes no temporary path.
  const allowed = await owner.client.request("/api/gnucash/import", {
    method: "POST",
    headers: uploadHeaders,
    rawBody: new Uint8Array(xmlOpen),
  });
  assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
  assert.equal(Object.prototype.hasOwnProperty.call(allowed.body.data, "path"), false);
  assert.ok(allowed.body.data.transactionsCreated >= 1);

  // Soft/hard closed period rules apply through actorRoles on imported posted entries.
  const closedPeriod = await owner.client.request("/api/periods", {
    method: "POST",
    headers,
    body: { name: "2026-01", startDate: "2026-01-01", endDate: "2026-01-31" },
  });
  assert.equal(closedPeriod.status, 200, JSON.stringify(closedPeriod.body));
  const hardClose = await owner.client.request(`/api/periods/${closedPeriod.body.data.period.id}/close`, {
    method: "POST",
    headers,
    body: { status: "hard_closed", expectedVersion: closedPeriod.body.data.period.version },
  });
  assert.equal(hardClose.status, 200, JSON.stringify(hardClose.body));
  const xmlClosed = await buildXml("2026-01-15", "tx-gnc-closed-00000000000000000001");
  const periodDenied = await owner.client.request("/api/gnucash/import", {
    method: "POST",
    headers: uploadHeaders,
    rawBody: new Uint8Array(xmlClosed),
  });
  assert.equal(periodDenied.status, 409, JSON.stringify(periodDenied.body));
  assert.equal(periodDenied.body.code, "E_PERIOD_CLOSED");

  // Decimal token length cap (<= 32 digits).
  const huge = await owner.client.request("/api/transactions/draft", {
    method: "POST",
    headers,
    body: {
      postDate: "2026-03-11",
      splits: [
        { accountCode: "1010", debit: "1".repeat(40) },
        { accountCode: "4020", credit: "1".repeat(40) },
      ],
    },
  });
  assert.equal(huge.status, 400);
  assert.equal(huge.body.code, "E_CLI_ARGS");
});

test("REV-ACC-4B-006/024: Host allowlist, trustProxy gate, secure cookies and IPv6 URL", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "dns.db");
  const handle = await startAccountingServer({ uiDir: UI_DIR, path: dbPath, port: 0, noOpen: true });
  t.after(() => handle.close());
  const base = handle.uiUrl.replace(/\/$/, "");
  const port = handle.port;

  function rawGet(hostHeader) {
    return new Promise((resolveResult, reject) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port,
          path: "/api/health",
          method: "GET",
          headers: { host: hostHeader },
        },
        (res) => {
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => resolveResult({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
        },
      );
      req.on("error", reject);
      req.end();
    });
  }
  const evilHost = await rawGet(`evil.example:${port}`);
  assert.equal(evilHost.status, 403);
  assert.equal(JSON.parse(evilHost.body).code, "E_AUTH_DENIED");
  const malformedHost = await rawGet("bad host");
  assert.equal(malformedHost.status, 400);
  const goodHost = await rawGet(`localhost:${port}`);
  assert.equal(goodHost.status, 200);

  // X-Forwarded-Proto is ignored without trustProxy.
  const c = client(base);
  const noTrust = await c.request("/api/session", {
    headers: { origin: `https://127.0.0.1:${port}`, "x-forwarded-proto": "https" },
  });
  assert.equal(noTrust.status, 403);

  const db2 = join(dir, "proxy.db");
  const proxied = await startAccountingServer({
    uiDir: UI_DIR,
    path: db2,
    port: 0,
    noOpen: true,
    trustProxy: true,
  });
  t.after(() => proxied.close());
  const proxyBase = proxied.uiUrl.replace(/\/$/, "");
  const proxyOrigin = proxyBase.replace("http://", "https://");
  const cp = client(proxyBase);
  const trusted = await cp.request("/api/session", {
    headers: { origin: proxyOrigin, "x-forwarded-proto": "https" },
  });
  assert.equal(trusted.status, 200);
  const setCookies = trusted.headers.getSetCookie();
  assert.ok(setCookies.some((line) => line.startsWith("sure_accounting_csrf=") && /;\s*Secure/i.test(line)));

  // IPv6 bind URL is bracketed.
  try {
    const ipv6 = await startAccountingServer({
      uiDir: UI_DIR,
      path: join(dir, "ipv6.db"),
      host: "::1",
      port: 0,
      noOpen: true,
    });
    t.after(() => ipv6.close());
    assert.match(ipv6.uiUrl, /^http:\/\/\[::1\]:\d+\/$/);
    assert.match(ipv6.relayUrl, /^ws:\/\/\[::1\]:\d+\/ws$/);
  } catch (error) {
    if (error instanceof AccountingError && error.code === "E_CLI_ARGS") return;
    if (error && typeof error === "object" && /EADDRNOTAVAIL|EAFNOSUPPORT/.test(String(error.code))) return;
    throw error;
  }
});

test("REV-ACC-4B-007/024: atomic first-run bootstrap, remote bootstrap secret and seed", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "bootstrap.db");
  const setup = await openDriver({ engine: "sqlite", path: dbPath });
  try {
    await initCoreBook(setup, { modules: ["auth", "multi-company"], companyId: "default", legalName: "Default Co" });
  } finally {
    await setup.close();
  }
  const handle = await startAccountingServer({ uiDir: UI_DIR, path: dbPath, port: 0, noOpen: true });
  t.after(() => handle.close());
  const base = handle.uiUrl.replace(/\/$/, "");
  const c1 = client(base);
  const c2 = client(base);
  await c1.request("/api/session");
  await c2.request("/api/session");
  const pwd1 = password();
  const pwd2 = password();
  const [r1, r2] = await Promise.all([
    c1.request("/api/auth/register", {
      method: "POST",
      body: { email: "first@example.test", password: pwd1, role: "auditor", companyId: "other-company" },
    }),
    c2.request("/api/auth/register", {
      method: "POST",
      body: { email: "second@example.test", password: pwd2, role: "system_admin", companyId: "other-company" },
    }),
  ]);
  const statuses = [r1.status, r2.status].sort();
  assert.deepEqual(statuses, [200, 403]);
  const verifyDriver = await openDriver({ engine: "sqlite", path: dbPath });
  try {
    const userRows = await verifyDriver.query("SELECT id, email, is_system_admin FROM users");
    assert.equal(userRows.length, 1);
    assert.equal(Boolean(Number(userRows[0].is_system_admin)), false);
    const roleRows = await verifyDriver.query("SELECT company_id, role FROM company_memberships");
    assert.equal(roleRows.length, 1);
    assert.equal(String(roleRows[0].company_id), "default");
    assert.equal(String(roleRows[0].role), "company_owner");
  } finally {
    await verifyDriver.close();
  }

  // Remote bind without owner/secret fails closed; with secret it requires header.
  const remoteDb = join(dir, "remote.db");
  const setupRemote = await openDriver({ engine: "sqlite", path: remoteDb });
  try {
    await initCoreBook(setupRemote, { modules: ["auth", "multi-company"], companyId: "default" });
  } finally {
    await setupRemote.close();
  }
  await assert.rejects(
    () =>
      startAccountingServer({
        uiDir: UI_DIR,
        path: remoteDb,
        host: "0.0.0.0",
        allowRemote: true,
        port: 0,
        noOpen: true,
      }),
    (error) => error instanceof AccountingError && error.code === "E_AUTH_DENIED",
  );
  const remote = await startAccountingServer({
    uiDir: UI_DIR,
    path: remoteDb,
    host: "0.0.0.0",
    allowRemote: true,
    port: 0,
    noOpen: true,
    bootstrapSecret: "bootstrap-secret-value",
    secureCookies: true,
  });
  t.after(() => remote.close());
  const remoteBase = remote.uiUrl.replace(/\/$/, "");
  const rc = client(remoteBase);
  await rc.request("/api/session");
  const noSecret = await rc.request("/api/auth/register", {
    method: "POST",
    body: { email: "remote@example.test", password: password() },
  });
  assert.equal(noSecret.status, 403);
  const withSecret = await rc.request("/api/auth/register", {
    method: "POST",
    headers: { "x-bootstrap-secret": "bootstrap-secret-value" },
    body: { email: "remote@example.test", password: password(), role: "bookkeeper" },
  });
  assert.equal(withSecret.status, 200, JSON.stringify(withSecret.body));
  assert.equal(withSecret.body.data.activeCompanyId, "default");

  // CLI-seeded owner (options admin credentials) closes registration.
  const seededDb = join(dir, "seeded.db");
  const seedPw = password();
  const seeded = await startAccountingServer({
    uiDir: UI_DIR,
    path: seededDb,
    host: "0.0.0.0",
    allowRemote: true,
    port: 0,
    noOpen: true,
    modules: ["auth", "multi-company"],
    adminEmail: "seed@example.test",
    adminPassword: seedPw,
    secureCookies: true,
  });
  t.after(() => seeded.close());
  const sc = client(seeded.uiUrl.replace(/\/$/, ""));
  await sc.request("/api/session");
  const login = await sc.request("/api/auth/login", { method: "POST", body: { email: "seed@example.test", password: seedPw } });
  assert.equal(login.status, 200);
  assert.equal(login.body.data.authenticated, true);
});

test("REV-ACC-4B-012/022: login rate limiting, MFA failure lockout, CSRF rotation and atomic anti-replay", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "rate.db");
  const setup = await openDriver({ engine: "sqlite", path: dbPath });
  let email = "rate@example.test";
  let pwd = password();
  const limitEmail = "limit@example.test";
  const limitPw = password();
  let userId;
  try {
    await initCoreBook(setup, { modules: ["auth", "multi-company"], companyId: "company-a" });
    const auth = await createAccountingAuth({ driver: setup });
    const reg = await auth.register(email, pwd);
    const limitReg = await auth.register(limitEmail, limitPw);
    userId = reg.identity.id;
    await auth.assignRole({ companyId: "company-a", userId, role: "company_owner" });
    await auth.assignRole({ companyId: "company-a", userId: limitReg.identity.id, role: "company_owner" });
  } finally {
    await setup.close();
  }
  const handle = await startAccountingServer({ uiDir: UI_DIR, path: dbPath, port: 0, noOpen: true });
  t.after(() => handle.close());
  const base = handle.uiUrl.replace(/\/$/, "");
  const c = client(base);
  await c.request("/api/session");
  const originalCsrf = c.jar.sure_accounting_csrf;
  const okLogin = await c.request("/api/auth/login", { method: "POST", body: { email, password: pwd } });
  assert.equal(okLogin.status, 200);
  assert.notEqual(c.jar.sure_accounting_csrf, originalCsrf);
  // Old CSRF token is no longer accepted.
  const staleCsrf = await c.request("/api/accounts", {
    method: "POST",
    headers: { "x-csrf-token": originalCsrf },
    body: { name: "Stale CSRF", accountType: "ASSET" },
  });
  assert.equal(staleCsrf.status, 403);

  // Wrong-password and unknown-email share the same generic error/message.
  const cWrong = client(base);
  await cWrong.request("/api/session");
  const wrongPw = password();
  const wrong = await cWrong.request("/api/auth/login", { method: "POST", body: { email: limitEmail, password: wrongPw } });
  const unknown = await cWrong.request("/api/auth/login", {
    method: "POST",
    body: { email: "missing@example.test", password: wrongPw },
  });
  assert.equal(wrong.status, 401);
  assert.equal(unknown.status, 401);
  assert.equal(wrong.body.error, unknown.body.error);

  // Account rate limit kicks in after 5 failed attempts.
  for (let index = 0; index < 4; index += 1) {
    const attempt = await cWrong.request("/api/auth/login", { method: "POST", body: { email: limitEmail, password: wrongPw } });
    assert.equal(attempt.status, 401);
  }
  const limited = await cWrong.request("/api/auth/login", { method: "POST", body: { email: limitEmail, password: limitPw } });
  assert.equal(limited.status, 429);
  assert.equal(limited.body.code, "E_RATE_LIMITED");

  // MFA verify failure lockout revokes the pre-MFA session after 5 failures.
  const owner = client(base);
  await owner.request("/api/session");
  const login = await owner.request("/api/auth/login", { method: "POST", body: { email, password: pwd } });
  assert.equal(login.status, 200);
  const enroll = await owner.request("/api/mfa/enroll", { method: "POST", body: {} });
  assert.equal(enroll.status, 200);
  const secret = enroll.body.data.secret;
  const confirmCode = generateTotp(secret);
  const confirm = await owner.request("/api/mfa/confirm", { method: "POST", body: { code: confirmCode } });
  assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
  await owner.request("/api/auth/logout", { method: "POST", body: {} });

  const pending = client(base);
  await pending.request("/api/session");
  const pendingLogin = await pending.request("/api/auth/login", { method: "POST", body: { email, password: pwd } });
  assert.equal(pendingLogin.status, 200);
  assert.equal(pendingLogin.body.data.mfaRequired, true);
  const oldSessionCookie = pending.jar.sure_accounting_session;
  const oldCsrf = pending.jar.sure_accounting_csrf;
  // Need a fresh time step for the real verify after failure attempts; use a
  // deliberately wrong code five times.
  for (let index = 0; index < 4; index += 1) {
    const bad = await pending.request("/api/auth/mfa/verify", { method: "POST", body: { code: "000000" } });
    assert.equal(bad.status, 401);
  }
  const locked = await pending.request("/api/auth/mfa/verify", { method: "POST", body: { code: "000000" } });
  assert.equal(locked.status, 401);
  assert.equal(locked.body.code, "E_AUTH_UNAUTHENTICATED");
  const afterLock = await pending.request("/api/session");
  assert.equal(afterLock.body.data.authenticated, false);

  // Rotate session token + CSRF on successful MFA verify.
  const fresh = client(base);
  await fresh.request("/api/session");
  const secondLogin = await fresh.request("/api/auth/login", { method: "POST", body: { email, password: pwd } });
  assert.equal(secondLogin.status, 200);
  const preVerifySession = fresh.jar.sure_accounting_session;
  const preVerifyCsrf = fresh.jar.sure_accounting_csrf;
  const verified = await fresh.request("/api/auth/mfa/verify", {
    method: "POST",
    body: { code: enroll.body.data.recoveryCodes[0] },
  });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  assert.notEqual(fresh.jar.sure_accounting_session, preVerifySession);
  assert.notEqual(fresh.jar.sure_accounting_csrf, preVerifyCsrf);
  const oldSessionCheck = client(base);
  oldSessionCheck.jar.sure_accounting_session = preVerifySession;
  const oldSessionResponse = await oldSessionCheck.request("/api/session");
  assert.equal(oldSessionResponse.body.data.authenticated, false);
  assert.ok(oldSessionCookie);
  assert.ok(oldCsrf);
  assert.equal(userId.length > 0, true);
});

test("REV-ACC-4B-012/022: atomic TOTP replay rejection across two auth instances", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-replay-"));
  const dbPath = join(dir, "replay.db");
  const driver = await openDriver({ engine: "sqlite", path: dbPath });
  try {
    await initCoreBook(driver, { modules: ["auth"], companyId: "default" });
    const authA = await createAccountingAuth({ driver });
    const authB = await createAccountingAuth({ driver });
    const pwd = password();
    const reg = await authA.register("replay@example.test", pwd);
    const enroll = await authA.enrollMfa(reg.token);
    const code0 = generateTotp(enroll.secret, { time: Date.now() });
    await authA.confirmMfa(reg.token, code0);
    await authA.logout(reg.token);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const code = generateTotp(enroll.secret, { time: Date.now() + 30_000 });
    const results = await Promise.allSettled([
      authA.login("replay@example.test", pwd, { code }),
      authB.login("replay@example.test", pwd, { code }),
    ]);
    const fulfilled = results.filter((entry) => entry.status === "fulfilled");
    const rejected = results.filter((entry) => entry.status === "rejected");
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason.code, "E_MFA_INVALID");
  } finally {
    await driver.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("REV-ACC-4B-013: companies.mfa_policy enforces enrollment and blocks disable", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "policy.db");
  const setup = await openDriver({ engine: "sqlite", path: dbPath });
  let ownerEmail = "policy-owner@example.test";
  let ownerPw = password();
  let auditorEmail = "policy-auditor@example.test";
  let auditorPw = password();
  try {
    await initCoreBook(setup, { modules: ["auth", "multi-company"], companyId: "company-a", legalName: "Policy Co" });
    await setup.execute("UPDATE companies SET mfa_policy = 'required-admin' WHERE id = 'company-a'");
    const auth = await createAccountingAuth({ driver: setup });
    const owner = await auth.register(ownerEmail, ownerPw);
    const auditor = await auth.register(auditorEmail, auditorPw);
    await auth.assignRole({ companyId: "company-a", userId: owner.identity.id, role: "company_owner" });
    await auth.assignRole({ companyId: "company-a", userId: auditor.identity.id, role: "auditor" });
  } finally {
    await setup.close();
  }
  const handle = await startAccountingServer({ uiDir: UI_DIR, path: dbPath, port: 0, noOpen: true });
  t.after(() => handle.close());
  const base = handle.uiUrl.replace(/\/$/, "");
  const headers = { "x-company-id": "company-a" };

  const owner = client(base);
  await owner.request("/api/session");
  const ownerLogin = await owner.request("/api/auth/login", { method: "POST", body: { email: ownerEmail, password: ownerPw } });
  assert.equal(ownerLogin.status, 200);
  assert.equal(ownerLogin.body.data.authenticated, false);
  assert.equal(ownerLogin.body.data.mfaRequired, true);
  assert.equal(ownerLogin.body.data.mfaEnrollmentRequired, true);
  const blocked = await owner.request("/api/accounts", { headers });
  assert.equal(blocked.status, 401);
  assert.equal(blocked.body.code, "E_MFA_REQUIRED");
  const enroll = await owner.request("/api/mfa/enroll", { method: "POST", headers, body: {} });
  assert.equal(enroll.status, 200, JSON.stringify(enroll.body));
  const code = generateTotp(enroll.body.data.secret);
  const confirm = await owner.request("/api/mfa/confirm", { method: "POST", headers, body: { code } });
  assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
  const allowed = await owner.request("/api/accounts", { headers });
  assert.equal(allowed.status, 200);
  const disable = await owner.request("/api/mfa/disable", { method: "POST", headers, body: { code } });
  assert.equal(disable.status, 401);
  assert.equal(disable.body.code, "E_MFA_REQUIRED");

  // required-admin does not force a plain auditor.
  const auditor = client(base);
  await auditor.request("/api/session");
  const auditorLogin = await auditor.request("/api/auth/login", {
    method: "POST",
    body: { email: auditorEmail, password: auditorPw },
  });
  assert.equal(auditorLogin.status, 200);
  assert.equal(auditorLogin.body.data.authenticated, true);

  // required-all forces every role.
  const setup2 = await openDriver({ engine: "sqlite", path: dbPath });
  try {
    await setup2.execute("UPDATE companies SET mfa_policy = 'required-all' WHERE id = 'company-a'");
  } finally {
    await setup2.close();
  }
  const auditor2 = client(base);
  await auditor2.request("/api/session");
  const auditorLogin2 = await auditor2.request("/api/auth/login", {
    method: "POST",
    body: { email: auditorEmail, password: auditorPw },
  });
  assert.equal(auditorLogin2.status, 200);
  assert.equal(auditorLogin2.body.data.authenticated, false);
});

test("REV-ACC-4B-014: WebSocket sessions revalidate, revoke and filter period events", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "ws.db");
  const setup = await openDriver({ engine: "sqlite", path: dbPath });
  let owner, agent, book, bookId;
  try {
    await initCoreBook(setup, { modules: ["auth", "multi-company"], companyId: "company-a", legalName: "WS Co" });
    const auth = await createAccountingAuth({ driver: setup });
    const ownerPw = password();
    const agentPw = password();
    const bookPw = password();
    const ownerReg = await auth.register("ws-owner@example.test", ownerPw);
    const agentReg = await auth.register("ws-agent@example.test", agentPw);
    const bookReg = await auth.register("ws-book@example.test", bookPw);
    bookId = bookReg.identity.id;
    await auth.assignRole({ companyId: "company-a", userId: ownerReg.identity.id, role: "company_owner" });
    await auth.assignRole({ companyId: "company-a", userId: agentReg.identity.id, role: "agent_scoped" });
    await auth.assignRole({ companyId: "company-a", userId: bookReg.identity.id, role: "bookkeeper" });
    owner = { email: "ws-owner@example.test", password: ownerPw };
    agent = { email: "ws-agent@example.test", password: agentPw };
    book = { email: "ws-book@example.test", password: bookPw };
  } finally {
    await setup.close();
  }
  const handle = await startAccountingServer({ uiDir: UI_DIR, path: dbPath, port: 0, noOpen: true });
  t.after(() => handle.close());
  const base = handle.uiUrl.replace(/\/$/, "");
  const ownerClient = await loginClient(base, owner.email, owner.password);
  const agentClient = await loginClient(base, agent.email, agent.password);
  const bookClient = await loginClient(base, book.email, book.password);
  assert.equal(ownerClient.response.status, 200);
  assert.equal(agentClient.response.status, 200);
  assert.equal(bookClient.response.status, 200);

  function openWs(c) {
    return new Promise((resolveWs, reject) => {
      const ws = new WebSocket(handle.relayUrl, {
        headers: { cookie: `sure_accounting_session=${c.jar.sure_accounting_session}`, origin: base },
      });
      const messages = [];
      ws.on("message", (raw) => {
        try {
          messages.push(JSON.parse(String(raw)));
        } catch {
          // ignore
        }
      });
      ws.on("open", () => resolveWs({ ws, messages }));
      ws.on("error", reject);
    });
  }

  const agentWs = await openWs(agentClient.client);
  const bookWs = await openWs(bookClient.client);
  agentWs.ws.send(JSON.stringify({ type: "hello", companyId: "company-a" }));
  bookWs.ws.send(JSON.stringify({ type: "hello", companyId: "company-a" }));
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.ok(agentWs.messages.some((m) => m.type === "hello-ack"));
  assert.ok(bookWs.messages.some((m) => m.type === "hello-ack"));

  // Period event reaches bookkeeper (period:read) but not agent_scoped.
  const period = await ownerClient.client.request("/api/periods", {
    method: "POST",
    headers: { "x-company-id": "company-a" },
    body: { name: "2026-04", startDate: "2026-04-01", endDate: "2026-04-30" },
  });
  assert.equal(period.status, 200, JSON.stringify(period.body));
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(agentWs.messages.some((m) => m.entityType === "period"), false);
  assert.ok(bookWs.messages.some((m) => m.entityType === "period"));

  // Locking a user disconnects/revokes their WS client and blocks broadcasts.
  const lock = await ownerClient.client.request(`/api/roster/${bookId}/status`, {
    method: "PATCH",
    headers: { "x-company-id": "company-a" },
    body: { status: "locked" },
  });
  assert.equal(lock.status, 200, JSON.stringify(lock.body));
  await new Promise((resolve) => setTimeout(resolve, 100));
  const bookRevoked = bookWs.messages.some((m) => m.type === "session-revoked");
  assert.equal(bookRevoked, true);
  bookWs.messages.length = 0;
  const account = await ownerClient.client.request("/api/accounts", {
    method: "POST",
    headers: { "x-company-id": "company-a" },
    body: { code: "9000", name: "WS Broadcast", accountType: "ASSET" },
  });
  assert.equal(account.status, 200);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(bookWs.messages.some((m) => m.entityType === "account"), false);
  agentWs.ws.close();
  bookWs.ws.close();
});

test("REV-ACC-4B-015: GET /api/locks is scoped by company unless system_admin", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "locks.db");
  const users = await setupTwoCompanies(dbPath);
  const setup = await openDriver({ engine: "sqlite", path: dbPath });
  const now = Date.now();
  const future = now + 600_000;
  try {
    await setup.execute(
      "INSERT INTO sure_state_leases (lock_key, owner_id, fence_token, acquired_at, expires_at) VALUES (?, ?, ?, ?, ?)",
      ["company-a:lock-1", "owner-a", 1, now, future],
    );
    await setup.execute(
      "INSERT INTO sure_state_leases (lock_key, owner_id, fence_token, acquired_at, expires_at) VALUES (?, ?, ?, ?, ?)",
      ["company-b:lock-1", "owner-b", 1, now, future],
    );
    await setup.execute(
      "INSERT INTO sure_state_leases (lock_key, owner_id, fence_token, acquired_at, expires_at) VALUES (?, ?, ?, ?, ?)",
      ["company:company-a:lock-2", "owner-a", 1, now, future],
    );
    await setup.execute(
      "INSERT INTO sure_state_leases (lock_key, owner_id, fence_token, acquired_at, expires_at) VALUES (?, ?, ?, ?, ?)",
      ["company:company-b:lock-2", "owner-b", 1, now, future],
    );
  } finally {
    await setup.close();
  }
  const handle = await startAccountingServer({ uiDir: UI_DIR, path: dbPath, port: 0, noOpen: true });
  t.after(() => handle.close());
  const base = handle.uiUrl.replace(/\/$/, "");
  const ownerA = await loginClient(base, users.ownerA.email, users.ownerA.password);
  const scoped = await ownerA.client.request("/api/locks", { headers: { "x-company-id": "company-a" } });
  assert.equal(scoped.status, 200);
  const keys = scoped.body.data.locks.map((lock) => lock.key).sort();
  assert.deepEqual(keys, ["company-a:lock-1", "company:company-a:lock-2"]);
  const admin = await loginClient(base, users.sysadmin.email, users.sysadmin.password);
  const all = await admin.client.request("/api/locks");
  assert.equal(all.status, 200);
  assert.ok(all.body.data.locks.some((lock) => lock.key === "company-b:lock-1"));
});

test("REV-ACC-4B-011: PostgreSQL/Turso/SQLite getRegister placeholder parity across status counts", async (t) => {
  const results = [];
  for (const engine of ENGINES) {
    const result = await withEngine(engine, t, async (driver) => {
      const init = await initCoreBook(driver, { bookName: "Register Parity", baseCurrency: "USD" });
      const store = new AccountingStore(driver);
      const cash = await store.createAccount({
        bookId: init.bookId,
        companyId: init.companyId,
        code: "1010",
        name: "Cash",
        accountType: "BANK",
        commodityId: init.baseCurrencyId,
      });
      const revenue = await store.createAccount({
        bookId: init.bookId,
        companyId: init.companyId,
        code: "4020",
        name: "Revenue",
        accountType: "INCOME",
        commodityId: init.baseCurrencyId,
      });
      await store.createTransaction({
        companyId: init.companyId,
        bookId: init.bookId,
        currencyId: init.baseCurrencyId,
        postDate: "2026-01-15",
        status: "posted",
        splits: [
          { accountId: cash.id, valueNum: 500n, valueDenom: 100n },
          { accountId: revenue.id, valueNum: -500n, valueDenom: 100n },
        ],
      });
      await store.createTransaction({
        companyId: init.companyId,
        bookId: init.bookId,
        currencyId: init.baseCurrencyId,
        postDate: "2026-01-16",
        status: "draft",
        splits: [
          { accountId: cash.id, valueNum: 250n, valueDenom: 100n },
          { accountId: revenue.id, valueNum: -250n, valueDenom: 100n },
        ],
      });
      const defaultReport = await store.getRegister({
        bookId: init.bookId,
        companyId: init.companyId,
        account: cash.id,
      });
      assert.equal(defaultReport.entries.length, 1);
      const twoStatuses = await store.getRegister({
        bookId: init.bookId,
        companyId: init.companyId,
        account: cash.id,
        statuses: ["posted", "draft"],
      });
      assert.equal(twoStatuses.entries.length, 2);
      const fourStatuses = await store.getRegister({
        bookId: init.bookId,
        companyId: init.companyId,
        account: cash.id,
        statuses: ["posted", "draft", "voided", "reversed"],
      });
      assert.equal(fourStatuses.entries.length, 2);
      return { engine };
    });
    if (result) results.push(result);
  }
  if (process.env.SURE_ACCOUNTING_REQUIRE_ALL_ENGINES === "1") assert.equal(results.length, 3);
});

test("REV-ACC-4B-017: indexed auth getUser/membershipsForUser replace O(C x U) scans", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "indexed.db");
  const users = await setupTwoCompanies(dbPath);
  const driver = await openDriver({ engine: "sqlite", path: dbPath });
  const auth = await createAccountingAuth({ driver });
  t.after(() => driver.close().catch(() => undefined));
  const summary = await auth.getUser(users.ownerA.id);
  assert.equal(summary.email, users.ownerA.email);
  assert.equal(summary.isSystemAdmin, false);
  const memberships = await auth.membershipsForUser(users.ownerA.id);
  assert.deepEqual(memberships, [{ companyId: "company-a", roles: ["company_owner"] }]);
  const adminMemberships = await auth.membershipsForUser(users.sysadmin.id);
  assert.equal(Array.isArray(adminMemberships), true);
  const sysSummary = await auth.getUser(users.sysadmin.id);
  assert.equal(sysSummary.isSystemAdmin, true);
});

test("REV-ACC-4B-025: UI helper source guards (formatRational negative denom, no duplicate IDs)", () => {
  const helpers = readFileSync(resolve(here, "..", "..", "..", "ui", "src", "helpers.ts"), "utf8");
  const rational = readFileSync(resolve(here, "..", "..", "..", "ui", "src", "rational.ts"), "utf8");
  assert.match(rational, /if \(den < 0n\)/);
  assert.match(helpers, /formatRat\(value, decimals\)/);
  const screens = readFileSync(resolve(here, "..", "..", "..", "ui", "src", "screens.ts"), "utf8");
  const settings = readFileSync(resolve(here, "..", "..", "..", "ui", "src", "settings-screen.ts"), "utf8");
  assert.match(settings, /confirmCode/);
  assert.match(settings, /disableCode/);
  assert.match(settings, /newRole/);
  assert.match(screens, /sa-table-wrap/);
});
