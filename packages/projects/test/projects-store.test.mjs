// SPDX-License-Identifier: MIT
// Stage 3 projects store integration tests: proposal lifecycle, standalone
// identity, compensation/reversal, SoD, races, failure injection at every
// boundary, reports and the full Mechanical Contractor end-to-end flow.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AccountingError,
  applyCoaTemplate,
  createAccountingAuth,
  createAccountingStore,
  initCoreBook,
  openDriver,
} from "../../host-node/dist/index.js";
import * as sub from "../../host-node/dist/subledgers.js";
import { InventoryStore } from "../../inventory/dist/index.js";
import { PayrollStore, createPiiKeyRing } from "../../payroll/dist/index.js";
import {
  ProjectsStore,
  buildCommissionStatementPayload,
  buildProjectProfitabilityPayload,
  buildProposalQuotePayload,
  computeCommissionStatement,
  getPortfolioSummary,
  getProjectsPortfolioSummary,
  getReportCatalog,
  parseRat,
  renderProjectsReport,
  resolveProjectsReportType,
  runProjectsTransaction,
} from "../dist/index.js";
import {
  NOW,
  PII_KEY,
  createSentProposal,
  createWonProposal,
  ensurePiiEnv,
  makeProposalInput,
  seedInventoryChiller,
  seedPayrollEmployee,
  setupProjects,
} from "./stage3-helpers.mjs";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-projects-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function ratEq(actual, expected) {
  const a = parseRat(actual, "actual");
  const b = parseRat(expected, "expected");
  return a.num * b.denom === b.num * a.denom;
}
function assertRat(actual, expected, label) {
  if (!ratEq(actual, expected)) {
    assert.fail(
      `${label ?? "rat"}: ${JSON.stringify(actual, (_k, v) => (typeof v === "bigint" ? v.toString() : v))} != ${expected}`,
    );
  }
}
function conflict(error) {
  return error instanceof AccountingError && error.httpStatus === 409;
}
async function count(driver, table, where = "", params = []) {
  const rows = await driver.query(`SELECT COUNT(*) AS n FROM ${table}${where ? ` WHERE ${where}` : ""}`, params);
  return Number(rows[0].n);
}
async function glBalance(driver, accountId, companyId = "proj-co", bookId) {
  const rows = await driver.query(
    `SELECT s.value_num, s.value_denom FROM splits s JOIN transactions t ON t.id = s.tx_id ` +
      `WHERE s.account_id = ? AND t.company_id = ? AND t.book_id = ? AND t.status = 'posted'`,
    [accountId, companyId, bookId],
  );
  let total = parseRat(0);
  for (const row of rows) {
    const value = parseRat({ num: String(row.value_num), denom: String(row.value_denom) });
    total = parseRat({
      num: total.num * value.denom + value.num * total.denom,
      denom: total.denom * value.denom,
    });
  }
  return total;
}

test("Stage 3 projects: proposal CRUD, send/win/job reservation, quote report and pure render <10ms", async (t) => {
  ensurePiiEnv();
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "proposal.db") });
  t.after(() => driver.close());
  const env = await setupProjects(driver, { companyId: "proj-co" });
  const chiller = await seedInventoryChiller(driver, env);
  const payroll = await seedPayrollEmployee(driver, env);

  const created = await env.projRun(
    "clerk-1",
    (ctx) => env.projects.createProposal(ctx, makeProposalInput(env, { chiller, salesEmployeeId: payroll.employee.id })),
    { idempotencyKey: "proposal-create-1" },
  );
  assert.equal(created.status, "draft");
  assertRat(created.total, "3100", "proposal total");
  const replay = await env.projRun(
    "clerk-2",
    (ctx) => env.projects.createProposal(ctx, makeProposalInput(env, { chiller, salesEmployeeId: payroll.employee.id })),
    { idempotencyKey: "proposal-create-1" },
  );
  assert.equal(replay.id, created.id);
  assert.equal(await count(driver, "project_proposals"), 1);
  await assert.rejects(
    () =>
      env.projRun(
        "clerk-1",
        (ctx) =>
          env.projects.createProposal(
            ctx,
            makeProposalInput(env, { chiller, salesEmployeeId: payroll.employee.id, tax: "200" }),
          ),
        { idempotencyKey: "proposal-create-1" },
      ),
    (error) => conflict(error) && error.code === "E_CONFLICT",
  );
  // Winning a draft proposal is invalid per E_PROJECT_INVALID_STATE contract.
  await assert.rejects(
    () =>
      env.projRun("approver-1", (ctx) => env.projects.winProposal(ctx, created.id, { jobCode: "DRAFT-JOB" })),
    (error) => error instanceof AccountingError && error.code === "E_PROJECT_INVALID_STATE" && error.httpStatus === 409,
  );
  const updated = await env.projRun("clerk-1", (ctx) =>
    env.projects.updateProposal(ctx, { id: created.id, expectedVersion: created.version, notes: "Updated quote note" }),
  );
  assert.equal(updated.notes, "Updated quote note");
  const sent = await env.projRun("clerk-1", (ctx) => env.projects.sendProposal(ctx, created.id));
  assert.equal(sent.status, "sent");
  const winReplay = await env.projRun(
    "approver-1",
    (ctx) => env.projects.winProposal(ctx, created.id, { jobCode: "JOB-1", jobName: "Chiller Install" }),
    { idempotencyKey: "win-1" },
  );
  assert.equal(winReplay.proposal.status, "won");
  assert.ok(winReplay.job.id);
  assert.equal(winReplay.reservations.length, 1);
  assert.equal(winReplay.reservations[0].serials[0].status, "reserved");
  const serialAfterWin = (
    await driver.query("SELECT status, reserved_proposal_id, job_id FROM inventory_serials WHERE id = ?", [chiller.serial.id])
  )[0];
  assert.equal(serialAfterWin.status, "reserved");
  assert.equal(serialAfterWin.reserved_proposal_id, created.id);
  assert.equal(serialAfterWin.job_id, winReplay.job.id);

  // Quote payload/render + closed guard tamper rejection.
  const quote = await buildProposalQuotePayload(driver, {
    companyId: env.scope.companyId,
    bookId: env.scope.bookId,
    proposalId: created.id,
    generatedAt: NOW.toISOString(),
  });
  assert.equal(quote.reportType, "proposal-quote");
  assertRat(quote.totals.subtotal, "3000");
  assertRat(quote.totals.tax, "100");
  assertRat(quote.totals.total, "3100");
  assert.deepEqual(quote.signatureBlock, ["Authorized signature", "Date"]);
  const html = renderProjectsReport(quote, { format: "html" });
  assert.match(html.html, /Authorized signature/);
  assert.match(html.html, /Acme Mechanical LLC/);
  const json = renderProjectsReport(quote, { format: "json" });
  assert.equal(JSON.parse(json.json).reportType, "proposal-quote");
  assert.throws(
    () => renderProjectsReport({ ...quote, totals: { ...quote.totals, total: { num: "3099", denom: "1" } } }, { format: "html" }),
    (error) => error instanceof AccountingError && error.code === "E_REPORT_GUARD",
  );
  assert.throws(
    () => renderProjectsReport(quote, { format: "csv" }),
    (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS",
  );
  assert.equal(getReportCatalog().length, 3);
  assert.equal(getReportCatalog({ projects: false }).length, 0);
  assert.equal(resolveProjectsReportType("profitability"), "project-profitability");
  assert.equal(resolveProjectsReportType("commission-summary"), "commission-statement");
  assert.equal(resolveProjectsReportType("nope"), null);

  // Pure render benchmark: 100-row profitability report.
  const synthetic = {
    ...(await buildProjectProfitabilityPayload(driver, {
      companyId: env.scope.companyId,
      bookId: env.scope.bookId,
      generatedAt: NOW.toISOString(),
    })),
  };
  const baseRow = {
    jobId: "j",
    jobCode: "J",
    jobName: "Job",
    customerId: null,
    proposalId: null,
    proposalNumber: null,
    bidAmount: { num: "100", denom: "1" },
    billedAmount: { num: "100", denom: "1" },
    laborCost: { num: "10", denom: "1" },
    expenseCost: { num: "10", denom: "1" },
    commissionCost: { num: "10", denom: "1" },
    totalCost: { num: "30", denom: "1" },
    grossMargin: { num: "70", denom: "1" },
    bidDisplay: "100.00",
    billedDisplay: "100.00",
    laborDisplay: "10.00",
    expenseDisplay: "10.00",
    commissionDisplay: "10.00",
    totalCostDisplay: "30.00",
    marginDisplay: "70.00",
  };
  const rows100 = Array.from({ length: 100 }, (_, index) => ({
    ...baseRow,
    jobId: `job-${index}`,
    jobCode: `J-${String(index).padStart(3, "0")}`,
    jobName: `Job ${index}`,
  }));
  const totals100 = {
    bidAmount: { num: "10000", denom: "1" },
    billedAmount: { num: "10000", denom: "1" },
    laborCost: { num: "1000", denom: "1" },
    expenseCost: { num: "1000", denom: "1" },
    commissionCost: { num: "1000", denom: "1" },
    totalCost: { num: "3000", denom: "1" },
    grossMargin: { num: "7000", denom: "1" },
    bidDisplay: "10,000.00",
    billedDisplay: "10,000.00",
    laborDisplay: "1,000.00",
    expenseDisplay: "1,000.00",
    commissionDisplay: "1,000.00",
    totalCostDisplay: "3,000.00",
    marginDisplay: "7,000.00",
  };
  const benchPayload = { ...synthetic, rows: rows100, totals: totals100 };
  const timings = [];
  let benchArtifact;
  for (let index = 0; index < 5; index += 1) {
    const start = process.hrtime.bigint();
    benchArtifact = renderProjectsReport(benchPayload, { format: "html" });
    timings.push(Number(process.hrtime.bigint() - start) / 1e6);
  }
  timings.sort((a, b) => a - b);
  const median = timings[2];
  assert.ok(median < 10, `pure profitability render median ${median.toFixed(2)}ms >= 10ms`);
  assert.match(benchArtifact.html, /J-099/);
  t.diagnostic(`project profitability pure render median=${median.toFixed(3)}ms`);
});

