// SPDX-License-Identifier: MIT
// Stage 2B HTTP routes: module gating, RBAC/MFA, entity documents, reports,
// portfolio summary, NACHA export no-store/attachment/audit and PII-free
// responses against the real host server.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { generateTotp } from "@shing.wong/sure-state";
import {
  createAccountingAuth,
  createAccountingStore,
  initCoreBook,
  openDriver,
} from "../../host-node/dist/index.js";
import { startAccountingServer } from "../../host-node/dist/server.js";
import { KEY_A } from "./stage2b-helpers.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const UI_DIR = resolve(HERE, "..", "..", "..", "ui", "dist");
const SECRETS = ["123-45-6789", "021000021", "000123456"];

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-payroll-routes-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeClient(base) {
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
      headers["x-csrf-token"] = jar.sure_accounting_csrf ?? "";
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
  async function login(email, password, mfaCode) {
    const bootstrap = await request("/api/session");
    const csrf = bootstrap.body?.data?.csrfToken;
    if (csrf) jar.sure_accounting_csrf = csrf;
    const res = await request("/api/auth/login", {
      method: "POST",
      body: {
        email,
        password,
        ...(mfaCode ? { mfaCode } : {}),
      },
    });
    if (res.body?.data?.csrfToken) jar.sure_accounting_csrf = res.body.data.csrfToken;
    return res;
  }
  return { request, login, jar };
}

function assertNoPlainPii(value, label) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  for (const secret of SECRETS) {
    assert.equal(text.includes(secret), false, `${label} leaked ${secret}`);
  }
  assert.equal(text.includes("v2:"), false, `${label} leaked ciphertext envelope`);
}

