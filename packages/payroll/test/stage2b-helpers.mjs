// SPDX-License-Identifier: MIT
// Shared Stage 2B store test helpers.

import { createAccountingStore, initCoreBook } from "../../host-node/dist/index.js";
import {
  PayrollStore,
  createPiiKeyRing,
  runPayrollTransaction,
} from "../dist/index.js";

export const KEY_A = "11".repeat(32);
export const KEY_B = "22".repeat(32);
const DEFAULT_TEST_SSN = ["123", "45", "6789"].join("-");

export function ensurePiiEnv(key = KEY_A) {
  process.env.SURE_ACCOUNTING_PII_KEY = key;
  delete process.env.SURE_ACCOUNTING_PII_OLD_KEYS;
}

export async function setupPayroll(driver, options = {}) {
  const companyId = options.companyId ?? "pay-co";
  const init = await initCoreBook(driver, {
    companyId,
    legalName: options.legalName ?? "Payroll Test Co",
    bookName: options.bookName ?? "Payroll Test Book",
    baseCurrency: "USD",
    isDemo: options.isDemo ?? false,
    wormEnabled: options.wormEnabled ?? false,
    wormMode: options.wormMode ?? "outbox",
    modules: options.modules ?? ["multi-company", "auth", "subledgers", "advanced-gl", "payroll"],
  });
  const storeOptions = options.worm
    ? { worm: options.worm }
    : {};
  const accountingStore = createAccountingStore(driver, storeOptions);
  const usd = await accountingStore.getDefaultCommodity(companyId);
  const mk = (code, name, accountType, normalBalance, extra = {}) =>
    accountingStore.createAccount({
      companyId,
      bookId: init.bookId,
      code,
      name,
      accountType,
      commodityId: usd.id,
      ...(normalBalance ? { normalBalance } : {}),
      ...extra,
    });
  const accounts = {
    wages: await mk("6000", "Wages Expense", "EXPENSE", "DEBIT"),
    erTax: await mk("6100", "Employer Tax Expense", "EXPENSE", "DEBIT"),
    benefits: await mk("6200", "Benefits Expense", "EXPENSE", "DEBIT"),
    taxLiab: await mk("2200", "Payroll Tax Liability", "LIABILITY", "CREDIT"),
    dedLiab: await mk("2210", "Payroll Deductions Liability", "LIABILITY", "CREDIT"),
    clearing: await mk("2220", "Payroll Clearing", "LIABILITY", "CREDIT"),
    cash: await mk("1000", "Cash", "ASSET", "DEBIT"),
    income: await mk("4000", "Consulting Income", "INCOME", "CREDIT"),
    otherExpense: await mk("6300", "Operating Expense", "EXPENSE", "DEBIT"),
    ownerDraws: await mk("3100", "Owner Draws", "EQUITY", "DEBIT"),
  };
  const keyRing = options.keyRing ?? createPiiKeyRing(options.primaryKey ?? KEY_A, options.oldKeys ?? []);
  const payroll = new PayrollStore({
    driver,
    accountingStore,
    keyRing,
    ...(options.integrationPort ? { integrationPort: options.integrationPort } : {}),
  });
  const scope = { companyId, bookId: init.bookId };
  return { init, accountingStore, accounts, keyRing, payroll, scope };
}

export function runPtx(driver, scope, actorId, fn, options = {}) {
  return runPayrollTransaction(
    driver,
    {
      companyId: scope.companyId,
      bookId: scope.bookId,
      actorId,
      ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
      now: options.now ?? new Date("2026-12-26T12:00:00.000Z"),
      ...(options.operationId ? { operationId: options.operationId } : {}),
    },
    fn,
  );
}