test("Stage 3 projects: standalone identity cross-company rejection and auth-disabled staff codes", async (t) => {
  ensurePiiEnv();
  const dir = tempDir(t);
  // Standalone without payroll/auth tables: non-empty staff code accepted.
  const d1 = await openDriver({ engine: "sqlite", path: join(dir, "standalone.db") });
  t.after(() => d1.close());
  const env1 = await setupProjects(d1, {
    companyId: "solo-co",
    modules: ["multi-company", "subledgers", "advanced-gl", "projects"],
    noPayroll: true,
    noInventory: true,
    skipPayrollAccounts: true,
    companyModules: { inventory: false, payroll: false, projects: true },
    payrollEnabled: false,
    inventoryEnabled: false,
  });
  const sent = await env1.projRun("clerk", (ctx) =>
    env1.projects.createProposal(
      ctx,
      makeProposalInput(env1, { salesEmployeeId: "staff-code-7", proposalNumber: "SOLO-1" }),
    ),
  );
  assert.equal(sent.salesEmployeeId, "staff-code-7");
  const sentReady = await env1.projRun("clerk", (ctx) => env1.projects.sendProposal(ctx, sent.id));
  assert.equal(sentReady.status, "sent");
  const job = await env1.projRun("approver", (ctx) =>
    env1.projects.winProposal(ctx, sent.id, { jobCode: "SOLO-JOB", jobName: "Solo Job" }),
  );
  const entry = await env1.projRun("clerk", (ctx) =>
    env1.projects.createTimeEntry(ctx, {
      jobId: job.job.id,
      employeeId: "staff-code-7",
      workDate: "2026-12-11",
      hours: "2",
      costRate: "40",
      billRate: "90",
      billable: true,
      status: "approved",
      description: "Solo field work",
    }),
  );
  assert.equal(entry.employeeId, "staff-code-7");

  // Auth-enabled standalone: active company_memberships user accepted; foreign rejects.
  const d2 = await openDriver({ engine: "sqlite", path: join(dir, "membership.db") });
  t.after(() => d2.close());
  const env2 = await setupProjects(d2, {
    companyId: "member-co",
    modules: ["multi-company", "auth", "subledgers", "advanced-gl", "projects"],
    noPayroll: true,
    noInventory: true,
    skipPayrollAccounts: true,
    companyModules: { inventory: false, payroll: false, projects: true },
    payrollEnabled: false,
    inventoryEnabled: false,
  });
  const auth = await createAccountingAuth({ driver: d2 });
  const userA = await auth.register("member-a@example.test", "StrongPass1A");
  await auth.assignRole({ companyId: "member-co", userId: userA.identity.id, role: "bookkeeper" });
  const userB = await auth.register("member-b@example.test", "StrongPass1A");
  await auth.assignRole({ companyId: "other-co", userId: userB.identity.id, role: "bookkeeper" });
  const memProposal = await env2.projRun("clerk", (ctx) =>
    env2.projects.createProposal(
      ctx,
      makeProposalInput(env2, { salesEmployeeId: userA.identity.id, proposalNumber: "MEM-1" }),
    ),
  );
  assert.equal(memProposal.salesEmployeeId, userA.identity.id);
  await assert.rejects(
    () =>
      env2.projRun("clerk", (ctx) =>
        env2.projects.createProposal(
          ctx,
          makeProposalInput(env2, { salesEmployeeId: userB.identity.id, proposalNumber: "MEM-2" }),
        ),
      ),
    (error) => error instanceof AccountingError && error.httpStatus === 404,
  );

  // Cross-company customer/account/job/invoice references fail closed 404.
  const d3 = await openDriver({ engine: "sqlite", path: join(dir, "cross.db") });
  t.after(() => d3.close());
  const initA = await initCoreBook(d3, {
    companyId: "co-a",
    legalName: "A",
    bookName: "A Book",
    modules: ["multi-company", "auth", "subledgers", "advanced-gl", "inventory", "payroll", "projects"],
  });
  const storeA = createAccountingStore(d3);
  await applyCoaTemplate(storeA, "us-small-business-gaap", { companyId: "co-a", bookId: initA.bookId });
  const initB = await initCoreBook(d3, {
    companyId: "co-b",
    legalName: "B",
    bookName: "B Book",
    modules: ["multi-company", "subledgers", "advanced-gl"],
  });
  const storeB = createAccountingStore(d3);
  const customerB = await sub.createCustomer(d3, storeB, {
    companyId: "co-b",
    bookId: initB.bookId,
    name: "Foreign Customer",
  });
  const acctRows = await d3.query("SELECT id, code FROM accounts WHERE company_id = 'co-a' AND book_id = ?", [initA.bookId]);
  const accountA = acctRows.find((row) => row.code === "4020")?.id;
  const projectsA = new ProjectsStore({
    driver: d3,
    accountingStore: storeA,
    companyModules: { inventory: false, payroll: false, projects: true },
    payrollEnabled: false,
    inventoryEnabled: false,
  });
  await assert.rejects(
    () =>
      runProjectsTransaction(
        d3,
        { companyId: "co-a", bookId: initA.bookId, actorId: "clerk", now: NOW },
        (ctx) =>
          projectsA.createProposal(ctx, {
            proposalNumber: "CROSS-1",
            customerId: customerB.id,
            title: "Cross",
            issueDate: "2026-12-01",
            validUntil: "2026-12-31",
            lines: [{ lineType: "service", description: "x", accountId: accountA, quantity: "1", unitPrice: "10" }],
          }),
      ),
    (error) => error instanceof AccountingError && error.httpStatus === 404,
  );
  await assert.rejects(
    () =>
      runProjectsTransaction(
        d3,
        { companyId: "co-a", bookId: initA.bookId, actorId: "clerk", now: NOW },
        (ctx) =>
          projectsA.createProposal(ctx, {
            proposalNumber: "CROSS-2",
            customerId: "missing",
            title: "Cross",
            issueDate: "2026-12-01",
            validUntil: "2026-12-31",
            lines: [{ lineType: "service", description: "x", accountId: accountA, quantity: "1", unitPrice: "10" }],
          }),
      ),
    (error) => error instanceof AccountingError && error.httpStatus === 404,
  );
});

