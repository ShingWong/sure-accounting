// SPDX-License-Identifier: MIT
// Generalized 4-company Louisiana demo suite (152 W-2 + 1 Solo).
//
// Safety properties:
// - Reserved identities: example-la-restaurant, example-la-retail,
//   example-la-consulting, example-la-mechanical (+ legacy example-company).
// - Refuses create/reset if any reserved identity exists with is_demo=false.
// - Every demo company is created with is_demo=true and worm_enabled=false.
// - Deterministic business fixtures; only the one-time demo payroll_clerk
//   password is runtime-generated and is returned once on create/reset.
// - The generated password is never written to audit/WORM/metadata/logs;
//   only the local password hash is stored by the auth service.
// - Delete removes all demo company rows and demo credentials while leaving
//   production companies untouched.

import { randomBytes } from "node:crypto";
import type { StoreDriver, StoreTransaction } from "@shing.wong/sure-store";
import { AccountingError } from "./errors.js";
import { placeholderFor } from "./driver.js";
import { applyCoaTemplate } from "./coa.js";
import {
  boolParam,
  initCoreBook,
  readBool,
} from "./schema.js";
import { createAccountingStore, type AccountingStore } from "./store.js";
import { createAccountingAuth } from "./auth.js";
import {
  loadInventoryPackage,
  loadPayrollPackage,
  loadProjectsPackage,
} from "./generated/optional-registry.js";
import * as sub from "./subledgers.js";

const ZERO_HASH = "0".repeat(64);
export const LA_DEMO_SUITE_VERSION = 1;
export const DEFAULT_LA_DEMO_AS_OF = "2026-12-18";
export const LEGACY_DEMO_COMPANY_ID = "example-company";
export const LA_DEMO_PAYROLL_CLERK_EMAIL = `la-demo-payroll-clerk${String.fromCharCode(64)}example.invalid`;

export interface LaDemoProfile {
  readonly id: string;
  readonly legalName: string;
  readonly coaTemplate: string;
  readonly enabledModules: {
    readonly inventory: boolean;
    readonly payroll: boolean;
    readonly projects: boolean;
    readonly selfEmployedTax: boolean;
  };
  readonly headcount: number;
  readonly locations: ReadonlyArray<{
    readonly id: string;
    readonly code: string;
    readonly name: string;
    readonly city: string;
    readonly headcount: number;
  }>;
}

export const LA_DEMO_PROFILES: readonly LaDemoProfile[] = Object.freeze([
  Object.freeze({
    id: "example-la-restaurant",
    legalName: "Bayou Table Kitchens LLC",
    coaTemplate: "us-small-business-gaap",
    enabledModules: Object.freeze({
      inventory: true,
      payroll: true,
      projects: false,
      selfEmployedTax: false,
    }),
    headcount: 68,
    locations: Object.freeze([
      { id: "la-restaurant-loc-nola", code: "NOLA", name: "New Orleans - French Quarter", city: "New Orleans", headcount: 20 },
      { id: "la-restaurant-loc-br", code: "BR", name: "Baton Rouge - Perkins Rowe", city: "Baton Rouge", headcount: 18 },
      { id: "la-restaurant-loc-lft", code: "LFT", name: "Lafayette - River Ranch", city: "Lafayette", headcount: 16 },
      { id: "la-restaurant-loc-mty", code: "MTY", name: "Metairie - Veterans Blvd", city: "Metairie", headcount: 14 },
    ]),
  }),
  Object.freeze({
    id: "example-la-retail",
    legalName: "Pelican Goods Retail LLC",
    coaTemplate: "us-retail-inventory",
    enabledModules: Object.freeze({
      inventory: true,
      payroll: true,
      projects: false,
      selfEmployedTax: false,
    }),
    headcount: 44,
    locations: Object.freeze([
      { id: "la-retail-loc-mand", code: "MAND", name: "Mandeville Store", city: "Mandeville", headcount: 16 },
      { id: "la-retail-loc-slid", code: "SLID", name: "Slidell Store", city: "Slidell", headcount: 15 },
      { id: "la-retail-loc-shrev", code: "SHREV", name: "Shreveport Store", city: "Shreveport", headcount: 13 },
    ]),
  }),
  Object.freeze({
    id: "example-la-consulting",
    legalName: "Bayou Advisory Consulting LLC",
    coaTemplate: "us-freelancer-sole-prop",
    enabledModules: Object.freeze({
      inventory: false,
      payroll: false,
      projects: false,
      selfEmployedTax: true,
    }),
    headcount: 0,
    locations: Object.freeze([]),
  }),
  Object.freeze({
    id: "example-la-mechanical",
    legalName: "Gulf Coast Mechanical Systems LLC",
    coaTemplate: "us-small-business-gaap",
    enabledModules: Object.freeze({
      inventory: true,
      payroll: true,
      projects: true,
      selfEmployedTax: false,
    }),
    headcount: 40,
    locations: Object.freeze([
      { id: "la-mechanical-loc-hq", code: "HQ", name: "Metairie Warehouse & HQ", city: "Metairie", headcount: 20 },
      { id: "la-mechanical-loc-trk1", code: "TRK101", name: "Service Truck 101", city: "New Orleans", headcount: 10 },
      { id: "la-mechanical-loc-trk2", code: "TRK102", name: "Service Truck 102", city: "Baton Rouge", headcount: 10 },
    ]),
  }),
]);

export const LA_DEMO_COMPANY_IDS: readonly string[] = Object.freeze(
  LA_DEMO_PROFILES.map((profile) => profile.id),
);

export const LA_DEMO_RESERVED_IDS: readonly string[] = Object.freeze([
  ...LA_DEMO_COMPANY_IDS,
  LEGACY_DEMO_COMPANY_ID,
]);

export interface LaDemoSuiteOptions {
  readonly asOf?: string;
  readonly confirm?: boolean;
  readonly assignEmail?: string;
  readonly actorId?: string;
  readonly actorRoles?: readonly string[];
  readonly now?: () => Date;
  readonly validateReports?: boolean;
}

export interface LaDemoCompanyStatus {
  readonly id: string;
  readonly companyId: string;
  readonly legalName: string;
  readonly bookId: string | null;
  readonly exists: boolean;
  readonly isDemo: boolean;
  readonly seeded: boolean;
  readonly companyStatus: "absent" | "demo" | "conflict" | "unseeded";
  readonly enabledModulesJson: string | null;
  readonly enabledModules: LaDemoProfile["enabledModules"];
  readonly headcount: number;
  readonly payrollEmployeeCount: number;
  readonly payrollLocationCount: number;
  readonly inventoryLocationCount: number;
  readonly inventoryItemCount: number;
  readonly proposalCount: number;
  readonly commissionCount: number;
  readonly runCount: number;
  readonly postedRunCount: number;
  readonly draftRunCount: number;
  readonly invoiceCount: number;
  readonly warnings: readonly string[];
}

export interface LaDemoSuiteStatus {
  readonly enterpriseDemo: true;
  readonly suiteVersion: number;
  readonly reservedIds: readonly string[];
  readonly profiles: readonly LaDemoCompanyStatus[];
  readonly companies: readonly LaDemoCompanyStatus[];
  readonly exists: boolean;
  readonly isDemo: boolean;
  readonly seeded: boolean;
  readonly companyStatus: "absent" | "conflict" | "demo" | "unseeded";
  readonly legalName: string;
  readonly clerkEmail: string | null;
  readonly credentialPresent: boolean;
  readonly warnings: readonly string[];
}

export interface LaDemoCredential {
  readonly role: "payroll_clerk";
  readonly email: string;
  readonly password: string;
  readonly companyIds: readonly string[];
  readonly userId: string;
}

export interface LaDemoSuiteTimings {
  readonly engine: string;
  readonly totalMs: number;
  readonly seedMs: number;
  readonly budgetMs: number;
  readonly withinBudget: boolean;
  readonly perCompany: Readonly<Record<string, number>>;
}

export interface LaDemoSuiteCreateResult {
  readonly created: boolean;
  readonly existing: boolean;
  readonly seeded: boolean;
  readonly status: LaDemoSuiteStatus;
  readonly companies: readonly LaDemoCompanyStatus[];
  readonly timings: LaDemoSuiteTimings;
  readonly clerk: LaDemoCredential | null;
  readonly demoCredentials: { readonly email: string; readonly password: string } | null;
  readonly clerkEmail: string | null;
  readonly password: string | null;
}

export interface LaDemoSuiteRemoveResult {
  readonly removed: boolean;
  readonly removedCompanyIds: readonly string[];
  readonly skippedProductionIds: readonly string[];
  readonly deletedRows: number;
  readonly deletedUsers: number;
  readonly status: LaDemoSuiteStatus;
}

interface AnyRecord {
  [key: string]: any;
}

interface OptionalToolkit {
  readonly InventoryStore: new (options: AnyRecord) => AnyRecord;
  readonly PayrollStore: new (options: AnyRecord) => AnyRecord;
  readonly ProjectsStore: new (options: AnyRecord) => AnyRecord;
}

const hostSubledgerPort = {
  createJobInTransaction: sub.createJobInTransaction,
  createInvoiceInTransaction: sub.createInvoiceInTransaction,
};

let toolkitPromise: Promise<OptionalToolkit> | null = null;
const suiteMutex = new Map<string, Promise<unknown>>();

function withSuiteMutex<T>(driver: StoreDriver, fn: () => Promise<T>): Promise<T> {
  const key = `la-demo-suite:${driver.engineName}`;
  const previous = suiteMutex.get(key) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  suiteMutex.set(key, run.then(() => undefined, () => undefined));
  return run;
}

async function loadOptionalToolkit(): Promise<OptionalToolkit> {
  if (!toolkitPromise) {
    toolkitPromise = (async () => {
      const [invMod, payMod, projMod] = await Promise.all([
        loadInventoryPackage(),
        loadPayrollPackage(),
        loadProjectsPackage(),
      ]);
      const InventoryStore = (invMod as unknown as AnyRecord | null)?.InventoryStore;
      const PayrollStore = (payMod as unknown as AnyRecord | null)?.PayrollStore;
      const ProjectsStore = (projMod as unknown as AnyRecord | null)?.ProjectsStore;
      if (
        typeof InventoryStore !== "function" ||
        typeof PayrollStore !== "function" ||
        typeof ProjectsStore !== "function"
      ) {
        throw new AccountingError(
          "E_MODULE_DISABLED",
          "enterprise demo suite requires inventory, payroll and projects packages to be built",
        );
      }
      return { InventoryStore, PayrollStore, ProjectsStore };
    })();
  }
  return toolkitPromise;
}

function ph(executor: AnyRecord, index: number): string {
  return placeholderFor(executor as never, index);
}

function asIsoDate(raw: string | undefined): string {
  const value = raw === undefined || raw === "" ? DEFAULT_LA_DEMO_AS_OF : raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new AccountingError("E_CLI_ARGS", "asOf must be a real calendar date in YYYY-MM-DD form");
  }
  const [year, month, day] = value.split("-").map(Number) as [number, number, number];
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new AccountingError("E_CLI_ARGS", "asOf must be a real calendar date in YYYY-MM-DD form");
  }
  return value;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function dateStr(year: number, month: number, day: number): string {
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

function shiftDate(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

function clampDate(date: string, asOf: string): string {
  return date > asOf ? asOf : date;
}

async function tableExists(executor: AnyRecord, table: string): Promise<boolean> {
  try {
    await executor.query(`SELECT 1 AS ok FROM "${table}" LIMIT 0`);
    return true;
  } catch {
    return false;
  }
}

async function insertRowTx(tx: AnyRecord, table: string, row: Record<string, unknown>): Promise<void> {
  const columns = Object.keys(row);
  const values = columns.map((column) => {
    const value = row[column];
    if (typeof value === "boolean") return boolParam(tx as never, value);
    if (value === undefined) return null;
    if (value && typeof value === "object") return JSON.stringify(value);
    return value;
  });
  const marks = columns.map((_, index) => ph(tx, index + 1)).join(", ");
  await tx.execute(
    `INSERT INTO "${table}" (${columns.map((column) => `"${column}"`).join(", ")}) VALUES (${marks})`,
    values as never[],
  );
}

async function authIsActive(driver: StoreDriver): Promise<boolean> {
  return (
    (await tableExists(driver as unknown as AnyRecord, "users")) &&
    (await tableExists(driver as unknown as AnyRecord, "company_memberships")) &&
    (await tableExists(driver as unknown as AnyRecord, "sure_state_sessions"))
  );
}

async function assertSuiteAuthorization(driver: StoreDriver, options: LaDemoSuiteOptions): Promise<void> {
  if (!(await authIsActive(driver))) return;
  const roles = options.actorRoles ?? [];
  if (!roles.includes("system_admin")) {
    throw new AccountingError(
      "E_AUTH_DENIED",
      "auth-active demo suite operations require a system_admin actor",
    );
  }
}

function modulesJson(profile: LaDemoProfile): string {
  return JSON.stringify({
    inventory: profile.enabledModules.inventory,
    payroll: profile.enabledModules.payroll,
    projects: profile.enabledModules.projects,
    selfEmployedTax: profile.enabledModules.selfEmployedTax,
  });
}

function parseModulesJson(raw: unknown, fallback: LaDemoProfile["enabledModules"]): LaDemoProfile["enabledModules"] {
  let parsed: AnyRecord | null = null;
  if (typeof raw === "string") {
    if (raw.trim() === "") return fallback;
    try {
      parsed = JSON.parse(raw) as AnyRecord;
    } catch {
      return fallback;
    }
  } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    parsed = raw as AnyRecord;
  }
  if (!parsed) return fallback;
  return {
    inventory: parsed.inventory === true,
    payroll: parsed.payroll === true,
    projects: parsed.projects === true,
    selfEmployedTax: parsed.selfEmployedTax === true,
  };
}

function modulesJsonString(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "string") return raw;
  if (typeof raw === "object" && !Array.isArray(raw)) {
    const record = raw as AnyRecord;
    return JSON.stringify({
      inventory: record.inventory === true,
      payroll: record.payroll === true,
      projects: record.projects === true,
      selfEmployedTax: record.selfEmployedTax === true,
    });
  }
  return null;
}

