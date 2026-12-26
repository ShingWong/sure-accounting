// SPDX-License-Identifier: MIT
// Self-service password change API: current-password verification, policy
// validation, CSRF/session checks, current-session retention and other-session
// revocation.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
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
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-password-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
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

async function loginClient(base, email, password) {
  const c = client(base);
  await c.request("/api/session");
  const response = await c.request("/api/auth/login", {
    method: "POST",
    body: { email, password },
  });
  return { client: c, response };
}

test("password change verifies current password, enforces policy and revokes other sessions", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "password.db");
  const email = "password-user@example.test";
  const original = "Original-Pass1";
  const replacement = "Replacement-Pass2";

  const driver = await openDriver({ engine: "sqlite", path: dbPath });
  await initCoreBook(driver, {
    modules: ["auth", "multi-company"],
    companyId: "default",
    legalName: "Password Test Co",
  });
  const auth = await createAccountingAuth({ driver });
  const registered = await auth.register(email, original);
  await auth.assignRole({ companyId: "default", userId: registered.identity.id, role: "company_owner" });
  await driver.close();

  const handle = await startAccountingServer({ uiDir: UI_DIR, path: dbPath, port: 0, noOpen: true });
  t.after(() => handle.close());
  const base = handle.uiUrl.replace(/\/$/, "");

  const first = await loginClient(base, email, original);
  assert.equal(first.response.status, 200, JSON.stringify(first.response.body));
  assert.equal(first.response.body.data.authenticated, true);
  const second = await loginClient(base, email, original);
  assert.equal(second.response.status, 200, JSON.stringify(second.response.body));

  const missingCurrent = await first.client.request("/api/auth/password", {
    method: "POST",
    body: { currentPassword: "", newPassword: replacement },
  });
  assert.equal(missingCurrent.status, 400);
  assert.equal(missingCurrent.body.code, "E_CLI_ARGS");

  const wrongCurrent = await first.client.request("/api/auth/password", {
    method: "POST",
    body: { currentPassword: "Wrong-Pass9", newPassword: replacement },
  });
  assert.equal(wrongCurrent.status, 401);
  assert.equal(wrongCurrent.body.code, "E_AUTH_UNAUTHENTICATED");

  const weak = await first.client.request("/api/auth/password", {
    method: "POST",
    body: { currentPassword: original, newPassword: "lowercase-only" },
  });
  assert.equal(weak.status, 400);
  assert.equal(weak.body.code, "E_CLI_ARGS");

  const same = await first.client.request("/api/auth/password", {
    method: "POST",
    body: { currentPassword: original, newPassword: original },
  });
  assert.equal(same.status, 400);
  assert.equal(same.body.code, "E_CLI_ARGS");

  const noCsrf = await first.client.request("/api/auth/password", {
    method: "POST",
    csrf: false,
    body: { currentPassword: original, newPassword: replacement },
  });
  assert.equal(noCsrf.status, 403);
  assert.equal(noCsrf.body.code, "E_AUTH_DENIED");

  const changed = await first.client.request("/api/auth/password", {
    method: "POST",
    body: { currentPassword: original, newPassword: replacement },
  });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.equal(changed.body.data.authenticated, true);
  assert.equal(typeof changed.body.data.csrfToken, "string");

  const currentStillValid = await first.client.request("/api/session");
  assert.equal(currentStillValid.status, 200);
  assert.equal(currentStillValid.body.data.authenticated, true);

  const otherRevoked = await second.client.request("/api/session");
  assert.equal(otherRevoked.status, 200);
  assert.equal(otherRevoked.body.data.authenticated, false);

  const oldLogin = await loginClient(base, email, original);
  assert.equal(oldLogin.response.status, 401);
  assert.equal(oldLogin.response.body.code, "E_AUTH_UNAUTHENTICATED");

  const newLogin = await loginClient(base, email, replacement);
  assert.equal(newLogin.response.status, 200, JSON.stringify(newLogin.response.body));
  assert.equal(newLogin.response.body.data.authenticated, true);
});
