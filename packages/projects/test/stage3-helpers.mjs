// SPDX-License-Identifier: MIT
// Shared Stage 3 projects test environment helpers.

import {
  applyCoaTemplate,
  createAccountingStore,
  initCoreBook,
  placeholderFor,
} from "../../host-node/dist/index.js";
import * as sub from "../../host-node/dist/subledgers.js";
import { InventoryStore, runInventoryTransaction } from "../../inventory/dist/index.js";
import {
  PayrollStore,
  createPiiKeyRing,
  runPayrollTransaction,
} from "../../payroll/dist/index.js";
import { ProjectsStore, runProjectsTransaction } from "../dist/index.js";

export const PII_KEY = "11".repeat(32);
export const NOW = new Date("2026-12-26T12:00:00.000Z");
const DEFAULT_TEST_SSN = ["123", "45", "6789"].join("-");

export function ensurePiiEnv() {
  process.env.SURE_ACCOUNTING_PII_KEY = PII_KEY;
  delete process.env.SURE_ACCOUNTING_PII_OLD_KEYS;
}

export async function setupProjects(driver, options = {}) {
  const companyId = options.companyId ?? "proj-co";
  const modules =
    options.modules ?? [
      "multi-company",
      "auth",
      "subledgers",
      "advanced-gl",
      "inventory",
      "payroll",
      "projects",
    ];
  const init = await initCoreBook(driver, {
    companyId,
    legalName: options.legalName ?? "Projects Test Co",
    bookName: options.bookName ?? "Projects Test Book",
    baseCurrency: "USD",
    modules,
  });
  const scope = { companyId, bookId: init.bookId };
  const accountingStore = createAccountingStore(driver);
  await applyCoaTemplate(accountingStore, "us-small-business-gaap", scope);
  const accounts = {};
  const rows = await driver.query(
    `SELECT id, code, name, account_type FROM accounts WHERE company_id = ${placeholderFor(driver, 1)} AND book_id = ${placeholderFor(driver, 2)} ORDER BY code`,
    [companyId, init.bookId],
  );
  for (const row of rows) {
    accounts[String(row.code)] = String(row.id);
  }
  const usd = await accountingStore.getDefaultCommodity(companyId);
  const mk = async (code, name, accountType) => {
    if (accounts[code]) return accounts[code];
    const account = await accountingStore.createAccount({
      companyId,
      bookId: init.bookId,
      code,
      name,
      accountType,
      commodityId: usd.id,
    });
    accounts[code] = account.id;
    return account.id;
  };
  const payrollAccounts = options.skipPayrollAccounts
    ? {}
    : {
        wages: await mk("6000", "Payroll Wages", "EXPENSE"),
        erTax: await mk("6100", "Payroll Employer Tax", "EXPENSE"),
        benefits: await mk("6200", "Payroll Benefits", "EXPENSE"),
        dedLiab: await mk("2210", "Payroll Deductions Liability", "LIABILITY"),
        clearing: await mk("2220", "Payroll Clearing", "LIABILITY"),
      };
  const inventory = options.noInventory
    ? null
    : new InventoryStore({ driver, accountingStore });
  const payroll = options.noPayroll
    ? null
    : new PayrollStore({
        driver,
        accountingStore,
        keyRing: createPiiKeyRing(PII_KEY),
      });
  const projects = new ProjectsStore({
    driver,
    accountingStore,
    companyModules:
      options.companyModules ??
      {
        inventory: inventory !== null,
        payroll: payroll !== null,
        projects: true,
      },
    ...(options.payrollEnabled !== undefined ? { payrollEnabled: options.payrollEnabled } : {}),
    ...(options.inventoryEnabled !== undefined ? { inventoryEnabled: options.inventoryEnabled } : {}),
    ...(options.subledgerPort ? { subledgerPort: options.subledgerPort } : {}),
    ...(options.inventoryPort ? { inventoryPort: options.inventoryPort } : {}),
  });
  const projRun = (actor, fn, options2 = {}) =>
    runProjectsTransaction(
      driver,
      {
        companyId,
        bookId: init.bookId,
        actorId: actor,
        ...(options2.idempotencyKey ? { idempotencyKey: options2.idempotencyKey } : {}),
        ...(options2.operationId ? { operationId: options2.operationId } : {}),
        now: options2.now ?? NOW,
      },
      fn,
    );
  const invRun = (actor, fn, options2 = {}) =>
    runInventoryTransaction(
      driver,
      {
        companyId,
        bookId: init.bookId,
        actorId: actor,
        ...(options2.idempotencyKey ? { idempotencyKey: options2.idempotencyKey } : {}),
        now: options2.now ?? NOW,
      },
      fn,
    );
  const payRun = (actor, fn, options2 = {}) =>
    runPayrollTransaction(
      driver,
      {
        companyId,
        bookId: init.bookId,
        actorId: actor,
        ...(options2.idempotencyKey ? { idempotencyKey: options2.idempotencyKey } : {}),
        now: options2.now ?? NOW,
      },
      fn,
    );
  const customer = await sub.createCustomer(driver, accountingStore, {
    ...scope,
    name: options.customerName ?? "Acme Mechanical LLC",
    email: "billing@acme.test",
  });
  return {
    init,
    scope,
    accountingStore,
    accounts,
    payrollAccounts,
    usd,
    inventory,
    payroll,
    projects,
    customer,
    projRun,
    invRun,
    payRun,
  };
}