test("Stage 3 projects: convertToInvoice is draft SoD-preserving, issues inventory, accrues commissions and marks T&E billed", async (t) => {
  ensurePiiEnv();
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "convert.db") });
  t.after(() => driver.close());
  const env = await setupProjects(driver, { companyId: "proj-co" });
  const chiller = await seedInventoryChiller(driver, env);
  const payroll = await seedPayrollEmployee(driver, env);
  const { proposal, won } = await createWonProposal(driver, env, {
    chiller,
    salesEmployeeId: payroll.employee.id,
    proposalNumber: "CONV-1",
  });
  const te = await env.projRun("clerk-1", (ctx) =>
    env.projects.createTimeEntry(ctx, {
      jobId: won.job.id,
      employeeId: payroll.employee.id,
      workDate: "2026-12-11",
      hours: "2",
      costRate: "40",
      billRate: "90",
      billable: true,
      status: "approved",
      description: "Install labor",
    }),
  );
  const exp = await env.projRun("clerk-1", (ctx) =>
    env.projects.createExpense(ctx, {
      jobId: won.job.id,
      employeeId: payroll.employee.id,
      expenseDate: "2026-12-11",
      category: "material",
      cost: "75",
      markupBps: 2000,
      billable: true,
      reimbursable: true,
      status: "approved",
      description: "Fittings",
    }),
  );
  const converted = await env.projRun(
    "converter-1",
    (ctx) =>
      env.projects.convertToInvoice(ctx, proposal.id, {
        issueDate: "2026-12-12",
        dueDate: "2027-01-12",
      }),
    { idempotencyKey: "convert-1" },
  );
  assert.equal(converted.replayed, false);
  assert.equal(converted.invoice.status, "draft");
  assert.equal(converted.invoice.createdBy, "converter-1");
  assert.equal(converted.proposal.status, "billed");
  assert.equal(converted.proposal.convertedInvoiceId, converted.invoice.id);
  assertRat(converted.invoice.subtotal, "3270");
  assertRat(converted.invoice.total, "3370");
  assert.equal(converted.timeEntriesBilled.length, 1);
  assert.equal(converted.expensesBilled.length, 1);
  assertRat(converted.inventoryIssue.totalCost, "1200");
  assert.equal(converted.commissions.length, 2);
  assert.deepEqual(converted.commissions.map((c) => c.commissionType).sort(), ["equipment", "service"]);
  for (const commission of converted.commissions) {
    assert.equal(commission.status, "accrued");
    assert.equal(commission.invoiceId, converted.invoice.id);
    assert.equal(commission.proposalId, proposal.id);
  }
  const serial = (
    await driver.query("SELECT status, issued_invoice_id, job_id FROM inventory_serials WHERE id = ?", [chiller.serial.id])
  )[0];
  assert.equal(serial.status, "issued");
  assert.equal(serial.issued_invoice_id, converted.invoice.id);
  assert.equal(serial.job_id, won.job.id);
  const teRow = (await driver.query("SELECT status, invoice_id FROM project_time_entries WHERE id = ?", [te.id]))[0];
  assert.equal(teRow.status, "billed");
  assert.equal(teRow.invoice_id, converted.invoice.id);
  const expRow = (await driver.query("SELECT status, invoice_id, bill_amount_num, bill_amount_denom FROM project_expenses WHERE id = ?", [exp.id]))[0];
  assert.equal(expRow.status, "billed");
  assert.equal(expRow.invoice_id, converted.invoice.id);
  assertRat({ num: String(expRow.bill_amount_num), denom: String(expRow.bill_amount_denom) }, "90");
  // Inventory COGS post and GL split: Dr COGS 1200 / Cr Inventory 1200.
  assertRat(await glBalance(driver, env.accounts["5010"], env.scope.companyId, env.scope.bookId), "1200");
  assertRat(await glBalance(driver, env.accounts["1200"], env.scope.companyId, env.scope.bookId), "0");
  // Idempotent replay returns same invoice without duplicating stock/commissions.
  const replay = await env.projRun(
    "converter-1",
    (ctx) =>
      env.projects.convertToInvoice(ctx, proposal.id, {
        issueDate: "2026-12-12",
        dueDate: "2027-01-12",
      }),
    { idempotencyKey: "convert-1" },
  );
  assert.equal(replay.replayed, true);
  assert.equal(replay.invoice.id, converted.invoice.id);
  assert.deepEqual(replay.timeEntriesBilled, converted.timeEntriesBilled);
  assert.deepEqual(replay.expensesBilled, converted.expensesBilled);
  assert.equal(await count(driver, "sales_commissions"), 2);
  assert.equal(await count(driver, "inventory_movements", "movement_type = 'issue'"), 1);
  await assert.rejects(
    () =>
      env.projRun(
        "converter-1",
        (ctx) =>
          env.projects.convertToInvoice(ctx, proposal.id, {
            issueDate: "2026-12-13",
            dueDate: "2027-01-12",
          }),
        { idempotencyKey: "convert-1" },
      ),
    (error) => conflict(error) && error.code === "E_CONFLICT",
  );

  // SoD: converter cannot self-post invoice; separate controller approves/posts.
  await sub.approveInvoice(driver, env.accountingStore, {
    ...env.scope,
    id: converted.invoice.id,
    approvedBy: "controller-1",
  });
  await assert.rejects(
    () =>
      sub.postInvoice(driver, env.accountingStore, {
        ...env.scope,
        id: converted.invoice.id,
        postedBy: "converter-1",
        actorRoles: ["controller"],
      }),
    (error) => error instanceof AccountingError && error.code === "E_AUTH_DENIED" && error.httpStatus === 403,
  );
  const posted = await sub.postInvoice(driver, env.accountingStore, {
    ...env.scope,
    id: converted.invoice.id,
    postedBy: "controller-2",
    actorRoles: ["controller"],
  });
  assert.equal(posted.invoice.status, "posted");
});

test("Stage 3 projects: draft conversion compensation restores inventory/COGS, voids commissions and unbills T&E/proposal", async (t) => {
  ensurePiiEnv();
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "compensate.db") });
  t.after(() => driver.close());
  const env = await setupProjects(driver, { companyId: "proj-co" });
  const chiller = await seedInventoryChiller(driver, env);
  const payroll = await seedPayrollEmployee(driver, env);
  const { proposal, won } = await createWonProposal(driver, env, {
    chiller,
    salesEmployeeId: payroll.employee.id,
    proposalNumber: "COMP-1",
  });
  const te = await env.projRun("clerk-1", (ctx) =>
    env.projects.createTimeEntry(ctx, {
      jobId: won.job.id,
      employeeId: payroll.employee.id,
      workDate: "2026-12-11",
      hours: "1",
      costRate: "40",
      billRate: "90",
      billable: true,
      status: "approved",
      description: "Field labor",
    }),
  );
  const converted = await env.projRun("converter-1", (ctx) =>
    env.projects.convertToInvoice(ctx, proposal.id, {
      issueDate: "2026-12-12",
      dueDate: "2027-01-12",
      invoiceNumber: "COMP-INV-1",
    }),
  );
  assertRat(await glBalance(driver, env.accounts["5010"], env.scope.companyId, env.scope.bookId), "1200");
  await assert.rejects(
    () =>
      env.projRun("controller-1", (ctx) =>
        env.projects.compensateConvertedInvoice(ctx, proposal.id, {
          expectedVersion: converted.proposal.version + 1,
          postDate: "2026-12-13",
        }),
      ),
    (error) => conflict(error) && error.code === "E_CONFLICT",
  );
  const compensated = await env.projRun("controller-1", (ctx) =>
    env.projects.compensateConvertedInvoice(ctx, proposal.id, {
      expectedVersion: converted.proposal.version,
      postDate: "2026-12-13",
    }),
  );
  assert.equal(compensated.proposal.status, "won");
  assert.equal(compensated.proposal.convertedInvoiceId, null);
  assert.equal(compensated.invoice.status, "voided");
  assertRat(compensated.reversedInventoryCost, "1200");
  assert.ok(compensated.glTransaction?.id);
  assert.equal(compensated.voidedCommissions.length, 2);
  assert.deepEqual(compensated.unlinkedTimeEntries, [te.id]);
  const serial = (
    await driver.query("SELECT status, issued_invoice_id, job_id FROM inventory_serials WHERE id = ?", [chiller.serial.id])
  )[0];
  assert.equal(serial.status, "in_stock");
  assert.equal(serial.issued_invoice_id, null);
  assert.equal(serial.job_id, null);
  const stock = (await driver.query("SELECT qty_on_hand_num, qty_on_hand_denom, total_cost_num, total_cost_denom FROM inventory_stock"))[0];
  assertRat({ num: String(stock.qty_on_hand_num), denom: String(stock.qty_on_hand_denom) }, "1");
  assertRat({ num: String(stock.total_cost_num), denom: String(stock.total_cost_denom) }, "1200");
  // Reversing GL brings COGS and inventory asset to zero (net of receipt? receipt asset 1200).
  assertRat(await glBalance(driver, env.accounts["5010"], env.scope.companyId, env.scope.bookId), "0");
  assertRat(await glBalance(driver, env.accounts["1200"], env.scope.companyId, env.scope.bookId), "1200");
  assert.equal(await count(driver, "sales_commissions", "status = 'voided'"), 2);
  const teRow = (await driver.query("SELECT status, invoice_id FROM project_time_entries WHERE id = ?", [te.id]))[0];
  assert.equal(teRow.status, "approved");
  assert.equal(teRow.invoice_id, null);
  // Re-converting after compensation is allowed (metadata slot cleared; new invoice key).
  const reconverted = await env.projRun(
    "converter-1",
    (ctx) =>
      env.projects.convertToInvoice(ctx, proposal.id, {
        issueDate: "2026-12-14",
        dueDate: "2027-01-14",
        invoiceNumber: "COMP-INV-2",
      }),
    { idempotencyKey: "convert-comp-2" },
  );
  assert.equal(reconverted.invoice.status, "draft");
  assert.equal(reconverted.proposal.status, "billed");
});

