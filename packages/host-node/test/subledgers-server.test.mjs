// SPDX-License-Identifier: MIT
// Phase 6B HTTP API tests for subledgers, bank, FX, budgets, schedules, AI
// workflows, simple-mode defaults and auth-active fail-closed RBAC/scoping.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AccountingStore,
  applyCoaTemplate,
  createAccountingStore,
  initCoreBook,
  openDriver,
} from "../dist/index.js";
import { startAccountingServer } from "../dist/server.js";

const here = dirname(fileURLToPath(import.meta.url));
const UI_DIR = resolve(here, "..", "..", "..", "ui", "dist");

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-sub-server-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function client(base) {
  const jar = {};
  function cookie() {
    return Object.entries(jar)
      .map(([key, value]) => `${key}=${value}`)
      .join("; ");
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
  return { request, jar };
}

test("subledger HTTP API: contacts, invoices/bills, payments, bank, FX, budgets, schedules, AI and reports (simple mode)", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "api.db");
  process.env.SURE_ACCOUNTING_WORM_SIMULATOR = "memory";
  process.env.SURE_ACCOUNTING_WORM_BUCKET = "api-test-bucket";
  process.env.SURE_ACCOUNTING_WORM_KEY_DIR = join(dir, "keys");
  const driver = await openDriver({ engine: "sqlite", path: dbPath });
  try {
    const init = await initCoreBook(driver, {
      companyId: "default",
      bookName: "API Book",
      baseCurrency: "USD",
      modules: ["subledgers", "advanced-gl", "ai", "worm", "multi-company"],
      wormEnabled: true,
      wormMode: "outbox",
    });
    const store = createAccountingStore(driver, {
      worm: { simulator: "memory", bucket: "api-test-bucket", keyDir: join(dir, "keys"), retentionDays: 30 },
    });
    await applyCoaTemplate(store, "us-small-business-gaap", { companyId: "default", bookId: init.bookId });
    await store.ensureCommodity({ companyId: "default", mnemonic: "EUR" });
    await store.openPeriod({
      companyId: "default",
      bookId: init.bookId,
      name: "2026",
      startDate: "2026-01-01",
      endDate: "2026-12-31",
    });
  } finally {
    await driver.close();
  }
  const handle = await startAccountingServer({ uiDir: UI_DIR, path: dbPath, port: 0, noOpen: true });
  t.after(() => handle.close());
  const base = handle.uiUrl.replace(/\/$/, "");
  const c = client(base);
  const session = await c.request("/api/session");
  assert.equal(session.status, 200);
  assert.equal(session.body.data.modules.subledgers, true);
  assert.equal(session.body.data.modules.ai, true);

  const customerResp = await c.request("/api/customers", { method: "POST", body: { name: "API Customer", email: "api@example.test" } });
  assert.equal(customerResp.status, 200, JSON.stringify(customerResp.body));
  const customerId = customerResp.body.data.customer.id;
  const vendorResp = await c.request("/api/vendors", { method: "POST", body: { name: "API Vendor", is1099: true, taxId: "12-3456789" } });
  assert.equal(vendorResp.status, 200, JSON.stringify(vendorResp.body));
  const vendorId = vendorResp.body.data.vendor.id;
  const invoiceResp = await c.request("/api/invoices", {
    method: "POST",
    body: {
      docType: "invoice",
      number: "API-INV-1",
      contactId: customerId,
      issueDate: "2026-01-10",
      dueDate: "2026-02-10",
      currencyId: "USD",
      lines: [{ account: "4020", description: "Service", amount: "100.00", taxAmount: "10.00" }],
    },
  });
  assert.equal(invoiceResp.status, 200, JSON.stringify(invoiceResp.body));
  const invoiceId = invoiceResp.body.data.invoice.id;
  const listResp = await c.request("/api/invoices");
  assert.equal(listResp.status, 200, JSON.stringify(listResp.body));
  assert.ok(listResp.body.data.invoices.some((item) => item.id === invoiceId));
  const approveResp = await c.request(`/api/invoices/${invoiceId}/approve`, { method: "POST", body: {} });
  assert.equal(approveResp.status, 200, JSON.stringify(approveResp.body));
  const postResp = await c.request(`/api/invoices/${invoiceId}/post`, { method: "POST", body: {} });
  assert.equal(postResp.status, 200, JSON.stringify(postResp.body));
  assert.equal(postResp.body.data.invoice.status, "posted");
  // Immutability through HTTP: void posted invoice -> 409.
  const voidResp = await c.request(`/api/invoices/${invoiceId}/void`, { method: "POST", body: {} });
  assert.equal(voidResp.status, 409);
  assert.equal(voidResp.body.code, "E_SUBLEDGER_IMMUTABLE");
  const payResp = await c.request("/api/payments", {
    method: "POST",
    body: { invoiceId, paymentDate: "2026-01-15", amount: "110.00" },
  });
  assert.equal(payResp.status, 200, JSON.stringify(payResp.body));
  assert.equal(payResp.body.data.invoice.status, "paid");

  const billResp = await c.request("/api/bills", {
    method: "POST",
    body: {
      number: "API-BILL-1",
      contactId: vendorId,
      issueDate: "2026-02-01",
      dueDate: "2026-03-01",
      currencyId: "USD",
      lines: [{ account: "5600", description: "Rent", amount: "220.00" }],
    },
  });
  assert.equal(billResp.status, 200, JSON.stringify(billResp.body));
  const billId = billResp.body.data.invoice.id;
  assert.equal((await c.request(`/api/bills/${billId}/approve`, { method: "POST", body: {} })).status, 200);
  assert.equal((await c.request(`/api/bills/${billId}/post`, { method: "POST", body: {} })).status, 200);
  const batchResp = await c.request("/api/payment-batches", {
    method: "POST",
    body: { batchDate: "2026-02-05", items: [{ invoiceId: billId }] },
  });
  assert.equal(batchResp.status, 200, JSON.stringify(batchResp.body));
  const batchId = batchResp.body.data.batch.id;
  assert.equal((await c.request(`/api/payment-batches/${batchId}/approve`, { method: "POST", body: {} })).status, 200);
  assert.equal((await c.request(`/api/payment-batches/${batchId}/post`, { method: "POST", body: {} })).status, 200);

  // Bank API: import, list, match, reconciliation session.
  const importResp = await c.request("/api/bank/import", {
    method: "POST",
    body: {
      accountId: "1010",
      filename: "api.csv",
      format: "csv",
      content: "Date,Description,Amount,Reference\n2026-01-15,CUSTOMER PAYMENT,110.00,REF1\n2026-02-05,VENDOR PAYMENT,-220.00,REF2\n",
    },
  });
  assert.equal(importResp.status, 200, JSON.stringify(importResp.body));
  const statementId = importResp.body.data.statement.id;
  assert.equal((await c.request("/api/bank/statements")).body.data.count, 1);
  const matchResp = await c.request(`/api/bank/statements/${statementId}/match`, { method: "POST", body: {} });
  assert.equal(matchResp.status, 200, JSON.stringify(matchResp.body));
  assert.equal(matchResp.body.data.matched, 2);
  const sessionResp = await c.request("/api/bank/sessions", {
    method: "POST",
    body: { accountId: "1010", statementId },
  });
  assert.equal(sessionResp.status, 200, JSON.stringify(sessionResp.body));
  const completeResp = await c.request(`/api/bank/sessions/${sessionResp.body.data.session.id}/complete`, { method: "POST", body: {} });
  assert.equal(completeResp.status, 200, JSON.stringify(completeResp.body));
  assert.equal(completeResp.body.data.session.status, "completed");

  // FX API
  const rateResp = await c.request("/api/fx/rates", {
    method: "POST",
    body: { fromCurrency: "EUR", toCurrency: "USD", rate: "1.10", date: "2026-01-31" },
  });
  assert.equal(rateResp.status, 200, JSON.stringify(rateResp.body));
  const getRate = await c.request("/api/fx/rates?from=EUR&to=USD&date=2026-01-31");
  assert.equal(getRate.status, 200, JSON.stringify(getRate.body));
  assert.equal(getRate.body.data.rate.num, "11");
  const consolidation = await c.request("/api/fx/consolidation?baseCurrency=USD&asOf=2026-01-31");
  assert.equal(consolidation.status, 200, JSON.stringify(consolidation.body));

  // Budgets, dimensions, schedules
  const ccResp = await c.request("/api/dimensions/cost-centers", { method: "POST", body: { code: "OPS", name: "Operations" } });
  assert.equal(ccResp.status, 200, JSON.stringify(ccResp.body));
  const budgetResp = await c.request("/api/budgets", { method: "POST", body: { name: "API Budget", fiscalYear: 2026 } });
  assert.equal(budgetResp.status, 200, JSON.stringify(budgetResp.body));
  const budgetId = budgetResp.body.data.budget.id;
  const amountResp = await c.request(`/api/budgets/${budgetId}/amounts`, {
    method: "POST",
    body: { accountId: "5600", period: "2026-02", amount: "250.00" },
  });
  assert.equal(amountResp.status, 200, JSON.stringify(amountResp.body));
  const variance = await c.request(`/api/budgets/${budgetId}/variance`);
  assert.equal(variance.status, 200, JSON.stringify(variance.body));
  assert.equal(variance.body.data.rows.length, 1);
  const schedResp = await c.request("/api/scheduled", {
    method: "POST",
    body: {
      name: "API recurring",
      frequency: "monthly",
      startDate: "2026-03-01",
      template: {
        currencyId: "USD",
        description: "Recurring rent",
        splits: [
          { account: "5600", value: "25.00" },
          { account: "1010", value: "-25.00" },
        ],
      },
    },
  });
  assert.equal(schedResp.status, 200, JSON.stringify(schedResp.body));
  const runResp = await c.request("/api/scheduled/run", { method: "POST", body: { asOf: "2026-04-01" } });
  assert.equal(runResp.status, 200, JSON.stringify(runResp.body));
  assert.equal(runResp.body.data.runs.length, 2);

  // AI API: ingest -> proposals -> approve/post -> QA/checklist.
  const aiResp = await c.request("/api/ai/ingest", {
    method: "POST",
    body: { filename: "receipt.txt", mimeType: "text/plain", content: "Vendor: API Vendor\nDate: 2026-03-05\nTotal: 30.00\nAccount: 5600\n" },
  });
  assert.equal(aiResp.status, 200, JSON.stringify(aiResp.body));
  const proposalId = aiResp.body.data.proposal.id;
  const proposals = await c.request("/api/ai/proposals");
  assert.equal(proposals.status, 200, JSON.stringify(proposals.body));
  assert.ok(proposals.body.data.proposals.some((item) => item.id === proposalId));
  const approveAi = await c.request(`/api/ai/proposals/${proposalId}/approve`, { method: "POST", body: { post: true } });
  assert.equal(approveAi.status, 200, JSON.stringify(approveAi.body));
  assert.equal(approveAi.body.data.proposal.status, "applied");
  const qa = await c.request("/api/ai/qa", { method: "POST", body: { question: "What is the rent expense balance?" } });
  assert.equal(qa.status, 200, JSON.stringify(qa.body));
  assert.equal(qa.body.data.readOnly, true);
  const checklist = await c.request("/api/ai/checklist?asOf=2026-12-31");
  assert.equal(checklist.status, 200, JSON.stringify(checklist.body));
  assert.ok(Array.isArray(checklist.body.data.items));

  // New report types over HTTP (HTML download + JSON preview)
  const aging = await c.request("/api/reports/ar-aging?asOf=2026-12-31&currency=USD&format=html&download=1");
  assert.equal(aging.status, 200, aging.text);
  assert.match(aging.text, /Accounts Receivable Aging/);
  assert.equal(aging.headers.get("x-frame-options"), "DENY");
  const budgetReport = await c.request(`/api/reports/budget-variance?budgetId=${budgetId}&format=json`);
  assert.equal(budgetReport.status, 200, JSON.stringify(budgetReport.body));
  assert.equal(budgetReport.body.data.reportType, "budget-variance");
  const vendorTax = await c.request("/api/reports/vendor-tax?year=2026&currency=USD&format=csv&download=1");
  assert.equal(vendorTax.status, 200, vendorTax.text);
  assert.match(vendorTax.text, /API Vendor/);
});