async function prepareSuiteSchema(driver: StoreDriver): Promise<void> {
  try {
    const { applySchema } = await import("./schema.js");
    await applySchema(driver, {
      modules: ["multi-company", "subledgers", "advanced-gl", "inventory", "payroll", "projects"],
    });
  } catch (error) {
    if (error instanceof AccountingError) throw error;
    throw new AccountingError(
      "E_CLI_FAILED",
      `demo suite schema modules could not be applied: ${error instanceof Error ? error.message : String(error)}`,
      undefined,
      { cause: error },
    );
  }
  for (const table of ["companies", "books", "inventory_items", "payroll_employees", "project_proposals"]) {
    if (!(await tableExists(driver as unknown as AnyRecord, table))) {
      throw new AccountingError("E_CLI_FAILED", `demo suite schema table "${table}" is missing`);
    }
  }
}

async function assertNoReservedCollision(driver: StoreDriver): Promise<void> {
  if (!(await tableExists(driver as unknown as AnyRecord, "companies"))) return;
  for (const id of LA_DEMO_RESERVED_IDS) {
    const rows = await driver.query(
      `SELECT id, slug, is_demo, legal_name FROM companies WHERE id = ${ph(driver as unknown as AnyRecord, 1)} OR slug = ${ph(driver as unknown as AnyRecord, 2)} LIMIT 2`,
      [id, id],
    );
    for (const row of rows) {
      if (!readBool(row.is_demo)) {
        throw new AccountingError(
          "E_CONFLICT",
          `reserved demo company id/slug "${id}" already exists as a production company (is_demo=0); refusing to overwrite`,
          { companyId: String(row.id), reservedId: id },
        );
      }
      if (String(row.id) !== id) {
        throw new AccountingError(
          "E_CONFLICT",
          `reserved demo id "${id}" collides with another company slug/row "${String(row.id)}"`,
        );
      }
    }
  }
  if (await tableExists(driver as unknown as AnyRecord, "books")) {
    for (const id of LA_DEMO_COMPANY_IDS) {
      const rows = await driver.query(
        `SELECT id, company_id FROM books WHERE id = ${ph(driver as unknown as AnyRecord, 1)} OR company_id = ${ph(driver as unknown as AnyRecord, 2)} LIMIT 2`,
        [`la-demo-book-${id}`, id],
      );
      for (const row of rows) {
        if (String(row.company_id ?? "") !== id) {
          throw new AccountingError(
            "E_CONFLICT",
            `reserved demo book/base "${String(row.id)}" collides with another company`,
          );
        }
      }
    }
  }
}

async function cleanupCompanyRows(
  driver: StoreDriver,
  companyId: string,
  options: { readonly allowProduction?: boolean } = {},
): Promise<{ deletedRows: number; skippedProduction: boolean }> {
  const existing = new Map<string, boolean>();
  const tables = [
    "project_proposal_lines",
    "sales_commissions",
    "project_time_entries",
    "project_expenses",
    "project_proposals",
    "payroll_run_tax_lines",
    "payroll_run_lines",
    "payroll_runs",
    "payroll_employee_deductions",
    "payroll_deduction_plans",
    "payroll_schedules",
    "payroll_employees",
    "payroll_locations",
    "inventory_count_lines",
    "inventory_counts",
    "inventory_movements",
    "inventory_serials",
    "inventory_stock",
    "inventory_items",
    "inventory_locations",
    "invoice_payments",
    "payment_batches",
    "invoice_entries",
    "invoices",
    "bank_statement_lines",
    "reconciliation_sessions",
    "bank_statements",
    "bank_rules",
    "scheduled_runs",
    "recurrences",
    "scheduled_transactions",
    "budget_amounts",
    "budgets",
    "ai_proposals",
    "attachments",
    "worm_archives",
    "audit_events",
    "splits",
    "transactions",
    "accounting_periods",
    "accounts",
    "jobs",
    "customers",
    "vendors",
    "cost_centers",
    "lots",
    "prices",
    "commodities",
    "company_branding",
    "company_memberships",
    "metadata_slots",
    "books",
    "companies",
  ];
  for (const table of tables) {
    if (await tableExists(driver as unknown as AnyRecord, table)) existing.set(table, true);
  }
  let deletedRows = 0;
  let skippedProduction = false;
  await driver.withTransaction(async (tx) => {
    const q = (index: number) => ph(tx as unknown as AnyRecord, index);
    const del = async (sql: string, params: unknown[]): Promise<void> => {
      const result = await tx.execute(sql, params as never[]);
      deletedRows += result.affectedRows ?? 0;
    };
    const exec = async (sql: string, params: unknown[]): Promise<void> => {
      await tx.execute(sql, params as never[]);
    };
    if (existing.has("companies")) {
      const lock = driver.engineName === "postgres" ? " FOR UPDATE" : "";
      const rows = await tx.query(
        `SELECT id, is_demo FROM companies WHERE id = ${q(1)}${lock}`,
        [companyId],
      );
      if (!rows[0]) return;
      if (!readBool(rows[0].is_demo)) {
        if (options.allowProduction === true) {
          skippedProduction = true;
          return;
        }
        throw new AccountingError(
          "E_CONFLICT",
          `reserved demo company "${companyId}" exists with is_demo=false; refusing to touch production data`,
        );
      }
    }
    const byCompany = async (table: string): Promise<void> => {
      if (!existing.has(table)) return;
      await del(`DELETE FROM "${table}" WHERE company_id = ${q(1)}`, [companyId]);
    };
    for (const table of [
      "project_proposal_lines",
      "sales_commissions",
      "project_time_entries",
      "project_expenses",
      "project_proposals",
      "payroll_run_tax_lines",
      "payroll_run_lines",
      "payroll_runs",
      "payroll_employee_deductions",
      "payroll_deduction_plans",
      "payroll_schedules",
      "payroll_employees",
      "payroll_locations",
      "inventory_count_lines",
      "inventory_counts",
      "inventory_movements",
      "inventory_serials",
      "inventory_stock",
      "inventory_items",
      "inventory_locations",
      "invoice_payments",
      "payment_batches",
      "invoice_entries",
      "invoices",
      "bank_statement_lines",
      "reconciliation_sessions",
      "bank_statements",
      "bank_rules",
      "scheduled_runs",
    ]) {
      await byCompany(table);
    }
    if (existing.has("recurrences") && existing.has("scheduled_transactions")) {
      await del(
        `DELETE FROM "recurrences" WHERE scheduled_tx_id IN (SELECT id FROM "scheduled_transactions" WHERE company_id = ${q(1)})`,
        [companyId],
      );
    }
    for (const table of [
      "scheduled_transactions",
      "budget_amounts",
      "budgets",
      "ai_proposals",
      "attachments",
      "worm_archives",
      "audit_events",
      "splits",
    ]) {
      await byCompany(table);
    }
    if (existing.has("transactions")) {
      await exec(`UPDATE "transactions" SET reverses_tx_id = NULL WHERE company_id = ${q(1)}`, [companyId]);
      await del(`DELETE FROM "transactions" WHERE company_id = ${q(1)}`, [companyId]);
    }
    for (const table of ["accounting_periods", "jobs", "customers", "vendors", "lots"]) {
      await byCompany(table);
    }
    if (existing.has("cost_centers")) {
      await exec(`UPDATE "cost_centers" SET parent_id = NULL WHERE company_id = ${q(1)}`, [companyId]);
      await byCompany("cost_centers");
    }
    if (existing.has("accounts")) {
      await exec(`UPDATE "accounts" SET parent_id = NULL WHERE company_id = ${q(1)}`, [companyId]);
      await byCompany("accounts");
    }
    for (const table of ["prices", "commodities", "company_branding", "company_memberships", "metadata_slots"]) {
      await byCompany(table);
    }
    if (existing.has("books")) {
      await del(`DELETE FROM "books" WHERE company_id = ${q(1)}`, [companyId]);
    }
    if (existing.has("companies")) {
      await del(`DELETE FROM "companies" WHERE id = ${q(1)}`, [companyId]);
    }
  });
  return { deletedRows, skippedProduction };
}

async function pruneDemoClerk(driver: StoreDriver): Promise<number> {
  if (!(await authIsActive(driver))) return 0;
  let deleted = 0;
  await driver.withTransaction(async (tx) => {
    const rows = await tx.query(
      `SELECT id FROM users WHERE email = ${ph(tx as unknown as AnyRecord, 1)} LIMIT 1`,
      [LA_DEMO_PAYROLL_CLERK_EMAIL],
    );
    const userId = rows[0] ? String(rows[0].id) : null;
    if (!userId) return 0;
    if (await tableExists(tx as unknown as AnyRecord, "sure_state_sessions")) {
      const res = await tx.execute(
        `DELETE FROM sure_state_sessions WHERE identity_id = ${ph(tx as unknown as AnyRecord, 1)}`,
        [userId],
      );
      deleted += res.affectedRows ?? 0;
    }
    if (await tableExists(tx as unknown as AnyRecord, "user_mfa")) {
      await tx.execute(
        `DELETE FROM user_mfa WHERE user_id = ${ph(tx as unknown as AnyRecord, 1)}`,
        [userId],
      );
    }
    if (await tableExists(tx as unknown as AnyRecord, "company_memberships")) {
      const res = await tx.execute(
        `DELETE FROM company_memberships WHERE user_id = ${ph(tx as unknown as AnyRecord, 1)}`,
        [userId],
      );
      deleted += res.affectedRows ?? 0;
    }
    const res = await tx.execute(
      `DELETE FROM users WHERE id = ${ph(tx as unknown as AnyRecord, 1)}`,
      [userId],
    );
    deleted += res.affectedRows ?? 0;
  });
  return deleted === 0 ? 0 : 1;
}

function generateDemoPassword(): string {
  const entropy = randomBytes(18).toString("base64url").replace(/[^A-Za-z0-9]/g, "x");
  return `LaDemo-${entropy}-7Q`;
}

async function createDemoClerk(driver: StoreDriver, password: string): Promise<LaDemoCredential | null> {
  if (!(await authIsActive(driver))) return null;
  await pruneDemoClerk(driver);
  const auth = await createAccountingAuth({ driver });
  const user = await auth.createUser(
    LA_DEMO_PAYROLL_CLERK_EMAIL,
    password,
    "Louisiana Demo Payroll Clerk",
  );
  const companyIds = ["example-la-restaurant", "example-la-retail", "example-la-mechanical"];
  for (const companyId of companyIds) {
    await auth.setRoles({ companyId, userId: user.id, roles: ["payroll_clerk"] });
  }
  await auth.setUserSystemAdmin(user.id, false);
  return {
    role: "payroll_clerk",
    email: LA_DEMO_PAYROLL_CLERK_EMAIL,
    password,
    companyIds,
    userId: user.id,
  };
}

const FIRST_NAMES = [
  "Avery", "Beau", "Camille", "Drew", "Elise", "Finn", "Gabrielle", "Hollis",
  "Ivy", "Jules", "Kendall", "Landon", "Maren", "Noel", "Olivia", "Peyton",
  "Quincy", "Remy", "Sawyer", "Tessa", "Ursula", "Vaughn", "Willa", "Xavier",
  "Yvette", "Zane", "Arden", "Blake", "Celine", "Devon",
];
const LAST_NAMES = [
  "Arceneaux", "Boudreaux", "Cormier", "Dupre", "Fontenot", "Gautreau", "Hebert",
  "Landry", "Melancon", "Naquin", "Oubre", "Pitre", "Robichaux", "Savoie",
  "Thibodeaux", "Vidrine", "Babin", "Chauvin", "Daigle", "Gaudet",
];

function personName(index: number): string {
  const first = FIRST_NAMES[index % FIRST_NAMES.length]!;
  const last = LAST_NAMES[Math.floor(index / FIRST_NAMES.length) % LAST_NAMES.length]!;
  return `${first} ${last}`;
}

function employeeId(profileKey: string, index: number): string {
  return `la-${profileKey}-emp-${String(index + 1).padStart(3, "0")}`;
}

function empNo(prefix: string, index: number): string {
  return `${prefix}-${String(index + 1).padStart(4, "0")}`;
}