test("Stage 3 projects: issueInventory=false creates draft invoice/proposal billed with zero inventory/COGS", async (t) => {
  ensurePiiEnv();
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "noissue.db") });
  t.after(() => driver.close());
  const env = await setupProjects(driver, { companyId: "proj-co" });
  const chiller = await seedInventoryChiller(driver, env);
  const payroll = await seedPayrollEmployee(driver, env);
  const { proposal } = await createWonProposal(driver, env, {
    chiller,
    salesEmployeeId: payroll.employee.id,
    proposalNumber: "NOISSUE-1",
  });
  const beforeMovements = await count(driver, "inventory_movements");
  const converted = await env.projRun("converter", (ctx) =>
    env.projects.convertToInvoice(ctx, proposal.id, {
      issueDate: "2026-12-12",
      issueInventory: false,
      accrueCommissions: false,
    }),
  );
  assert.equal(converted.invoice.status, "draft");
  assert.equal(converted.proposal.status, "billed");
  assert.equal(converted.inventoryIssue, null);
  assert.equal(await count(driver, "inventory_movements"), beforeMovements);
  assert.equal(await count(driver, "sales_commissions"), 0);
  assertRat(await glBalance(driver, env.accounts["5010"], env.scope.companyId, env.scope.bookId), "0");
  const serial = (await driver.query("SELECT status FROM inventory_serials WHERE id = ?", [chiller.serial.id]))[0];
  assert.equal(serial.status, "reserved");
});

test("Stage 3 projects: concurrent conversion and commission payout races yield exactly one winner and one 409", async (t) => {
  ensurePiiEnv();
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "races.db") });
  t.after(() => driver.close());
  const env = await setupProjects(driver, { companyId: "proj-co" });
  const chiller = await seedInventoryChiller(driver, env);
  const payroll = await seedPayrollEmployee(driver, env);
  const { proposal, won } = await createWonProposal(driver, env, {
    chiller,
    salesEmployeeId: payroll.employee.id,
    proposalNumber: "RACE-1",
  });
  const convertOptions = { issueDate: "2026-12-12", dueDate: "2027-01-12" };
  const attemptConvert = (key) =>
    env.projRun(
      "converter",
      (ctx) => env.projects.convertToInvoice(ctx, proposal.id, convertOptions),
      key ? { idempotencyKey: key } : {},
    );
  const settled = await Promise.allSettled([attemptConvert("race-a"), attemptConvert("race-b")]);
  const fulfilled = settled.filter((entry) => entry.status === "fulfilled");
  const rejected = settled.filter((entry) => entry.status === "rejected");
  assert.equal(fulfilled.length, 1, "expected exactly one conversion winner");
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason instanceof AccountingError, true);
  assert.equal(rejected[0].reason.httpStatus, 409);
  assert.equal(rejected[0].reason.code, "E_PROJECT_ALREADY_BILLED");
  assert.equal(await count(driver, "invoices"), 1);
  assert.equal(await count(driver, "sales_commissions"), 2);

  // Missing idempotency keys with identical options: same 1-winner/409 outcome.
  const secondProposal = await createWonProposal(driver, env, {
    salesEmployeeId: payroll.employee.id,
    proposalNumber: "RACE-MISSING-KEYS",
    lines: [
      {
        lineType: "service",
        description: "No-key race service",
        accountId: env.accounts["4020"],
        quantity: "1",
        unitPrice: "100",
        commissionable: false,
      },
    ],
  });
  const attemptNoKey = () =>
    env.projRun("converter", (ctx) =>
      env.projects.convertToInvoice(ctx, secondProposal.proposal.id, convertOptions),
    );
  const settledNoKey = await Promise.allSettled([attemptNoKey(), attemptNoKey()]);
  const fulfilledNoKey = settledNoKey.filter((entry) => entry.status === "fulfilled");
  const rejectedNoKey = settledNoKey.filter((entry) => entry.status === "rejected");
  assert.equal(fulfilledNoKey.length, 1, "expected exactly one missing-key conversion winner");
  assert.equal(rejectedNoKey.length, 1);
  assert.equal(rejectedNoKey[0].reason instanceof AccountingError, true);
  assert.equal(rejectedNoKey[0].reason.httpStatus, 409);
  assert.equal(rejectedNoKey[0].reason.code, "E_PROJECT_ALREADY_BILLED");

  // Commission payout race: both attempt to pay the same commission; one 409.
  const [c1, c2] = await env.projects.listCommissions({
    ...env.scope,
    invoiceId: fulfilled[0].value.invoice.id,
  });
  const approved = await env.projRun("controller", async (ctx) => {
    await env.projects.approveCommission(ctx, c1.id);
    await env.projects.approveCommission(ctx, c2.id);
    return ctx.tx.query("SELECT * FROM sales_commissions ORDER BY id");
  });
  void approved;
  const run1 = await env.payRun("clerk", (ctx) =>
    env.payroll.createRun(
      ctx,
      {
        scheduleId: payroll.schedule.id,
        runNumber: "RACE-RUN-1",
        periodStart: "2026-12-07",
        periodEnd: "2026-12-13",
        payDate: "2026-12-18",
        lines: [{ employeeId: payroll.employee.id, regularHours: "0", otHours: "0" }],
      },
      { wormSchema: false },
    ),
  );
  const run2 = await env.payRun("clerk", (ctx) =>
    env.payroll.createRun(
      ctx,
      {
        scheduleId: payroll.schedule.id,
        runNumber: "RACE-RUN-2",
        periodStart: "2026-12-14",
        periodEnd: "2026-12-20",
        payDate: "2026-12-25",
        lines: [{ employeeId: payroll.employee.id, regularHours: "0", otHours: "0" }],
      },
      { wormSchema: false },
    ),
  );
  const payoutAttempt = (runId, key) =>
    env.projRun(
      "clerk",
      (ctx) => env.projects.markPaidByPayrollRun(ctx, runId, { commissionIds: [c1.id] }),
      { idempotencyKey: key },
    );
  const payouts = await Promise.allSettled([
    payoutAttempt(run1.id, "payout-a"),
    payoutAttempt(run2.id, "payout-b"),
  ]);
  const paidOk = payouts.filter((entry) => entry.status === "fulfilled");
  const paidFail = payouts.filter((entry) => entry.status === "rejected");
  assert.equal(paidOk.length, 1, "expected exactly one payout winner");
  assert.equal(paidFail.length, 1);
  assert.equal(paidFail[0].reason instanceof AccountingError, true);
  assert.equal(paidFail[0].reason.httpStatus, 409);
  void won;
});

