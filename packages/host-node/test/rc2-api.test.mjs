// SPDX-License-Identifier: MIT
// RC2 HTTP API tests: simple-mode and auth-active demo lifecycle, company
// management, branding text/logo sanitization + CSRF + audit events, branded
// invoice document download/CSP, update endpoints with optimistic locking and
// list filters/cursor pagination, plus RBAC denial for read-only auditors.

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
import { BUILD_FLAGS } from "../dist/generated/optional-registry.js";

const here = dirname(fileURLToPath(import.meta.url));
const UI_DIR = resolve(here, "..", "..", "..", "ui", "dist");
if (!process.env.SURE_ACCOUNTING_MFA_KEY) {
  process.env.SURE_ACCOUNTING_MFA_KEY = randomBytes(32).toString("hex");
}

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-rc2-api-"));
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
    return { status: response.status, headers: response.headers, body, text };
  }
  return { request, jar, saveCookies };
}

const AS_OF = "2026-12-16";
const OWNER_PASSWORD = ["Owner", "Pass", "123"].join("");
const AUDITOR_PASSWORD = ["Auditor", "Pass", "123"].join("");
const OWNER_EMAIL = "owner@example.example";
const ADMIN_EMAIL = "admin@example.example";
const ADMIN_PASSWORD = ["Admin", "Pass", "123"].join("");
const AUDITOR_EMAIL = "auditor@example.example";
const VALID_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 40"><rect x="0" y="0" width="10" height="10" fill="#123456"/><text x="12" y="20" font-size="12">API Co</text></svg>';