function makeTransactionContext(
  tx: StoreTransaction,
  companyId: string,
  bookId: string,
  actorId: string,
  now: Date,
  sequence: { value: number },
): AnyRecord {
  sequence.value += 1;
  return {
    tx,
    companyId,
    bookId,
    actorId,
    operationId: `la-demo:${companyId}:${sequence.value}`,
    now,
  };
}

interface AccountMap {
  [code: string]: string;
}

async function loadAccounts(driver: StoreDriver, companyId: string, bookId: string): Promise<AccountMap> {
  const rows = await driver.query(
    `SELECT id, code FROM accounts WHERE company_id = ${ph(driver as unknown as AnyRecord, 1)} AND book_id = ${ph(driver as unknown as AnyRecord, 2)} ORDER BY code`,
    [companyId, bookId],
  );
  const map: AccountMap = {};
  for (const row of rows) {
    if (row.code !== null && row.code !== undefined) map[String(row.code)] = String(row.id);
  }
  return map;
}

async function ensureAccount(
  store: AccountingStore,
  scope: { companyId: string; bookId: string },
  commodityId: string,
  accounts: AccountMap,
  code: string,
  name: string,
  accountType: string,
): Promise<string> {
  if (accounts[code]) return accounts[code]!;
  const id = `la-demo-acct-${scope.companyId}-${code}`;
  const created = await store.createAccount({
    id,
    companyId: scope.companyId,
    bookId: scope.bookId,
    code,
    name,
    accountType,
    commodityId,
  });
  accounts[code] = created.id;
  return created.id;
}

interface PayrollConfig {
  readonly profile: LaDemoProfile;
  readonly init: { readonly bookId: string };
  readonly store: AccountingStore;
  readonly payroll: AnyRecord;
  readonly accounts: AccountMap;
  readonly maps: {
    wages: string;
    employerTax: string;
    benefits: string;
    taxLiability: string;
    deductionsLiability: string;
    clearing: string;
    cash: string;
  };
  readonly now: Date;
  readonly asOf: string;
  readonly sequence: { value: number };
  readonly actorClerk: string;
  readonly actorApprover: string;
}

async function createPayrollLocationsAndEmployees(
  tx: StoreTransaction,
  config: PayrollConfig,
  profileKey: string,
  options: {
    readonly payPrefix: string;
    readonly locationHeadcount: (locationId: string, localIndex: number, globalIndex: number) => AnyRecord;
  },
): Promise<Array<AnyRecord & { locationId: string; payType: string; localIndex: number }>> {
  const { profile, store, payroll, now, asOf, sequence, actorClerk } = config;
  const employees: Array<AnyRecord & { locationId: string; payType: string; localIndex: number }> = [];
  let globalIndex = 0;
  for (const location of profile.locations) {
    const locCtx = makeTransactionContext(tx, profile.id, config.init.bookId, actorClerk, now, sequence);
    await payroll.createLocation(locCtx, {
      id: location.id,
      code: location.code,
      name: location.name,
      city: location.city,
      state: "LA",
    });
    for (let localIndex = 0; localIndex < location.headcount; localIndex += 1) {
      const spec = options.locationHeadcount(location.id, localIndex, globalIndex);
      const id = employeeId(profileKey, globalIndex);
      const ctx = makeTransactionContext(tx, profile.id, config.init.bookId, actorClerk, now, sequence);
      const employee = await payroll.createEmployee(ctx, {
        id,
        empNo: empNo(options.payPrefix, globalIndex),
        fullName: spec.fullName ?? personName(globalIndex),
        roleTitle: spec.roleTitle,
        locationId: location.id,
        hireDate: spec.hireDate ?? dateStr(2022, ((globalIndex % 10) + 1), 10),
        payType: spec.payType,
        flsaExempt: spec.flsaExempt === true,
        rate: spec.rate,
        filingStatus: spec.filingStatus ?? (globalIndex % 4 === 1 ? "married_joint" : globalIndex % 5 === 2 ? "head_of_household" : "single"),
        w4Step2Higher: spec.w4Step2Higher === true,
        w4Step3Dependents: spec.w4Step3Dependents ?? (globalIndex % 3 === 0 ? "2000" : "0"),
        w4Step4aOtherIncome: "0",
        w4Step4bDeductions: "0",
        extraWithholding: "0",
        laFilingStatus: spec.laFilingStatus ?? "single",
        workState: "LA",
        paymentMethod: "check",
        commissionPlanBps: spec.commissionPlanBps ?? 0,
      });
      employees.push({
        ...employee,
        locationId: location.id,
        payType: spec.payType,
        localIndex,
        _globalIndex: globalIndex,
        _spec: spec,
      });
      globalIndex += 1;
    }
  }
  if (employees.length !== profile.headcount) {
    throw new AccountingError(
      "E_CLI_FAILED",
      `${profile.legalName} seeded ${employees.length} employees but expected ${profile.headcount}`,
    );
  }
  void store;
  void asOf;
  return employees;
}

async function createPayrollSchedule(
  tx: StoreTransaction,
  config: PayrollConfig,
  input: { readonly id: string; readonly name: string; readonly frequency: string },
): Promise<AnyRecord> {
  const { profile, payroll, accounts, maps, now, sequence, actorClerk } = config;
  void accounts;
  const ctx = makeTransactionContext(tx, profile.id, config.init.bookId, actorClerk, now, sequence);
  return payroll.createSchedule(ctx, {
    id: input.id,
    name: input.name,
    frequency: input.frequency,
    sutaRateBps: 240,
    sutaEffectiveDate: "2026-01-01",
    wagesExpenseAccountId: maps.wages,
    employerTaxExpenseAccountId: maps.employerTax,
    benefitsExpenseAccountId: maps.benefits,
    taxLiabilityAccountId: maps.taxLiability,
    deductionsLiabilityAccountId: maps.deductionsLiability,
    payrollClearingAccountId: maps.clearing,
    cashAccountId: maps.cash,
  });
}

async function seedPayrollRun(
  tx: StoreTransaction,
  config: PayrollConfig,
  input: {
    readonly id: string;
    readonly runNumber: string;
    readonly scheduleId: string;
    readonly periodStart: string;
    readonly periodEnd: string;
    readonly payDate: string;
    readonly lines: ReadonlyArray<AnyRecord>;
    readonly mode: "draft" | "calculated" | "posted";
    readonly memo?: string;
  },
): Promise<AnyRecord> {
  const { profile, payroll, now, sequence, actorClerk, actorApprover } = config;
  const createCtx = makeTransactionContext(tx, profile.id, config.init.bookId, actorClerk, now, sequence);
  let run = await payroll.createRun(createCtx, {
    id: input.id,
    scheduleId: input.scheduleId,
    runNumber: input.runNumber,
    taxYear: 2026,
    periodStart: input.periodStart,
    periodEnd: input.periodEnd,
    payDate: input.payDate,
    memo: input.memo ?? null,
    lines: input.lines,
  });
  if (input.mode === "draft") return run;
  const calcCtx = makeTransactionContext(tx, profile.id, config.init.bookId, actorClerk, now, sequence);
  run = await payroll.calculateRun(calcCtx, run.id, { wormSchema: false });
  if (input.mode === "calculated") return run;
  const approveCtx = makeTransactionContext(tx, profile.id, config.init.bookId, actorApprover, now, sequence);
  await payroll.approveRun(approveCtx, run.id, { wormSchema: false });
  const postCtx = makeTransactionContext(tx, profile.id, config.init.bookId, actorApprover, now, sequence);
  const posted = await payroll.postRun(postCtx, run.id, { wormSchema: false });
  return posted.run;
}

