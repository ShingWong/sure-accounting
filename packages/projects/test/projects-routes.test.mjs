// SPDX-License-Identifier: MIT
// Stage 3 HTTP routes: module gating, RBAC/MFA-aware project/commission
// actions, proposal quote document, reports/portfolio and the payroll
// pull-projects integration route.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AccountingError,
  createAccountingAuth,
  openDriver,
} from "../../host-node/dist/index.js";
import { startAccountingServer } from "../../host-node/dist/server.js";
import { handleOptionalApiRoute } from "../dist/index.js";
import {
  PII_KEY,
  ensurePiiEnv,
  seedPayrollEmployee,
  setupProjects,
} from "./stage3-helpers.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const UI_DIR = resolve(HERE, "..", "..", "..", "ui", "dist");

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-projects-routes-"));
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
  async function login(email, password) {
    const boot = await request("/api/session");
    if (boot.body?.data?.csrfToken) jar.sure_accounting_csrf = boot.body.data.csrfToken;
    const res = await request("/api/auth/login", { method: "POST", body: { email, password } });
    if (res.body?.data?.csrfToken) jar.sure_accounting_csrf = res.body.data.csrfToken;
    return res;
  }
  return { request, login };
}

test("Stage 3 projects routes: module gating, RBAC, quote doc, reports, portfolio and pull-projects", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "projects-routes.db");
  const prevPii = process.env.SURE_ACCOUNTING_PII_KEY;
  const prevMfa = process.env.SURE_ACCOUNTING_MFA_KEY;
  ensurePiiEnv();
  process.env.SURE_ACCOUNTING_MFA_KEY = randomBytes(32).toString("hex");
  t.after(() => {
    if (prevPii === undefined) delete process.env.SURE_ACCOUNTING_PII_KEY;
    else process.env.SURE_ACCOUNTING_PII_KEY = prevPii;
    if (prevMfa === undefined) delete process.env.SURE_ACCOUNTING_MFA_KEY;
    else process.env.SURE_ACCOUNTING_MFA_KEY = prevMfa;
  });

  const seed = await openDriver({ engine: "sqlite", path: dbPath });
  const env = await setupProjects(seed, {
    companyId: "route-co",
    modules: [
      "multi-company",
      "auth",
      "subledgers",
      "advanced-gl",
      "inventory",
      "payroll",
      "projects",
    ],
  });
  const auth = await createAccountingAuth({ driver: seed });
  const password = "StrongPass1A";
  const users = {};
  for (const [key, email, role] of [
    ["owner", "proj-owner@example.test", "company_owner"],
    ["clerk", "proj-clerk@example.test", "bookkeeper"],
    ["apclerk", "proj-apclerk@example.test", "ap_ar_clerk"],
    ["controller", "proj-controller@example.test", "controller"],
    ["auditor", "proj-auditor@example.test", "auditor"],
  ]) {
    const registered = await auth.register(email, password);
    await auth.assignRole({ companyId: "route-co", userId: registered.identity.id, role });
    users[key] = { email, id: registered.identity.id };
  }
  const payrollSeed = await seedPayrollEmployee(seed, env, { empNo: "ROUTE-EMP", fullName: "Route Rep" });
  const run = await env.payRun("clerk", (ctx) =>
    env.payroll.createRun(
      ctx,
      {
        scheduleId: payrollSeed.schedule.id,
        runNumber: "ROUTE-RUN-1",
        periodStart: "2026-12-07",
        periodEnd: "2026-12-13",
        payDate: "2026-12-18",
        lines: [{ employeeId: payrollSeed.employee.id, regularHours: "0", otHours: "0" }],
      },
      { wormSchema: false },
    ),
  );
  await seed.close();

  const handle = await startAccountingServer({
    uiDir: UI_DIR,
    path: dbPath,
    port: 0,
    noOpen: true,
  });
  t.after(() => handle.close());
  const base = handle.uiUrl.replace(/\/$/, "");
  const owner = client(base);
  assert.equal((await owner.login(users.owner.email, password)).status, 200);
  const auditor = client(base);
  assert.equal((await auditor.login(users.auditor.email, password)).status, 200);
  const clerk = client(base);
  assert.equal((await clerk.login(users.clerk.email, password)).status, 200);
  const apclerk = client(base);
  assert.equal((await apclerk.login(users.apclerk.email, password)).status, 200);
  const controller = client(base);
  assert.equal((await controller.login(users.controller.email, password)).status, 200);

  // Module gating before enable.
  const denied = await owner.request("/api/projects/proposals");
  assert.equal(denied.status, 503, denied.text);
  assert.equal(denied.body.code, "E_MODULE_DISABLED");
  const enabled = await owner.request("/api/companies/route-co/modules", {
    method: "PATCH",
    body: { projects: true, payroll: true },
  });
  assert.equal(enabled.status, 200, enabled.text);
  assert.equal(enabled.body.data.companyModules.projects, true);

  // RBAC: auditor can read but not create.
  assert.equal((await auditor.request("/api/projects/proposals")).status, 200);
  const deniedCreate = await auditor.request("/api/projects/proposals", {
    method: "POST",
    body: {
      proposalNumber: "NOPE",
      customerId: env.customer.id,
      title: "Nope",
      issueDate: "2026-12-10",
      validUntil: "2027-01-10",
      lines: [{ lineType: "service", description: "x", accountId: env.accounts["4020"], quantity: "1", unitPrice: "10" }],
    },
  });
  assert.equal(deniedCreate.status, 403, deniedCreate.text);
  assert.equal(deniedCreate.body.code, "E_AUTH_DENIED");

  // Clerk creates/sends proposal; spoofed actor fields ignored.
  const created = await clerk.request("/api/projects/proposals", {
    method: "POST",
    body: {
      proposalNumber: "ROUTE-P-1",
      customerId: env.customer.id,
      title: "Route Chiller Quote",
      salesEmployeeId: payrollSeed.employee.id,
      issueDate: "2026-12-10",
      validUntil: "2027-01-10",
      tax: "100",
      createdBy: "spoofed-user",
      approvedBy: "spoofed-approver",
      lines: [
        {
          lineType: "service",
          description: "Service call",
          accountId: env.accounts["4020"],
          quantity: "2",
          unitPrice: "500",
          commissionable: true,
        },
      ],
    },
  });
  assert.equal(created.status, 200, created.text);
  const proposal = created.body.data.proposal;
  assert.equal(proposal.createdBy, users.clerk.id);
  const sent = await clerk.request(`/api/projects/proposals/${proposal.id}/send`, {
    method: "POST",
    body: {},
  });
  assert.equal(sent.status, 200, sent.text);
  const clerkWin = await clerk.request(`/api/projects/proposals/${proposal.id}/win`, {
    method: "POST",
    body: { jobCode: "ROUTE-JOB", jobName: "Route Job", reserveInventory: false },
  });
  assert.equal(clerkWin.status, 403, clerkWin.text);
  assert.equal(clerkWin.body.code, "E_AUTH_DENIED");
  const won = await controller.request(`/api/projects/proposals/${proposal.id}/win`, {
    method: "POST",
    body: { jobCode: "ROUTE-JOB", jobName: "Route Job", reserveInventory: false },
  });
  assert.equal(won.status, 200, won.text);
  const jobId = won.body.data.job.id;

  // T&E approval bypass guard: bookkeeper/ap_ar_clerk cannot set status approved
  // via POST/PATCH; approval must use the /approve route by project:approve.
  for (const c of [clerk, apclerk]) {
    const deniedTimeApproved = await c.request("/api/projects/time", {
      method: "POST",
      body: {
        jobId,
        employeeId: payrollSeed.employee.id,
        workDate: "2026-12-11",
        hours: "1",
        costRate: "40",
        billRate: "100",
        billable: true,
        status: "approved",
        description: "Denied approved on create",
      },
    });
    assert.equal(deniedTimeApproved.status, 403, deniedTimeApproved.text);
    assert.equal(deniedTimeApproved.body.code, "E_AUTH_DENIED");
    const deniedExpenseApproved = await c.request("/api/projects/expenses", {
      method: "POST",
      body: {
        jobId,
        employeeId: payrollSeed.employee.id,
        expenseDate: "2026-12-11",
        category: "material",
        cost: "50",
        billable: true,
        status: "approved",
        description: "Denied approved expense on create",
      },
    });
    assert.equal(deniedExpenseApproved.status, 403, deniedExpenseApproved.text);
    assert.equal(deniedExpenseApproved.body.code, "E_AUTH_DENIED");
  }
  // Clerk creates draft T&E and controller approves via explicit /approve route.
  const te = await clerk.request("/api/projects/time", {
    method: "POST",
    body: {
      jobId,
      employeeId: payrollSeed.employee.id,
      workDate: "2026-12-11",
      hours: "2",
      costRate: "40",
      billRate: "100",
      billable: true,
      description: "Route labor",
      createdBy: "spoofed",
    },
  });
  assert.equal(te.status, 200, te.text);
  assert.equal(te.body.data.timeEntry.createdBy, users.clerk.id);
  assert.equal(te.body.data.timeEntry.status, "draft");
  const timeId = te.body.data.timeEntry.id;
  for (const c of [clerk, apclerk]) {
    const deniedPatchTime = await c.request(`/api/projects/time/${timeId}`, {
      method: "PATCH",
      body: { status: "approved" },
    });
    assert.equal(deniedPatchTime.status, 403, deniedPatchTime.text);
    assert.equal(deniedPatchTime.body.code, "E_AUTH_DENIED");
  }
  const approvedTime = await controller.request(`/api/projects/time/${timeId}/approve`, {
    method: "POST",
    body: {},
  });
  assert.equal(approvedTime.status, 200, approvedTime.text);
  assert.equal(approvedTime.body.data.timeEntry.status, "approved");
  assert.equal(approvedTime.body.data.timeEntry.approvedBy, users.controller.id);

  const draftExpense = await clerk.request("/api/projects/expenses", {
    method: "POST",
    body: {
      jobId,
      employeeId: payrollSeed.employee.id,
      expenseDate: "2026-12-11",
      category: "material",
      cost: "100",
      markupBps: 2000,
      billable: true,
      reimbursable: true,
      description: "Route material",
    },
  });
  assert.equal(draftExpense.status, 200, draftExpense.text);
  const expenseId = draftExpense.body.data.expense.id;
  assert.equal(draftExpense.body.data.expense.status, "draft");
  for (const c of [clerk, apclerk]) {
    const deniedPatchExpense = await c.request(`/api/projects/expenses/${expenseId}`, {
      method: "PATCH",
      body: { status: "approved" },
    });
    assert.equal(deniedPatchExpense.status, 403, deniedPatchExpense.text);
    assert.equal(deniedPatchExpense.body.code, "E_AUTH_DENIED");
  }
  const approvedExpense = await controller.request(`/api/projects/expenses/${expenseId}/approve`, {
    method: "POST",
    body: {},
  });
  assert.equal(approvedExpense.status, 200, approvedExpense.text);
  assert.equal(approvedExpense.body.data.expense.status, "approved");
  assert.equal(approvedExpense.body.data.expense.approvedBy, users.controller.id);

  const converted = await controller.request(
    `/api/projects/proposals/${proposal.id}/convert-invoice`,
    {
      method: "POST",
      body: {
        issueDate: "2026-12-12",
        dueDate: "2027-01-12",
        invoiceNumber: "ROUTE-INV-1",
        issueInventory: false,
      },
    },
  );
  assert.equal(converted.status, 200, converted.text);
  assert.equal(converted.body.data.invoice.status, "draft");
  assert.equal(converted.body.data.proposal.status, "billed");
  const commission = converted.body.data.commissions[0];
  assert.ok(commission?.id);
  const clerkApprove = await clerk.request(`/api/projects/commissions/${commission.id}/approve`, {
    method: "POST",
    body: {},
  });
  assert.equal(clerkApprove.status, 403, clerkApprove.text);
  const approved = await controller.request(`/api/projects/commissions/${commission.id}/approve`, {
    method: "POST",
    body: { approvedBy: "spoofed" },
  });
  assert.equal(approved.status, 200, approved.text);
  assert.equal(approved.body.data.commission.status, "approved");
  assert.equal(approved.body.data.commission.approvedBy, users.controller.id);

  // Quote entity document, own report routes, host optional dispatch and portfolio.
  const quoteHtml = await auditor.request(
    `/api/projects/proposals/${proposal.id}/document?format=html`,
  );
  assert.equal(quoteHtml.status, 200, quoteHtml.text);
  assert.match(quoteHtml.text, /Authorized signature/);
  assert.match(quoteHtml.headers.get("content-security-policy") ?? "", /default-src 'none'/);
  const quoteJson = await auditor.request(
    `/api/projects/proposals/${proposal.id}/document?format=json`,
  );
  assert.equal(quoteJson.status, 200, quoteJson.text);
  assert.equal(quoteJson.body.data.reportType, "proposal-quote");
  const profitability = await auditor.request(
    "/api/projects/reports/project-profitability?format=json",
  );
  assert.equal(profitability.status, 200, profitability.text);
  assert.equal(profitability.body.data.rows.length, 1);
  const commCsv = await auditor.request("/api/projects/reports/commission-statement?format=csv");
  assert.equal(commCsv.status, 200, commCsv.text);
  assert.match(commCsv.headers.get("content-type") ?? "", /text\/csv/);
  assert.match(commCsv.text, /Route Rep/);
  const hostReport = await auditor.request("/api/reports/project-profitability?format=json");
  assert.equal(hostReport.status, 200, hostReport.text);
  const catalog = await auditor.request("/api/reports");
  assert.equal(catalog.status, 200, catalog.text);
  assert.ok(catalog.body.data.reports.some((entry) => entry.type === "project-profitability"));
  assert.ok(catalog.body.data.reports.some((entry) => entry.type === "commission-statement"));
  const portfolio = await auditor.request("/api/portfolio");
  assert.equal(portfolio.status, 200, portfolio.text);
  const pco = portfolio.body.data.companies.find((entry) => entry.companyId === "route-co");
  assert.equal(pco.summary.projects.proposalCount, 1);
  assert.equal(pco.summary.projects.billedProposalCount, 1);

  // pull-projects requires payroll approval/post/prepare permissions; bookkeeper/ap_ar_clerk denied.
  for (const c of [clerk, apclerk]) {
    const deniedPull = await c.request(`/api/payroll/runs/${run.id}/pull-projects`, {
      method: "POST",
      body: { commissionIds: [commission.id] },
    });
    assert.equal(deniedPull.status, 403, deniedPull.text);
    assert.equal(deniedPull.body.code, "E_AUTH_DENIED");
  }
  // pull-projects integration hook links approved commission into payroll run.
  const pull = await owner.request(`/api/payroll/runs/${run.id}/pull-projects`, {
    method: "POST",
    body: { commissionIds: [commission.id] },
  });
  assert.equal(pull.status, 200, pull.text);
  assert.equal(pull.body.data.pulledCount, 1);
  const commissionAfter = await auditor.request(`/api/projects/commissions/${commission.id}`);
  assert.equal(commissionAfter.status, 200, commissionAfter.text);
  assert.equal(commissionAfter.body.data.commission.payrollRunId, run.id);
});

