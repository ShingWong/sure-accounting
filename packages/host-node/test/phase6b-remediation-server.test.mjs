// SPDX-License-Identifier: MIT
// Phase 6B review remediation HTTP server regressions (REV-ACC-6B-001/007/
// 008/011/015/021): malformed JSON/decode/caps/docKind handling, real-MFA AI
// approval, RBAC approval/posting gates, auth-order (no 404 oracle) and email
// recipient restrictions.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { generateTotp } from "@shing.wong/sure-state";
import { applyCoaTemplate, createAccountingStore, initCoreBook, openDriver } from "../dist/index.js";
import { startAccountingServer } from "../dist/server.js";

const here = dirname(fileURLToPath(import.meta.url));
const UI_DIR = resolve(here, "..", "..", "..", "ui", "dist");

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "sure-rev6b-server-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function client(base) {
  const jar = {};
  function cookie() {
    return Object.entries(jar).map(([key, value]) => `${key}=${value}`).join("; ");
  }
  function saveCookies(response) {
    const raw = typeof response.headers.getSetCookie === "function"
      ? response.headers.getSetCookie()
      : response.headers.get("set-cookie") ? [response.headers.get("set-cookie")] : [];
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
      if (options.rawBody !== undefined) {
        headers["content-type"] = "application/json";
      } else if (options.body !== undefined) {
        headers["content-type"] = "application/json";
      }
    }
    const response = await fetch(base + path, {
      method,
      headers,
      ...(options.rawBody !== undefined
        ? { body: options.rawBody }
        : options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
    saveCookies(response);
    const text = await response.text();
    let body;
    try { body = JSON.parse(text); } catch { body = text; }
    return { status: response.status, headers: response.headers, body, text };
  }
  return { request, jar, base };
}

test("REV-ACC-6B-021: HTTP hardening rejects malformed JSON/path params, validates fiscalYear, caps lines before SQL and verifies docType/email route", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "hard.db");
  const previous = {
    sim: process.env.SURE_ACCOUNTING_WORM_SIMULATOR,
    bucket: process.env.SURE_ACCOUNTING_WORM_BUCKET,
    keyDir: process.env.SURE_ACCOUNTING_WORM_KEY_DIR,
    mail: process.env.SURE_ACCOUNTING_MAIL_ENABLED,
    outbox: process.env.SURE_ACCOUNTING_MAIL_OUTBOX_DIR,
  };
  process.env.SURE_ACCOUNTING_WORM_SIMULATOR = "memory";
  process.env.SURE_ACCOUNTING_WORM_BUCKET = "rev6b-http-bucket";
  process.env.SURE_ACCOUNTING_WORM_KEY_DIR = join(dir, "keys");
  process.env.SURE_ACCOUNTING_MAIL_ENABLED = "1";
  process.env.SURE_ACCOUNTING_MAIL_OUTBOX_DIR = join(dir, "outbox");
  t.after(() => {
    for (const [key, value] of [
      ["SURE_ACCOUNTING_WORM_SIMULATOR", previous.sim],
      ["SURE_ACCOUNTING_WORM_BUCKET", previous.bucket],
      ["SURE_ACCOUNTING_WORM_KEY_DIR", previous.keyDir],
      ["SURE_ACCOUNTING_MAIL_ENABLED", previous.mail],
      ["SURE_ACCOUNTING_MAIL_OUTBOX_DIR", previous.outbox],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const driver = await openDriver({ engine: "sqlite", path: dbPath });
  try {
    const init = await initCoreBook(driver, {
      companyId: "default", bookName: "Hard Book", baseCurrency: "USD",
      modules: ["subledgers", "advanced-gl", "ai", "worm", "multi-company"],
      wormEnabled: true, wormMode: "outbox",
    });
    const store = createAccountingStore(driver, { worm: { simulator: "memory", bucket: "rev6b-http-bucket", keyDir: join(dir, "keys"), retentionDays: 30 } });
    await applyCoaTemplate(store, "us-small-business-gaap", { companyId: "default", bookId: init.bookId });
  } finally {
    await driver.close();
  }
  const handle = await startAccountingServer({ uiDir: UI_DIR, path: dbPath, port: 0, noOpen: true });
  t.after(() => handle.close());
  const c = client(handle.uiUrl.replace(/\/$/, ""));
  await c.request("/api/session");
  // Malformed JSON is preserved as 400 E_CLI_ARGS on all seven affected routes.
  const routes = [
    ["/api/customers/missing/archive"],
    ["/api/vendors/missing/archive"],
    ["/api/invoices/missing/approve"],
    ["/api/payment-batches/missing/approve"],
    ["/api/scheduled/run"],
    ["/api/ai/anomalies"],
    ["/api/ai/proposals/missing/approve"],
  ];
  for (const [path] of routes) {
    const res = await c.request(path, { method: "POST", rawBody: "{bad-json" });
    assert.equal(res.status, 400, `${path}: ${res.text}`);
    assert.equal(res.body.code, "E_CLI_ARGS");
  }
  // Malformed percent-encoding path param returns 400 E_CLI_ARGS, not 500.
  const badPath = await c.request("/api/customers/%0A/archive", { method: "POST", body: {} });
  assert.equal(badPath.status, 400, badPath.text);
  assert.equal(badPath.body.code, "E_CLI_ARGS", badPath.text);
  // fiscalYear query validation.
  for (const badYear of ["abcd", "1800", "20266"]) {
    const res = await c.request(`/api/budgets?fiscalYear=${badYear}`);
    assert.equal(res.status, 400, `${badYear}: ${res.text}`);
    assert.equal(res.body.code, "E_CLI_ARGS");
  }
  // Line/split caps trigger before per-line account SQL lookups.
  const manyLines = Array.from({ length: 257 }, () => ({ account: "does-not-exist", amount: "1.00" }));
  for (const path of ["/api/invoices", "/api/bills"]) {
    const res = await c.request(path, {
      method: "POST",
      body: { number: "CAP-1", contactId: "x", issueDate: "2026-01-10", currencyId: "USD", lines: manyLines },
    });
    assert.equal(res.status, 400, `${path}: ${res.text}`);
    assert.match(String(res.body.error), /256 lines/);
  }
  const schedCap = await c.request("/api/scheduled", {
    method: "POST",
    body: { name: "Cap", frequency: "monthly", startDate: "2026-01-01", template: { currencyId: "USD", splits: Array.from({ length: 257 }, () => ({ account: "missing", value: "1.00" })) } },
  });
  assert.equal(schedCap.status, 400, schedCap.text);
  assert.match(String(schedCap.body.error), /2\.\.256/);
  // Setup real customer/invoice via API, then verify docType mismatch and email restriction.
  const cust = await c.request("/api/customers", { method: "POST", body: { name: "Doc Customer", email: "doc@customer.test" } });
  assert.equal(cust.status, 200, JSON.stringify(cust.body));
  const customerId = cust.body.data.customer.id;
  const invRes = await c.request("/api/invoices", {
    method: "POST",
    body: {
      docType: "invoice", number: "DOC-1", contactId: customerId, issueDate: "2026-01-10",
      currencyId: "USD", lines: [{ account: "4020", description: "Service", amount: "10.00" }],
    },
  });
  assert.equal(invRes.status, 200, JSON.stringify(invRes.body));
  const invoiceId = invRes.body.data.invoice.id;
  const wrongGet = await c.request(`/api/bills/${invoiceId}`);
  assert.equal(wrongGet.status, 404, wrongGet.text);
  const wrongApprove = await c.request(`/api/bills/${invoiceId}/approve`, { method: "POST", body: {} });
  assert.equal(wrongApprove.status, 404, wrongApprove.text);
  const wrongEmail = await c.request(`/api/bills/${invoiceId}/email`, { method: "POST", body: {} });
  assert.equal(wrongEmail.status, 400, wrongEmail.text);
  assert.match(String(wrongEmail.body.error), /invoices/i);
  // Approve and email with CRLF rejected.
  assert.equal((await c.request(`/api/invoices/${invoiceId}/approve`, { method: "POST", body: {} })).status, 200);
  const crlf = await c.request(`/api/invoices/${invoiceId}/email`, {
    method: "POST",
    body: { from: "billing@example.test", to: "doc@customer.test", subject: "Hi\r\nBcc: evil@example.test" },
  });
  assert.equal(crlf.status, 400, crlf.text);
  assert.equal(crlf.body.code, "E_CLI_ARGS");
});

test("REV-ACC-6B-001/007/008/011/015: auth-active HTTP real-MFA AI approval, RBAC gates, auth order and recipient restriction", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "auth.db");
  const previousKey = process.env.SURE_ACCOUNTING_MFA_KEY;
  const previousMail = process.env.SURE_ACCOUNTING_MAIL_ENABLED;
  const previousOutbox = process.env.SURE_ACCOUNTING_MAIL_OUTBOX_DIR;
  process.env.SURE_ACCOUNTING_MFA_KEY = randomBytes(32).toString("hex");
  process.env.SURE_ACCOUNTING_MAIL_ENABLED = "1";
  process.env.SURE_ACCOUNTING_MAIL_OUTBOX_DIR = join(dir, "outbox");
  t.after(() => {
    for (const [key, value] of [
      ["SURE_ACCOUNTING_MFA_KEY", previousKey],
      ["SURE_ACCOUNTING_MAIL_ENABLED", previousMail],
      ["SURE_ACCOUNTING_MAIL_OUTBOX_DIR", previousOutbox],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const ownerEmail = "r6-http-owner@example.test";
  const ownerPw = "OwnerHttp1A";
  const handle = await startAccountingServer({
    uiDir: UI_DIR, path: dbPath, port: 0, noOpen: true,
    modules: ["multi-company", "auth", "subledgers", "advanced-gl", "ai"],
    adminEmail: ownerEmail, adminPassword: ownerPw, legalName: "HTTP Auth Co",
  });
  t.after(() => handle.close());
  const base = handle.uiUrl.replace(/\/$/, "");
  const seedDriver = await openDriver({ engine: "sqlite", path: dbPath });
  try {
    await seedDriver.execute("UPDATE users SET is_system_admin = 1 WHERE email = ?", [ownerEmail]);
  } finally {
    await seedDriver.close();
  }
  const owner = client(base);
  await owner.request("/api/session");
  const ownerLogin = await owner.request("/api/auth/login", { method: "POST", body: { email: ownerEmail, password: ownerPw } });
  assert.equal(ownerLogin.status, 200, JSON.stringify(ownerLogin.body));
  assert.equal(ownerLogin.body.data.authenticated, true);
  assert.equal(ownerLogin.body.data.user.mfaAuthenticated, false);
  const coa = await owner.request("/api/coa/apply", { method: "POST", body: { templateId: "us-small-business-gaap" } });
  assert.equal(coa.status, 200, JSON.stringify(coa.body));
  // Create controller and clerk users through owner roster.
  const controllerEmail = "r6-http-controller@example.test";
  const controllerPw = "ControllerHttp1A";
  const clerkEmail = "r6-http-clerk@example.test";
  const clerkPw = "ClerkHttp1A";
  for (const [email, password, role] of [
    [controllerEmail, controllerPw, "controller"],
    [clerkEmail, clerkPw, "ap_ar_clerk"],
  ]) {
    const created = await owner.request("/api/roster", {
      method: "POST", body: { email, password, role, displayName: role },
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
  }
  const clerk = client(base);
  await clerk.request("/api/session");
  assert.equal((await clerk.request("/api/auth/login", { method: "POST", body: { email: clerkEmail, password: clerkPw } })).status, 200);
  const controller = client(base);
  await controller.request("/api/session");
  const controllerLogin = await controller.request("/api/auth/login", { method: "POST", body: { email: controllerEmail, password: controllerPw } });
  assert.equal(controllerLogin.status, 200, JSON.stringify(controllerLogin.body));
  assert.equal(controllerLogin.body.data.user.mfaAuthenticated, false);

  // Auth order: unauthenticated missing invoice is 401 not 404; clerk missing post is 403 not 404.
  const anon = client(base);
  await anon.request("/api/session");
  const anonPost = await anon.request("/api/invoices/missing-id/post", { method: "POST", body: {} });
  assert.equal(anonPost.status, 401, anonPost.text);
  const clerkPostMissing = await clerk.request("/api/invoices/missing-id/post", { method: "POST", body: {} });
  assert.equal(clerkPostMissing.status, 403, clerkPostMissing.text);
  assert.equal(clerkPostMissing.body.code, "E_AUTH_DENIED");
  const clerkApproveMissing = await clerk.request("/api/invoices/missing-id/approve", { method: "POST", body: {} });
  assert.equal(clerkApproveMissing.status, 403, clerkApproveMissing.text);
  assert.equal(clerkApproveMissing.body.code, "E_AUTH_DENIED");
  // Transaction action routes authorize role/company before target lookup (403 not 404).
  const anonTxApprove = await anon.request("/api/transactions/missing-tx/approve", { method: "POST", body: {} });
  assert.equal(anonTxApprove.status, 401, anonTxApprove.text);
  assert.equal(anonTxApprove.body.code, "E_AUTH_UNAUTHENTICATED");
  for (const action of ["approve", "post", "reverse"]) {
    const denied = await clerk.request(`/api/transactions/missing-tx/${action}`, { method: "POST", body: {} });
    assert.equal(denied.status, 403, `${action}: ${denied.text}`);
    assert.equal(denied.body.code, "E_AUTH_DENIED");
  }
  // clerk has journal:draft, so authorized void reaches the missing target as 404.
  const clerkVoidMissing = await clerk.request("/api/transactions/missing-tx/void", { method: "POST", body: {} });
  assert.equal(clerkVoidMissing.status, 404, clerkVoidMissing.text);
  assert.equal(clerkVoidMissing.body.code, "E_TX_NOT_FOUND");
  const controllerMissingPost = await controller.request("/api/transactions/missing-tx/post", { method: "POST", body: {} });
  assert.equal(controllerMissingPost.status, 404, controllerMissingPost.text);
  assert.equal(controllerMissingPost.body.code, "E_TX_NOT_FOUND");

  // AI proposal created by clerk; password-only controller (no MFA) cannot approve.
  const customer = await clerk.request("/api/customers", { method: "POST", body: { name: "HTTP Cust", email: "cust@http.test" } });
  assert.equal(customer.status, 200, JSON.stringify(customer.body));
  const customerId = customer.body.data.customer.id;
  const aiIngest = await clerk.request("/api/ai/ingest", {
    method: "POST",
    body: { filename: "http.txt", mimeType: "text/plain", content: "Vendor: HTTP Vendor\nDate: 2026-03-05\nTotal: 20.00\nAccount: 5100\n" },
  });
  assert.equal(aiIngest.status, 200, JSON.stringify(aiIngest.body));
  const proposalId = aiIngest.body.data.proposal.id;
  const noMfaAi = await controller.request(`/api/ai/proposals/${proposalId}/approve`, { method: "POST", body: { post: false } });
  assert.equal(noMfaAi.status, 401, noMfaAi.text);
  assert.equal(noMfaAi.body.code, "E_MFA_REQUIRED");
  // Enroll + confirm TOTP for controller; session becomes mfaAuthenticated, approval succeeds.
  const enroll = await controller.request("/api/mfa/enroll", { method: "POST", body: {} });
  assert.equal(enroll.status, 200, JSON.stringify(enroll.body));
  const confirm = await controller.request("/api/mfa/confirm", {
    method: "POST", body: { code: generateTotp(enroll.body.data.secret, { time: Date.now() }) },
  });
  assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
  // ConfirmMfa revokes sibling sessions but keeps current token? Fetch current session status.
  const sessionAfterConfirm = await controller.request("/api/session");
  assert.equal(sessionAfterConfirm.status, 200, JSON.stringify(sessionAfterConfirm.body));
  assert.equal(sessionAfterConfirm.body.data.authenticated, true);
  assert.equal(sessionAfterConfirm.body.data.user.mfaAuthenticated, true);
  const approvedAi = await controller.request(`/api/ai/proposals/${proposalId}/approve`, { method: "POST", body: { post: false } });
  assert.equal(approvedAi.status, 200, approvedAi.text);
  assert.equal(approvedAi.body.data.proposal.status, "approved");

  // Invoice workflow RBAC + SoD: clerk creates; clerk approval/post denied; owner approves/posts owner-other doc.
  const inv = await clerk.request("/api/invoices", {
    method: "POST",
    body: { docType: "invoice", number: "HTTP-INV-1", contactId: customerId, issueDate: "2026-01-10", currencyId: "USD", lines: [{ account: "4020", description: "Service", amount: "10.00" }] },
  });
  assert.equal(inv.status, 200, JSON.stringify(inv.body));
  const invoiceId = inv.body.data.invoice.id;
  const clerkApprove = await clerk.request(`/api/invoices/${invoiceId}/approve`, { method: "POST", body: {} });
  assert.equal(clerkApprove.status, 403, clerkApprove.text);
  assert.equal(clerkApprove.body.code, "E_AUTH_DENIED");
  const ownerApprove = await owner.request(`/api/invoices/${invoiceId}/approve`, { method: "POST", body: {} });
  assert.equal(ownerApprove.status, 200, ownerApprove.text);
  const clerkPost = await clerk.request(`/api/invoices/${invoiceId}/post`, { method: "POST", body: {} });
  assert.equal(clerkPost.status, 403, clerkPost.text);
  const ownerPost = await owner.request(`/api/invoices/${invoiceId}/post`, { method: "POST", body: {} });
  assert.equal(ownerPost.status, 200, ownerPost.text);
  // GL-posting routes require journal:post upfront.
  for (const [path, body] of [
    ["/api/payments", { invoiceId, paymentDate: "2026-01-15" }],
    ["/api/payment-batches/x/post", {}],
    ["/api/fx/revalue", { asOf: "2026-01-31", baseCurrency: "USD" }],
    ["/api/scheduled/run", { asOf: "2026-01-31" }],
  ]) {
    const denied = await clerk.request(path, { method: "POST", body });
    assert.equal(denied.status, 403, `${path}: ${denied.text}`);
    assert.equal(denied.body.code, "E_AUTH_DENIED");
  }
  // Email recipient restriction: clerk cannot relay to arbitrary recipient; CRLF rejected; registered email accepted.
  await owner.request("/api/customers", { method: "POST", body: { name: "Email Customer", email: "customer@http.test" } });
  const emailCustomerId = (await owner.request("/api/customers")).body.data.customers.find((row) => row.name === "Email Customer").id;
  const eInv = await clerk.request("/api/invoices", {
    method: "POST",
    body: { docType: "invoice", number: "HTTP-EMAIL-1", contactId: emailCustomerId, issueDate: "2026-01-10", currencyId: "USD", lines: [{ account: "4020", description: "Service", amount: "10.00" }] },
  });
  const eInvId = eInv.body.data.invoice.id;
  await owner.request(`/api/invoices/${eInvId}/approve`, { method: "POST", body: {} });
  const relay = await clerk.request(`/api/invoices/${eInvId}/email`, {
    method: "POST", body: { from: "billing@http.test", to: "victim@elsewhere.test" },
  });
  assert.equal(relay.status, 403, relay.text);
  assert.equal(relay.body.code, "E_AUTH_DENIED");
  const crlf = await clerk.request(`/api/invoices/${eInvId}/email`, {
    method: "POST", body: { from: "billing@http.test", to: "customer@http.test", subject: "Hi\r\nX: y" },
  });
  assert.equal(crlf.status, 400, crlf.text);
  const allowed = await clerk.request(`/api/invoices/${eInvId}/email`, {
    method: "POST", body: { from: "billing@http.test", to: "customer@http.test" },
  });
  assert.equal(allowed.status, 200, allowed.text);
  assert.equal(allowed.body.data.subject, "Invoice HTTP-EMAIL-1");
  const ownerRelay = await owner.request(`/api/invoices/${eInvId}/email`, {
    method: "POST", body: { from: "billing@http.test", to: "other@elsewhere.test" },
  });
  assert.equal(ownerRelay.status, 200, ownerRelay.text);
});