async function seedPayrollExtrasForCompany(
  tx: StoreTransaction,
  config: PayrollConfig,
  profileKey: string,
): Promise<{ readonly schedule: AnyRecord; readonly employees: Array<AnyRecord & { locationId: string; payType: string; localIndex: number }> }> {
  const { profile, now, sequence, actorClerk } = config;
  if (profile.id === "example-la-restaurant") {
    const employees = await createPayrollLocationsAndEmployees(tx, config, "restaurant", {
      payPrefix: "BTK",
      locationHeadcount: (_locationId, localIndex, globalIndex) => {
        if (localIndex === 0) {
          return {
            fullName: `General Manager ${LAST_NAMES[globalIndex % LAST_NAMES.length]}`,
            roleTitle: "General Manager",
            payType: "salary",
            flsaExempt: true,
            rate: "1384.62",
            filingStatus: "single",
            laFilingStatus: "single",
          };
        }
        if (localIndex % 5 < 2) {
          return {
            roleTitle: localIndex % 2 === 0 ? "Server" : "Bartender",
            payType: "tipped",
            flsaExempt: false,
            rate: "2.13",
            filingStatus: "single",
            laFilingStatus: "single",
          };
        }
        return {
          roleTitle: localIndex % 3 === 0 ? "Line Cook" : localIndex % 3 === 1 ? "Prep Cook" : "Dishwasher",
          payType: "hourly",
          flsaExempt: false,
          rate: localIndex % 3 === 0 ? "20.00" : localIndex % 3 === 1 ? "16.50" : "15.00",
          filingStatus: "single",
          laFilingStatus: "single",
        };
      },
    });
    const schedule = await createPayrollSchedule(tx, config, {
      id: "la-restaurant-schedule-weekly",
      name: "Restaurant Weekly Payroll",
      frequency: "weekly",
    });
    const lines = employees.map((employee) => {
      if (employee.payType === "tipped") {
        return {
          employeeId: employee.id,
          regularHours: "24",
          otHours: "0",
          cashTips: "110",
          chargedTips: "75",
        };
      }
      if (employee.payType === "salary") {
        return { employeeId: employee.id, regularHours: "1", otHours: "0" };
      }
      const overtime = employee.localIndex <= 6 && employee.localIndex % 2 === 0 ? "6" : "0";
      return {
        employeeId: employee.id,
        regularHours: "40",
        otHours: overtime,
      };
    });
    await seedPayrollRun(tx, config, {
      id: "la-restaurant-run-2026-01",
      runNumber: "BTK-PR-2026-001",
      scheduleId: schedule.id,
      periodStart: clampDate(dateStr(2026, 11, 2), config.asOf),
      periodEnd: clampDate(dateStr(2026, 11, 8), config.asOf),
      payDate: clampDate(dateStr(2026, 11, 13), config.asOf),
      lines,
      mode: "calculated",
      memo: "Tipped FOH & BOH overtime weekly payroll",
    });
    return { schedule, employees };
  }

  if (profile.id === "example-la-retail") {
    const employees = await createPayrollLocationsAndEmployees(tx, config, "retail", {
      payPrefix: "PGR",
      locationHeadcount: (locationId, localIndex, globalIndex) => {
        if (locationId === "la-retail-loc-mand" && localIndex === 0) {
          return {
            fullName: "Rowan Ops Director",
            roleTitle: "Operations Director",
            payType: "salary",
            flsaExempt: true,
            rate: "10833.34",
            filingStatus: "married_joint",
            laFilingStatus: "married_joint",
            commissionPlanBps: 300,
          };
        }
        if (localIndex === 0) {
          return {
            roleTitle: "Store Manager",
            payType: "salary",
            flsaExempt: true,
            rate: locationId === "la-retail-loc-mand" ? "3250.00" : "3000.00",
            filingStatus: "married_joint",
            laFilingStatus: "married_joint",
            w4Step2Higher: true,
            commissionPlanBps: 200,
          };
        }
        if (localIndex === 1) {
          return {
            roleTitle: "Assistant Manager",
            payType: "salary",
            flsaExempt: true,
            rate: "2166.67",
            filingStatus: "single",
            laFilingStatus: "single",
            commissionPlanBps: 150,
          };
        }
        return {
          roleTitle: localIndex % 3 === 0 ? "Senior Sales Associate" : "Sales Associate",
          payType: "hourly",
          flsaExempt: false,
          rate: localIndex % 3 === 0 ? "22.00" : "18.50",
          filingStatus: globalIndex % 2 === 0 ? "single" : "head_of_household",
          laFilingStatus: "single",
          commissionPlanBps: localIndex % 3 === 0 ? 250 : 150,
        };
      },
    });
    const deductionsLiability = config.accounts["2210"]!;
    const benefitsExpense = config.accounts["5520"]!;
    const plan401k = await config.payroll.createDeductionPlan(
      makeTransactionContext(tx, profile.id, config.init.bookId, actorClerk, now, config.sequence),
      {
        id: "la-retail-plan-401k",
        code: "401K",
        name: "403(b)/401(k) Traditional",
        category: "401k_trad",
        priorityOrder: 10,
        exemptFit: true,
        exemptFica: true,
        exemptLa: true,
        employerMatchBps: 200,
        employerMatchCapBps: 500,
        annualLimit: "23000",
        liabilityAccountId: deductionsLiability,
        expenseAccountId: benefitsExpense,
      },
    );
    const planHealth = await config.payroll.createDeductionPlan(
      makeTransactionContext(tx, profile.id, config.init.bookId, actorClerk, now, config.sequence),
      {
        id: "la-retail-plan-health",
        code: "HEALTH",
        name: "Section 125 Health",
        category: "sec125_health",
        priorityOrder: 5,
        exemptFit: true,
        exemptFica: true,
        exemptLa: true,
        liabilityAccountId: deductionsLiability,
        expenseAccountId: benefitsExpense,
      },
    );
    let enrolled401k = 0;
    let enrolledHealth = 0;
    for (const employee of employees) {
      if (enrolled401k < 16) {
        await config.payroll.createEmployeeDeduction(
          makeTransactionContext(tx, profile.id, config.init.bookId, actorClerk, now, config.sequence),
          {
            id: `${employee.id}-ded-401k`,
            employeeId: employee.id,
            planId: plan401k.id,
            mode: "percent",
            value: "5",
          },
        );
        enrolled401k += 1;
      }
      if (enrolledHealth < 24 && (employee.localIndex === 0 || employee.localIndex === 1 || employee.localIndex % 3 === 0)) {
        await config.payroll.createEmployeeDeduction(
          makeTransactionContext(tx, profile.id, config.init.bookId, actorClerk, now, config.sequence),
          {
            id: `${employee.id}-ded-health`,
            employeeId: employee.id,
            planId: planHealth.id,
            mode: "fixed",
            value: "175",
          },
        );
        enrolledHealth += 1;
      }
    }
    const schedule = await createPayrollSchedule(tx, config, {
      id: "la-retail-schedule-semi",
      name: "Retail Semi-Monthly Payroll",
      frequency: "semimonthly",
    });
    const lines = employees.map((employee, index) => {
      const base: AnyRecord = {
        employeeId: employee.id,
        regularHours: employee.payType === "salary" ? "1" : "80",
        otHours: "0",
      };
      if (employee._globalIndex === 0) {
        // Bonus intentionally pushes the Operations Director across the 2026
        // Social Security wage base ($184,500) and Additional Medicare
        // threshold ($200,000) within one posted semimonthly run.
        base.bonus = "250000";
      }
      if (employee.localIndex >= 2 && employee.localIndex <= 4) {
        base.commission = String([650, 480, 360][(index + employee.localIndex) % 3]);
      }
      return base;
    });
    await seedPayrollRun(tx, config, {
      id: "la-retail-run-2026-01",
      runNumber: "PGR-PR-2026-001",
      scheduleId: schedule.id,
      periodStart: clampDate(dateStr(2026, 1, 1), config.asOf),
      periodEnd: clampDate(dateStr(2026, 1, 15), config.asOf),
      payDate: clampDate(dateStr(2026, 1, 20), config.asOf),
      lines,
      mode: "posted",
      memo: "Semi-monthly retail payroll with Operations Director bonus crossing caps",
    });
    const draftLines = employees.map((employee) => ({
      employeeId: employee.id,
      regularHours: employee.payType === "salary" ? "1" : "80",
      otHours: "0",
    }));
    await seedPayrollRun(tx, config, {
      id: "la-retail-run-2026-02",
      runNumber: "PGR-PR-2026-002",
      scheduleId: schedule.id,
      periodStart: clampDate(dateStr(2026, 1, 16), config.asOf),
      periodEnd: clampDate(dateStr(2026, 1, 31), config.asOf),
      payDate: clampDate(dateStr(2026, 2, 5), config.asOf),
      lines: draftLines,
      mode: "draft",
      memo: "Next semi-monthly retail payroll draft",
    });
    return { schedule, employees };
  }

  if (profile.id === "example-la-mechanical") {
    const employees = await createPayrollLocationsAndEmployees(tx, config, "mechanical", {
      payPrefix: "GCM",
      locationHeadcount: (_locationId, localIndex, globalIndex) => {
        if (globalIndex === 0) {
          return {
            fullName: "Jordan Commercial Sales",
            roleTitle: "Commercial Sales Representative",
            payType: "salary",
            flsaExempt: true,
            rate: "1634.62",
            filingStatus: "single",
            laFilingStatus: "single",
            commissionPlanBps: 400,
          };
        }
        if (globalIndex === 1) {
          return {
            roleTitle: "Service Manager",
            payType: "salary",
            flsaExempt: true,
            rate: "1846.16",
            filingStatus: "married_joint",
            laFilingStatus: "married_joint",
            w4Step2Higher: true,
          };
        }
        if (localIndex === 0) {
          return {
            roleTitle: "Field Supervisor",
            payType: "hourly",
            flsaExempt: false,
            rate: "42.00",
            filingStatus: "married_joint",
            laFilingStatus: "married_joint",
          };
        }
        if (localIndex % 4 === 0) {
          return {
            roleTitle: "HVAC Helper",
            payType: "hourly",
            flsaExempt: false,
            rate: "19.50",
            filingStatus: "single",
            laFilingStatus: "single",
          };
        }
        return {
          roleTitle: "HVAC Service Technician",
          payType: "hourly",
          flsaExempt: false,
          rate: localIndex % 3 === 0 ? "38.00" : "32.00",
          filingStatus: "single",
          laFilingStatus: "single",
        };
      },
    });
    const schedule = await createPayrollSchedule(tx, config, {
      id: "la-mechanical-schedule-weekly",
      name: "Mechanical Weekly Payroll",
      frequency: "weekly",
    });
    const makeLines = (weekOffset: number): AnyRecord[] =>
      employees.map((employee) => {
        if (employee.payType === "salary") {
          return {
            employeeId: employee.id,
            regularHours: "1",
            otHours: "0",
            ...(weekOffset === 2 && employee._globalIndex === 0 ? { commission: "720" } : {}),
          };
        }
        const overtime = employee._globalIndex % 5 === 0 ? "6" : employee.localIndex % 4 === 0 ? "4" : "0";
        return {
          employeeId: employee.id,
          regularHours: "40",
          otHours: overtime,
        };
      });
    const postedRuns = [
      { id: "la-mechanical-run-2026-01", number: "GCM-PR-2026-001", start: [2026, 1, 5], end: [2026, 1, 11], pay: [2026, 1, 15] },
      { id: "la-mechanical-run-2026-02", number: "GCM-PR-2026-002", start: [2026, 1, 19], end: [2026, 1, 25], pay: [2026, 1, 29] },
      { id: "la-mechanical-run-2026-03", number: "GCM-PR-2026-003", start: [2026, 2, 2], end: [2026, 2, 8], pay: [2026, 2, 12] },
    ];
    for (let i = 0; i < postedRuns.length; i += 1) {
      const r = postedRuns[i]!;
      await seedPayrollRun(tx, config, {
        id: r.id,
        runNumber: r.number,
        scheduleId: schedule.id,
        periodStart: clampDate(dateStr(r.start[0]!, r.start[1]!, r.start[2]!), config.asOf),
        periodEnd: clampDate(dateStr(r.end[0]!, r.end[1]!, r.end[2]!), config.asOf),
        payDate: clampDate(dateStr(r.pay[0]!, r.pay[1]!, r.pay[2]!), config.asOf),
        lines: makeLines(i),
        mode: "posted",
        memo: `Weekly mechanical payroll run ${i + 1}`,
      });
    }
    const draftLines = employees.map((employee) => ({
      employeeId: employee.id,
      regularHours: employee.payType === "salary" ? "1" : "40",
      otHours: "0",
    }));
    await seedPayrollRun(tx, config, {
      id: "la-mechanical-run-2026-04",
      runNumber: "GCM-PR-2026-004",
      scheduleId: schedule.id,
      periodStart: clampDate(dateStr(2026, 2, 9), config.asOf),
      periodEnd: clampDate(dateStr(2026, 2, 15), config.asOf),
      payDate: clampDate(dateStr(2026, 2, 19), config.asOf),
      lines: draftLines,
      mode: "draft",
      memo: "Current mechanical weekly payroll draft",
    });
    return { schedule, employees };
  }

  throw new AccountingError("E_CLI_ARGS", `unknown payroll profile "${profile.id}"`);
}

function payrollAccountCodes(profile: LaDemoProfile): {
  wages: string;
  employerTax: string;
  benefits: string;
  taxLiability: string;
  deductionsLiability: string;
  clearing: string;
  cash: string;
} {
  if (profile.id === "example-la-retail") {
    return {
      wages: "5200",
      employerTax: "5510",
      benefits: "5520",
      taxLiability: "2250",
      deductionsLiability: "2210",
      clearing: "2220",
      cash: "1010",
    };
  }
  return {
    wages: "5500",
    employerTax: "5510",
    benefits: "5520",
    taxLiability: "2200",
    deductionsLiability: "2210",
    clearing: "2220",
    cash: "1010",
  };
}

function payrollMaps(profile: LaDemoProfile, accounts: AccountMap): PayrollConfig["maps"] {
  const codes = payrollAccountCodes(profile);
  return {
    wages: accounts[codes.wages]!,
    employerTax: accounts[codes.employerTax]!,
    benefits: accounts[codes.benefits]!,
    taxLiability: accounts[codes.taxLiability]!,
    deductionsLiability: accounts[codes.deductionsLiability]!,
    clearing: accounts[codes.clearing]!,
    cash: accounts[codes.cash]!,
  };
}

async function ensurePayrollAndInventoryAccounts(
  store: AccountingStore,
  profile: LaDemoProfile,
  scope: { companyId: string; bookId: string },
  commodityId: string,
): Promise<AccountMap> {
  const accounts = await loadAccounts(store.driver, scope.companyId, scope.bookId);
  const isRetail = profile.id === "example-la-retail";
  const mappings: Array<[string, string, string]> = [
    ["5510", "Employer Payroll Taxes", "EXPENSE"],
    ["5520", "Employee Benefits", "EXPENSE"],
    ["2210", "Payroll Deductions Liability", "LIABILITY"],
    ["2220", "Payroll Clearing", "LIABILITY"],
    ["2250", "Payroll Tax Liability", "LIABILITY"],
    ["2110", "Inventory Clearing", "LIABILITY"],
    ...(isRetail ? [] : ([["5030", "Inventory Waste & Shrinkage", "EXPENSE"]] as Array<[string, string, string]>)),
  ];
  for (const [code, name, type] of mappings) {
    await ensureAccount(store, scope, commodityId, accounts, code, name, type);
  }
  return accounts;
}

interface SeedCommon {
  readonly profile: LaDemoProfile;
  readonly init: { readonly bookId: string };
  readonly store: AccountingStore;
  readonly accounts: AccountMap;
  readonly commodityId: string;
  readonly now: Date;
  readonly asOf: string;
  readonly toolkit: OptionalToolkit;
}

async function seedRestaurantCompany(
  driver: StoreDriver,
  tx: StoreTransaction,
  common: SeedCommon,
): Promise<void> {
  const { profile, init, store, accounts, commodityId, now, asOf, toolkit } = common;
  void store;
  void commodityId;
  const payroll = new toolkit.PayrollStore({ driver, accountingStore: store });
  const inventory = new toolkit.InventoryStore({ driver, accountingStore: store });
  const clock = Date.UTC(2026, 11, 18, 12, 0, 0);
  const fixedNow = new Date(clock);
  const sequence = { value: 0 };
  const actorClerk = "la-demo-clerk";
  const actorApprover = "la-demo-controller";
  const payrollConfig: PayrollConfig = {
    profile,
    init,
    store,
    payroll,
    accounts,
    maps: payrollMaps(profile, accounts),
    now: fixedNow,
    asOf,
    sequence,
    actorClerk,
    actorApprover,
  };
  void now;
  await seedPayrollExtrasForCompany(tx, payrollConfig, "restaurant");

  // Four restaurant locations with kitchen inventory + posted waste count.
  const invLocations: Array<AnyRecord & { locId: string }> = [];
  for (const location of profile.locations) {
    const ctx = makeTransactionContext(tx, profile.id, init.bookId, actorClerk, fixedNow, sequence);
    const created = await inventory.createLocation(ctx, {
      id: `la-restaurant-invloc-${location.code.toLowerCase()}`,
      code: location.code,
      name: `${location.name} Kitchen`,
      locationType: "restaurant",
    });
    invLocations.push({ ...created, locId: location.id });
  }
  const kitchenItems = [
    { id: "la-restaurant-item-andouille", sku: "KITCH-ANDE", name: "Andouille Sausage", cost: "4.50", price: "9.00", reorder: "20", reorderQty: "40" },
    { id: "la-restaurant-item-rice", sku: "KITCH-RICE", name: "Jasmine Rice 25lb", cost: "18.00", price: "36.00", reorder: "10", reorderQty: "20" },
    { id: "la-restaurant-item-crawfish", sku: "KITCH-CRAW", name: "Louisiana Crawfish Tails", cost: "12.00", price: "24.00", reorder: "15", reorderQty: "30" },
    { id: "la-restaurant-item-coffee", sku: "KITCH-CAFE", name: "Chicory Coffee", cost: "9.00", price: "18.00", reorder: "12", reorderQty: "24" },
  ];
  const createdItems: AnyRecord[] = [];
  for (const item of kitchenItems) {
    const ctx = makeTransactionContext(tx, profile.id, init.bookId, actorClerk, fixedNow, sequence);
    createdItems.push(
      await inventory.createItem(ctx, {
        id: item.id,
        sku: item.sku,
        name: item.name,
        itemType: "consumable",
        uom: "each",
        costingMethod: "wac",
        trackSerials: false,
        defaultCost: item.cost,
        unitPrice: item.price,
        reorderPoint: item.reorder,
        reorderQty: item.reorderQty,
        assetAccountId: accounts["1200"]!,
        cogsAccountId: accounts["5010"]!,
        revenueAccountId: accounts["4010"]!,
      }),
    );
  }
  const receiveQtyByLoc = [100, 80, 70, 60];
  for (let li = 0; li < invLocations.length; li += 1) {
    const invLoc = invLocations[li]!;
    for (const item of createdItems) {
      const baseSpec = kitchenItems.find((entry) => entry.sku === item.sku)!;
      const ctx = makeTransactionContext(tx, profile.id, init.bookId, actorClerk, fixedNow, sequence);
      const qty = li === invLocations.length - 1 && item.sku === "KITCH-CAFE"
        ? 10
        : receiveQtyByLoc[li]!;
      await inventory.receiveStock(
        ctx,
        {
          itemId: item.id,
          locationId: invLoc.id,
          movementDate: clampDate(dateStr(2026, 11, 1), asOf),
          quantity: String(qty),
          unitCost: baseSpec.cost,
          offsetAccountId: accounts["2110"]!,
          memo: `Opening kitchen stock ${invLoc.code}`,
        },
      );
    }
  }
  // Posted waste count at the New Orleans location.
  const wasteItem = createdItems[0]!;
  const nolaInvLoc = invLocations[0]!;
  const countCtx = makeTransactionContext(tx, profile.id, init.bookId, actorClerk, fixedNow, sequence);
  let count = await inventory.createCount(countCtx, {
    id: "la-restaurant-count-waste-nola",
    locationId: nolaInvLoc.id,
    countDate: clampDate(dateStr(2026, 11, 15), asOf),
    reason: "waste",
    expenseAccountId: accounts["5030"]!,
    memo: "Weekly kitchen waste count - New Orleans",
    createdBy: actorClerk,
    lines: [{ itemId: wasteItem.id, countedQty: "96", memo: "Spoilage and trim waste" }],
  });
  const approveCountCtx = makeTransactionContext(tx, profile.id, init.bookId, actorApprover, fixedNow, sequence);
  count = await inventory.approveCount(approveCountCtx, count.id, { approvedBy: actorApprover });
  const postCountCtx = makeTransactionContext(tx, profile.id, init.bookId, actorApprover, fixedNow, sequence);
  await inventory.postInventoryCount(postCountCtx, count.id, { wormSchema: false });
}

