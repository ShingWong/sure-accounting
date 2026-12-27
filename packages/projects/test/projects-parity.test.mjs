// SPDX-License-Identifier: MIT
// Stage 3 multi-engine projects DDL/store parity on SQLite, Turso and
// PostgreSQL (when configured).

import { test } from "node:test";
import assert from "node:assert/strict";
import { createAccountingAuth } from "../../host-node/dist/index.js";
import { withEngine, REQUIRE_ALL } from "../../host-node/test/engine-helpers.mjs";
import { getTableSpecs, parseRat, wireRat } from "../dist/index.js";
import {
  NOW,
  ensurePiiEnv,
  makeProposalInput,
  setupProjects,
} from "./stage3-helpers.mjs";

function ratWire(value) {
  const r = parseRat(value, "rat");
  return { num: r.num.toString(), denom: r.denom.toString() };
}

async function runProjectsParity(engine, t) {
  ensurePiiEnv();
  return withEngine(engine, t, async (driver) => {
    const companyId = `proj-${engine}`;
    const env = await setupProjects(driver, {
      companyId,
      legalName: `Projects ${engine} Co`,
      bookName: `Projects ${engine} Book`,
      modules: ["multi-company", "auth", "subledgers", "advanced-gl", "projects"],
      noPayroll: true,
      noInventory: true,
      skipPayrollAccounts: true,
      companyModules: { inventory: false, payroll: false, projects: true },
      payrollEnabled: false,
      inventoryEnabled: false,
    });
    const auth = await createAccountingAuth({ driver });
    const rep = await auth.register(`projects-rep-${engine}@example.test`, "StrongPass1A");
    await auth.assignRole({ companyId, userId: rep.identity.id, role: "bookkeeper" });
    const proposal = await env.projRun(
      "clerk-1",
      (ctx) =>
        env.projects.createProposal(
          ctx,
          makeProposalInput(env, {
            proposalNumber: `PAR-${engine}`,
            salesEmployeeId: rep.identity.id,
            tax: "0",
            lines: [
              {
                lineType: "service",
                description: "Mechanical service labor",
                accountId: env.accounts["4020"],
                quantity: "2",
                unitPrice: "500",
                unitCost: "150",
                commissionable: true,
              },
            ],
          }),
        ),
      { idempotencyKey: `par-prop-${engine}` },
    );
    const sent = await env.projRun("clerk-1", (ctx) => env.projects.sendProposal(ctx, proposal.id));
    assert.equal(sent.status, "sent");
    const won = await env.projRun("approver-1", (ctx) =>
      env.projects.winProposal(ctx, proposal.id, {
        jobCode: `PAR-JOB-${engine}`,
        jobName: "Parity Job",
        reserveInventory: false,
      }),
    );
    const entry = await env.projRun("clerk-1", (ctx) =>
      env.projects.createTimeEntry(ctx, {
        jobId: won.job.id,
        employeeId: rep.identity.id,
        workDate: "2026-12-11",
        hours: "2",
        costRate: "50",
        billRate: "125",
        billable: true,
        status: "approved",
        description: "Parity labor",
      }),
    );
    const expense = await env.projRun("clerk-1", (ctx) =>
      env.projects.createExpense(ctx, {
        jobId: won.job.id,
        employeeId: rep.identity.id,
        expenseDate: "2026-12-11",
        category: "material",
        cost: "100",
        markupBps: 1000,
        billable: true,
        reimbursable: true,
        status: "approved",
        description: "Parity material",
      }),
    );
    const converted = await env.projRun(
      "converter-1",
      (ctx) =>
        env.projects.convertToInvoice(ctx, proposal.id, {
          issueDate: "2026-12-12",
          dueDate: "2027-01-12",
          invoiceNumber: `PAR-INV-${engine}`,
        }),
      { idempotencyKey: `par-conv-${engine}` },
    );
    assert.equal(converted.invoice.status, "draft");
    assert.equal(converted.commissions.length, 1);
    const commission = converted.commissions[0];
    await env.projRun("controller-1", (ctx) => env.projects.approveCommission(ctx, commission.id));
    const profitability = await env.projects.projectProfitability(env.scope);
    const portfolio = await import("../dist/index.js").then((m) =>
      m.getPortfolioSummary({
        driver,
        companyId,
        bookId: env.scope.bookId,
        effective: { projects: true },
      }),
    );
    return {
      engine,
      tables: getTableSpecs().map((table) => table.name).sort(),
      proposalStatus: converted.proposal.status,
      invoiceStatus: converted.invoice.status,
      invoiceSubtotal: ratWire(converted.invoice.subtotal),
      invoiceTotal: ratWire(converted.invoice.total),
      timeBilled: converted.timeEntriesBilled.length,
      expenseBilled: converted.expensesBilled.length,
      expenseBillAmount: ratWire(expense.billAmount),
      commissionAmount: ratWire(commission.amount),
      commissionStatus: (await env.projects.getCommission({ ...env.scope, id: commission.id })).status,
      timeStatus: (await env.projects.getTimeEntry({ ...env.scope, id: entry.id })).status,
      profitability: profitability.rows.map((row) => ({
        jobCode: row.jobCode,
        bid: ratWire(row.bidAmount),
        billed: ratWire(row.billedAmount),
        labor: ratWire(row.laborCost),
        expense: ratWire(row.expenseCost),
        commission: ratWire(row.commissionCost),
        margin: ratWire(row.grossMargin),
      })),
      portfolio: {
        proposalCount: portfolio.proposalCount,
        billedProposalCount: portfolio.billedProposalCount,
        commissionCount: portfolio.commissionCount,
        approvedCommissionCount: portfolio.approvedCommissionCount,
        timeEntryCount: portfolio.timeEntryCount,
        expenseCount: portfolio.expenseCount,
      },
    };
  });
}