export async function seedInventoryChiller(driver, env, options = {}) {
  const { inventory, scope, accounts, invRun } = env;
  const location = await invRun("clerk-1", (ctx) =>
    inventory.createLocation(ctx, {
      code: options.locationCode ?? "WH",
      name: options.locationName ?? "Main Warehouse",
      locationType: "warehouse",
    }),
  );
  const item = await invRun("clerk-1", (ctx) =>
    inventory.createItem(ctx, {
      sku: options.sku ?? "HVAC-5T",
      name: options.itemName ?? "5-Ton HVAC Chiller",
      itemType: "equipment",
      costingMethod: "specific_id",
      trackSerials: true,
      defaultCost: options.unitCost ?? "1200",
      unitPrice: options.unitPrice ?? "2000",
      assetAccountId: accounts["1200"],
      cogsAccountId: accounts["5010"],
      revenueAccountId: accounts["4020"],
    }),
  );
  const receipt = await invRun(
    "clerk-1",
    (ctx, invOptions) =>
      inventory.receiveStock(
        ctx,
        {
          itemId: item.id,
          locationId: location.id,
          movementDate: "2026-12-01",
          quantity: "1",
          unitCost: options.unitCost ?? "1200",
          offsetAccountId: accounts["2100"],
          serialNumbers: [options.serialNumber ?? "CH-001"],
        },
        invOptions,
      ),
    { idempotencyKey: `receipt:${options.serialNumber ?? "CH-001"}` },
  );
  const serial = receipt.serials[0];
  return { location, item, serial, receipt };
}

export async function seedPayrollEmployee(driver, env, options = {}) {
  const { payroll, scope, payrollAccounts, payRun } = env;
  const location = await payRun("clerk-1", (ctx) =>
    payroll.createLocation(ctx, {
      code: options.locationCode ?? "MAIN",
      name: options.locationName ?? "Main Office",
      city: options.city ?? "Baton Rouge",
    }),
  );
  const employee = await payRun("clerk-1", (ctx) =>
    payroll.createEmployee(ctx, {
      empNo: options.empNo ?? "E-001",
      fullName: options.fullName ?? "Morgan Rep",
      roleTitle: options.roleTitle ?? "Sales Representative",
      locationId: location.id,
      hireDate: "2026-01-01",
      payType: "salary",
      rate: options.rate ?? "4000",
      filingStatus: "single",
      laFilingStatus: "none",
      ssn: DEFAULT_TEST_SSN,
      bankRouting: "021000021",
      bankAccount: "000123456",
      paymentMethod: "ach",
    }),
  );
  const schedule = await payRun("clerk-1", (ctx) =>
    payroll.createSchedule(ctx, {
      name: options.scheduleName ?? "Weekly",
      frequency: "weekly",
      sutaRateBps: 240,
      sutaEffectiveDate: "2026-01-01",
      wagesExpenseAccountId: payrollAccounts.wages,
      employerTaxExpenseAccountId: payrollAccounts.erTax,
      benefitsExpenseAccountId: payrollAccounts.benefits,
      taxLiabilityAccountId: env.accounts["2200"],
      deductionsLiabilityAccountId: payrollAccounts.dedLiab,
      payrollClearingAccountId: payrollAccounts.clearing,
      cashAccountId: env.accounts["1010"],
    }),
  );
  return { employee, schedule };
}

export function makeProposalInput(env, options = {}) {
  const chiller = options.chiller;
  const employeeId = options.salesEmployeeId;
  const lines = options.lines ?? [
    ...(chiller
      ? [
          {
            lineType: "equipment",
            itemId: chiller.item.id,
            locationId: chiller.location.id,
            serialId: options.serialId ?? chiller.serial?.id ?? null,
            description: "5-Ton HVAC Chiller",
            accountId: env.accounts["4020"],
            quantity: "1",
            unitPrice: "2000",
            unitCost: "1200",
            commissionable: true,
          },
        ]
      : []),
    {
      lineType: "service",
      description: "Installation labor",
      accountId: env.accounts["4020"],
      quantity: "2",
      unitPrice: "500",
      unitCost: "200",
      commissionable: true,
    },
  ];
  return {
    proposalNumber: options.proposalNumber ?? "P-2026-001",
    customerId: options.customerId ?? env.customer.id,
    title: options.title ?? "HVAC Chiller Installation",
    ...(employeeId ? { salesEmployeeId: employeeId } : {}),
    equipmentCommBps: options.equipmentCommBps ?? 400,
    serviceCommBps: options.serviceCommBps ?? 800,
    issueDate: options.issueDate ?? "2026-12-10",
    validUntil: options.validUntil ?? "2027-01-10",
    tax: options.tax ?? "100",
    notes: options.notes ?? "Valid for 30 days.",
    lines,
  };
}

export async function createSentProposal(driver, env, options = {}) {
  const proposal = await env.projRun(
    options.actor ?? "clerk-1",
    (ctx) => env.projects.createProposal(ctx, makeProposalInput(env, options)),
    { idempotencyKey: options.idempotencyKey ?? `proposal:${options.proposalNumber ?? "P-2026-001"}` },
  );
  if (options.send === false) return proposal;
  return env.projRun("clerk-1", (ctx) => env.projects.sendProposal(ctx, proposal.id));
}

export async function createWonProposal(driver, env, options = {}) {
  const proposal = await createSentProposal(driver, env, options);
  const won = await env.projRun(
    "approver-1",
    (ctx) =>
      env.projects.winProposal(ctx, proposal.id, {
        jobCode: options.jobCode ?? `${proposal.proposalNumber}-JOB`,
        jobName: options.jobName ?? proposal.title,
        ...(options.reserveInventory === false ? { reserveInventory: false } : {}),
      }),
    { idempotencyKey: `win:${proposal.id}` },
  );
  return { proposal, won };
}