export async function seedMasterData(driver, ctxEnv, options = {}) {
  const { payroll, scope, accounts } = ctxEnv;
  const clerk = options.clerk ?? "clerk-1";
  const location = await runPtx(driver, scope, clerk, (ctx) =>
    payroll.createLocation(ctx, {
      code: options.locationCode ?? "MAIN",
      name: options.locationName ?? "Main Store",
      city: options.city ?? "Baton Rouge",
    }),
  );
  const employee = await runPtx(driver, scope, clerk, (ctx) =>
    payroll.createEmployee(ctx, {
      empNo: options.empNo ?? "E-001",
      fullName: options.fullName ?? "Alice Server",
      email: options.email,
      roleTitle: options.roleTitle ?? "Server",
      locationId: location.id,
      hireDate: options.hireDate ?? "2026-01-01",
      payType: options.payType ?? "hourly",
      flsaExempt: options.flsaExempt ?? false,
      rate: options.rate ?? "20",
      filingStatus: options.filingStatus ?? "single",
      w4Step2Higher: options.w4Step2Higher ?? false,
      w4Step3Dependents: options.w4Step3Dependents ?? "0",
      w4Step4aOtherIncome: options.w4Step4aOtherIncome ?? "0",
      w4Step4bDeductions: options.w4Step4bDeductions ?? "0",
      extraWithholding: options.extraWithholding ?? "0",
      laFilingStatus: options.laFilingStatus ?? "none",
      workState: "LA",
      paymentMethod: options.paymentMethod ?? "ach",
      ...(options.ssn !== null ? { ssn: options.ssn ?? DEFAULT_TEST_SSN } : {}),
      ...(options.bankRouting !== null ? { bankRouting: options.bankRouting ?? "021000021" } : {}),
      ...(options.bankAccount !== null ? { bankAccount: options.bankAccount ?? "000123456" } : {}),
      bankAccountType: options.bankAccountType ?? "checking",
    }),
  );
  const schedule = await runPtx(driver, scope, clerk, (ctx) =>
    payroll.createSchedule(ctx, {
      name: options.scheduleName ?? "Weekly Payroll",
      frequency: options.frequency ?? "weekly",
      sutaRateBps: options.sutaRateBps ?? 240,
      sutaEffectiveDate: "2026-01-01",
      wagesExpenseAccountId: accounts.wages.id,
      employerTaxExpenseAccountId: accounts.erTax.id,
      benefitsExpenseAccountId: accounts.benefits.id,
      taxLiabilityAccountId: accounts.taxLiab.id,
      deductionsLiabilityAccountId: accounts.dedLiab.id,
      payrollClearingAccountId: accounts.clearing.id,
      cashAccountId: accounts.cash.id,
    }),
  );
  return { location, employee, schedule };
}

export async function createCalculatedRun(driver, ctxEnv, master, options = {}) {
  const { payroll, scope } = ctxEnv;
  const clerk = options.clerk ?? "clerk-1";
  const approver = options.approver ?? "approver-1";
  const run = await runPtx(driver, scope, clerk, (ctx) =>
    payroll.createRun(
      ctx,
      {
        scheduleId: master.schedule.id,
        runNumber: options.runNumber ?? "PR-2026-0001",
        periodStart: options.periodStart ?? "2026-12-01",
        periodEnd: options.periodEnd ?? "2026-12-07",
        payDate: options.payDate ?? "2026-12-11",
        memo: options.memo,
        lines: options.lines ?? [
          { employeeId: master.employee.id, regularHours: "40", otHours: "2" },
        ],
      },
      { wormSchema: options.wormSchema === true },
    ),
  );
  const calculated = await runPtx(driver, scope, clerk, (ctx) => payroll.calculateRun(ctx, run.id));
  if (options.approve === false) return { run, calculated };
  const approved = await runPtx(driver, scope, approver, (ctx) =>
    payroll.approveRun(ctx, run.id, options.approveOptions),
  );
  if (options.post === false) return { run: approved, calculated };
  const posted = await runPtx(driver, scope, approver, (ctx) =>
    payroll.postRun(ctx, run.id, {
      ...(options.wormSchema === true ? { wormSchema: true } : {}),
      ...(options.postOptions ?? {}),
    }),
  );
  return { run: posted.run, calculated, approved, posted };
}