async function seedRetailCompany(
  driver: StoreDriver,
  tx: StoreTransaction,
  common: SeedCommon,
  customerIds: { readonly customers: readonly string[]; readonly vendors: readonly string[] },
): Promise<void> {
  const { profile, init, store, accounts, now, asOf, toolkit } = common;
  void customerIds;
  const payroll = new toolkit.PayrollStore({ driver, accountingStore: store });
  const inventory = new toolkit.InventoryStore({ driver, accountingStore: store });
  const projects = new toolkit.ProjectsStore({
    driver,
    accountingStore: store,
    subledgerPort: hostSubledgerPort,
    inventoryPort: inventory,
    companyModules: profile.enabledModules,
    inventoryEnabled: true,
    payrollEnabled: true,
  });
  const fixedNow = new Date(Date.UTC(2026, 11, 18, 12, 0, 0));
  const sequence = { value: 0 };
  const actorClerk = "la-demo-clerk";
  const actorApprover = "la-demo-controller";
  const payrollConfig: PayrollConfig = {
    profile,
    init,
    store,
    payroll,
    accounts,
    maps: payrollMaps(profile, accounts),
    now: fixedNow,
    asOf,
    sequence,
    actorClerk,
    actorApprover,
  };
  void now;
  const payrollResult = await seedPayrollExtrasForCompany(tx, payrollConfig, "retail");

  // Retail sales commissions (projects package tables, module disabled for this company).
  const salesEmployees = payrollResult.employees.filter((employee) => employee.localIndex >= 2);
  const retailCommissions: AnyRecord[] = [];
  for (let i = 0; i < 3 && i < salesEmployees.length; i += 1) {
    const employee = salesEmployees[i * 3]!;
    const commissionCtx = makeTransactionContext(tx, profile.id, init.bookId, actorClerk, fixedNow, sequence);
    const created = await projects.createRetailCommission(commissionCtx, {
      id: `la-retail-comm-${String(i + 1).padStart(2, "0")}`,
      employeeId: employee.id,
      commissionDate: clampDate(dateStr(2026, 11, 20 + i), asOf),
      basisAmount: ["1800", "1450", "920"][i]!,
      rateBps: 300,
      memo: "Retail sales commission",
    });
    retailCommissions.push(created);
  }
  if (retailCommissions[0]) {
    const approveCtx = makeTransactionContext(tx, profile.id, init.bookId, actorApprover, fixedNow, sequence);
    await projects.approveCommission(approveCtx, retailCommissions[0].id);
  }

  // Three-store SKU inventory, reorder alerts and an inter-store transfer.
  const invLocations: Array<AnyRecord & { locId: string }> = [];
  for (const location of profile.locations) {
    const ctx = makeTransactionContext(tx, profile.id, init.bookId, actorClerk, fixedNow, sequence);
    const created = await inventory.createLocation(ctx, {
      id: `la-retail-invloc-${location.code.toLowerCase()}`,
      code: location.code,
      name: `${location.name}`,
      locationType: "store",
    });
    invLocations.push({ ...created, locId: location.id });
  }
  const retailItems = [
    { id: "la-retail-item-grill", sku: "PGR-GRILL", name: "Pelican Portable Grill", cost: "85.00", price: "179.00", reorder: "10", reorderQty: "20" },
    { id: "la-retail-item-cooler", sku: "PGR-COOLER", name: "Pelican 45QT Cooler", cost: "120.00", price: "249.00", reorder: "8", reorderQty: "16" },
    { id: "la-retail-item-kayak", sku: "PGR-KAYAK", name: "Bayou Inflatable Kayak", cost: "210.00", price: "449.00", reorder: "5", reorderQty: "10" },
  ];
  const createdItems: AnyRecord[] = [];
  for (const item of retailItems) {
    const ctx = makeTransactionContext(tx, profile.id, init.bookId, actorClerk, fixedNow, sequence);
    createdItems.push(
      await inventory.createItem(ctx, {
        id: item.id,
        sku: item.sku,
        name: item.name,
        itemType: "retail",
        uom: "each",
        costingMethod: "wac",
        trackSerials: false,
        defaultCost: item.cost,
        unitPrice: item.price,
        reorderPoint: item.reorder,
        reorderQty: item.reorderQty,
        assetAccountId: accounts["1200"]!,
        cogsAccountId: accounts["5010"]!,
        revenueAccountId: accounts["4010"]!,
      }),
    );
  }
  const stockPlan: number[][] = [
    [20, 18, 12],
    [4, 10, 9],
    [12, 3, 2],
  ];
  for (let li = 0; li < invLocations.length; li += 1) {
    const invLoc = invLocations[li]!;
    for (let ii = 0; ii < createdItems.length; ii += 1) {
      const item = createdItems[ii]!;
      const spec = retailItems[ii]!;
      const ctx = makeTransactionContext(tx, profile.id, init.bookId, actorClerk, fixedNow, sequence);
      await inventory.receiveStock(ctx, {
        itemId: item.id,
        locationId: invLoc.id,
        movementDate: clampDate(dateStr(2026, 11, 1), asOf),
        quantity: String(stockPlan[ii]![li]!),
        unitCost: spec.cost,
        offsetAccountId: accounts["2110"]!,
        memo: `Opening retail stock ${invLoc.code}`,
      });
    }
  }
  // Transfer five grills from Mandeville to Slidell (Slidell remains below reorder point).
  const transferCtx = makeTransactionContext(tx, profile.id, init.bookId, actorClerk, fixedNow, sequence);
  await inventory.transferStock(transferCtx, {
    itemId: createdItems[0]!.id,
    fromLocationId: invLocations[0]!.id,
    toLocationId: invLocations[1]!.id,
    movementDate: clampDate(dateStr(2026, 11, 18), asOf),
    quantity: "5",
    memo: "Store replenishment transfer Mandeville -> Slidell",
  });
}

async function seedConsultingCompany(
  driver: StoreDriver,
  tx: StoreTransaction,
  common: SeedCommon,
  customerId: string,
): Promise<{ readonly invoiceIds: readonly string[] }> {
  const { profile, init, store, accounts, asOf } = common;
  const postedDate = clampDate(dateStr(2026, 3, 15), asOf);
  const expenseDate = clampDate(dateStr(2026, 6, 20), asOf);
  const drawDate = clampDate(dateStr(2026, 9, 10), asOf);
  const secondRevenueDate = clampDate(dateStr(2026, 10, 15), asOf);
  const makeSplit = (accountId: string, value: bigint, memo?: string) => ({
    accountId,
    valueNum: value,
    valueDenom: 100n,
    ...(memo ? { memo } : {}),
  });
  await store.createTransactionInTransaction(
    tx,
    {
      id: "la-consulting-tx-revenue-1",
      companyId: profile.id,
      bookId: init.bookId,
      currencyId: common.commodityId,
      postDate: postedDate,
      description: "Advisory retainer — Q1 engagement",
      num: "CONS-REV-001",
      status: "posted",
      idempotencyKey: "la-demo:consulting:revenue:1",
      createdBy: "la-demo-clerk",
      approvedBy: "la-demo-controller",
      postedBy: "la-demo-controller",
      splits: [
        makeSplit(accounts["1010"]!, 4800000n, "Retainer deposit"),
        makeSplit(accounts["4010"]!, -4800000n, "Consulting revenue"),
      ],
    },
    { wormSchema: false },
  );
  await store.createTransactionInTransaction(
    tx,
    {
      id: "la-consulting-tx-revenue-2",
      companyId: profile.id,
      bookId: init.bookId,
      currencyId: common.commodityId,
      postDate: secondRevenueDate,
      description: "Advisory retainer — Q4 engagement",
      num: "CONS-REV-002",
      status: "posted",
      idempotencyKey: "la-demo:consulting:revenue:2",
      createdBy: "la-demo-clerk",
      approvedBy: "la-demo-controller",
      postedBy: "la-demo-controller",
      splits: [
        makeSplit(accounts["1010"]!, 2400000n, "Retainer deposit"),
        makeSplit(accounts["4010"]!, -2400000n, "Consulting revenue"),
      ],
    },
    { wormSchema: false },
  );
  await store.createTransactionInTransaction(
    tx,
    {
      id: "la-consulting-tx-expenses",
      companyId: profile.id,
      bookId: init.bookId,
      currencyId: common.commodityId,
      postDate: expenseDate,
      description: "Business expenses — software, travel, office",
      num: "CONS-EXP-001",
      status: "posted",
      idempotencyKey: "la-demo:consulting:expenses",
      createdBy: "la-demo-clerk",
      approvedBy: "la-demo-controller",
      postedBy: "la-demo-controller",
      splits: [
        makeSplit(accounts["5070"]!, 420000n, "Software subscriptions"),
        makeSplit(accounts["5090"]!, 380000n, "Client travel"),
        makeSplit(accounts["5060"]!, 400000n, "Office expense"),
        makeSplit(accounts["1010"]!, -1200000n, "Business checking"),
      ],
    },
    { wormSchema: false },
  );
  await store.createTransactionInTransaction(
    tx,
    {
      id: "la-consulting-tx-owner-draw",
      companyId: profile.id,
      bookId: init.bookId,
      currencyId: common.commodityId,
      postDate: drawDate,
      description: "Owner draw",
      num: "CONS-DRAW-001",
      status: "posted",
      idempotencyKey: "la-demo:consulting:owner-draw",
      createdBy: "la-demo-clerk",
      approvedBy: "la-demo-controller",
      postedBy: "la-demo-controller",
      splits: [
        makeSplit(accounts["3020"]!, 1800000n, "Owner draw"),
        makeSplit(accounts["1010"]!, -1800000n, "Business checking"),
      ],
    },
    { wormSchema: false },
  );

  const invoice1 = await sub.createInvoiceInTransaction(
    tx,
    store,
    {
      companyId: profile.id,
      bookId: init.bookId,
      docType: "invoice",
      number: "CONS-INV-2026-001",
      contactId: customerId,
      issueDate: clampDate(dateStr(2026, 11, 1), asOf),
      dueDate: clampDate(dateStr(2026, 12, 1), asOf),
      currencyId: common.commodityId,
      memo: "Quarterly advisory services",
      lines: [
        {
          description: "Advisory services — Q4",
          accountId: accounts["4010"]!,
          quantity: "1",
          unitPrice: "12500",
        },
      ],
      createdBy: "la-demo-clerk",
      idempotencyKey: "la-demo:consulting:invoice:1",
    },
    { wormSchema: false, now: common.now },
  );
  const invoice2 = await sub.createInvoiceInTransaction(
    tx,
    store,
    {
      companyId: profile.id,
      bookId: init.bookId,
      docType: "invoice",
      number: "CONS-INV-2026-002",
      contactId: customerId,
      issueDate: clampDate(dateStr(2026, 12, 5), asOf),
      dueDate: clampDate(dateStr(2027, 1, 4), asOf),
      currencyId: common.commodityId,
      memo: "Planning workshop",
      lines: [
        {
          description: "Workshop facilitation",
          accountId: accounts["4010"]!,
          quantity: "1",
          unitPrice: "8750",
        },
      ],
      createdBy: "la-demo-clerk",
      idempotencyKey: "la-demo:consulting:invoice:2",
    },
    { wormSchema: false, now: common.now },
  );
  return { invoiceIds: [invoice1.invoice.id, invoice2.invoice.id] };
}