test("Stage 3 projects SQLite/Turso/PostgreSQL parity: DDL tables, proposal/T&E/invoice/commission store and profitability", async (t) => {
  const results = [];
  for (const engine of ["sqlite", "turso", "postgres"]) {
    const result = await runProjectsParity(engine, t);
    if (result) results.push(result);
  }
  if (REQUIRE_ALL) assert.equal(results.length, 3);
  assert.ok(results.some((result) => result.engine === "sqlite"));
  assert.ok(results.some((result) => result.engine === "turso"));
  for (const result of results) {
    assert.deepEqual(result.tables, [
      "project_expenses",
      "project_proposal_lines",
      "project_proposals",
      "project_time_entries",
      "sales_commissions",
    ]);
    assert.equal(result.proposalStatus, "billed");
    assert.equal(result.invoiceStatus, "draft");
    assert.deepEqual(result.invoiceSubtotal, { num: "1360", denom: "1" });
    assert.deepEqual(result.invoiceTotal, { num: "1360", denom: "1" });
    assert.equal(result.timeBilled, 1);
    assert.equal(result.expenseBilled, 1);
    assert.deepEqual(result.expenseBillAmount, { num: "110", denom: "1" });
    assert.deepEqual(result.commissionAmount, { num: "80", denom: "1" });
    assert.equal(result.commissionStatus, "approved");
    assert.equal(result.timeStatus, "billed");
    assert.equal(result.profitability.length, 1);
    assert.deepEqual(result.profitability[0], {
      jobCode: `PAR-JOB-${result.engine}`,
      bid: { num: "1000", denom: "1" },
      billed: { num: "1360", denom: "1" },
      labor: { num: "100", denom: "1" },
      expense: { num: "100", denom: "1" },
      commission: { num: "80", denom: "1" },
      margin: { num: "1080", denom: "1" },
    });
    assert.deepEqual(result.portfolio, {
      proposalCount: 1,
      billedProposalCount: 1,
      commissionCount: 1,
      approvedCommissionCount: 1,
      timeEntryCount: 1,
      expenseCount: 1,
    });
  }
  if (results.length > 1) {
    const baseline = results[0];
    for (const result of results.slice(1)) {
      assert.deepEqual(
        {
          tables: result.tables,
          invoiceSubtotal: result.invoiceSubtotal,
          invoiceTotal: result.invoiceTotal,
          commissionAmount: result.commissionAmount,
          profitability: result.profitability.map((row) => ({
            bid: row.bid,
            billed: row.billed,
            labor: row.labor,
            expense: row.expense,
            commission: row.commission,
            margin: row.margin,
          })),
          portfolio: result.portfolio,
        },
        {
          tables: baseline.tables,
          invoiceSubtotal: baseline.invoiceSubtotal,
          invoiceTotal: baseline.invoiceTotal,
          commissionAmount: baseline.commissionAmount,
          profitability: baseline.profitability.map((row) => ({
            bid: row.bid,
            billed: row.billed,
            labor: row.labor,
            expense: row.expense,
            commission: row.commission,
            margin: row.margin,
          })),
          portfolio: baseline.portfolio,
        },
        `${result.engine} differed from ${baseline.engine}`,
      );
    }
  }
});