test("Stage 2B routes: gating, RBAC/MFA, lifecycle, documents, reports, portfolio and NACHA audit", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "routes.db");
  const previousPii = process.env.SURE_ACCOUNTING_PII_KEY;
  const previousMfa = process.env.SURE_ACCOUNTING_MFA_KEY;
  process.env.SURE_ACCOUNTING_PII_KEY = KEY_A;
  process.env.SURE_ACCOUNTING_MFA_KEY = randomBytes(32).toString("hex");
  t.after(() => {
    if (previousPii === undefined) delete process.env.SURE_ACCOUNTING_PII_KEY;
    else process.env.SURE_ACCOUNTING_PII_KEY = previousPii;
    if (previousMfa === undefined) delete process.env.SURE_ACCOUNTING_MFA_KEY;
    else process.env.SURE_ACCOUNTING_MFA_KEY = previousMfa;
  });

  const seed = await openDriver({ engine: "sqlite", path: dbPath });
  const init = await initCoreBook(seed, {
    companyId: "route-co",
    legalName: "Route Payroll Co",
    bookName: "Route Book",
    baseCurrency: "USD",
    modules: ["multi-company", "auth", "subledgers", "advanced-gl"],
  });
  const seedStore = createAccountingStore(seed);
  const usd = await seedStore.getDefaultCommodity("route-co");
  const mk = (code, name, accountType) =>
    seedStore.createAccount({
      companyId: "route-co",
      bookId: init.bookId,
      code,
      name,
      accountType,
      commodityId: usd.id,
    });
  const accounts = {
    wages: await mk("6000", "Wages Expense", "EXPENSE"),
    erTax: await mk("6100", "Employer Tax Expense", "EXPENSE"),
    benefits: await mk("6200", "Benefits Expense", "EXPENSE"),
    taxLiab: await mk("2200", "Payroll Tax Liability", "LIABILITY"),
    dedLiab: await mk("2210", "Deductions Liability", "LIABILITY"),
    clearing: await mk("2220", "Payroll Clearing", "LIABILITY"),
    cash: await mk("1000", "Cash", "ASSET"),
  };
  const auth = await createAccountingAuth({ driver: seed });
  const emails = {
    owner: "pay-owner@example.test",
    clerk: "pay-clerk@example.test",
    approver: "pay-approver@example.test",
    auditor: "pay-auditor@example.test",
  };
  const password = "StrongPass1A";
  for (const [role, email] of [
    ["company_owner", emails.owner],
    ["payroll_clerk", emails.clerk],
    ["payroll_approver", emails.approver],
    ["auditor", emails.auditor],
  ]) {
    const registered = await auth.register(email, password);
    await auth.assignRole({
      companyId: "route-co",
      userId: registered.identity.id,
      role,
    });
  }
  await seed.close();

  const handle = await startAccountingServer({
    uiDir: UI_DIR,
    path: dbPath,
    port: 0,
    noOpen: true,
  });
  t.after(() => handle.close());
  const base = handle.uiUrl.replace(/\/$/, "");

  const owner = makeClient(base);
  const ownerLogin = await owner.login(emails.owner, password);
  assert.equal(ownerLogin.status, 200, JSON.stringify(ownerLogin.body));

  // Module gating: payroll endpoints blocked until enabled; self-employed
  // summary works when only selfEmployedTax is enabled (no payroll tables).
  const deniedPayroll = await owner.request("/api/payroll/locations");
  assert.equal(deniedPayroll.status, 503, deniedPayroll.text);
  assert.equal(deniedPayroll.body.code, "E_MODULE_DISABLED");
  const seEnable = await owner.request("/api/companies/route-co/modules", {
    method: "PATCH",
    body: { selfEmployedTax: true },
  });
  assert.equal(seEnable.status, 200, JSON.stringify(seEnable.body));
  const seSummary = await owner.request(
    "/api/payroll/self-employed-summary?taxYear=2026&filingStatus=single",
  );
  assert.equal(seSummary.status, 200, seSummary.text);
  assert.equal(seSummary.body.data.summary.taxYear, 2026);
  assert.equal(seSummary.body.data.quarterlyInstallments.length, 4);
  const stillDenied = await owner.request("/api/payroll/locations");
  assert.equal(stillDenied.status, 503);
  const enable = await owner.request("/api/companies/route-co/modules", {
    method: "PATCH",
    body: { payroll: true },
  });
  assert.equal(enable.status, 200, JSON.stringify(enable.body));
  assert.equal(enable.body.data.companyModules.payroll, true);

  const auditor = makeClient(base);
  assert.equal((await auditor.login(emails.auditor, password)).status, 200);
  const auditorRead = await auditor.request("/api/payroll/locations");
  assert.equal(auditorRead.status, 200, auditorRead.text);
  const auditorWrite = await auditor.request("/api/payroll/locations", {
    method: "POST",
    body: { code: "NOPE", name: "Nope", city: "Nope" },
  });
  assert.equal(auditorWrite.status, 403, auditorWrite.text);
  assert.equal(auditorWrite.body.code, "E_AUTH_DENIED");

  const clerk = makeClient(base);
  assert.equal((await clerk.login(emails.clerk, password)).status, 200);
  const locRes = await clerk.request("/api/payroll/locations", {
    method: "POST",
    body: { code: "BR", name: "Baton Rouge", city: "Baton Rouge" },
  });
  assert.equal(locRes.status, 200, locRes.text);
  const locationId = locRes.body.data.location.id;
  const empRes = await clerk.request("/api/payroll/employees", {
    method: "POST",
    body: {
      empNo: "E-ROUTE-1",
      fullName: "Route Employee",
      roleTitle: "Server",
      locationId,
      hireDate: "2026-01-01",
      payType: "hourly",
      rate: "20",
      filingStatus: "single",
      laFilingStatus: "none",
      paymentMethod: "ach",
      ssn: "123-45-6789",
      bankRouting: "021000021",
      bankAccount: "000123456",
    },
  });
  assert.equal(empRes.status, 200, empRes.text);
  assertNoPlainPii(empRes.body, "employee POST response");
  const employee = empRes.body.data.employee;
  assert.equal(employee.ssnLast4, "6789");
  assert.equal(employee.bankLast4, "3456");
  const badPii = await clerk.request("/api/payroll/employees", {
    method: "POST",
    body: {
      empNo: "E-BAD",
      fullName: "Bad PII",
      roleTitle: "Server",
      locationId,
      hireDate: "2026-01-01",
      payType: "hourly",
      rate: "20",
      ssn: "999-88-7777",
    },
  });
  assert.equal(badPii.status, 400, badPii.text);
  assert.equal(badPii.text.includes("999-88-7777"), false);
  const staleUpdate = await clerk.request(`/api/payroll/employees/${employee.id}`, {
    method: "PATCH",
    body: { expectedVersion: 0, fullName: "Stale" },
  });
  assert.equal(staleUpdate.status, 409, staleUpdate.text);
  assert.equal(staleUpdate.body.code, "E_CONFLICT");
  const patchSpoof = await clerk.request(`/api/payroll/employees/${employee.id}`, {
    method: "PATCH",
    body: { companyId: "other-co", bookId: "other-book", expectedVersion: 1, fullName: "Route Employee" },
  });
  assert.equal(patchSpoof.status, 200, patchSpoof.text); // scope fields stripped, employee unchanged

  const schedRes = await clerk.request("/api/payroll/schedules", {
    method: "POST",
    body: {
      name: "Weekly Route",
      frequency: "weekly",
      sutaRateBps: 240,
      sutaEffectiveDate: "2026-01-01",
      wagesExpenseAccountId: accounts.wages.id,
      employerTaxExpenseAccountId: accounts.erTax.id,
      benefitsExpenseAccountId: accounts.benefits.id,
      taxLiabilityAccountId: accounts.taxLiab.id,
      deductionsLiabilityAccountId: accounts.dedLiab.id,
      payrollClearingAccountId: accounts.clearing.id,
      cashAccountId: accounts.cash.id,
    },
  });
  assert.equal(schedRes.status, 200, schedRes.text);
  const scheduleId = schedRes.body.data.schedule.id;
  const runRes = await clerk.request("/api/payroll/runs", {
    method: "POST",
    body: {
      scheduleId,
      runNumber: "ROUTE-1",
      periodStart: "2026-12-01",
      periodEnd: "2026-12-07",
      payDate: "2026-12-11",
      lines: [{ employeeId: employee.id, regularHours: "40", otHours: "2" }],
    },
  });
  assert.equal(runRes.status, 200, runRes.text);
  const runId = runRes.body.data.run.id;
  const calcRes = await clerk.request(`/api/payroll/runs/${runId}/calculate`, {
    method: "POST",
    body: {},
  });
  assert.equal(calcRes.status, 200, calcRes.text);
  assert.equal(calcRes.body.data.run.accountingStatus, "calculated");
  assertNoPlainPii(calcRes.body, "calculate response");
  const clerkApprove = await clerk.request(`/api/payroll/runs/${runId}/approve`, {
    method: "POST",
    body: {},
  });
  assert.equal(clerkApprove.status, 403, clerkApprove.text);
  assert.equal(clerkApprove.body.code, "E_AUTH_DENIED");
  const clerkNacha = await clerk.request(`/api/payroll/runs/${runId}/nacha`);
  assert.equal(clerkNacha.status, 403, clerkNacha.text);

  // Payroll approver: enroll MFA; password-only session is blocked; verified
  // TOTP session can approve/post/export/reverse.
  const approver = makeClient(base);
  assert.equal((await approver.login(emails.approver, password)).status, 200);
  const enroll = await approver.request("/api/mfa/enroll", { method: "POST", body: {} });
  assert.equal(enroll.status, 200, JSON.stringify(enroll.body));
  const secret = enroll.body.data.secret;
  const confirm = await approver.request("/api/mfa/confirm", {
    method: "POST",
    body: { code: generateTotp(secret, { time: Date.now() }) },
  });
  assert.equal(confirm.status, 200, JSON.stringify(confirm.body));

  const pending = makeClient(base);
  const pendingLogin = await pending.login(emails.approver, password);
  assert.equal(pendingLogin.status, 200, JSON.stringify(pendingLogin.body));
  assert.equal(pendingLogin.body.data.mfaRequired, true);
  const blockedApprove = await pending.request(`/api/payroll/runs/${runId}/approve`, {
    method: "POST",
    body: {},
  });
  assert.equal(blockedApprove.status, 401, blockedApprove.text);
  assert.equal(blockedApprove.body.code, "E_MFA_REQUIRED");
  const blockedNacha = await pending.request(`/api/payroll/runs/${runId}/nacha`);
  assert.equal(blockedNacha.status, 401, blockedNacha.text);
  assert.equal(blockedNacha.body.code, "E_MFA_REQUIRED");

  const verified = makeClient(base);
  const verifiedLogin = await verified.login(
    emails.approver,
    password,
    generateTotp(secret, { time: Date.now() + 30_000 }),
  );
  assert.equal(verifiedLogin.status, 200, JSON.stringify(verifiedLogin.body));
  assert.equal(verifiedLogin.body.data.user.mfaAuthenticated, true);
  const approve = await verified.request(`/api/payroll/runs/${runId}/approve`, {
    method: "POST",
    body: {},
  });
  assert.equal(approve.status, 200, approve.text);
  assert.equal(approve.body.data.run.accountingStatus, "approved");
  const post = await verified.request(`/api/payroll/runs/${runId}/post`, {
    method: "POST",
    body: {},
  });
  assert.equal(post.status, 200, post.text);
  assert.equal(post.body.data.run.accountingStatus, "posted");
  assert.ok(post.body.data.glTransaction.id);

  // Reports catalog / dispatch, entity documents, portfolio.
  const catalog = await auditor.request("/api/reports");
  assert.equal(catalog.status, 200, catalog.text);
  const types = catalog.body.data.reports.map((entry) => entry.type);
  assert.ok(types.includes("payroll-tax-summary"));
  assert.ok(types.includes("self-employed-tax"));
  assert.ok(types.includes("payroll-register") || types.includes("payroll-stub"));
  const taxDispatch = await auditor.request("/api/reports/payroll-tax-summary?format=json");
  assert.equal(taxDispatch.status, 200, taxDispatch.text);
  assert.ok(taxDispatch.body.data.totals.employeeTax);
  const seHtml = await auditor.request("/api/reports/self-employed-tax?format=csv");
  assert.equal(seHtml.status, 200, seHtml.text);
  assert.match(seHtml.headers.get("content-type") ?? "", /text\/csv/);
  const payrollReportHtml = await auditor.request(
    `/api/payroll/reports/payroll-tax-summary?format=html`,
  );
  assert.equal(payrollReportHtml.status, 200, payrollReportHtml.text);
  assert.match(payrollReportHtml.text, /PREVIEW WORKSHEET/);

  const registerHtml = await auditor.request(`/api/payroll/runs/${runId}/register?format=html`);
  assert.equal(registerHtml.status, 200, registerHtml.text);
  assert.match(registerHtml.text, /Baton Rouge/);
  assert.match(registerHtml.text, /IRC §45B/);
  assert.match(registerHtml.headers.get("content-security-policy") ?? "", /default-src 'none'/);
  assert.equal(registerHtml.headers.get("cache-control"), "no-store");
  assert.match(registerHtml.headers.get("x-sure-report-sha256") ?? "", /^[0-9a-f]{64}$/);
  assertNoPlainPii(registerHtml.text, "register HTML");
  const stubJson = await auditor.request(
    `/api/payroll/runs/${runId}/stubs/${employee.id}?format=json`,
  );
  assert.equal(stubJson.status, 200, stubJson.text);
  assert.equal(stubJson.body.data.employee.maskedSsn, "***-**-6789");
  assert.equal(stubJson.body.data.employee.maskedBank, "****3456");
  assertNoPlainPii(stubJson.body, "stub JSON");
  const stubHtml = await auditor.request(
    `/api/payroll/runs/${runId}/stubs/${employee.id}?format=html`,
  );
  assert.equal(stubHtml.status, 200, stubHtml.text);
  assert.match(stubHtml.text, /\*\*\*-\*\*-6789/);
  assertNoPlainPii(stubHtml.text, "stub HTML");

  const portfolio = await auditor.request("/api/portfolio");
  assert.equal(portfolio.status, 200, portfolio.text);
  const portfolioCo = portfolio.body.data.companies.find((entry) => entry.companyId === "route-co");
  assert.ok(portfolioCo);
  assert.equal(portfolioCo.summary.payroll.runCount, 1);
  assert.equal(portfolioCo.summary.payroll.postedRunCount, 1);

  // NACHA export: attachment, no-store, deterministic replay, audit redacted.
  const nacha1 = await verified.request(`/api/payroll/runs/${runId}/nacha`);
  assert.equal(nacha1.status, 200, String(nacha1.text).slice(0, 200));
  assert.equal(nacha1.headers.get("cache-control"), "no-store");
  assert.match(nacha1.headers.get("content-disposition") ?? "", /^attachment; filename="payroll-nacha-ROUTE-1-[0-9a-f]{12}\.ach"$/);
  assert.match(nacha1.headers.get("content-type") ?? "", /text\/plain/);
  assert.equal(nacha1.headers.get("x-sure-payroll-nacha-mode"), "test-preview");
  assert.match(nacha1.headers.get("x-sure-report-sha256") ?? "", /^[0-9a-f]{64}$/);
  const nachaText = typeof nacha1.body === "string" ? nacha1.text : String(nacha1.text);
  const nachaLines = nachaText.split("\n").filter(Boolean);
  assert.equal(nachaLines.length % 10, 0);
  assert.equal(nachaLines.every((line) => line.length === 94), true);
  assert.equal(nachaLines[0][0], "1");
  const nacha2 = await verified.request(`/api/payroll/runs/${runId}/nacha`);
  assert.equal(nacha2.status, 200);
  assert.equal(nacha2.text, nacha1.text);
  assert.equal(nacha2.headers.get("x-sure-report-sha256"), nacha1.headers.get("x-sure-report-sha256"));
  const checkDriver = await openDriver({ engine: "sqlite", path: dbPath });
  try {
    const auditRows = await checkDriver.query(
      "SELECT event_type, summary_json FROM audit_events WHERE company_id = ?",
      ["route-co"],
    );
    const nachaAudit = auditRows.filter((row) => row.event_type === "payroll.nacha_exported");
    assert.equal(nachaAudit.length, 1);
    const summary = JSON.parse(String(nachaAudit[0].summary_json));
    assert.equal(summary.runId, runId);
    assert.equal(summary.mode, "test-preview");
    assert.equal(summary.nachaSha256, nacha1.headers.get("x-sure-report-sha256"));
    assertNoPlainPii(summary, "NACHA audit summary");
  } finally {
    await checkDriver.close();
  }

  // Post-export reversal requires confirm flag and keeps payment_status exported.
  const noConfirm = await verified.request(`/api/payroll/runs/${runId}/reverse`, {
    method: "POST",
    body: {},
  });
  assert.equal(noConfirm.status, 409, noConfirm.text);
  assert.equal(noConfirm.body.code, "E_PAYROLL_INVALID_STATE");
  const reversed = await verified.request(`/api/payroll/runs/${runId}/reverse`, {
    method: "POST",
    body: { confirmPostExportReversal: true },
  });
  assert.equal(reversed.status, 200, reversed.text);
  assert.equal(reversed.body.data.run.accountingStatus, "reversed");
  assert.equal(reversed.body.data.run.paymentStatus, "exported");
  assert.equal(reversed.body.data.commissionsStatus, "unchanged");
  const checkDriver2 = await openDriver({ engine: "sqlite", path: dbPath });
  try {
    const auditRows = await checkDriver2.query(
      "SELECT event_type, summary_json FROM audit_events WHERE company_id = ?",
      ["route-co"],
    );
    const reversalAudit = auditRows.filter((row) => row.event_type === "payroll.reversed");
    assert.equal(reversalAudit.length >= 1, true);
    const summary = JSON.parse(String(reversalAudit[0].summary_json));
    assert.equal(summary.postExportReversal, true);
    assertNoPlainPii(summary, "reversal audit summary");
  } finally {
    await checkDriver2.close();
  }

  // Production-company demo override is hard-blocked over HTTP, and the
  // calculated run can then be cancelled via the accounting state machine.
  const ownerRunRes = await owner.request("/api/payroll/runs", {
    method: "POST",
    body: {
      scheduleId,
      runNumber: "ROUTE-OWNER-1",
      periodStart: "2026-12-08",
      periodEnd: "2026-12-14",
      payDate: "2026-12-18",
      createdBy: "spoofed-creator",
      lines: [{ employeeId: employee.id, regularHours: "10", otHours: "0" }],
    },
  });
  assert.equal(ownerRunRes.status, 200, ownerRunRes.text);
  assert.notEqual(ownerRunRes.body.data.run.createdBy, "spoofed-creator");
  const ownerRunId = ownerRunRes.body.data.run.id;
  const ownerCalc = await owner.request(`/api/payroll/runs/${ownerRunId}/calculate`, {
    method: "POST",
    body: {},
  });
  assert.equal(ownerCalc.status, 200, ownerCalc.text);
  const prodOverride = await owner.request(`/api/payroll/runs/${ownerRunId}/approve`, {
    method: "POST",
    body: { demoSingleUserOverride: true },
  });
  assert.equal(prodOverride.status, 403, prodOverride.text);
  assert.equal(prodOverride.body.code, "E_PAYROLL_SOD_VIOLATION");
  const cancelRun = await owner.request(`/api/payroll/runs/${ownerRunId}/cancel`, {
    method: "POST",
    body: {},
  });
  assert.equal(cancelRun.status, 200, cancelRun.text);
  assert.equal(cancelRun.body.data.run.accountingStatus, "cancelled");

  // REV-RC5-002 HTTP: constructive-receipt taxYear === year(payDate) guard.
  const badTaxYearCreate = await clerk.request("/api/payroll/runs", {
    method: "POST",
    body: {
      scheduleId,
      runNumber: "ROUTE-REV002-BAD",
      periodStart: "2026-12-28",
      periodEnd: "2027-01-10",
      payDate: "2027-01-08",
      taxYear: 2026,
      lines: [{ employeeId: employee.id, regularHours: "10", otHours: "0" }],
    },
  });
  assert.equal(badTaxYearCreate.status, 400, badTaxYearCreate.text);
  assert.equal(badTaxYearCreate.body.code, "E_CLI_ARGS");
  assert.match(badTaxYearCreate.body.error ?? "", /taxYear must match payDate calendar year/);

  const rolloverRun = await clerk.request("/api/payroll/runs", {
    method: "POST",
    body: {
      scheduleId,
      runNumber: "ROUTE-REV002-ROLL",
      periodStart: "2026-12-21",
      periodEnd: "2026-12-27",
      payDate: "2026-12-31",
      lines: [{ employeeId: employee.id, regularHours: "10", otHours: "0" }],
    },
  });
  assert.equal(rolloverRun.status, 200, rolloverRun.text);
  const rolloverRunId = rolloverRun.body.data.run.id;
  assert.equal(rolloverRun.body.data.run.taxYear, 2026);
  assert.equal(rolloverRun.body.data.run.taxRuleVersion, "2026-us-la-v1");

  const badTaxYearPatch = await clerk.request(`/api/payroll/runs/${rolloverRunId}`, {
    method: "PATCH",
    body: { payDate: "2027-01-08", taxYear: 2026 },
  });
  assert.equal(badTaxYearPatch.status, 400, badTaxYearPatch.text);
  assert.equal(badTaxYearPatch.body.code, "E_CLI_ARGS");
  assert.match(badTaxYearPatch.body.error ?? "", /taxYear must match payDate calendar year/);

  const autoTaxYearPatch = await clerk.request(`/api/payroll/runs/${rolloverRunId}`, {
    method: "PATCH",
    body: { payDate: "2027-01-08" },
  });
  assert.equal(autoTaxYearPatch.status, 200, autoTaxYearPatch.text);
  assert.equal(autoTaxYearPatch.body.data.run.payDate, "2027-01-08");
  assert.equal(autoTaxYearPatch.body.data.run.taxYear, 2027);
  assert.equal(autoTaxYearPatch.body.data.run.taxRuleVersion, "2027-us-la-v1");
  const cancelRollover = await clerk.request(`/api/payroll/runs/${rolloverRunId}/cancel`, {
    method: "POST",
    body: {},
  });
  assert.equal(cancelRollover.status, 200, cancelRollover.text);

  // REV-RC5-003 HTTP: 2027 self-employed summary provenance + unsupported year.
  const se2027 = await owner.request(
    "/api/payroll/self-employed-summary?taxYear=2027&filingStatus=single",
  );
  assert.equal(se2027.status, 200, se2027.text);
  assert.equal(se2027.body.data.summary.taxYear, 2027);
  assert.equal(se2027.body.data.summary.taxRuleVersion, "2027-us-la-v1");
  assert.equal(se2027.body.data.summary.louisianaProvisional, true);
  assert.equal(se2027.body.data.quarterlyInstallments[0].dueDate, "2027-04-15");
  assert.equal(se2027.body.data.quarterlyInstallments[3].dueDate, "2028-01-15");
  const se2028 = await owner.request(
    "/api/payroll/self-employed-summary?taxYear=2028&filingStatus=single",
  );
  assert.equal(se2028.status, 422, se2028.text);
  assert.equal(se2028.body.code, "E_PAYROLL_UNSUPPORTED_SCENARIO");

  // Disable preserves data but closes HTTP access (no in-flight runs remain).
  const disable = await owner.request("/api/companies/route-co/modules", {
    method: "PATCH",
    body: { payroll: false },
  });
  assert.equal(disable.status, 200, disable.text);
  const afterDisable = await auditor.request("/api/payroll/locations");
  assert.equal(afterDisable.status, 503, afterDisable.text);
  assert.equal(afterDisable.body.code, "E_MODULE_DISABLED");
});