test("Stage 3 projects: failure injection at every convertToInvoice boundary rolls back 100% atomically", async (t) => {
  ensurePiiEnv();
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "failure-convert.db") });
  t.after(() => driver.close());
  const env = await setupProjects(driver, { companyId: "proj-co" });
  const chiller = await seedInventoryChiller(driver, env);
  const payroll = await seedPayrollEmployee(driver, env);
  const { proposal, won } = await createWonProposal(driver, env, {
    chiller,
    salesEmployeeId: payroll.employee.id,
    proposalNumber: "FAIL-CONV",
  });
  await env.projRun("clerk", (ctx) =>
    env.projects.createTimeEntry(ctx, {
      jobId: won.job.id,
      employeeId: payroll.employee.id,
      workDate: "2026-12-11",
      hours: "2",
      costRate: "40",
      billRate: "90",
      billable: true,
      status: "approved",
      description: "T&E",
    }),
  );
  const baseline = {
    invoices: await count(driver, "invoices"),
    movements: await count(driver, "inventory_movements"),
    commissions: await count(driver, "sales_commissions"),
    transactions: await count(driver, "transactions"),
    proposalStatus: (
      await driver.query("SELECT status, converted_invoice_id, version FROM project_proposals WHERE id = ?", [proposal.id])
    )[0],
    serial: (await driver.query("SELECT status, issued_invoice_id FROM inventory_serials WHERE id = ?", [chiller.serial.id]))[0],
    te: (await driver.query("SELECT status, invoice_id FROM project_time_entries"))[0],
    stock: (await driver.query("SELECT qty_on_hand_num, qty_on_hand_denom, total_cost_num, total_cost_denom FROM inventory_stock"))[0],
  };
  const realSub = {
    createJobInTransaction: (tx, input) => sub.createJobInTransaction(tx, input),
    createInvoiceInTransaction: (tx, store, input, options) =>
      sub.createInvoiceInTransaction(tx, store, input, options),
  };
  const realInv = new InventoryStore({ driver, accountingStore: env.accountingStore });
  // 1. Failure after invoice creation.
  const failAfterInvoice = new ProjectsStore({
    driver,
    accountingStore: env.accountingStore,
    companyModules: { inventory: true, payroll: true, projects: true },
    subledgerPort: {
      ...realSub,
      async createInvoiceInTransaction(tx, store, input, options) {
        await sub.createInvoiceInTransaction(tx, store, input, options);
        throw new AccountingError("E_CLI_FAILED", "injected failure after invoice creation");
      },
    },
  });
  await assert.rejects(
    () =>
      env.projRun("clerk", (ctx) =>
        failAfterInvoice.convertToInvoice(ctx, proposal.id, {
          issueDate: "2026-12-12",
          dueDate: "2027-01-12",
          invoiceNumber: "FAIL-1",
        }),
      ),
    (error) => error instanceof AccountingError && error.code === "E_CLI_FAILED",
  );
  assert.equal(await count(driver, "invoices"), baseline.invoices);
  assert.equal(await count(driver, "inventory_movements"), baseline.movements);
  assert.equal(await count(driver, "sales_commissions"), baseline.commissions);
  assert.equal(await count(driver, "transactions"), baseline.transactions);

  // 2. Failure after inventory issue/COGS.
  const failAfterInventory = new ProjectsStore({
    driver,
    accountingStore: env.accountingStore,
    companyModules: { inventory: true, payroll: true, projects: true },
    subledgerPort: realSub,
    inventoryPort: {
      reserveForProposal: (ctx, input, options) => realInv.reserveForProposal(ctx, input, options),
      releaseReservation: (ctx, input, options) => realInv.releaseReservation(ctx, input, options),
      issueForInvoiceOrProject: async (ctx, input, options) => {
        await realInv.issueForInvoiceOrProject(ctx, input, options);
        throw new AccountingError("E_CLI_FAILED", "injected failure after inventory issue");
      },
      getAvailableStock: (a, b) => realInv.getAvailableStock(a, b),
    },
  });
  await assert.rejects(
    () =>
      env.projRun("clerk", (ctx) =>
        failAfterInventory.convertToInvoice(ctx, proposal.id, {
          issueDate: "2026-12-12",
          dueDate: "2027-01-12",
          invoiceNumber: "FAIL-2",
        }),
      ),
    (error) => error instanceof AccountingError && error.code === "E_CLI_FAILED",
  );
  assert.equal(await count(driver, "invoices"), baseline.invoices);
  assert.equal(await count(driver, "inventory_movements"), baseline.movements);
  assert.equal(await count(driver, "sales_commissions"), baseline.commissions);
  assert.equal(await count(driver, "transactions"), baseline.transactions);
  assert.equal(
    (await driver.query("SELECT status FROM inventory_serials WHERE id = ?", [chiller.serial.id]))[0].status,
    "reserved",
  );

  // 3. Failure after commission accrual / before proposal+t&e billed update: trigger on proposal update.
  await driver.execute(
    `CREATE TRIGGER fail_proposal_billed BEFORE UPDATE OF status ON project_proposals ` +
      `WHEN NEW.status = 'billed' BEGIN SELECT RAISE(ABORT, 'injected proposal billed failure'); END`,
  );
  try {
    await assert.rejects(
      () =>
        env.projRun("clerk", (ctx) =>
          env.projects.convertToInvoice(ctx, proposal.id, {
            issueDate: "2026-12-12",
            dueDate: "2027-01-12",
            invoiceNumber: "FAIL-3",
          }),
        ),
      (error) => /injected proposal billed failure|E_CONFLICT|E_CLI_FAILED/i.test(String(error.message)),
    );
  } finally {
    await driver.execute("DROP TRIGGER IF EXISTS fail_proposal_billed");
  }
  assert.equal(await count(driver, "invoices"), baseline.invoices);
  assert.equal(await count(driver, "inventory_movements"), baseline.movements);
  assert.equal(await count(driver, "sales_commissions"), baseline.commissions);
  assert.equal(await count(driver, "transactions"), baseline.transactions);
  assert.equal(
    (await driver.query("SELECT status FROM project_proposals WHERE id = ?", [proposal.id]))[0].status,
    "won",
  );
  assert.equal(
    (await driver.query("SELECT status FROM project_time_entries"))[0].status,
    "approved",
  );
  assert.equal(
    (await driver.query("SELECT status FROM inventory_serials WHERE id = ?", [chiller.serial.id]))[0].status,
    "reserved",
  );
  assertRat(await glBalance(driver, env.accounts["5010"], env.scope.companyId, env.scope.bookId), "0");
});