async function seedMechanicalCompany(
  driver: StoreDriver,
  tx: StoreTransaction,
  common: SeedCommon,
  customers: readonly string[],
): Promise<{ readonly customerId: string }> {
  const { profile, init, store, accounts, asOf, toolkit } = common;
  const fixedNow = new Date(Date.UTC(2026, 11, 18, 12, 0, 0));
  const sequence = { value: 0 };
  const actorClerk = "la-demo-clerk";
  const actorApprover = "la-demo-controller";
  const payroll = new toolkit.PayrollStore({ driver, accountingStore: store });
  const inventory = new toolkit.InventoryStore({ driver, accountingStore: store });
  const projects = new toolkit.ProjectsStore({
    driver,
    accountingStore: store,
    subledgerPort: hostSubledgerPort,
    inventoryPort: inventory,
    companyModules: profile.enabledModules,
    inventoryEnabled: true,
    payrollEnabled: true,
  });
  const payrollConfig: PayrollConfig = {
    profile,
    init,
    store,
    payroll,
    accounts,
    maps: payrollMaps(profile, accounts),
    now: fixedNow,
    asOf,
    sequence,
    actorClerk,
    actorApprover,
  };
  const payrollResult = await seedPayrollExtrasForCompany(tx, payrollConfig, "mechanical");

  const warehouseCtxLoc = makeTransactionContext(tx, profile.id, init.bookId, actorClerk, fixedNow, sequence);
  const warehouse = await inventory.createLocation(warehouseCtxLoc, {
    id: "la-mechanical-invloc-wh",
    code: "WH",
    name: "Metairie Warehouse",
    locationType: "warehouse",
  });
  const truck1CtxLoc = makeTransactionContext(tx, profile.id, init.bookId, actorClerk, fixedNow, sequence);
  const truck1 = await inventory.createLocation(truck1CtxLoc, {
    id: "la-mechanical-invloc-trk1",
    code: "TRK101",
    name: "Service Truck 101",
    locationType: "truck",
  });
  const truck2CtxLoc = makeTransactionContext(tx, profile.id, init.bookId, actorClerk, fixedNow, sequence);
  const truck2 = await inventory.createLocation(truck2CtxLoc, {
    id: "la-mechanical-invloc-trk2",
    code: "TRK102",
    name: "Service Truck 102",
    locationType: "truck",
  });

  const chiller5Spec = {
    id: "la-mechanical-item-chiller-5t",
    sku: "GCM-CHILLER-5T",
    name: "5-Ton Commercial HVAC Chiller",
    cost: "4800",
    price: "7200",
  };
  const chiller3Spec = {
    id: "la-mechanical-item-chiller-3t",
    sku: "GCM-CHILLER-3T",
    name: "3-Ton Commercial HVAC Chiller",
    cost: "3200",
    price: "5200",
  };
  const filterSpec = {
    id: "la-mechanical-item-filter",
    sku: "GCM-FILTER-20",
    name: "Commercial Air Filter 20x25",
    cost: "45",
    price: "95",
  };
  const chiller5 = await inventory.createItem(
    makeTransactionContext(tx, profile.id, init.bookId, actorClerk, fixedNow, sequence),
    {
      id: chiller5Spec.id,
      sku: chiller5Spec.sku,
      name: chiller5Spec.name,
      itemType: "equipment",
      uom: "each",
      costingMethod: "specific_id",
      trackSerials: true,
      defaultCost: chiller5Spec.cost,
      unitPrice: chiller5Spec.price,
      reorderPoint: "1",
      reorderQty: "1",
      assetAccountId: accounts["1200"]!,
      cogsAccountId: accounts["5010"]!,
      revenueAccountId: accounts["4010"]!,
    },
  );
  const chiller3 = await inventory.createItem(
    makeTransactionContext(tx, profile.id, init.bookId, actorClerk, fixedNow, sequence),
    {
      id: chiller3Spec.id,
      sku: chiller3Spec.sku,
      name: chiller3Spec.name,
      itemType: "equipment",
      uom: "each",
      costingMethod: "specific_id",
      trackSerials: true,
      defaultCost: chiller3Spec.cost,
      unitPrice: chiller3Spec.price,
      reorderPoint: "1",
      reorderQty: "1",
      assetAccountId: accounts["1200"]!,
      cogsAccountId: accounts["5010"]!,
      revenueAccountId: accounts["4010"]!,
    },
  );
  const filters = await inventory.createItem(
    makeTransactionContext(tx, profile.id, init.bookId, actorClerk, fixedNow, sequence),
    {
      id: filterSpec.id,
      sku: filterSpec.sku,
      name: filterSpec.name,
      itemType: "part",
      uom: "each",
      costingMethod: "wac",
      trackSerials: false,
      defaultCost: filterSpec.cost,
      unitPrice: filterSpec.price,
      reorderPoint: "10",
      reorderQty: "25",
      assetAccountId: accounts["1200"]!,
      cogsAccountId: accounts["5010"]!,
      revenueAccountId: accounts["4010"]!,
    },
  );
  const receive5 = await inventory.receiveStock(
    makeTransactionContext(tx, profile.id, init.bookId, actorClerk, fixedNow, sequence),
    {
      itemId: chiller5.id,
      locationId: warehouse.id,
      movementDate: clampDate(dateStr(2026, 11, 5), asOf),
      quantity: "2",
      unitCost: chiller5Spec.cost,
      offsetAccountId: accounts["2110"]!,
      serialNumbers: ["GCM-5T-1001", "GCM-5T-1002"],
      memo: "Factory receipt — 5-ton chillers",
    },
  );
  const receive3 = await inventory.receiveStock(
    makeTransactionContext(tx, profile.id, init.bookId, actorClerk, fixedNow, sequence),
    {
      itemId: chiller3.id,
      locationId: warehouse.id,
      movementDate: clampDate(dateStr(2026, 11, 5), asOf),
      quantity: "2",
      unitCost: chiller3Spec.cost,
      offsetAccountId: accounts["2110"]!,
      serialNumbers: ["GCM-3T-2001", "GCM-3T-2002"],
      memo: "Factory receipt — 3-ton chillers",
    },
  );
  await inventory.receiveStock(
    makeTransactionContext(tx, profile.id, init.bookId, actorClerk, fixedNow, sequence),
    {
      itemId: filters.id,
      locationId: warehouse.id,
      movementDate: clampDate(dateStr(2026, 11, 4), asOf),
      quantity: "120",
      unitCost: filterSpec.cost,
      offsetAccountId: accounts["2110"]!,
      memo: "Filter opening stock",
    },
  );
  await inventory.transferStock(
    makeTransactionContext(tx, profile.id, init.bookId, actorClerk, fixedNow, sequence),
    {
      itemId: filters.id,
      fromLocationId: warehouse.id,
      toLocationId: truck1.id,
      movementDate: clampDate(dateStr(2026, 11, 8), asOf),
      quantity: "8",
      memo: "Truck 101 filter stock",
    },
  );
  await inventory.transferStock(
    makeTransactionContext(tx, profile.id, init.bookId, actorClerk, fixedNow, sequence),
    {
      itemId: chiller3.id,
      fromLocationId: warehouse.id,
      toLocationId: truck1.id,
      movementDate: clampDate(dateStr(2026, 11, 9), asOf),
      quantity: "1",
      serialId: receive3.serials[1]!.id,
      memo: "Assign 3-ton chiller to Truck 101",
    },
  );
  void truck2;

  const customerId = customers[0] ?? "";
  if (!customerId) throw new AccountingError("E_CLI_FAILED", "mechanical demo customer missing");
  const salesEmployee = payrollResult.employees[0]!;
  const serviceEmployee = payrollResult.employees[2]!;
  const proposalLinesBase = [
    {
      lineType: "service",
      description: "Preventive maintenance agreement",
      accountId: accounts["4020"]!,
      quantity: "12",
      unitPrice: "350",
      unitCost: "0",
      commissionable: true,
    },
  ];
  const proposal1 = await projects.createProposal(
    makeTransactionContext(tx, profile.id, init.bookId, actorClerk, fixedNow, sequence),
    {
      id: "la-mechanical-proposal-001",
      proposalNumber: "GCM-P-2026-001",
      customerId,
      title: "Annual Preventive Maintenance Agreement",
      salesEmployeeId: salesEmployee.id,
      equipmentCommBps: 400,
      serviceCommBps: 800,
      issueDate: clampDate(dateStr(2026, 10, 1), asOf),
      validUntil: clampDate(dateStr(2026, 10, 31), asOf),
      lines: proposalLinesBase,
      notes: "Draft maintenance agreement",
    },
  );
  const proposal2 = await projects.createProposal(
    makeTransactionContext(tx, profile.id, init.bookId, actorClerk, fixedNow, sequence),
    {
      id: "la-mechanical-proposal-002",
      proposalNumber: "GCM-P-2026-002",
      customerId,
      title: "Rooftop Unit Replacement Quote",
      salesEmployeeId: salesEmployee.id,
      issueDate: clampDate(dateStr(2026, 10, 15), asOf),
      validUntil: clampDate(dateStr(2026, 11, 15), asOf),
      lines: [
        {
          lineType: "equipment",
          description: "3-Ton commercial HVAC chiller",
          itemId: chiller3.id,
          locationId: warehouse.id,
          accountId: accounts["4010"]!,
          quantity: "1",
          unitPrice: chiller3Spec.price,
          unitCost: chiller3Spec.cost,
          commissionable: true,
        },
        {
          lineType: "service",
          description: "Rooftop installation labor",
          accountId: accounts["4020"]!,
          quantity: "1",
          unitPrice: "2600",
          unitCost: "900",
          commissionable: true,
        },
      ],
    },
  );
  await projects.sendProposal(
    makeTransactionContext(tx, profile.id, init.bookId, actorClerk, fixedNow, sequence),
    proposal2.id,
  );
  const proposal3 = await projects.createProposal(
    makeTransactionContext(tx, profile.id, init.bookId, actorClerk, fixedNow, sequence),
    {
      id: "la-mechanical-proposal-003",
      proposalNumber: "GCM-P-2026-003",
      customerId,
      title: "Lakeshore Chiller Retrofit",
      salesEmployeeId: salesEmployee.id,
      equipmentCommBps: 400,
      serviceCommBps: 800,
      issueDate: clampDate(dateStr(2026, 11, 1), asOf),
      validUntil: clampDate(dateStr(2026, 12, 1), asOf),
      lines: [
        {
          lineType: "equipment",
          description: "5-Ton commercial HVAC chiller — serial GCM-5T-1001",
          itemId: chiller5.id,
          locationId: warehouse.id,
          serialId: receive5.serials[0]!.id,
          accountId: accounts["4010"]!,
          quantity: "1",
          unitPrice: chiller5Spec.price,
          unitCost: chiller5Spec.cost,
          commissionable: true,
        },
        {
          lineType: "service",
          description: "Chiller installation and commissioning",
          accountId: accounts["4020"]!,
          quantity: "1",
          unitPrice: "2800",
          unitCost: "1000",
          commissionable: true,
        },
      ],
      notes: "Won project with reserved serialized chiller",
    },
  );
  await projects.sendProposal(
    makeTransactionContext(tx, profile.id, init.bookId, actorClerk, fixedNow, sequence),
    proposal3.id,
  );
  const won = await projects.winProposal(
    makeTransactionContext(tx, profile.id, init.bookId, actorApprover, fixedNow, sequence),
    proposal3.id,
    {
      jobCode: "GCM-JOB-2026-003",
      jobName: "Lakeshore Chiller Retrofit",
      reserveInventory: true,
      createJob: true,
    },
  );
  const jobId = String(won.job.id);
  const proposal4 = await projects.createProposal(
    makeTransactionContext(tx, profile.id, init.bookId, actorClerk, fixedNow, sequence),
    {
      id: "la-mechanical-proposal-004",
      proposalNumber: "GCM-P-2026-004",
      customerId: customers[1] ?? customerId,
      title: "Warehouse Ductwork Expansion",
      salesEmployeeId: salesEmployee.id,
      issueDate: clampDate(dateStr(2026, 9, 1), asOf),
      validUntil: clampDate(dateStr(2026, 9, 30), asOf),
      lines: [
        {
          lineType: "service",
          description: "Ductwork design and installation",
          accountId: accounts["4020"]!,
          quantity: "1",
          unitPrice: "18400",
          unitCost: "9000",
          commissionable: true,
        },
      ],
    },
  );
  await projects.sendProposal(
    makeTransactionContext(tx, profile.id, init.bookId, actorClerk, fixedNow, sequence),
    proposal4.id,
  );
  await projects.loseProposal(
    makeTransactionContext(tx, profile.id, init.bookId, actorApprover, fixedNow, sequence),
    proposal4.id,
  );
  void proposal1;

  // Active project with approved but unbilled T&E.
  await projects.createTimeEntry(
    makeTransactionContext(tx, profile.id, init.bookId, actorClerk, fixedNow, sequence),
    {
      id: "la-mechanical-time-001",
      jobId,
      employeeId: serviceEmployee.id,
      workDate: clampDate(dateStr(2026, 11, 18), asOf),
      hours: "8",
      costRate: "38",
      billRate: "145",
      billable: true,
      status: "approved",
      description: "Chiller removal and rigging",
    },
  );
  await projects.createTimeEntry(
    makeTransactionContext(tx, profile.id, init.bookId, actorClerk, fixedNow, sequence),
    {
      id: "la-mechanical-time-002",
      jobId,
      employeeId: payrollResult.employees[3]!.id,
      workDate: clampDate(dateStr(2026, 11, 19), asOf),
      hours: "6",
      costRate: "32",
      billRate: "135",
      billable: true,
      status: "approved",
      description: "Chiller piping and commissioning support",
    },
  );
  await projects.createExpense(
    makeTransactionContext(tx, profile.id, init.bookId, actorClerk, fixedNow, sequence),
    {
      id: "la-mechanical-expense-001",
      jobId,
      employeeId: serviceEmployee.id,
      expenseDate: clampDate(dateStr(2026, 11, 19), asOf),
      category: "material",
      cost: "620",
      markupBps: 1500,
      billable: true,
      reimbursable: true,
      status: "approved",
      description: "Chiller isolation valves and fittings",
    },
  );

  // Accrued and approved sales commissions.
  const commAccrued = await projects.createCommission(
    makeTransactionContext(tx, profile.id, init.bookId, actorClerk, fixedNow, sequence),
    {
      id: "la-mechanical-comm-accrued",
      employeeId: salesEmployee.id,
      proposalId: proposal3.id,
      jobId,
      commissionDate: clampDate(dateStr(2026, 11, 15), asOf),
      commissionType: "equipment",
      basisAmount: chiller5Spec.price,
      rateBps: 400,
      memo: "Accrued equipment commission — Lakeshore chiller",
    },
  );
  const commApproved = await projects.createCommission(
    makeTransactionContext(tx, profile.id, init.bookId, actorClerk, fixedNow, sequence),
    {
      id: "la-mechanical-comm-approved",
      employeeId: salesEmployee.id,
      proposalId: proposal3.id,
      jobId,
      commissionDate: clampDate(dateStr(2026, 11, 16), asOf),
      commissionType: "service",
      basisAmount: "2800",
      rateBps: 800,
      memo: "Approved service commission — installation",
    },
  );
  await projects.approveCommission(
    makeTransactionContext(tx, profile.id, init.bookId, actorApprover, fixedNow, sequence),
    commApproved.id,
  );
  void commAccrued;
  return { customerId };
}

