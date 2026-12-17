// SPDX-License-Identifier: MIT
// Host HTTP/WS API tests: CSRF/Origin protection, auth sessions + MFA, RBAC/SoD,
// optimistic 409 conflicts, tenant/company isolation and static UI delivery.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { generateTotp } from "@shing.wong/sure-state";
import {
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
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-web-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function rawHttp(base, path, method = "GET") {
  const target = new URL(base);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: target.hostname,
        port: Number(target.port),
        path,
        method,
        headers: { host: target.host, origin: base },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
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
      if (options.csrf !== false) headers["x-csrf-token"] = jar.sure_accounting_csrf ?? "";
      if (options.body !== undefined) headers["content-type"] = "application/json";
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
    return { status: response.status, headers: response.headers, body };
  }
  return { request, jar };
}

test("web host: simple mode CSRF/Origin guards, account 409 and UI assets", async (t) => {
  const dir = tempDir(t);
  const handle = await startAccountingServer({
    uiDir: UI_DIR,
    path: join(dir, "simple.db"),
    port: 0,
    noOpen: true,
  });
  t.after(() => handle.close());
  const base = handle.uiUrl.replace(/\/$/, "");
  const c = client(base);

  const health = await c.request("/api/health");
  assert.equal(health.status, 200);
  assert.equal(health.body.core.imports, 0);
  assert.equal(health.body.db.engine, "sqlite");

  const root = await fetch(`${base}/`);
  assert.equal(root.status, 200);
  const rootCsp = root.headers.get("content-security-policy") ?? "";
  assert.match(rootCsp, /style-src 'self';/);
  assert.ok(!rootCsp.includes("unsafe-inline"), `app CSP must not allow unsafe-inline: ${rootCsp}`);
  assert.match(await root.text(), /sure-accounting/);
  assert.equal(root.headers.get("access-control-allow-origin"), null);

  // REV-ACC-UI-001: alternate index spellings and HEAD cannot bypass CSP /
  // clickjacking headers, malformed encodings fail closed, and static assets
  // carry nosniff + no-referrer hardening.
  for (const shellPath of ["/index.html", "/INDEX.HTML", "/Index.html", "//", "/./", "/./index.html"]) {
    const shell = await rawHttp(base, shellPath);
    assert.equal(shell.status, 200, `${shellPath}: status`);
    const csp = String(shell.headers["content-security-policy"] ?? "");
    assert.match(csp, /style-src 'self';/, `${shellPath}: strict style-src`);
    assert.ok(!csp.includes("unsafe-inline"), `${shellPath}: no unsafe-inline`);
    assert.match(csp, /frame-ancestors 'none'/, `${shellPath}: frame-ancestors`);
    assert.equal(shell.headers["x-frame-options"], "DENY", `${shellPath}: x-frame-options`);
    assert.equal(shell.headers["x-content-type-options"], "nosniff", `${shellPath}: nosniff`);
    assert.equal(shell.headers["referrer-policy"], "no-referrer", `${shellPath}: referrer-policy`);
    assert.match(shell.body, /sure-accounting/, `${shellPath}: shell HTML`);
  }
  for (const headPath of ["/", "/index.html", "/INDEX.HTML", "/Index.html"]) {
    const head = await rawHttp(base, headPath, "HEAD");
    assert.equal(head.status, 200, `HEAD ${headPath}: status`);
    assert.match(String(head.headers["content-security-policy"] ?? ""), /style-src 'self';/, `HEAD ${headPath}: CSP`);
    assert.equal(head.headers["x-frame-options"], "DENY", `HEAD ${headPath}: x-frame-options`);
    assert.equal(head.body, "", `HEAD ${headPath}: empty body`);
  }
  const malformed = await rawHttp(base, "/%zz");
  assert.equal(malformed.status, 400, "malformed path encoding must be rejected");
  const malformedSlash = await rawHttp(base, "//%zz");
  assert.equal(malformedSlash.status, 400, "malformed protocol-relative encoding must be rejected");
  for (const assetPath of [
    "/skins/classic.css",
    "/themes/nord.css",
    "/app.css",
    "/app.js",
    "/theme.css",
  ]) {
    const asset = await rawHttp(base, assetPath);
    assert.equal(asset.status, 200, `${assetPath}: status`);
    assert.equal(asset.headers["x-content-type-options"], "nosniff", `${assetPath}: nosniff`);
    assert.equal(asset.headers["referrer-policy"], "no-referrer", `${assetPath}: referrer-policy`);
  }

  // Strict-CSP shell assets: layered sure-ui themes + unlayered skin overlays.
  const themeCss = await fetch(`${base}/themes/nord.css`);
  assert.equal(themeCss.status, 200);
  const themeText = await themeCss.text();
  assert.match(themeText, /@layer sure\.tokens, sure\.components, sure\.mobile;/);
  assert.match(themeText, /\.sure-dialog/);
  assert.match(themeText, /\.sure-settings/);
  const skinCss = await fetch(`${base}/skins/classic.css`);
  assert.equal(skinCss.status, 200);
  const skinText = await skinCss.text();
  assert.ok(!skinText.includes("@layer"), "skin overlay must stay unlayered");
  assert.match(skinText, /--sa-header-h:\s*44px/);
  for (const skin of ["macos", "windows", "linux"]) {
    const response = await fetch(`${base}/skins/${skin}.css`);
    assert.equal(response.status, 200, `missing skin ${skin}`);
  }

  const session = await c.request("/api/session");
  assert.equal(session.status, 200);
  assert.equal(session.body.data.authenticated, true);
  assert.equal(session.body.data.authActive, false);
  assert.ok(session.body.data.csrfToken.length >= 16);

  // Missing CSRF token fails closed; cross-origin request fails closed.
  const noCsrf = await c.request("/api/accounts", {
    method: "POST",
    body: { name: "Blocked", accountType: "ASSET" },
    csrf: false,
  });
  assert.equal(noCsrf.status, 403);
  const crossOrigin = await c.request("/api/session", {
    headers: { origin: "http://evil.example" },
  });
  assert.equal(crossOrigin.status, 403);
  assert.equal(crossOrigin.body.code, "E_AUTH_DENIED");

  const created = await c.request("/api/accounts", {
    method: "POST",
    body: { code: "1000", name: "Cash", accountType: "ASSET" },
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const account = created.body.data.account;
  const updated = await c.request(`/api/accounts/${account.id}`, {
    method: "PATCH",
    body: { name: "Cash Updated", expectedVersion: 1 },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.data.account.version, 2);
  const stale = await c.request(`/api/accounts/${account.id}`, {
    method: "PATCH",
    body: { name: "Stale", expectedVersion: 1 },
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, "E_CONFLICT");
  assert.equal(stale.body.details.currentVersion, 2);
});

test("web host: auth sessions, MFA, RBAC/SoD and company isolation", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "auth.db");
  // Pre-seed a two-company database and a user scoped only to company-a.
  const setupDriver = await openDriver({ engine: "sqlite", path: dbPath });
  const password = `Web-${Math.random().toString(36).slice(2)}A1`;
  const bookPw = `Book-${Math.random().toString(36).slice(2)}A1`;
  let existingUserId;
  try {
    await initCoreBook(setupDriver, {
      modules: ["auth", "multi-company"],
      companyId: "company-a",
      legalName: "Company A",
    });
    await initCoreBook(setupDriver, {
      companyId: "company-b",
      legalName: "Company B",
    });
    const auth = await createAccountingAuth({ driver: setupDriver });
    const registered = await auth.register("scoped@example.com", password);
    existingUserId = registered.identity.id;
    await auth.assignRole({ companyId: "company-a", userId: existingUserId, role: "company_owner" });
    const bookUser = await auth.createUser("book@example.com", bookPw, "Bookkeeper");
    await auth.assignRole({ companyId: "company-a", userId: bookUser.id, role: "bookkeeper" });
  } finally {
    await setupDriver.close();
  }

  const handle = await startAccountingServer({
    uiDir: UI_DIR,
    path: dbPath,
    port: 0,
    noOpen: true,
  });
  t.after(() => handle.close());
  const base = handle.uiUrl.replace(/\/$/, "");
  const owner = client(base);
  await owner.request("/api/session");
  const login = await owner.request("/api/auth/login", {
    method: "POST",
    body: { email: "scoped@example.com", password },
  });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  assert.equal(login.body.data.authenticated, true);
  assert.equal(login.body.data.activeCompanyId, "company-a");

  // Company isolation survives through the UI/API channel.
  const ownCompany = await owner.request("/api/accounts?includeArchived=true", {
    headers: { "x-company-id": "company-a" },
  });
  assert.equal(ownCompany.status, 200);
  const foreignCompany = await owner.request("/api/accounts?includeArchived=true", {
    headers: { "x-company-id": "company-b" },
  });
  assert.equal(foreignCompany.status, 404);
  assert.equal(foreignCompany.body.code, "E_COMPANY_NOT_FOUND");

  // MFA enrollment, recovery-code login and second-user RBAC + SoD.
  const enroll = await owner.request("/api/mfa/enroll", { method: "POST", body: {} });
  assert.equal(enroll.status, 200, JSON.stringify(enroll.body));
  const secret = enroll.body.data.secret;
  const code = generateTotp(secret);
  const confirm = await owner.request("/api/mfa/confirm", { method: "POST", body: { code } });
  assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
  await owner.request("/api/auth/logout", { method: "POST", body: {} });
  const pendingLogin = await owner.request("/api/auth/login", {
    method: "POST",
    body: { email: "scoped@example.com", password },
  });
  assert.equal(pendingLogin.status, 200);
  assert.equal(pendingLogin.body.data.authenticated, false);
  assert.equal(pendingLogin.body.data.mfaRequired, true);

  const owner2 = client(base);
  await owner2.request("/api/session");
  const mfaLogin = await owner2.request("/api/auth/login", {
    method: "POST",
    body: { email: "scoped@example.com", password, recoveryCode: enroll.body.data.recoveryCodes[0] },
  });
  assert.equal(mfaLogin.status, 200);
  assert.equal(mfaLogin.body.data.authenticated, true);

  // Multi-company global user creation requires system_admin; company_owner is denied.
  const createUser = await owner2.request("/api/roster", {
    method: "POST",
    body: { email: "late-book@example.com", password: bookPw, role: "bookkeeper", companyId: "company-a" },
  });
  assert.equal(createUser.status, 403, JSON.stringify(createUser.body));
  assert.equal(createUser.body.code, "E_AUTH_DENIED");
  const book = client(base);
  await book.request("/api/session");
  const bookLogin = await book.request("/api/auth/login", {
    method: "POST",
    body: { email: "book@example.com", password: bookPw },
  });
  assert.equal(bookLogin.status, 200);
  assert.equal(bookLogin.body.data.authenticated, true);
  const denied = await book.request("/api/accounts", {
    method: "POST",
    body: { code: "1100", name: "Denied", accountType: "ASSET" },
    headers: { "x-company-id": "company-a" },
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.code, "E_AUTH_DENIED");

  // Bookkeeper drafts; controller approves and posts (creator != approver).
  const accounts = await owner2.request("/api/accounts?includeArchived=true", {
    headers: { "x-company-id": "company-a" },
  });
  const baseAccounts = accounts.body.data.accounts;
  const commodity = (await owner2.request("/api/session", { headers: { "x-company-id": "company-a" } })).body.data.baseCurrencyId;
  assert.ok(commodity);
  const cash = await owner2.request("/api/accounts", {
    method: "POST",
    headers: { "x-company-id": "company-a" },
    body: { code: "1010", name: "Cash", accountType: "ASSET" },
  });
  const income = await owner2.request("/api/accounts", {
    method: "POST",
    headers: { "x-company-id": "company-a" },
    body: { code: "4020", name: "Income", accountType: "INCOME" },
  });
  assert.equal(cash.status, 200, JSON.stringify(cash.body));
  assert.equal(income.status, 200, JSON.stringify(income.body));
  assert.ok(baseAccounts.length >= 0);

  const draft = await book.request("/api/transactions/draft", {
    method: "POST",
    headers: { "x-company-id": "company-a" },
    body: {
      postDate: "2026-01-15",
      description: "Web draft",
      splits: [
        { accountCode: "1010", debit: "10.00" },
        { accountCode: "4020", credit: "10.00" },
      ],
    },
  });
  assert.equal(draft.status, 200, JSON.stringify(draft.body));
  const tx = draft.body.data.transaction;
  const approve = await owner2.request(`/api/transactions/${tx.id}/approve`, {
    method: "POST",
    headers: { "x-company-id": "company-a" },
    body: { expectedVersion: tx.version },
  });
  assert.equal(approve.status, 200, JSON.stringify(approve.body));
  const approved = approve.body.data.transaction;
  const posted = await owner2.request(`/api/transactions/${tx.id}/post`, {
    method: "POST",
    headers: { "x-company-id": "company-a" },
    body: { expectedVersion: approved.version },
  });
  assert.equal(posted.status, 200, JSON.stringify(posted.body));
  assert.equal(posted.body.data.transaction.status, "posted");

  // Third user cannot register after bootstrap.
  const anon = client(base);
  await anon.request("/api/session");
  const registerClosed = await anon.request("/api/auth/register", {
    method: "POST",
    body: { email: "late@example.com", password: bookPw },
  });
  assert.equal(registerClosed.status, 403);
  assert.equal(registerClosed.body.code, "E_AUTH_DENIED");
});