test("Stage 3 projects: failure injection at every postPayrollRun integration boundary rolls back GL/commissions/T&E/run atomically", async (t) => {
  ensurePiiEnv();
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "failure-payroll.db") });
  t.after(() => driver.close());
  const env = await setupProjects(driver, { companyId: "proj-co" });
  const chiller = await seedInventoryChiller(driver, env);
  const payroll = await seedPayrollEmployee(driver, env);
  const { proposal } = await createWonProposal(driver, env, {
    chiller,
    salesEmployeeId: payroll.employee.id,
    proposalNumber: "FAIL-PR",
  });
  const converted = await env.projRun("clerk", (ctx) =>
    env.projects.convertToInvoice(ctx, proposal.id, {
      issueDate: "2026-12-12",
      dueDate: "2027-01-12",
      invoiceNumber: "FAIL-PR-INV",
    }),
  );
  const commissions = converted.commissions;
  assert.equal(commissions.length, 2);
  const projectTe = await env.projRun("clerk", (ctx) =>
    env.projects.createTimeEntry(ctx, {
      jobId: converted.proposal.jobId,
      employeeId: payroll.employee.id,
      workDate: "2026-12-12",
      hours: "1",
      costRate: "30",
      billRate: "0",
      billable: false,
      status: "approved",
      description: "Unbilled payroll-linked project time",
    }),
  );
  await env.projRun("controller", async (ctx) => {
    for (const commission of commissions) await env.projects.approveCommission(ctx, commission.id);
  });
  const run = await env.payRun("clerk", (ctx) =>
    env.payroll.createRun(
      ctx,
      {
        scheduleId: payroll.schedule.id,
        runNumber: "FAIL-PR-RUN",
        periodStart: "2026-12-07",
        periodEnd: "2026-12-13",
        payDate: "2026-12-18",
        lines: [{ employeeId: payroll.employee.id, regularHours: "0", otHours: "0" }],
      },
      { wormSchema: false },
    ),
  );
  await env.projRun("clerk", (ctx) => env.projects.pullApprovedForPayroll(ctx, run.id));
  await env.payRun("clerk", (ctx) => env.payroll.calculateRun(ctx, run.id));
  await env.payRun("approver", (ctx) => env.payroll.approveRun(ctx, run.id));

  const baselineTxCount = await count(driver, "transactions");
  const assertRolledBack = async () => {
    const runRow = (await driver.query("SELECT accounting_status, gl_tx_id, version FROM payroll_runs WHERE id = ?", [run.id]))[0];
    assert.equal(runRow.accounting_status, "approved");
    assert.equal(runRow.gl_tx_id, null);
    assert.equal(await count(driver, "transactions"), baselineTxCount);
    const commRows = await driver.query("SELECT status, payroll_run_id FROM sales_commissions ORDER BY id");
    assert.equal(commRows.length, 2);
    for (const row of commRows) assert.equal(row.status, "approved");
    const teRow = (await driver.query("SELECT status, invoice_id, payroll_run_id FROM project_time_entries WHERE id = ?", [projectTe.id]))[0];
    assert.equal(teRow.status, "approved");
    assert.equal(teRow.invoice_id, null);
    assert.equal(teRow.payroll_run_id, null);
  };

  // A) Failure after GL posting.
  const failingAccounting = {
    async createTransactionInTransaction(tx, input, options) {
      await env.accountingStore.createTransactionInTransaction(tx, input, options);
      throw new AccountingError("E_CLI_FAILED", "injected failure after payroll GL");
    },
    appendWormEventInTransaction: (tx, input) => env.accountingStore.appendWormEventInTransaction(tx, input),
    hasWormSchema: () => env.accountingStore.hasWormSchema(),
    flushStrictWorm: (c, b) => env.accountingStore.flushStrictWorm(c, b),
  };
  const failGlStore = new PayrollStore({
    driver,
    accountingStore: failingAccounting,
    keyRing: createPiiKeyRing(PII_KEY),
  });
  await assert.rejects(
    () => env.payRun("approver", (ctx) => failGlStore.postRun(ctx, run.id)),
    (error) => error instanceof AccountingError && error.code === "E_CLI_FAILED",
  );
  await assertRolledBack();

  // B) Failure while updating linked sales commissions (integration boundary after GL).
  await driver.execute(
    `CREATE TRIGGER fail_comm_paid BEFORE UPDATE OF status ON sales_commissions ` +
      `WHEN NEW.status = 'paid' BEGIN SELECT RAISE(ABORT, 'injected commission paid failure'); END`,
  );
  try {
    await assert.rejects(
      () => env.payRun("approver", (ctx) => env.payroll.postRun(ctx, run.id)),
      (error) => /injected commission paid failure/i.test(String(error.message)),
    );
  } finally {
    await driver.execute("DROP TRIGGER IF EXISTS fail_comm_paid");
  }
  await assertRolledBack();

  // C) Failure while stamping project T&E after commissions were marked paid.
  await driver.execute(
    `CREATE TRIGGER fail_project_time_projectlink BEFORE UPDATE OF payroll_run_id ON project_time_entries ` +
      `WHEN NEW.payroll_run_id IS NOT NULL BEGIN SELECT RAISE(ABORT, 'injected T&E linking failure'); END`,
  );
  try {
    await assert.rejects(
      () => env.payRun("approver", (ctx) => env.payroll.postRun(ctx, run.id)),
      (error) => /injected T&E linking failure/i.test(String(error.message)),
    );
  } finally {
    await driver.execute("DROP TRIGGER IF EXISTS fail_project_time_projectlink");
  }
  await assertRolledBack();

  // Final retry succeeds atomically.
  const posted = await env.payRun("approver", (ctx) => env.payroll.postRun(ctx, run.id));
  assert.equal(posted.run.accountingStatus, "posted");
  assert.ok(posted.glTransaction.id);
  assert.equal(await count(driver, "transactions"), baselineTxCount + 1);
  const commAfter = await driver.query("SELECT status FROM sales_commissions ORDER BY id");
  assert.equal(commAfter.every((row) => row.status === "paid"), true);
  const teAfter = (await driver.query("SELECT payroll_run_id FROM project_time_entries WHERE id = ?", [projectTe.id]))[0];
  assert.equal(teAfter.payroll_run_id, run.id);
});