async function createCompanyContacts(
  driver: StoreDriver,
  store: AccountingStore,
  profile: LaDemoProfile,
  bookId: string,
): Promise<{ readonly customers: readonly string[]; readonly vendors: readonly string[] }> {
  const scope = { companyId: profile.id, bookId };
  const customers: string[] = [];
  const vendors: string[] = [];
  const customerNames: Record<string, string[]> = {
    "example-la-consulting": ["Bayou Fabrication Partners LLC", "Magnolia Logistics Inc"],
    "example-la-mechanical": ["Lakeshore Hospitality Group LLC", "Riverview Cold Storage LLC"],
  };
  for (const [index, name] of (customerNames[profile.id] ?? []).entries()) {
    const created = await sub.createCustomer(driver, store, {
      id: `la-${profile.id.replace("example-la-", "")}-customer-${index + 1}`,
      ...scope,
      name,
      email: `billing${index + 1}${String.fromCharCode(64)}example.invalid`,
    });
    customers.push(created.id);
  }
  if (profile.id === "example-la-retail") {
    const vendor = await sub.createVendor(driver, store, {
      id: "la-retail-vendor-1",
      ...scope,
      name: "Gulf Coast Wholesale Supply",
      email: `ap${String.fromCharCode(64)}example.invalid`,
      is1099: true,
    });
    vendors.push(vendor.id);
  }
  return { customers, vendors };
}

async function seedCompany(
  driver: StoreDriver,
  store: AccountingStore,
  profile: LaDemoProfile,
  asOf: string,
  toolkit: OptionalToolkit,
): Promise<{ readonly deletedRowsForReset?: number }> {
  const init = await initCoreBook(driver, {
    companyId: profile.id,
    slug: profile.id,
    legalName: profile.legalName,
    bookName: profile.legalName,
    baseCurrency: "USD",
    isDemo: true,
    wormEnabled: false,
    wormMode: "outbox",
    modules: ["multi-company", "subledgers", "advanced-gl", "inventory", "payroll", "projects"],
  });
  const scope = { companyId: profile.id, bookId: init.bookId };
  await applyCoaTemplate(store, profile.coaTemplate, scope);
  const commodity = await store.getDefaultCommodity(profile.id);
  const accounts = await ensurePayrollAndInventoryAccounts(store, profile, scope, commodity.id);
  const contacts = await createCompanyContacts(driver, store, profile, init.bookId);
  const fixedNow = new Date(Date.UTC(2026, 11, 18, 12, 0, 0));
  const common: SeedCommon = {
    profile,
    init,
    store,
    accounts,
    commodityId: commodity.id,
    now: fixedNow,
    asOf,
    toolkit,
  };
  let invoiceIds: readonly string[] = [];
  await driver.withTransaction(async (tx) => {
    if (profile.id === "example-la-restaurant") {
      await seedRestaurantCompany(driver, tx, common);
    } else if (profile.id === "example-la-retail") {
      await seedRetailCompany(driver, tx, common, contacts);
    } else if (profile.id === "example-la-consulting") {
      const result = await seedConsultingCompany(driver, tx, common, contacts.customers[0]!);
      invoiceIds = result.invoiceIds;
    } else if (profile.id === "example-la-mechanical") {
      await seedMechanicalCompany(driver, tx, common, contacts.customers);
    } else {
      throw new AccountingError("E_CLI_ARGS", `unknown demo profile "${profile.id}"`);
    }
    if (await tableExists(tx as unknown as AnyRecord, "metadata_slots")) {
      await insertRowTx(tx, "metadata_slots", {
        id: `la-demo-meta-seed-${profile.id}`,
        company_id: profile.id,
        obj_type: "company",
        obj_id: profile.id,
        slot_key: "demo.la.seed",
        slot_type: "json",
        int_val: null,
        num_val: null,
        denom_val: null,
        string_val: null,
        json_val: JSON.stringify({
          version: LA_DEMO_SUITE_VERSION,
          asOf,
          profileId: profile.id,
          legalName: profile.legalName,
        }),
        guid_val: null,
      });
    }
    const timestamp = fixedNow.toISOString();
    await tx.execute(
      `UPDATE companies SET enabled_modules_json = ${ph(tx as unknown as AnyRecord, 1)}, is_demo = ${ph(tx as unknown as AnyRecord, 2)}, worm_enabled = ${ph(tx as unknown as AnyRecord, 3)}, worm_mode = ${ph(tx as unknown as AnyRecord, 4)}, updated_at = ${ph(tx as unknown as AnyRecord, 5)} WHERE id = ${ph(tx as unknown as AnyRecord, 6)}`,
      [
        modulesJson(profile),
        boolParam(tx as never, true),
        boolParam(tx as never, false),
        "outbox",
        timestamp,
        profile.id,
      ] as never[],
    );
  });
  if (profile.id === "example-la-consulting" && invoiceIds.length > 0) {
    await sub.approveInvoice(driver, store, {
      companyId: profile.id,
      bookId: init.bookId,
      id: invoiceIds[0]!,
      approvedBy: "la-demo-controller",
    });
    await sub.postInvoice(driver, store, {
      companyId: profile.id,
      bookId: init.bookId,
      id: invoiceIds[0]!,
      postedBy: "la-demo-controller",
      actorRoles: ["controller"],
    });
  }
  return {};
}

async function countRows(
  driver: StoreDriver,
  table: string,
  companyId: string,
  extraWhere = "",
  extraParams: readonly unknown[] = [],
): Promise<number> {
  if (!(await tableExists(driver as unknown as AnyRecord, table))) return 0;
  const params: unknown[] = [companyId, ...extraParams];
  const p = (index: number) => ph(driver as unknown as AnyRecord, index);
  const where = extraWhere ? ` AND ${extraWhere}` : "";
  const rows = await driver.query(
    `SELECT COUNT(*) AS n FROM "${table}" WHERE company_id = ${p(1)}${where}`,
    params as never[],
  );
  return Number(rows[0]?.n ?? 0);
}

async function buildCompanyStatus(
  driver: StoreDriver,
  profile: LaDemoProfile,
): Promise<LaDemoCompanyStatus> {
  const warnings: string[] = [];
  const rows = await driver.query(
    `SELECT id, legal_name, is_demo, enabled_modules_json FROM companies WHERE id = ${ph(driver as unknown as AnyRecord, 1)} LIMIT 1`,
    [profile.id],
  );
  const row = rows[0] as AnyRecord | undefined;
  let bookId: string | null = null;
  if (row && readBool(row.is_demo)) {
    const books = await driver.query(
      `SELECT id FROM books WHERE company_id = ${ph(driver as unknown as AnyRecord, 1)} ORDER BY created_at LIMIT 1`,
      [profile.id],
    );
    bookId = books[0]?.id ? String(books[0].id) : null;
  }
  let marker = false;
  if (row && readBool(row.is_demo) && (await tableExists(driver as unknown as AnyRecord, "metadata_slots"))) {
    const markerRows = await driver.query(
      `SELECT id FROM metadata_slots WHERE company_id = ${ph(driver as unknown as AnyRecord, 1)} AND obj_type = 'company' AND obj_id = ${ph(driver as unknown as AnyRecord, 2)} AND slot_key = 'demo.la.seed' LIMIT 1`,
      [profile.id, profile.id],
    );
    marker = Boolean(markerRows[0]);
  }
  const isDemo = row ? readBool(row.is_demo) : false;
  const exists = Boolean(row);
  const conflict = exists && !isDemo;
  if (conflict) warnings.push(`reserved company "${profile.id}" exists without is_demo=true; refusing to modify it`);
  else if (!exists) warnings.push("demo company is not installed");
  else if (!marker) warnings.push("demo company is present but not seeded by the Louisiana demo suite");
  const enabledModules = parseModulesJson(row?.enabled_modules_json, profile.enabledModules);
  const payrollEmployeeCount = exists && isDemo ? await countRows(driver, "payroll_employees", profile.id) : 0;
  const payrollLocationCount = exists && isDemo ? await countRows(driver, "payroll_locations", profile.id) : 0;
  const inventoryLocationCount = exists && isDemo ? await countRows(driver, "inventory_locations", profile.id) : 0;
  const inventoryItemCount = exists && isDemo ? await countRows(driver, "inventory_items", profile.id) : 0;
  const proposalCount = exists && isDemo ? await countRows(driver, "project_proposals", profile.id) : 0;
  const commissionCount = exists && isDemo ? await countRows(driver, "sales_commissions", profile.id) : 0;
  const runCount = exists && isDemo ? await countRows(driver, "payroll_runs", profile.id) : 0;
  const postedRunCount = exists && isDemo
    ? await countRows(driver, "payroll_runs", profile.id, "accounting_status = 'posted'")
    : 0;
  const draftRunCount = exists && isDemo
    ? await countRows(driver, "payroll_runs", profile.id, "accounting_status = 'draft'")
    : 0;
  const invoiceCount = exists && isDemo ? await countRows(driver, "invoices", profile.id) : 0;
  return {
    id: profile.id,
    companyId: profile.id,
    legalName: row?.legal_name ? String(row.legal_name) : profile.legalName,
    bookId,
    exists,
    isDemo,
    seeded: Boolean(marker) && !conflict,
    companyStatus: conflict ? "conflict" : !exists ? "absent" : marker ? "demo" : "unseeded",
    enabledModulesJson: modulesJsonString(row?.enabled_modules_json),
    enabledModules,
    headcount: payrollEmployeeCount,
    payrollEmployeeCount,
    payrollLocationCount,
    inventoryLocationCount,
    inventoryItemCount,
    proposalCount,
    commissionCount,
    runCount,
    postedRunCount,
    draftRunCount,
    invoiceCount,
    warnings,
  };
}