test("Stage 3 projects route MFA step-up check fails closed for commission approve", async () => {
  const response = {
    headersSent: false,
    writeHead() {},
    end() {},
  };
  await assert.rejects(
    () =>
      handleOptionalApiRoute({
        method: "POST",
        path: "/api/projects/commissions/c1/approve",
        url: new URL("http://localhost/api/projects/commissions/c1/approve"),
        scope: { companyId: "c", bookId: "b", roles: ["controller"] },
        companyModules: { inventory: true, payroll: true, projects: true, selfEmployedTax: false },
        request: { async *[Symbol.asyncIterator]() {} },
        response,
        state: {
          driver: {},
          store: {},
          authActive: true,
          auth: {
            authorize: async () => {},
            isMfaEnabled: () => true,
            mfaRequirement: async () => ({ required: false }),
          },
        },
        context: {
          authActive: true,
          session: {
            identity: { id: "controller-user", roles: ["controller"] },
            mfaVerified: undefined,
          },
        },
      }),
    (error) => error instanceof AccountingError && error.code === "E_MFA_REQUIRED",
  );
});


test("Stage 3 projects route MFA step-up blocks unverified project:approve time approval", async () => {
  const response = {
    headersSent: false,
    writeHead() {},
    end() {},
  };
  await assert.rejects(
    () =>
      handleOptionalApiRoute({
        method: "POST",
        path: "/api/projects/time/t1/approve",
        url: new URL("http://localhost/api/projects/time/t1/approve"),
        scope: { companyId: "c", bookId: "b", roles: ["controller"] },
        companyModules: { inventory: true, payroll: true, projects: true, selfEmployedTax: false },
        request: { async *[Symbol.asyncIterator]() {} },
        response,
        state: {
          driver: {},
          store: {},
          authActive: true,
          auth: {
            authorize: async () => {},
            isMfaEnabled: () => true,
            mfaRequirement: async () => ({ required: false }),
          },
        },
        context: {
          authActive: true,
          session: {
            identity: { id: "controller-user", roles: ["controller"] },
            mfaVerified: undefined,
          },
        },
      }),
    (error) => error instanceof AccountingError && error.code === "E_MFA_REQUIRED",
  );
});