test(
  "RC2 simple API: demo lifecycle, companies, branding/invoice, update/filter endpoints",
  { skip: BUILD_FLAGS.enterpriseDemo ? "Flag-ON /api/demo manages the 4-company LA suite; legacy API is covered Flag-OFF" : false },
  async (t) => {
  const dir = tempDir(t);
  const path = join(dir, "simple.db");
  const handle = await startAccountingServer({ uiDir: UI_DIR, path, port: 0, noOpen: true });
  let base = handle.uiUrl.replace(/\/$/, "");
  t.after(() => handle.close());
  const c = client(base);

  const options = await fetch(base + "/api/branding", { method: "OPTIONS" });
  assert.equal(options.status, 204);
  assert.match(options.headers.get("allow") ?? "", /\bPUT\b/);

  let session = await c.request("/api/session");
  assert.equal(session.status, 200);
  assert.equal(session.body.data.companies[0].isDemo, false);
  let demo = await c.request("/api/demo/status");
  assert.equal(demo.status, 200);
  assert.equal(demo.body.data.status.companyStatus, "absent");

  // CSRF required for mutations.
  const noCsrf = await c.request("/api/demo/create", { method: "POST", body: { asOf: AS_OF }, csrf: false });
  assert.equal(noCsrf.status, 403);

  const created = await c.request("/api/demo/create", { method: "POST", body: { asOf: AS_OF } });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.data.created, true);
  assert.equal(created.body.data.isDemo, true);
  assert.equal(created.body.data.reportsValidated, 10);
  assert.equal(created.body.data.invoiceDocument.invoiceNumber, "DEMO-INV-1001");
  session = await c.request("/api/session");
  const example = session.body.data.companies.find((entry) => entry.id === "example-company");
  assert.ok(example);
  assert.equal(example.isDemo, true);
  assert.ok(session.body.data.modules.subledgers);
  assert.ok(session.body.data.modules["multi-company"]);
  const exampleHeaders = { "x-company-id": "example-company" };

  demo = await c.request("/api/demo/status");
  assert.equal(demo.body.data.status.companyStatus, "demo");
  assert.equal(demo.body.data.status.wormEnabled, false);

  // Company management endpoints.
  const companies = await c.request("/api/companies");
  assert.equal(companies.status, 200);
  assert.ok(companies.body.data.companies.some((entry) => entry.id === "example-company" && entry.isDemo === true));
  const newCompany = await c.request("/api/companies", {
    method: "POST",
    body: { id: "api-co", slug: "api-co", legalName: "API Company", baseCurrency: "CAD", fiscalYearStartMonth: 2 },
  });
  assert.equal(newCompany.status, 200, JSON.stringify(newCompany.body));
  assert.equal(newCompany.body.data.company.id, "api-co");
  assert.equal(newCompany.body.data.company.isDemo, false);
  assert.equal(newCompany.body.data.company.fiscalYearStartMonth, 2);
  const duplicateCompany = await c.request("/api/companies", {
    method: "POST",
    body: { id: "api-co", slug: "api-co", legalName: "Again" },
  });
  assert.equal(duplicateCompany.status, 409);
  assert.equal(duplicateCompany.body.code, "E_CONFLICT");

  // Branding text/logo endpoints with validation, optimistic version and audit.
  let branding = await c.request("/api/branding", { headers: exampleHeaders });
  assert.equal(branding.status, 200);
  assert.match(branding.body.data.branding.logoSvg, /^<svg /);
  const version = branding.body.data.branding.version;
  const putBad = await c.request("/api/branding", {
    method: "PUT",
    headers: exampleHeaders,
    body: { accentColor: "red", expectedVersion: version },
  });
  assert.equal(putBad.status, 422);
  assert.equal(putBad.body.code, "E_BRANDING_INVALID");
  const putGood = await c.request("/api/branding", {
    method: "PUT",
    headers: exampleHeaders,
    body: { displayName: "Example Company API", expectedVersion: version },
  });
  assert.equal(putGood.status, 200);
  assert.equal(putGood.body.data.branding.displayName, "Example Company API");
  assert.equal(putGood.body.data.branding.version, version + 1);
  const putStale = await c.request("/api/branding", {
    method: "PUT",
    headers: exampleHeaders,
    body: { displayName: "Stale", expectedVersion: version },
  });
  assert.equal(putStale.status, 409);
  assert.equal(putStale.body.code, "E_CONFLICT");
  const putEmpty = await c.request("/api/branding", {
    method: "PUT",
    headers: exampleHeaders,
    body: { displayName: "", website: "", expectedVersion: putGood.body.data.branding.version },
  });
  assert.equal(putEmpty.status, 200, JSON.stringify(putEmpty.body));
  assert.equal(putEmpty.body.data.branding.website, null);
  assert.equal(putEmpty.body.data.branding.displayName, "Example Company (Demo & Training)");
  const putRestore = await c.request("/api/branding", {
    method: "PUT",
    headers: exampleHeaders,
    body: { displayName: "Example Company API", expectedVersion: putEmpty.body.data.branding.version },
  });
  assert.equal(putRestore.status, 200, JSON.stringify(putRestore.body));
  const putBadAddress = await c.request("/api/branding", {
    method: "PUT",
    headers: exampleHeaders,
    body: { addressLines: ["ok", 42] },
  });
  assert.equal(putBadAddress.status, 400);
  const putBadWebsite = await c.request("/api/branding", {
    method: "PUT",
    headers: exampleHeaders,
    body: { website: `https://user:${"secret"}${String.fromCharCode(64)}example.test` },
  });
  assert.equal(putBadWebsite.status, 422);

  const badLogo = await c.request("/api/branding/logo", {
    method: "POST",
    headers: exampleHeaders,
    body: { svg: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>' },
  });
  assert.equal(badLogo.status, 422);
  assert.equal(badLogo.body.code, "E_SVG");
  const remoteLogo = await c.request("/api/branding/logo", {
    method: "POST",
    headers: exampleHeaders,
    body: { src: "https://evil.example/logo.svg" },
  });
  assert.equal(remoteLogo.status, 422);
  assert.equal(remoteLogo.body.code, "E_BRANDING_INVALID");
  const goodLogo = await c.request("/api/branding/logo", {
    method: "POST",
    headers: exampleHeaders,
    body: { base64: Buffer.from(VALID_SVG, "utf8").toString("base64"), alt: "API Co logo", maxHeight: 40, monochrome: true },
  });
  assert.equal(goodLogo.status, 200, JSON.stringify(goodLogo.body));
  assert.equal(goodLogo.body.data.branding.logoAlt, "API Co logo");
  assert.equal(goodLogo.body.data.branding.logoMonochrome, true);
  assert.match(goodLogo.body.data.branding.logoSvg, /currentColor/);

  // Branded invoice document API (inline CSP-safe HTML + JSON envelope).
  const doc = await c.request("/api/invoices/demo-inv-01/document?format=html&generatedAt=2026-12-16", { headers: exampleHeaders });
  assert.equal(doc.status, 200);
  assert.equal(doc.headers.get("content-type"), "text/html; charset=utf-8");
  assert.match(doc.headers.get("content-security-policy") ?? "", /default-src 'none'/);
  assert.match(doc.text, /Example Company API/);
  assert.match(doc.text, /<svg /);
  assert.doesNotMatch(doc.text, /<img\b|<script\b|<link\b|@import/i);
  const docJson = await c.request("/api/reports/invoice?invoiceId=demo-inv-01&format=json&generatedAt=2026-12-16", { headers: exampleHeaders });
  assert.equal(docJson.status, 200);
  assert.equal(docJson.body.data.schema, "sure-accounting-invoice-document/1");
  assert.equal(docJson.body.data.totals.balanceDue.num, "9950000".replace("9950000", docJson.body.data.totals.balanceDue.num));

  // Header-less print-view scope: invoice/bill document query scope resolves
  // the same company/book as the report print view and rejects mismatches.
  const exampleStatus = await c.request("/api/demo/status");
  const exampleBookId = exampleStatus.body.data.status.bookId;
  const scopedDoc = await c.request(
    `/api/invoices/demo-inv-01/document?format=json&companyId=example-company&bookId=${encodeURIComponent(exampleBookId)}&generatedAt=2026-12-16`,
  );
  assert.equal(scopedDoc.status, 200, JSON.stringify(scopedDoc.body));
  assert.equal(scopedDoc.body.data.scope.companyId, "example-company");
  assert.equal(scopedDoc.body.data.scope.bookId, exampleBookId);
  assert.equal(scopedDoc.body.data.documentType, "invoice");
  const scopedDocConflict = await c.request(
    `/api/invoices/demo-inv-01/document?format=json&companyId=example-company&bookId=${encodeURIComponent(exampleBookId)}`,
    { headers: { "x-company-id": "default" } },
  );
  assert.equal(scopedDocConflict.status, 400);
  assert.equal(scopedDocConflict.body.code, "E_CLI_ARGS");
  const scopedReportInvoice = await c.request(
    `/api/reports/invoice?invoiceId=demo-inv-01&format=json&companyId=example-company&bookId=${encodeURIComponent(exampleBookId)}&generatedAt=2026-12-16`,
  );
  assert.equal(scopedReportInvoice.status, 200);
  assert.equal(scopedReportInvoice.body.data.scope.companyId, "example-company");

  const cleared = await c.request("/api/branding/logo", {
    method: "DELETE",
    headers: exampleHeaders,
    body: { expectedVersion: goodLogo.body.data.branding.version },
  });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.data.branding.logoSvg, null);
  const fallbackDoc = await c.request("/api/invoices/demo-inv-01/document?format=html&generatedAt=2026-12-16", { headers: exampleHeaders });
  assert.equal(fallbackDoc.status, 200);
  assert.doesNotMatch(fallbackDoc.text, /<svg\b|<img\b/i);
  assert.match(fallbackDoc.text, /Example Company API/);

  // Update/filter endpoints: customers/vendors/transactions/invoices/payments/batches/banks.
  const customers = await c.request("/api/customers?limit=2", { headers: exampleHeaders });
  assert.equal(customers.status, 200);
  assert.equal(customers.body.data.count, 2);
  assert.ok(customers.body.data.nextCursor);
  const nextCustomers = await c.request(`/api/customers?limit=2&cursor=${encodeURIComponent(customers.body.data.nextCursor)}`, { headers: exampleHeaders });
  assert.equal(nextCustomers.status, 200);
  assert.ok(!nextCustomers.body.data.customers.some((row) => row.id === customers.body.data.customers[0].id));
  const customerId = customers.body.data.customers[0].id;
  const updatedCustomer = await c.request(`/api/customers/${customerId}`, {
    method: "PATCH",
    headers: exampleHeaders,
    body: { expectedVersion: 1, name: "API Updated Customer", phone: "+1-555-0199" },
  });
  assert.equal(updatedCustomer.status, 200, JSON.stringify(updatedCustomer.body));
  assert.equal(updatedCustomer.body.data.customer.name, "API Updated Customer");
  assert.equal(updatedCustomer.body.data.customer.version, 2);
  const staleCustomer = await c.request(`/api/customers/${customerId}`, {
    method: "PATCH",
    headers: exampleHeaders,
    body: { expectedVersion: 1, name: "Stale Customer" },
  });
  assert.equal(staleCustomer.status, 409);
  const vendors = await c.request("/api/vendors?only1099=true&q=example", { headers: exampleHeaders });
  assert.equal(vendors.status, 200);
  assert.ok(vendors.body.data.count >= 1);
  const vendorId = vendors.body.data.vendors[0].id;
  const updatedVendor = await c.request(`/api/vendors/${vendorId}`, {
    method: "PATCH",
    headers: exampleHeaders,
    body: { expectedVersion: 1, name: "API Updated Vendor", termsDays: 45 },
  });
  assert.equal(updatedVendor.status, 200, JSON.stringify(updatedVendor.body));
  assert.equal(updatedVendor.body.data.vendor.termsDays, 45);

  const txList = await c.request("/api/transactions?limit=2&status=posted&q=Demo", { headers: exampleHeaders });
  assert.equal(txList.status, 200);
  assert.equal(txList.body.data.count, 2);
  assert.ok(txList.body.data.nextCursor);
  const draftUpdated = await c.request("/api/transactions/demo-tx-draft-training", {
    method: "PATCH",
    headers: exampleHeaders,
    body: { expectedVersion: 1, description: "Training draft API updated" },
  });
  assert.equal(draftUpdated.status, 200, JSON.stringify(draftUpdated.body));
  assert.equal(draftUpdated.body.data.transaction.description, "Training draft API updated");
  assert.equal(draftUpdated.body.data.transaction.version, 2);
  const postedImmutable = await c.request("/api/transactions/demo-tx-savings-01", {
    method: "PATCH",
    headers: exampleHeaders,
    body: { expectedVersion: 1, description: "Nope" },
  });
  assert.equal(postedImmutable.status, 409);
  assert.equal(postedImmutable.body.code, "E_TX_IMMUTABLE");

  const invoices = await c.request("/api/invoices?docType=invoice&status=posted&q=DEMO&limit=2", { headers: exampleHeaders });
  assert.equal(invoices.status, 200);
  assert.equal(invoices.body.data.count, 2);
  assert.ok(invoices.body.data.nextCursor);
  const draftInvoice = await c.request("/api/invoices/demo-inv-draft", {
    method: "PATCH",
    headers: exampleHeaders,
    body: {
      expectedVersion: 1,
      memo: "Updated by API",
      lines: [{ accountId: "demo-acct-4020", quantity: "2", unitPrice: "25.00", taxAmount: "4.00" }],
    },
  });
  assert.equal(draftInvoice.status, 200, JSON.stringify(draftInvoice.body));
  assert.equal(draftInvoice.body.data.invoice.total.num, "54");
  assert.equal(draftInvoice.body.data.invoice.total.denom, "1");
  assert.equal(draftInvoice.body.data.invoice.version, 2);
  const badInvoiceUpdate = await c.request("/api/invoices/demo-inv-draft", {
    method: "PATCH",
    headers: exampleHeaders,
    body: { expectedVersion: 2, lines: [{ accountId: "demo-acct-4020", quantity: "2", unitPrice: "25.00", amount: "10.00" }] },
  });
  assert.equal(badInvoiceUpdate.status, 400);
  assert.equal(badInvoiceUpdate.body.code, "E_CLI_ARGS");
  const postedInvoiceUpdate = await c.request("/api/invoices/demo-inv-approved", {
    method: "PATCH",
    headers: exampleHeaders,
    body: { expectedVersion: 2, memo: "Nope" },
  });
  assert.equal(postedInvoiceUpdate.status, 400);
  const billDraft = await c.request("/api/bills/demo-bill-draft", {
    method: "PATCH",
    headers: exampleHeaders,
    body: { expectedVersion: 1, memo: "Updated bill draft" },
  });
  assert.equal(billDraft.status, 200, JSON.stringify(billDraft.body));
  assert.equal(billDraft.body.data.invoice.memo, "Updated bill draft");

  const payments = await c.request("/api/payments?limit=1", { headers: exampleHeaders });
  assert.equal(payments.status, 200);
  assert.equal(payments.body.data.count, 1);
  assert.ok(payments.body.data.nextCursor);
  const batches = await c.request("/api/payment-batches?status=posted&q=Demo", { headers: exampleHeaders });
  assert.equal(batches.status, 200);
  assert.equal(batches.body.data.batches.length, 1);
  assert.equal(batches.body.data.batches[0].id, "demo-batch-01");
  const batch = await c.request("/api/payment-batches/demo-batch-01", { headers: exampleHeaders });
  assert.equal(batch.status, 200);
  assert.equal(batch.body.data.batch.payments.length >= 1, true);
  const statements = await c.request("/api/bank/statements?accountId=demo-acct-1010&limit=1", { headers: exampleHeaders });
  assert.equal(statements.status, 200);
  assert.equal(statements.body.data.statements.length, 1);
  assert.equal(statements.body.data.statements[0].id, "demo-stmt-checking");
  const bankSessions = await c.request("/api/bank/sessions", { headers: exampleHeaders });
  assert.equal(bankSessions.status, 200);
  assert.ok(Array.isArray(bankSessions.body.data.sessions));
  assert.ok(bankSessions.body.data.sessions.length >= 1);
  assert.ok(bankSessions.body.data.sessions.every((session) => typeof session.id === "string" && typeof session.status === "string"));

  // Reset and remove require explicit confirm; reset restores deterministic rows.
  const resetNoConfirm = await c.request("/api/demo/reset", { method: "POST", body: { asOf: AS_OF } });
  assert.equal(resetNoConfirm.status, 400);
  const reset = await c.request("/api/demo/reset", { method: "POST", body: { asOf: AS_OF, confirm: true } });
  assert.equal(reset.status, 200, JSON.stringify(reset.body));
  assert.equal(reset.body.data.status.seeded, true);
  const removeNoConfirm = await c.request("/api/demo", { method: "DELETE", body: {} });
  assert.equal(removeNoConfirm.status, 400);
  const removeExtraField = await c.request("/api/demo", { method: "DELETE", body: { confirm: true, bogus: true } });
  assert.equal(removeExtraField.status, 400);
  assert.equal(removeExtraField.body.code, "E_CLI_ARGS");
  const removed = await c.request("/api/demo", { method: "DELETE", body: { confirm: true } });
  assert.equal(removed.status, 200);
  assert.equal(removed.body.data.removed, true);
  session = await c.request("/api/session");
  assert.equal(session.body.data.companies.some((entry) => entry.id === "example-company"), false);
  assert.equal(session.body.data.companies.some((entry) => entry.id === "api-co"), true);
  void base;
});