test("Stage 3 projects: Mechanical Contractor end-to-end flow (proposal → win/reserve → T&E → convert/COGS/commissions → controller post invoice → approve/pull commissions → payroll post)", async (t) => {
  ensurePiiEnv();
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "mechanical.db") });
  t.after(() => driver.close());
  const env = await setupProjects(driver, { companyId: "proj-co", customerName: "Gulf Coast Mechanical Client" });
  const chiller = await seedInventoryChiller(driver, env, { serialNumber: "CH-MECH-1" });
  const payroll = await seedPayrollEmployee(driver, env, { empNo: "MECH-1", fullName: "Louisiana Tech" });
  const { proposal, won } = await createWonProposal(driver, env, {
    chiller,
    salesEmployeeId: payroll.employee.id,
    proposalNumber: "MECH-P-1",
    jobCode: "MECH-JOB-1",
    jobName: "Chiller Replacement",
    tax: "100",
  });
  assert.equal(proposal.status, "sent");
  assert.equal(won.proposal.status, "won");
  assert.equal(won.reservations[0].serials[0].status, "reserved");
  const time = await env.projRun("clerk", (ctx) =>
    env.projects.createTimeEntry(ctx, {
      jobId: won.job.id,
      employeeId: payroll.employee.id,
      workDate: "2026-12-11",
      hours: "3",
      costRate: "45",
      billRate: "95",
      billable: true,
      status: "approved",
      description: "Chiller rigging labor",
    }),
  );
  const expense = await env.projRun("clerk", (ctx) =>
    env.projects.createExpense(ctx, {
      jobId: won.job.id,
      employeeId: payroll.employee.id,
      expenseDate: "2026-12-11",
      category: "equipment",
      cost: "200",
      markupBps: 2500,
      billable: true,
      reimbursable: true,
      status: "approved",
      description: "Crane rental",
    }),
  );
  assertRat(expense.billAmount, "250");
  const converted = await env.projRun(
    "converter-clerk",
    (ctx) =>
      env.projects.convertToInvoice(ctx, proposal.id, {
        issueDate: "2026-12-12",
        dueDate: "2027-01-12",
        invoiceNumber: "MECH-INV-1",
      }),
    { idempotencyKey: "mech-convert-1" },
  );
  assert.equal(converted.invoice.status, "draft");
  assertRat(converted.invoice.subtotal, "3535");
  assertRat(converted.invoice.total, "3635");
  assert.equal(converted.proposal.status, "billed");
  assert.equal(converted.timeEntriesBilled.length, 1);
  assert.equal(converted.expensesBilled.length, 1);
  assert.equal(converted.commissions.length, 2);
  assertRat(converted.inventoryIssue.totalCost, "1200");
  const serialAfterConvert = (
    await driver.query("SELECT status, issued_invoice_id, job_id FROM inventory_serials WHERE id = ?", [chiller.serial.id])
  )[0];
  assert.equal(serialAfterConvert.status, "issued");
  assert.equal(serialAfterConvert.issued_invoice_id, converted.invoice.id);
  assert.equal(serialAfterConvert.job_id, won.job.id);
  assertRat(await glBalance(driver, env.accounts["5010"], env.scope.companyId, env.scope.bookId), "1200");
  // SoD: converter cannot self-post; separate controller approves & posts invoice.
  await sub.approveInvoice(driver, env.accountingStore, {
    ...env.scope,
    id: converted.invoice.id,
    approvedBy: "controller-approver",
  });
  await assert.rejects(
    () =>
      sub.postInvoice(driver, env.accountingStore, {
        ...env.scope,
        id: converted.invoice.id,
        postedBy: "converter-clerk",
        actorRoles: ["controller"],
      }),
    (error) => error instanceof AccountingError && error.code === "E_AUTH_DENIED",
  );
  const postedInvoice = await sub.postInvoice(driver, env.accountingStore, {
    ...env.scope,
    id: converted.invoice.id,
    postedBy: "controller-poster",
    actorRoles: ["controller"],
  });
  assert.equal(postedInvoice.invoice.status, "posted");
  assert.ok(postedInvoice.transaction?.id);
  // Approve both equipment/service commissions as controller.
  const commissionIds = converted.commissions.map((commission) => commission.id);
  await env.projRun("controller", async (ctx) => {
    for (const commissionId of commissionIds) await env.projects.approveCommission(ctx, commissionId);
  });
  // Pull commissions into payroll run, calculate/approve/post.
  const run = await env.payRun("payroll-clerk", (ctx) =>
    env.payroll.createRun(
      ctx,
      {
        scheduleId: payroll.schedule.id,
        runNumber: "MECH-RUN-1",
        periodStart: "2026-12-07",
        periodEnd: "2026-12-13",
        payDate: "2026-12-18",
        lines: [{ employeeId: payroll.employee.id, regularHours: "0", otHours: "0" }],
      },
      { wormSchema: false },
    ),
  );
  const pulled = await env.projRun(
    "payroll-clerk",
    (ctx) => env.projects.pullApprovedForPayroll(ctx, run.id),
    { idempotencyKey: "mech-pull-1" },
  );
  assert.equal(pulled.pulledCount, 2);
  const calc = await env.payRun("payroll-clerk", (ctx) => env.payroll.calculateRun(ctx, run.id));
  assertRat(calc.lines[0].commission, "160");
  assertRat(calc.gross, "160");
  await env.payRun("payroll-approver", (ctx) => env.payroll.approveRun(ctx, run.id));
  const postedRun = await env.payRun("payroll-approver", (ctx) => env.payroll.postRun(ctx, run.id));
  assert.equal(postedRun.run.accountingStatus, "posted");
  assert.ok(postedRun.glTransaction.id);
  // Verify commissions paid + linked, payroll run GL posted and balanced.
  const commRows = await driver.query("SELECT id, status, payroll_run_id FROM sales_commissions ORDER BY id");
  assert.equal(commRows.length, 2);
  for (const row of commRows) {
    assert.equal(row.status, "paid");
    assert.equal(row.payroll_run_id, run.id);
  }
  const payrollSplits = await driver.query(
    "SELECT value_num, value_denom FROM splits WHERE tx_id = ?",
    [postedRun.glTransaction.id],
  );
  assert.ok(payrollSplits.length >= 2);
  let common = 1n;
  for (const split of payrollSplits) {
    const d = BigInt(split.value_denom);
    let a = common;
    let b = d;
    while (b !== 0n) {
      const r = a % b;
      a = b;
      b = r;
    }
    common = (common / a) * d;
  }
  let sum = 0n;
  for (const split of payrollSplits) sum += BigInt(split.value_num) * (common / BigInt(split.value_denom));
  assert.equal(sum, 0n);
  // Verify profitability and reports.
  const profitability = await env.projects.projectProfitability(env.scope);
  assert.equal(profitability.rows.length, 1);
  const row = profitability.rows[0];
  assert.equal(row.jobCode, "MECH-JOB-1");
  assertRat(row.bidAmount, "3100");
  assertRat(row.billedAmount, "3535");
  assertRat(row.laborCost, "135"); // 3*45
  assertRat(row.expenseCost, "200");
  assertRat(row.commissionCost, "160");
  assertRat(row.totalCost, "495");
  assertRat(row.grossMargin, "3040");
  const profitabilityPayload = await buildProjectProfitabilityPayload(driver, {
    companyId: env.scope.companyId,
    bookId: env.scope.bookId,
    generatedAt: NOW.toISOString(),
  });
  assert.equal(profitabilityPayload.rows.length, 1);
  assertRat(profitabilityPayload.rows[0].billedAmount, "3535");
  const profitabilityHtml = renderProjectsReport(profitabilityPayload, { format: "html" });
  assert.match(profitabilityHtml.html, /MECH-JOB-1/);
  const profitabilityCsv = renderProjectsReport(profitabilityPayload, { format: "csv" });
  assert.match(profitabilityCsv.csv, /MECH-JOB-1/);
  const commPayload = await buildCommissionStatementPayload(driver, {
    companyId: env.scope.companyId,
    bookId: env.scope.bookId,
    generatedAt: NOW.toISOString(),
  });
  assert.equal(commPayload.rows.length, 2);
  assertRat(commPayload.totals.amount, "160");
  assert.equal(commPayload.totals.count, 2);
  const commHtml = renderProjectsReport(commPayload, { format: "html" });
  assert.match(commHtml.html, /equipment/);
  const commCsv = renderProjectsReport(commPayload, { format: "csv" });
  assert.match(commCsv.csv, /Louisiana Tech/);
  // Portfolio summary hook.
  const portfolio = await getPortfolioSummary({
    driver,
    companyId: env.scope.companyId,
    bookId: env.scope.bookId,
    effective: { projects: true },
  });
  assert.equal(portfolio.module, "projects");
  assert.equal(portfolio.proposalCount, 1);
  assert.equal(portfolio.billedProposalCount, 1);
  assert.equal(portfolio.commissionCount, 2);
  assert.equal(portfolio.paidCommissionCount, 2);
  assert.equal(portfolio.timeEntryCount, 1);
  assert.equal(portfolio.expenseCount, 1);
  assert.equal((await getProjectsPortfolioSummary({
    driver,
    companyId: env.scope.companyId,
    bookId: env.scope.bookId,
  })).proposalCount, 1);
  // Invoice + payroll GL links persisted and time/expense invoice references.
  const teRow = (await driver.query("SELECT status, invoice_id, payroll_run_id FROM project_time_entries WHERE id = ?", [time.id]))[0];
  assert.equal(teRow.status, "billed");
  assert.equal(teRow.invoice_id, converted.invoice.id);
  const expRow = (await driver.query("SELECT status, invoice_id FROM project_expenses WHERE id = ?", [expense.id]))[0];
  assert.equal(expRow.status, "billed");
  assert.equal(expRow.invoice_id, converted.invoice.id);
  // Commission statement helper standalone parity.
  const statement = await computeCommissionStatement(driver, env.scope);
  assert.equal(statement.totals.count, 2);
  void proposal;
});

test("Stage 3 projects: standalone T&E billing and manual/retail commission flows", async (t) => {
  ensurePiiEnv();
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "bill-manual.db") });
  t.after(() => driver.close());
  const env = await setupProjects(driver, { companyId: "proj-co" });
  const chiller = await seedInventoryChiller(driver, env);
  const payroll = await seedPayrollEmployee(driver, env, { empNo: "BILL-EMP", fullName: "Bill Rep" });
  const { won } = await createWonProposal(driver, env, {
    chiller,
    salesEmployeeId: payroll.employee.id,
    proposalNumber: "BILL-1",
    reserveInventory: false,
  });
  const te = await env.projRun("clerk", (ctx) =>
    env.projects.createTimeEntry(ctx, {
      jobId: won.job.id,
      employeeId: payroll.employee.id,
      workDate: "2026-12-11",
      hours: "2",
      costRate: "40",
      billRate: "90",
      billable: true,
      status: "approved",
      description: "Billable labor",
    }),
  );
  const exp = await env.projRun("clerk", (ctx) =>
    env.projects.createExpense(ctx, {
      jobId: won.job.id,
      employeeId: payroll.employee.id,
      expenseDate: "2026-12-11",
      category: "material",
      cost: "100",
      markupBps: 2000,
      billable: true,
      reimbursable: true,
      status: "approved",
      description: "Billable material",
    }),
  );
  const billed = await env.projRun("controller", (ctx) =>
    env.projects.billProjectTimeAndExpenses(ctx, {
      jobId: won.job.id,
      invoiceNumber: "BILL-INV-1",
      issueDate: "2026-12-12",
      dueDate: "2027-01-12",
    }),
  );
  assert.equal(billed.invoice.status, "draft");
  assert.deepEqual(billed.timeEntriesBilled, [te.id]);
  assert.deepEqual(billed.expensesBilled, [exp.id]);
  const teRow = (await driver.query("SELECT status, invoice_id FROM project_time_entries WHERE id = ?", [te.id]))[0];
  assert.equal(teRow.status, "billed");
  assert.equal(teRow.invoice_id, billed.invoice.id);
  const expRow = (await driver.query("SELECT status, invoice_id FROM project_expenses WHERE id = ?", [exp.id]))[0];
  assert.equal(expRow.status, "billed");
  assert.equal(expRow.invoice_id, billed.invoice.id);

  const manual = await env.projRun("controller", (ctx) =>
    env.projects.createManualCommission(ctx, {
      employeeId: payroll.employee.id,
      commissionDate: "2026-12-15",
      basisAmount: "1000",
      ratePct: "5",
      jobId: won.job.id,
      memo: "Manual spiff",
    }),
  );
  assertRat(manual.amount, "50");
  assert.equal(manual.commissionType, "manual");
  const retail = await env.projRun("controller", (ctx) =>
    env.projects.createRetailCommission(ctx, {
      employeeId: payroll.employee.id,
      commissionDate: "2026-12-16",
      basisAmount: "200",
      rateBps: 500,
      memo: "Retail sale",
    }),
  );
  assertRat(retail.amount, "10");
  assert.equal(retail.commissionType, "retail");
  const approved = await env.projRun("controller", (ctx) => env.projects.approveCommission(ctx, retail.id));
  assert.equal(approved.status, "approved");
  const voided = await env.projRun("controller", (ctx) => env.projects.voidCommission(ctx, manual.id));
  assert.equal(voided.status, "voided");
  const statement = await buildCommissionStatementPayload(driver, {
    companyId: env.scope.companyId,
    bookId: env.scope.bookId,
    generatedAt: NOW.toISOString(),
  });
  assert.equal(statement.rows.length, 1);
  assert.equal(statement.rows[0].commissionType, "retail");
  assertRat(statement.totals.amount, "10");
});