async function assertStatusApprovedRequiresMfa(method, path) {
  const body = JSON.stringify({ status: "approved" });
  const response = {
    headersSent: false,
    writeHead() {},
    end() {},
  };
  await assert.rejects(
    () =>
      handleOptionalApiRoute({
        method,
        path,
        url: new URL(`http://localhost${path}`),
        scope: { companyId: "c", bookId: "b", roles: ["controller"] },
        companyModules: { inventory: true, payroll: true, projects: true, selfEmployedTax: false },
        request: {
          async *[Symbol.asyncIterator]() {
            yield Buffer.from(body, "utf8");
          },
        },
        response,
        state: {
          driver: {},
          store: {},
          authActive: true,
          auth: {
            authorize: async () => {},
            isMfaEnabled: () => true,
            mfaRequirement: async () => ({ required: false }),
          },
        },
        context: {
          authActive: true,
          session: {
            identity: { id: "controller-user", roles: ["controller"] },
            mfaVerified: false,
          },
        },
      }),
    (error) => error instanceof AccountingError && error.code === "E_MFA_REQUIRED",
  );
}

test("Stage 3 projects route MFA step-up blocks status-approved T&E POST/PATCH bypass", async () => {
  await assertStatusApprovedRequiresMfa("POST", "/api/projects/time");
  await assertStatusApprovedRequiresMfa("PATCH", "/api/projects/time/t1");
  await assertStatusApprovedRequiresMfa("POST", "/api/projects/expenses");
  await assertStatusApprovedRequiresMfa("PATCH", "/api/projects/expenses/e1");
});