test("subledger HTTP API auth-active fail-closed auth, CSRF and tenant scoping", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "auth-api.db");
  const previousKey = process.env.SURE_ACCOUNTING_MFA_KEY;
  process.env.SURE_ACCOUNTING_MFA_KEY = randomBytes(32).toString("hex");
  t.after(() => {
    if (previousKey === undefined) delete process.env.SURE_ACCOUNTING_MFA_KEY;
    else process.env.SURE_ACCOUNTING_MFA_KEY = previousKey;
  });
  const adminEmail = "api-owner@example.test";
  const adminPassword = `Api-${randomBytes(6).toString("hex")}A1`;
  const handle = await startAccountingServer({
    uiDir: UI_DIR,
    path: dbPath,
    port: 0,
    noOpen: true,
    modules: ["multi-company", "auth", "subledgers"],
    adminEmail,
    adminPassword,
    legalName: "API Auth Co",
  });
  t.after(() => handle.close());
  const base = handle.uiUrl.replace(/\/$/, "");
  const c = client(base);
  // Unauthenticated request fails closed.
  const unauth = await c.request("/api/customers");
  assert.equal(unauth.status, 401, JSON.stringify(unauth.body));
  assert.equal(unauth.body.code, "E_AUTH_UNAUTHENTICATED");
  // Login via JSON body, CSRF required for mutations.
  const login = await c.request("/api/auth/login", { method: "POST", body: { email: adminEmail, password: adminPassword } });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  const missingCsrf = await c.request("/api/customers", { method: "POST", csrf: false, body: { name: "No CSRF" } });
  assert.equal(missingCsrf.status, 403, JSON.stringify(missingCsrf.body));
  const ok = await c.request("/api/customers", { method: "POST", body: { name: "Authorized Customer" } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  // Cross-tenant header fails closed.
  const crossTenant = await c.request("/api/customers", { headers: { "x-company-id": "missing-company" } });
  assert.equal(crossTenant.status, 404, JSON.stringify(crossTenant.body));
  assert.equal(crossTenant.body.code, "E_COMPANY_NOT_FOUND");
});