test("REV-S3-003: standalone projects-without-inventory compensation succeeds", async (t) => {
  ensurePiiEnv();
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "standalone-comp.db") });
  t.after(() => driver.close());
  const env = await setupProjects(driver, {
    companyId: "solo-co",
    modules: ["multi-company", "subledgers", "advanced-gl", "projects"],
    noPayroll: true,
    noInventory: true,
    skipPayrollAccounts: true,
    companyModules: { inventory: false, payroll: false, projects: true },
    payrollEnabled: false,
    inventoryEnabled: false,
  });
  const proposal = await createSentProposal(driver, env, {
    proposalNumber: "SOLO-COMP-1",
    tax: "0",
    lines: [
      {
        lineType: "service",
        description: "Standalone service",
        accountId: env.accounts["4020"],
        quantity: "1",
        unitPrice: "500",
        commissionable: false,
      },
    ],
  });
  const won = await env.projRun("approver", (ctx) =>
    env.projects.winProposal(ctx, proposal.id, {
      jobCode: "SOLO-COMP-JOB",
      jobName: "Standalone Comp Job",
      reserveInventory: false,
    }),
  );
  const te = await env.projRun("clerk", (ctx) =>
    env.projects.createTimeEntry(ctx, {
      jobId: won.job.id,
      employeeId: "staff-code-9",
      workDate: "2026-12-11",
      hours: "1",
      costRate: "40",
      billRate: "100",
      billable: true,
      status: "approved",
      description: "Standalone labor",
    }),
  );
  const converted = await env.projRun("converter", (ctx) =>
    env.projects.convertToInvoice(ctx, proposal.id, {
      issueDate: "2026-12-12",
      dueDate: "2027-01-12",
    }),
  );
  assert.equal(converted.invoice.status, "draft");
  assert.equal(converted.inventoryIssue, null);
  assert.deepEqual(converted.timeEntriesBilled, [te.id]);
  const compensated = await env.projRun("controller", (ctx) =>
    env.projects.compensateConvertedInvoice(ctx, proposal.id, {
      expectedVersion: converted.proposal.version,
    }),
  );
  assert.equal(compensated.proposal.status, "won");
  assert.equal(compensated.invoice.status, "voided");
  assert.equal(compensated.glTransaction, null);
  assertRat(compensated.reversedInventoryCost, "0");
  assert.deepEqual(compensated.unlinkedTimeEntries, [te.id]);
  const teRow = (await driver.query("SELECT status, invoice_id FROM project_time_entries WHERE id = ?", [te.id]))[0];
  assert.equal(teRow.status, "approved");
  assert.equal(teRow.invoice_id, null);
});

test("REV-S3-004: serialId must match proposal itemId and locationId", async (t) => {
  ensurePiiEnv();
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "serial-consistency.db") });
  t.after(() => driver.close());
  const env = await setupProjects(driver, { companyId: "proj-co" });
  const chiller = await seedInventoryChiller(driver, env);
  const otherLocation = await env.invRun("clerk", (ctx) =>
    env.inventory.createLocation(ctx, {
      code: "WH-OTHER",
      name: "Other Warehouse",
      locationType: "warehouse",
    }),
  );
  const otherItem = await env.invRun("clerk", (ctx) =>
    env.inventory.createItem(ctx, {
      sku: "OTHER-ITEM",
      name: "Other Item",
      itemType: "equipment",
      costingMethod: "specific_id",
      trackSerials: true,
      defaultCost: "100",
      unitPrice: "200",
      assetAccountId: env.accounts["1200"],
      cogsAccountId: env.accounts["5010"],
    }),
  );
  const base = makeProposalInput(env, { chiller, proposalNumber: "SERIAL-BAD-LOC" });
  await assert.rejects(
    () =>
      env.projRun("clerk", (ctx) =>
        env.projects.createProposal(ctx, {
          ...base,
          lines: [
            {
              ...base.lines[0],
              itemId: chiller.item.id,
              locationId: otherLocation.id,
              serialId: chiller.serial.id,
            },
          ],
        }),
      ),
    (error) =>
      error instanceof AccountingError &&
      error.code === "E_INVENTORY_SERIAL_CONFLICT" &&
      error.httpStatus === 409,
  );
  const baseItem = makeProposalInput(env, { chiller, proposalNumber: "SERIAL-BAD-ITEM" });
  await assert.rejects(
    () =>
      env.projRun("clerk", (ctx) =>
        env.projects.createProposal(ctx, {
          ...baseItem,
          lines: [
            {
              ...baseItem.lines[0],
              itemId: otherItem.id,
              locationId: chiller.location.id,
              serialId: chiller.serial.id,
            },
          ],
        }),
      ),
    (error) =>
      error instanceof AccountingError &&
      error.code === "E_INVENTORY_SERIAL_CONFLICT" &&
      error.httpStatus === 409,
  );
  assert.equal(await count(driver, "project_proposals"), 0);
});

test("REV-S3-004: transaction-bound module lookup works without deadlock using stored company modules", async (t) => {
  ensurePiiEnv();
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "tx-module-lookup.db") });
  t.after(() => driver.close());
  const env = await setupProjects(driver, { companyId: "proj-co" });
  const chiller = await seedInventoryChiller(driver, env);
  const payroll = await seedPayrollEmployee(driver, env);
  await driver.execute(
    "UPDATE companies SET enabled_modules_json = ? WHERE id = ?",
    [JSON.stringify({ inventory: true, payroll: true, projects: true, selfEmployedTax: false }), env.scope.companyId],
  );
  const unconfigured = new ProjectsStore({ driver, accountingStore: env.accountingStore });
  const proposal = await env.projRun(
    "clerk",
    (ctx) =>
      unconfigured.createProposal(
        ctx,
        makeProposalInput(env, {
          chiller,
          salesEmployeeId: payroll.employee.id,
          proposalNumber: "TX-MOD-1",
        }),
      ),
    { idempotencyKey: "tx-mod-proposal" },
  );
  const sent = await env.projRun("clerk", (ctx) => unconfigured.sendProposal(ctx, proposal.id));
  assert.equal(sent.status, "sent");
  const won = await env.projRun("approver", (ctx) =>
    unconfigured.winProposal(ctx, proposal.id, {
      jobCode: "TX-MOD-JOB",
      jobName: "Tx Module Job",
    }),
  );
  assert.equal(won.proposal.status, "won");
  assert.equal(won.reservations[0].serials[0].status, "reserved");
  const converted = await env.projRun("converter", (ctx) =>
    unconfigured.convertToInvoice(ctx, proposal.id, {
      issueDate: "2026-12-12",
      dueDate: "2027-01-12",
    }),
  );
  assert.equal(converted.invoice.status, "draft");
  assert.equal(converted.inventoryIssue.totalCost.num, 1200n);
});