export async function laDemoSuiteStatus(driver: StoreDriver): Promise<LaDemoSuiteStatus> {
  if (!(await tableExists(driver as unknown as AnyRecord, "companies"))) {
    const profiles = LA_DEMO_PROFILES.map((profile) => ({
      id: profile.id,
      companyId: profile.id,
      legalName: profile.legalName,
      bookId: null,
      exists: false,
      isDemo: false,
      seeded: false,
      companyStatus: "absent" as const,
      enabledModulesJson: null,
      enabledModules: profile.enabledModules,
      headcount: 0,
      payrollEmployeeCount: 0,
      payrollLocationCount: 0,
      inventoryLocationCount: 0,
      inventoryItemCount: 0,
      proposalCount: 0,
      commissionCount: 0,
      runCount: 0,
      postedRunCount: 0,
      draftRunCount: 0,
      invoiceCount: 0,
      warnings: ["demo company is not installed"],
    }));
    return {
      enterpriseDemo: true,
      suiteVersion: LA_DEMO_SUITE_VERSION,
      reservedIds: LA_DEMO_RESERVED_IDS,
      profiles,
      companies: profiles,
      exists: false,
      isDemo: false,
      seeded: false,
      companyStatus: "absent",
      legalName: "Louisiana Demo Suite",
      clerkEmail: await authIsActive(driver) ? LA_DEMO_PAYROLL_CLERK_EMAIL : null,
      credentialPresent: false,
      warnings: ["demo suite is not installed"],
    };
  }
  const profiles: LaDemoCompanyStatus[] = [];
  for (const profile of LA_DEMO_PROFILES) profiles.push(await buildCompanyStatus(driver, profile));
  const allExist = profiles.every((entry) => entry.exists);
  const allDemo = profiles.every((entry) => entry.exists && entry.isDemo);
  const allSeeded = profiles.every((entry) => entry.seeded);
  const anyConflict = profiles.some((entry) => entry.companyStatus === "conflict")
    || Boolean(
      (await tableExists(driver as unknown as AnyRecord, "companies"))
      && (await driver.query(
        `SELECT id FROM companies WHERE id = ${ph(driver as unknown as AnyRecord, 1)} AND is_demo = ${ph(driver as unknown as AnyRecord, 2)} LIMIT 1`,
        [LEGACY_DEMO_COMPANY_ID, boolParam(driver, false)],
      ))[0],
    );
  const warnings = profiles.flatMap((entry) => entry.warnings.map((warning) => `${entry.id}: ${warning}`));
  let credentialPresent = false;
  let clerkEmail: string | null = null;
  if (await authIsActive(driver)) {
    clerkEmail = LA_DEMO_PAYROLL_CLERK_EMAIL;
    const userRows = await driver.query(
      `SELECT id FROM users WHERE email = ${ph(driver as unknown as AnyRecord, 1)} LIMIT 1`,
      [LA_DEMO_PAYROLL_CLERK_EMAIL],
    );
    credentialPresent = Boolean(userRows[0]);
  }
  return {
    enterpriseDemo: true,
    suiteVersion: LA_DEMO_SUITE_VERSION,
    reservedIds: LA_DEMO_RESERVED_IDS,
    profiles,
    companies: profiles,
    exists: allExist,
    isDemo: allExist && allDemo,
    seeded: allSeeded,
    companyStatus: anyConflict ? "conflict" : allSeeded ? "demo" : profiles.some((entry) => entry.exists) ? "unseeded" : "absent",
    legalName: "Louisiana Demo Suite",
    clerkEmail,
    credentialPresent,
    warnings,
  };
}

export async function statusLaDemoSuite(driver: StoreDriver): Promise<LaDemoSuiteStatus> {
  return laDemoSuiteStatus(driver);
}

export async function demoLaSuiteStatus(driver: StoreDriver): Promise<LaDemoSuiteStatus> {
  return laDemoSuiteStatus(driver);
}

function emptyStatus(): LaDemoSuiteStatus {
  return {
    enterpriseDemo: true,
    suiteVersion: LA_DEMO_SUITE_VERSION,
    reservedIds: LA_DEMO_RESERVED_IDS,
    profiles: [],
    companies: [],
    exists: false,
    isDemo: false,
    seeded: false,
    companyStatus: "absent",
    legalName: "Louisiana Demo Suite",
    clerkEmail: null,
    credentialPresent: false,
    warnings: ["demo suite is not installed"],
  };
}

async function cleanupAllDemoCompanies(driver: StoreDriver): Promise<{
  deletedRows: number;
  removedCompanyIds: string[];
  skippedProductionIds: string[];
}> {
  let deletedRows = 0;
  const removedCompanyIds: string[] = [];
  const skippedProductionIds: string[] = [];
  for (const id of [...LA_DEMO_COMPANY_IDS]) {
    if (!(await tableExists(driver as unknown as AnyRecord, "companies"))) break;
    const rows = await driver.query(
      `SELECT id, is_demo FROM companies WHERE id = ${ph(driver as unknown as AnyRecord, 1)} LIMIT 1`,
      [id],
    );
    if (!rows[0]) continue;
    if (!readBool(rows[0].is_demo)) {
      skippedProductionIds.push(id);
      continue;
    }
    const result = await cleanupCompanyRows(driver, id, { allowProduction: false });
    deletedRows += result.deletedRows;
    removedCompanyIds.push(id);
  }
  // Legacy example-company is removed only when explicitly marked is_demo=1.
  if (await tableExists(driver as unknown as AnyRecord, "companies")) {
    const legacy = await driver.query(
      `SELECT id, is_demo FROM companies WHERE id = ${ph(driver as unknown as AnyRecord, 1)} LIMIT 1`,
      [LEGACY_DEMO_COMPANY_ID],
    );
    if (legacy[0]) {
      if (readBool(legacy[0].is_demo)) {
        const result = await cleanupCompanyRows(driver, LEGACY_DEMO_COMPANY_ID, { allowProduction: false });
        deletedRows += result.deletedRows;
        removedCompanyIds.push(LEGACY_DEMO_COMPANY_ID);
      } else {
        skippedProductionIds.push(LEGACY_DEMO_COMPANY_ID);
      }
    }
  }
  return { deletedRows, removedCompanyIds, skippedProductionIds };
}

export async function createLaDemoSuite(
  driver: StoreDriver,
  store?: AccountingStore,
  options: LaDemoSuiteOptions = {},
): Promise<LaDemoSuiteCreateResult> {
  return withSuiteMutex(driver, async () => {
    await assertSuiteAuthorization(driver, options);
    const asOf = asIsoDate(options.asOf);
    await prepareSuiteSchema(driver);
    await assertNoReservedCollision(driver);
    const accountingStore = store ?? createAccountingStore(driver);
    const toolkit = await loadOptionalToolkit();
    const existingStatus = await laDemoSuiteStatus(driver);
    if (
      existingStatus.profiles.length === LA_DEMO_PROFILES.length &&
      existingStatus.profiles.every((entry) => entry.exists && entry.isDemo && entry.seeded)
    ) {
      const zeroTimings: LaDemoSuiteTimings = {
        engine: driver.engineName,
        totalMs: 0,
        seedMs: 0,
        budgetMs: 5000,
        withinBudget: true,
        perCompany: Object.fromEntries(LA_DEMO_COMPANY_IDS.map((id) => [id, 0])),
      };
      return {
        created: false,
        existing: true,
        seeded: true,
        status: existingStatus,
        companies: existingStatus.profiles,
        timings: zeroTimings,
        clerk: null,
        demoCredentials: null,
        clerkEmail: existingStatus.clerkEmail,
        password: null,
      };
    }
    // Interrupted/partial demo state: clean only rows belonging to reserved
    // demo profiles that are marked is_demo=true, then reseed cleanly.
    for (const profile of LA_DEMO_PROFILES) {
      if (!(await tableExists(driver as unknown as AnyRecord, "companies"))) break;
      const rows = await driver.query(
        `SELECT id, is_demo FROM companies WHERE id = ${ph(driver as unknown as AnyRecord, 1)} LIMIT 1`,
        [profile.id],
      );
      if (rows[0]) {
        if (!readBool(rows[0].is_demo)) {
          throw new AccountingError(
            "E_CONFLICT",
            `reserved demo company "${profile.id}" exists with is_demo=false; refusing to overwrite`,
          );
        }
        await cleanupCompanyRows(driver, profile.id, { allowProduction: false });
      }
    }
    await pruneDemoClerk(driver);
    const perCompany: Record<string, number> = {};
    const started = performance.now();
    const createdIds: string[] = [];
    let clerk: LaDemoCredential | null = null;
    try {
      for (const profile of LA_DEMO_PROFILES) {
        const profileStart = performance.now();
        await seedCompany(driver, accountingStore, profile, asOf, toolkit);
        perCompany[profile.id] = Math.round((performance.now() - profileStart) * 1000) / 1000;
        createdIds.push(profile.id);
      }
      const password = generateDemoPassword();
      clerk = await createDemoClerk(driver, password);
    } catch (error) {
      try {
        for (const id of createdIds) {
          await cleanupCompanyRows(driver, id, { allowProduction: true });
        }
        await pruneDemoClerk(driver);
      } catch {
        // Preserve the original seed failure.
      }
      throw error;
    }
    const totalMs = Math.round((performance.now() - started) * 1000) / 1000;
    const timings: LaDemoSuiteTimings = {
      engine: driver.engineName,
      totalMs,
      seedMs: totalMs,
      budgetMs: 5000,
      withinBudget: totalMs < 5000,
      perCompany,
    };
    const status = await laDemoSuiteStatus(driver);
    return {
      created: true,
      existing: false,
      seeded: status.seeded,
      status,
      companies: status.profiles,
      timings,
      clerk,
      demoCredentials: clerk ? { email: clerk.email, password: clerk.password } : null,
      clerkEmail: clerk?.email ?? status.clerkEmail,
      password: clerk?.password ?? null,
    };
  });
}

export async function resetLaDemoSuite(
  driver: StoreDriver,
  store?: AccountingStore,
  options: LaDemoSuiteOptions = {},
): Promise<LaDemoSuiteCreateResult> {
  if (options.confirm !== true) {
    throw new AccountingError("E_CLI_ARGS", "demo suite reset requires explicit confirmation (confirm:true)");
  }
  return withSuiteMutex(driver, async () => {
    await assertSuiteAuthorization(driver, options);
    await prepareSuiteSchema(driver);
    await assertNoReservedCollision(driver);
    const status = await laDemoSuiteStatus(driver);
    if (!status.profiles.some((entry) => entry.exists && entry.isDemo)) {
      throw new AccountingError("E_CLI_ARGS", "demo suite is not installed; run demo create first");
    }
    await cleanupAllDemoCompanies(driver);
    await pruneDemoClerk(driver);
    const accountingStore = store ?? createAccountingStore(driver);
    const toolkit = await loadOptionalToolkit();
    const asOf = asIsoDate(options.asOf);
    const perCompany: Record<string, number> = {};
    const started = performance.now();
    const createdIds: string[] = [];
    let clerk: LaDemoCredential | null = null;
    try {
      for (const profile of LA_DEMO_PROFILES) {
        const profileStart = performance.now();
        await seedCompany(driver, accountingStore, profile, asOf, toolkit);
        perCompany[profile.id] = Math.round((performance.now() - profileStart) * 1000) / 1000;
        createdIds.push(profile.id);
      }
      const password = generateDemoPassword();
      clerk = await createDemoClerk(driver, password);
    } catch (error) {
      try {
        for (const id of createdIds) {
          await cleanupCompanyRows(driver, id, { allowProduction: true });
        }
        await pruneDemoClerk(driver);
      } catch {
        // Preserve the original reset failure.
      }
      throw error;
    }
    const totalMs = Math.round((performance.now() - started) * 1000) / 1000;
    const timings: LaDemoSuiteTimings = {
      engine: driver.engineName,
      totalMs,
      seedMs: totalMs,
      budgetMs: 5000,
      withinBudget: totalMs < 5000,
      perCompany,
    };
    const nextStatus = await laDemoSuiteStatus(driver);
    return {
      created: true,
      existing: false,
      seeded: nextStatus.seeded,
      status: nextStatus,
      companies: nextStatus.profiles,
      timings,
      clerk,
      demoCredentials: clerk ? { email: clerk.email, password: clerk.password } : null,
      clerkEmail: clerk?.email ?? nextStatus.clerkEmail,
      password: clerk?.password ?? null,
    };
  });
}

export async function removeLaDemoSuite(
  driver: StoreDriver,
  _store?: AccountingStore,
  options: LaDemoSuiteOptions = {},
): Promise<LaDemoSuiteRemoveResult> {
  if (options.confirm !== true) {
    throw new AccountingError("E_CLI_ARGS", "demo suite remove requires explicit confirmation (confirm:true)");
  }
  return withSuiteMutex(driver, async () => {
    await assertSuiteAuthorization(driver, options);
    const result = await cleanupAllDemoCompanies(driver);
    const deletedUsers = await pruneDemoClerk(driver);
    const status = await laDemoSuiteStatus(driver);
    return {
      removed: result.removedCompanyIds.length > 0 || deletedUsers > 0,
      removedCompanyIds: result.removedCompanyIds,
      skippedProductionIds: result.skippedProductionIds,
      deletedRows: result.deletedRows,
      deletedUsers,
      status,
    };
  });
}

export const createLaDemoSuiteUnlocked = createLaDemoSuite;
export const resetLaDemoSuiteUnlocked = resetLaDemoSuite;
export const removeLaDemoSuiteUnlocked = removeLaDemoSuite;
export const getLaDemoSuiteStatus = laDemoSuiteStatus;
export const demoStatus = laDemoSuiteStatus;