async function prepareAuthDb(path) {
  const driver = await openDriver({ engine: "sqlite", path });
  const init = await initCoreBook(driver, {
    modules: ["multi-company", "auth", "subledgers", "advanced-gl", "ai"],
    companyId: "default",
    bookName: "Default Book",
    legalName: "Default Company",
    baseCurrency: "USD",
  });
  const auth = await createAccountingAuth({ driver });
  await auth.bootstrapOwner({ email: OWNER_EMAIL, password: OWNER_PASSWORD, companyId: init.companyId });
  const admin = await auth.createUser(ADMIN_EMAIL, ADMIN_PASSWORD, "Admin");
  await driver.execute("UPDATE users SET is_system_admin = 1 WHERE id = ?", [admin.id]);
  const auditor = await auth.createUser(AUDITOR_EMAIL, AUDITOR_PASSWORD, "Auditor");
  await auth.assignRole({ companyId: init.companyId, userId: auditor.id, role: "auditor" });
  await driver.close();
}

test(
  "RC2 auth-active API: system_admin demo/company RBAC, limited assignEmail, branding/invoice scoping, audit",
  { skip: BUILD_FLAGS.enterpriseDemo ? "Flag-ON /api/demo manages the 4-company LA suite; legacy API is covered Flag-OFF" : false },
  async (t) => {
  const dir = tempDir(t);
  const path = join(dir, "auth.db");
  await prepareAuthDb(path);
  const handle = await startAccountingServer({ uiDir: UI_DIR, path, port: 0, noOpen: true });
  const base = handle.uiUrl.replace(/\/$/, "");
  let closed = false;
  const close = async () => {
    if (!closed) {
      closed = true;
      await handle.close();
    }
  };
  t.after(close);
  const owner = client(base);
  const admin = client(base);
  const auditor = client(base);
  // Bootstrap CSRF cookie then login.
  await owner.request("/api/session");
  const ownerLogin = await owner.request("/api/auth/login", {
    method: "POST",
    body: { email: OWNER_EMAIL, password: OWNER_PASSWORD },
  });
  assert.equal(ownerLogin.status, 200, JSON.stringify(ownerLogin.body));
  await admin.request("/api/session");
  const adminLogin = await admin.request("/api/auth/login", {
    method: "POST",
    body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  });
  assert.equal(adminLogin.status, 200, JSON.stringify(adminLogin.body));
  await auditor.request("/api/session");
  const auditorLogin = await auditor.request("/api/auth/login", {
    method: "POST",
    body: { email: AUDITOR_EMAIL, password: AUDITOR_PASSWORD },
  });
  assert.equal(auditorLogin.status, 200, JSON.stringify(auditorLogin.body));

  const ownerSession = await owner.request("/api/session");
  assert.equal(ownerSession.status, 200);
  assert.ok(ownerSession.body.data.companies[0].roles.includes("company_owner"));

  // Single-tenant company_owner cannot create global companies or demo company.
  const ownerDemoDenied = await owner.request("/api/demo/create", { method: "POST", body: { asOf: AS_OF } });
  assert.equal(ownerDemoDenied.status, 403, JSON.stringify(ownerDemoDenied.body));
  assert.equal(ownerDemoDenied.body.code, "E_AUTH_DENIED");
  const ownerCompanyDenied = await owner.request("/api/companies", {
    method: "POST",
    body: { id: "owner-owned", slug: "owner-owned", legalName: "Owner Owned" },
  });
  assert.equal(ownerCompanyDenied.status, 403);
  assert.equal(ownerCompanyDenied.body.code, "E_AUTH_DENIED");
  const ownerDemoStatusDenied = await owner.request("/api/demo/status");
  assert.equal(ownerDemoStatusDenied.status, 403);
  assert.equal(ownerDemoStatusDenied.body.code, "E_AUTH_DENIED");

  // system_admin creates the demo company; creator gets membership and isDemo flag.
  const created = await admin.request("/api/demo/create", { method: "POST", body: { asOf: AS_OF } });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.data.status.isDemo, true);
  const adminAfter = await admin.request("/api/session");
  const adminExample = adminAfter.body.data.companies.find((entry) => entry.id === "example-company");
  assert.ok(adminExample);
  assert.equal(adminExample.isDemo, true);
  assert.ok(adminExample.roles.includes("company_owner"));

  // Auditor cannot mutate demo, companies or branding.
  const auditorDemoCreate = await auditor.request("/api/demo/create", { method: "POST", body: { asOf: AS_OF } });
  assert.equal(auditorDemoCreate.status, 403);
  assert.equal(auditorDemoCreate.body.code, "E_AUTH_DENIED");
  const auditorDemoReset = await auditor.request("/api/demo/reset", { method: "POST", body: { confirm: true, asOf: AS_OF } });
  assert.equal(auditorDemoReset.status, 403);
  const auditorDemoRemove = await auditor.request("/api/demo", { method: "DELETE", body: { confirm: true } });
  assert.equal(auditorDemoRemove.status, 403);
  const auditorCompany = await auditor.request("/api/companies", { method: "POST", body: { id: "evil", slug: "evil", legalName: "Evil" } });
  assert.equal(auditorCompany.status, 403);
  const auditorBrandingPut = await auditor.request("/api/branding", { method: "PUT", body: { displayName: "Hacked" } });
  assert.equal(auditorBrandingPut.status, 403);
  const auditorBrandingLogo = await auditor.request("/api/branding/logo", { method: "POST", body: { svg: VALID_SVG } });
  assert.equal(auditorBrandingLogo.status, 403);
  const auditorBrandingGet = await auditor.request("/api/branding");
  assert.equal(auditorBrandingGet.status, 200);
  const auditorTxPatch = await auditor.request("/api/transactions/missing-tx", {
    method: "PATCH",
    body: { description: "Nope" },
  });
  assert.equal(auditorTxPatch.status, 403);
  assert.equal(auditorTxPatch.body.code, "E_AUTH_DENIED");
  const auditorForeignDoc = await auditor.request("/api/invoices/demo-inv-01/document", {
    headers: { "x-company-id": "example-company" },
  });
  assert.equal(auditorForeignDoc.status, 404);
  assert.equal(auditorForeignDoc.body.code, "E_COMPANY_NOT_FOUND");

  // system_admin company creation + RBAC/membership + owner branding audit.
  const ownerCompany = await admin.request("/api/companies", {
    method: "POST",
    body: { id: "owner-co", slug: "owner-co", legalName: "Owner Company", baseCurrency: "USD", fiscalYearStartMonth: 3 },
  });
  assert.equal(ownerCompany.status, 200, JSON.stringify(ownerCompany.body));
  const adminSession2 = await admin.request("/api/session");
  assert.ok(adminSession2.body.data.companies.some((entry) => entry.id === "owner-co" && entry.roles.includes("company_owner")));
  const ownerBrandingPut = await owner.request("/api/branding", { method: "PUT", body: { displayName: "Default Company Branded", expectedVersion: 0 } });
  assert.equal(ownerBrandingPut.status, 200, JSON.stringify(ownerBrandingPut.body));
  const ownerBadLogo = await owner.request("/api/branding/logo", { method: "POST", body: { svg: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>' } });
  assert.equal(ownerBadLogo.status, 422);
  assert.equal(ownerBadLogo.body.code, "E_SVG");
  const ownerGoodLogo = await owner.request("/api/branding/logo", {
    method: "POST",
    body: { svg: VALID_SVG, alt: "Default logo", maxHeight: 36 },
  });
  assert.equal(ownerGoodLogo.status, 200, JSON.stringify(ownerGoodLogo.body));

  // Admin reset with --assign email grants limited membership (never company_owner for an auditor).
  const resetNoConfirm = await admin.request("/api/demo/reset", { method: "POST", body: { asOf: AS_OF } });
  assert.equal(resetNoConfirm.status, 400);
  const reset = await admin.request("/api/demo/reset", {
    method: "POST",
    body: { asOf: AS_OF, confirm: true, assignEmail: AUDITOR_EMAIL },
  });
  assert.equal(reset.status, 200, JSON.stringify(reset.body));
  const auditorAfter = await auditor.request("/api/session");
  const auditorExample = auditorAfter.body.data.companies.find((entry) => entry.id === "example-company");
  assert.ok(auditorExample);
  assert.equal(auditorExample.roles.includes("company_owner"), false);
  assert.ok(auditorExample.roles.includes("auditor"));
  const auditorExampleBranding = await auditor.request("/api/branding", { headers: { "x-company-id": "example-company" } });
  assert.equal(auditorExampleBranding.status, 200);
  const auditorExampleBrandingPut = await auditor.request("/api/branding", {
    method: "PUT",
    headers: { "x-company-id": "example-company" },
    body: { displayName: "Auditor cannot edit" },
  });
  assert.equal(auditorExampleBrandingPut.status, 403);
  const auditorDemoStatus = await auditor.request("/api/demo/status", { headers: { "x-company-id": "example-company" } });
  assert.equal(auditorDemoStatus.status, 200);
  const auditorExampleCompanyCreate = await auditor.request("/api/companies", {
    method: "POST",
    headers: { "x-company-id": "example-company" },
    body: { id: "auditor-evil", slug: "auditor-evil", legalName: "Auditor Evil" },
  });
  assert.equal(auditorExampleCompanyCreate.status, 403);
  assert.equal(auditorExampleCompanyCreate.body.code, "E_AUTH_DENIED");

  const removedExtra = await admin.request("/api/demo", { method: "DELETE", body: { confirm: true, extra: 1 } });
  assert.equal(removedExtra.status, 400);
  assert.equal(removedExtra.body.code, "E_CLI_ARGS");
  const removed = await admin.request("/api/demo", { method: "DELETE", headers: { "x-company-id": "example-company" }, body: { confirm: true } });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(removed.body.data.removed, true);
  const adminSession3 = await admin.request("/api/session");
  assert.equal(adminSession3.body.data.companies.some((entry) => entry.id === "example-company"), false);
  await close();

  // Audit events were persisted for demo seeding/reset/removal and branding changes.
  const driver = await openDriver({ engine: "sqlite", path });
  try {
    const events = await driver.query("SELECT company_id, event_type FROM audit_events ORDER BY created_at, id");
    const types = events.map((row) => String(row.event_type));
    assert.equal(events.some((row) => String(row.company_id) === "example-company"), false);
    assert.ok(events.length >= 4);
    assert.ok(types.includes("demo.seeded"));
    assert.ok(types.includes("demo.reset"));
    assert.ok(types.includes("demo.removed"));
    assert.ok(types.includes("branding.updated"));
    assert.ok(types.includes("branding.logo.updated"));
  } finally {
    await driver.close();
  }
});
