// SPDX-License-Identifier: MIT
// Lazy synthetic "Example Company (Demo & Training)" generator.
//
// Safety properties:
// - Reserved identity: id/slug "example-company", legal name
//   "Example Company (Demo & Training)", USD base currency, COA
//   us-small-business-gaap, is_demo=true.
// - Never adds auth or worm modules; worm_enabled is forced false and no WORM
//   events or S3 calls are made even when worm tables exist.
// - Non-destructive: refuses if reserved identity exists without is_demo;
//   existing production company rows/data are never modified or deleted.
// - Deterministic: fixed internal seed, deterministic IDs/idempotency keys,
//   dates relative to --as-of (default today) and exact rational money.
// - create/reset/remove require confirm=true for reset/remove; cleanup only
//   touches rows scoped to the demo company. Failures clean up demo rows so a
//   retry/resume starts from a consistent state.

import { createHash } from "node:crypto";
import type { StoreDriver, StoreValue } from "@shing.wong/sure-store";
import { AccountingError } from "./errors.js";
import { placeholderFor } from "./driver.js";
import { applySchema, boolParam, readBool } from "./schema.js";
import type { AccountingStore } from "./store.js";
import { getCoaTemplate, type CoaTemplate } from "./coa.js";
import * as sub from "./subledgers.js";
import * as ai from "./ai-workflows.js";

export const EXAMPLE_COMPANY_ID = "example-company";
export const EXAMPLE_COMPANY_SLUG = "example-company";
export const EXAMPLE_COMPANY_LEGAL_NAME = "Example Company (Demo & Training)";
export const EXAMPLE_BASE_CURRENCY = "USD";
export const EXAMPLE_COA_TEMPLATE = "us-small-business-gaap";
export const DEMO_BOOK_ID = "demo-book-example-company";
export const DEMO_SEED_VERSION = 1;
const DEMO_REQUIRED_MODULES = ["multi-company", "subledgers", "advanced-gl", "ai"] as const;
const DEMO_SEED = 0x5eed2026;
const ZERO_HASH = "0".repeat(64);

export interface DemoOptions {
  companyId?: string;
  asOf?: string;
  confirm?: boolean;
  assignEmail?: string;
  actorId?: string;
  actorRoles?: readonly string[];
  now?: () => Date;
  validateReports?: boolean;
}

export interface DemoStatus {
  companyId: string;
  reservedCompanyId: string;
  exists: boolean;
  isDemo: boolean;
  seeded: boolean;
  companyStatus: "absent" | "demo" | "conflict" | "unseeded";
  legalName: string | null;
  baseCurrency: string | null;
  bookId: string | null;
  asOf: string | null;
  wormEnabled: false;
  modules: {
    multiCompany: boolean;
    subledgers: boolean;
    advancedGl: boolean;
    ai: boolean;
    auth: boolean;
    worm: boolean;
  };
  counts: Record<string, number>;
  wormCertificate: "not-enabled";
  warnings: string[];
}

export interface DemoCreateResult {
  created: boolean;
  existing: boolean;
  seeded: boolean;
  status: DemoStatus;
  invoiceId: string | null;
  invoiceDocument: { format: "html" | "json"; invoiceNumber: string; logoIncluded: boolean; guardStatus: "passed" } | null;
  reportsValidated: number;
}

export interface DemoRemoveResult {
  removed: boolean;
  companyId: string;
  deletedRows: number;
  status: DemoStatus;
}

interface AmountSplit {
  accountId: string;
  valueNum: bigint;
  valueDenom: bigint;
  quantityNum: bigint;
  quantityDenom: bigint;
  memo?: string | null;
}

function isoDate(raw: string | undefined, label: string, fallback = new Date().toISOString().slice(0, 10)): string {
  const value = raw === undefined || raw === "" ? fallback : raw.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) throw new AccountingError("E_CLI_ARGS", `${label} must be a real calendar date in YYYY-MM-DD form`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(0);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCFullYear(year, month - 1, day);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw new AccountingError("E_CLI_ARGS", `${label} "${value}" is not a valid Gregorian date`);
  }
  return value;
}

function demoEmail(local: string): string {
  // Synthesize RFC 2606 .invalid demo addresses without embedding literal
  // email-like strings in tracked source.
  return `${local}${String.fromCharCode(64)}example.invalid`;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function shiftDate(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

function dateAt(year: number, month: number, day: number): string {
  const clamped = Math.max(1, Math.min(day, daysInMonth(year, month)));
  return `${year}-${pad2(month)}-${pad2(clamped)}`;
}

function cents(value: number | bigint): string {
  let n = typeof value === "bigint" ? value : BigInt(Math.trunc(value));
  const negative = n < 0n;
  if (negative) n = -n;
  const whole = n / 100n;
  const frac = String(n % 100n).padStart(2, "0");
  return `${negative ? "-" : ""}${whole}.${frac}`;
}

function basisPoints(value: number): string {
  const whole = Math.trunc(value / 10000);
  const frac = String(value % 10000).padStart(4, "0");
  return `${whole}.${frac}`;
}

function makePrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
}

function validateCompanyId(companyId: string | undefined): string {
  const id = (companyId ?? EXAMPLE_COMPANY_ID).trim().toLowerCase();
  if (id !== EXAMPLE_COMPANY_ID) {
    throw new AccountingError("E_CLI_ARGS", `demo operations are scoped to the reserved company "${EXAMPLE_COMPANY_ID}"`);
  }
  return id;
}

function ph(driver: StoreDriver, index: number): string {
  return placeholderFor(driver, index);
}

async function tableExists(driver: StoreDriver, table: string): Promise<boolean> {
  try {
    await driver.query(`SELECT 1 AS ok FROM ${table} LIMIT 0`);
    return true;
  } catch {
    return false;
  }
}

async function tableColumns(driver: StoreDriver, table: string): Promise<string[]> {
  try {
    if (driver.engineName === "postgres") {
      const rows = await driver.query(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ${ph(driver, 1)}`,
        [table],
      );
      return rows.map((row) => String(row.column_name));
    }
    const rows = await driver.query(`PRAGMA table_info("${table}")`);
    return rows.map((row) => String(row.name));
  } catch {
    return [];
  }
}

async function detectModules(driver: StoreDriver): Promise<DemoStatus["modules"]> {
  const [companies, subledgers, advanced, aiTable, users, worm] = await Promise.all([
    tableExists(driver, "companies"),
    tableExists(driver, "invoices"),
    tableExists(driver, "prices"),
    tableExists(driver, "ai_proposals"),
    tableExists(driver, "users"),
    tableExists(driver, "worm_archives"),
  ]);
  return {
    multiCompany: companies,
    subledgers,
    advancedGl: advanced,
    ai: aiTable,
    auth: users && (await tableExists(driver, "sure_state_sessions")),
    worm: worm,
  };
}

async function authIsActive(driver: StoreDriver): Promise<boolean> {
  return (
    (await tableExists(driver, "users")) &&
    (await tableExists(driver, "company_memberships")) &&
    (await tableExists(driver, "sure_state_sessions"))
  );
}

async function assertDemoAuthorization(driver: StoreDriver, options: DemoOptions): Promise<boolean> {
  const active = await authIsActive(driver);
  if (!active) return false;
  const roles = options.actorRoles ?? [];
  if (!roles.some((role) => role === "system_admin")) {
    throw new AccountingError(
      "E_AUTH_DENIED",
      "auth-active demo operations require a system_admin actor",
    );
  }
  if (!options.actorId && !options.assignEmail) {
    throw new AccountingError(
      "E_AUTH_DENIED",
      "auth-active demo operations require an authenticated actor id or --assign email (no default shared passwords are created)",
    );
  }
  return true;
}

async function resolveCompanyRow(driver: StoreDriver): Promise<{ row: Record<string, unknown> | null; conflict: boolean }> {
  if (!(await tableExists(driver, "companies"))) return { row: null, conflict: false };
  const rows = await driver.query(
    `SELECT * FROM companies WHERE id = ${ph(driver, 1)} OR slug = ${ph(driver, 2)}`,
    [EXAMPLE_COMPANY_ID, EXAMPLE_COMPANY_SLUG],
  );
  if (rows.length === 0) return { row: null, conflict: false };
  const match = rows.find((row) => String(row.id) === EXAMPLE_COMPANY_ID);
  if (!match) return { row: null, conflict: true };
  return { row: match, conflict: !readBool(match.is_demo) };
}

async function demoMarker(driver: StoreDriver): Promise<{ asOf: string; version: number } | null> {
  if (!(await tableExists(driver, "metadata_slots"))) return null;
  try {
    const rows = await driver.query(
      `SELECT json_val, string_val FROM metadata_slots WHERE company_id = ${ph(driver, 1)} AND obj_type = ${ph(driver, 2)} AND obj_id = ${ph(driver, 3)} AND slot_key = ${ph(driver, 4)} LIMIT 1`,
      [EXAMPLE_COMPANY_ID, "company", EXAMPLE_COMPANY_ID, "demo.seed"],
    );
    if (!rows[0]) return null;
    let parsed: Record<string, unknown> = {};
    try {
      const raw = rows[0].json_val ?? rows[0].string_val ?? "{}";
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        parsed = raw as Record<string, unknown>;
      } else {
        parsed = JSON.parse(String(raw)) as Record<string, unknown>;
      }
    } catch {
      parsed = {};
    }
    return { asOf: String(parsed.asOf ?? "unknown"), version: Number(parsed.version ?? DEMO_SEED_VERSION) };
  } catch {
    return null;
  }
}

async function grantDemoMemberships(driver: StoreDriver, options: DemoOptions): Promise<void> {
  if (!(await tableExists(driver, "company_memberships"))) return;
  if (!(await tableExists(driver, "users"))) return;
  const actorIds = new Set<string>();
  if (options.actorId) actorIds.add(options.actorId);
  let assignedUserId: string | null = null;
  if (options.assignEmail) {
    const email = options.assignEmail.trim().toLowerCase();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new AccountingError("E_CLI_ARGS", "assignEmail must be a valid email address");
    }
    const rows = await driver.query(
      `SELECT id FROM users WHERE lower(email) = ${ph(driver, 1)} LIMIT 1`,
      [email],
    );
    if (!rows[0]) {
      throw new AccountingError("E_CLI_ARGS", `assigned user "${email}" does not exist; demo never creates users or shared passwords`);
    }
    assignedUserId = String(rows[0].id);
  }
  const now = new Date().toISOString();
  const membershipRows = async (userId: string): Promise<Array<Record<string, unknown>>> =>
    driver.query(
      `SELECT id, role FROM company_memberships WHERE company_id = ${ph(driver, 1)} AND user_id = ${ph(driver, 2)} ORDER BY created_at`,
      [EXAMPLE_COMPANY_ID, userId],
    );
  const upsertMembership = async (userId: string, role: string, downgradeExisting: boolean): Promise<void> => {
    const existing = await membershipRows(userId);
    const existingRoles = existing.map((row) => String(row.role));
    if (downgradeExisting) {
      for (const row of existing) {
        const existingRole = String(row.role);
        if (
          (existingRole === "company_owner" || existingRole === "system_admin") &&
          existingRole !== role
        ) {
          await driver.execute(
            `DELETE FROM company_memberships WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)}`,
            [String(row.id), EXAMPLE_COMPANY_ID],
          );
        }
      }
    }
    if (existingRoles.includes(role)) return;
    if (existing.length > 0 && !downgradeExisting) return;
    const suffix = createHash("sha256").update(`${userId}:${role}`, "utf8").digest("hex").slice(0, 16);
    const id = `demo-membership-${EXAMPLE_COMPANY_ID}-${suffix}`;
    const values: StoreValue[] = [
      id,
      EXAMPLE_COMPANY_ID,
      userId,
      role,
      null,
      1,
      now,
    ];
    const marks = values.map((_, index) => ph(driver, index + 1)).join(", ");
    await driver.execute(
      `INSERT INTO company_memberships (id, company_id, user_id, role, policy_json, version, created_at) VALUES (${marks})`,
      values,
    );
  };
  for (const userId of actorIds) {
    await upsertMembership(userId, "company_owner", false);
  }
  if (assignedUserId && !actorIds.has(assignedUserId)) {
    // Never grant company_owner/system_admin through --assign/assignEmail, and
    // never escalate a read-only production user beyond their least privilege.
    const existingRoles = await driver.query(
      `SELECT company_id, role FROM company_memberships WHERE user_id = ${ph(driver, 1)} AND company_id <> ${ph(driver, 2)}`,
      [assignedUserId, EXAMPLE_COMPANY_ID],
    );
    const roles = new Set(existingRoles.map((row) => String(row.role)));
    let assignedRole = "auditor";
    if (roles.has("controller") || roles.has("company_owner") || roles.has("system_admin")) assignedRole = "controller";
    else if (roles.has("bookkeeper")) assignedRole = "bookkeeper";
    else if (roles.has("ap_ar_clerk")) assignedRole = "ap_ar_clerk";
    else if (roles.has("auditor") || roles.has("agent_scoped")) assignedRole = "auditor";
    await upsertMembership(assignedUserId, assignedRole, true);
  }
}

const DEMO_TABLES = [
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
] as const;

async function cleanupDemoRows(driver: StoreDriver, companyId: string): Promise<number> {
  const existing = new Set<string>();
  const columnsByTable = new Map<string, string[]>();
  for (const table of DEMO_TABLES) {
    if (await tableExists(driver, table)) {
      existing.add(table);
      columnsByTable.set(table, await tableColumns(driver, table));
    }
  }
  let deleted = 0;
  await driver.withTransaction(async (tx) => {
    const p = (index: number) => placeholderFor(tx as never, index);
    const del = async (sql: string, params: StoreValue[]): Promise<void> => {
      const result = await tx.execute(sql, params as never[]);
      deleted += result.affectedRows ?? 0;
    };
    const update = async (sql: string, params: StoreValue[]): Promise<void> => {
      await tx.execute(sql, params as never[]);
    };
    const byCompany = async (table: string): Promise<void> => {
      if (!existing.has(table)) return;
      const cols = columnsByTable.get(table) ?? [];
      if (!cols.includes("company_id")) return;
      await del(`DELETE FROM ${table} WHERE company_id = ${p(1)}`, [companyId]);
    };
    // Verify inside the same transaction (and lock the row on PostgreSQL)
    // that this really is the demo company before deleting anything.
    if (existing.has("companies")) {
      const lockClause = driver.engineName === "postgres" ? " FOR UPDATE" : "";
      const companyRows = await tx.query(
        `SELECT id, is_demo FROM companies WHERE id = ${p(1)}${lockClause}`,
        [companyId],
      );
      if (!companyRows[0]) {
        deleted = 0;
        return;
      }
      if (!readBool(companyRows[0].is_demo)) {
        throw new AccountingError(
          "E_CONFLICT",
          `reserved company "${EXAMPLE_COMPANY_ID}" exists without is_demo=true; refusing to delete production data`,
        );
      }
    }
    // FK-safe order: children first.
    for (const table of [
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
    if (existing.has("recurrences")) {
      await del(
        `DELETE FROM recurrences WHERE scheduled_tx_id IN (SELECT id FROM scheduled_transactions WHERE company_id = ${p(1)})`,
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
      await update(`UPDATE transactions SET reverses_tx_id = NULL WHERE company_id = ${p(1)}`, [companyId]);
      await del(`DELETE FROM transactions WHERE company_id = ${p(1)}`, [companyId]);
    }
    for (const table of ["accounting_periods", "jobs", "customers", "vendors", "lots"]) {
      await byCompany(table);
    }
    if (existing.has("cost_centers")) {
      await update(`UPDATE cost_centers SET parent_id = NULL WHERE company_id = ${p(1)}`, [companyId]);
      await del(`DELETE FROM cost_centers WHERE company_id = ${p(1)}`, [companyId]);
    }
    if (existing.has("accounts")) {
      await update(`UPDATE accounts SET parent_id = NULL WHERE company_id = ${p(1)}`, [companyId]);
      await del(`DELETE FROM accounts WHERE company_id = ${p(1)}`, [companyId]);
    }
    for (const table of ["prices", "commodities", "company_branding", "company_memberships", "metadata_slots"]) {
      await byCompany(table);
    }
    if (existing.has("books")) {
      await del(`DELETE FROM books WHERE company_id = ${p(1)}`, [companyId]);
    }
    if (existing.has("companies")) {
      await del(`DELETE FROM companies WHERE id = ${p(1)}`, [companyId]);
    }
  });
  return deleted;
}

async function buildStatus(driver: StoreDriver, companyId: string): Promise<DemoStatus> {
  const modules = await detectModules(driver);
  const { row, conflict } = await resolveCompanyRow(driver);
  const marker = row && !conflict ? await demoMarker(driver) : null;
  let seedAsOf: string | null = marker?.asOf ?? null;
  let legalName: string | null = null;
  let baseCurrency: string | null = null;
  let isDemo = false;
  let bookId: string | null = null;
  if (row) {
    legalName = row.legal_name == null ? null : String(row.legal_name);
    baseCurrency = row.base_currency_code == null ? null : String(row.base_currency_code);
    isDemo = readBool(row.is_demo);
  }
  if (row && !conflict) {
    try {
      const bookRows = await driver.query(
        `SELECT id FROM books WHERE company_id = ${ph(driver, 1)} ORDER BY created_at LIMIT 1`,
        [companyId],
      );
      if (bookRows[0]) bookId = String(bookRows[0].id);
    } catch {
      bookId = null;
    }
  }
  if (!seedAsOf && bookId && modules.subledgers) {
    try {
      const planRows = await driver.query(
        `SELECT id FROM budgets WHERE company_id = ${ph(driver, 1)} ORDER BY created_at LIMIT 1`,
        [companyId],
      );
      if (planRows[0]) seedAsOf = "seeded";
    } catch {
      // ignore
    }
  }
  const counts: Record<string, number> = {};
  const countTables: Array<[string, string]> = [
    ["accounts", "accounts"],
    ["transactions", "transactions"],
    ["splits", "splits"],
    ["customers", "customers"],
    ["vendors", "vendors"],
    ["invoices", "invoices"],
    ["bills", "bills"],
    ["payments", "invoice_payments"],
    ["paymentBatches", "payment_batches"],
    ["bankStatements", "bank_statements"],
    ["bankRules", "bank_rules"],
    ["reconciliationSessions", "reconciliation_sessions"],
    ["budgets", "budgets"],
    ["scheduledTransactions", "scheduled_transactions"],
    ["aiProposals", "ai_proposals"],
    ["accountsPeriods", "accounting_periods"],
  ];
  if (row && !conflict) {
    for (const [key, table] of countTables) {
      if (!(await tableExists(driver, table))) continue;
      try {
        if (key === "bills") {
          const rows = await driver.query(
            `SELECT COUNT(*) AS count FROM invoices WHERE company_id = ${ph(driver, 1)} AND doc_type IN ('bill','bill_credit')`,
            [companyId],
          );
          counts[key] = Number(rows[0]?.count ?? 0);
        } else if (key === "accountsPeriods") {
          const rows = await driver.query(
            `SELECT COUNT(*) AS count FROM accounting_periods WHERE company_id = ${ph(driver, 1)}`,
            [companyId],
          );
          counts[key] = Number(rows[0]?.count ?? 0);
        } else {
          const rows = await driver.query(
            `SELECT COUNT(*) AS count FROM ${table} WHERE company_id = ${ph(driver, 1)}`,
            [companyId],
          );
          counts[key] = Number(rows[0]?.count ?? 0);
        }
      } catch {
        // ignore missing company_id or table differences
      }
    }
  }
  const warnings: string[] = [];
  if (conflict) warnings.push(`reserved company "${EXAMPLE_COMPANY_ID}" exists without the is_demo marker; refusing to modify it`);
  else if (!row) warnings.push("demo company is not installed");
  return {
    companyId,
    reservedCompanyId: EXAMPLE_COMPANY_ID,
    exists: Boolean(row),
    isDemo,
    seeded: Boolean(marker) && !conflict,
    companyStatus: conflict ? "conflict" : !row ? "absent" : marker ? "demo" : "unseeded",
    legalName,
    baseCurrency,
    bookId,
    asOf: seedAsOf,
    wormEnabled: false,
    modules,
    counts,
    wormCertificate: "not-enabled",
    warnings,
  };
}

export async function demoStatus(driver: StoreDriver, _store?: unknown, options: DemoOptions = {}): Promise<DemoStatus> {
  const companyId = validateCompanyId(options.companyId);
  return buildStatus(driver, companyId);
}

interface SeedContext {
  driver: StoreDriver;
  store: AccountingStore;
  companyId: string;
  bookId: string;
  asOf: string;
  now: () => Date;
  prng: () => number;
  usd: { id: string; mnemonic: string };
  eur: { id: string; mnemonic: string };
  accounts: Map<string, string>;
  ids: {
    monthlyTx: string[];
    rentTx: string[];
    salesTx: string[];
    currentYear: number;
    priorYear: number;
    budgetId: string;
    brandedInvoiceId: string;
    brandedInvoiceNumber: string;
  };
  costCenters: string[];
  jobs: string[];
  postedInvoiceIds: string[];
  postedBills: Array<{ id: string; number: string; contactId: string; totalCents: number; issueDate: string }>;
  customers: string[];
  vendors: string[];
}

function rationalSplit(accountId: string, amount: string, side: "debit" | "credit", memo?: string): AmountSplit {
  const parsed = sub.parseRationalInput(amount, "split amount");
  if (parsed.num < 0n) throw new AccountingError("E_CLI_ARGS", "split amount must be positive");
  const sign = side === "debit" ? 1n : -1n;
  const num = parsed.num * sign;
  return {
    accountId,
    valueNum: num,
    valueDenom: parsed.denom,
    quantityNum: num,
    quantityDenom: parsed.denom,
    ...(memo ? { memo } : {}),
  };
}

function sumCents(values: number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

interface MonthRecord {
  year: number;
  month: number;
  key: string;
  midDate: string;
  firstDate: string;
  lastDate: string;
  isCurrentMonth: boolean;
}

function buildMonths(asOf: string): MonthRecord[] {
  const [year, month] = asOf.split("-").map(Number) as [number, number, number];
  const currentIndex = year * 12 + (month - 1);
  const minIndex = (year - 1) * 12;
  const startIndex = Math.max(minIndex, currentIndex - 14);
  const records: MonthRecord[] = [];
  for (let index = startIndex; index <= currentIndex; index += 1) {
    const y = Math.floor(index / 12);
    const m = (index % 12) + 1;
    const isCurrent = index === currentIndex;
    const asOfDay = Number(asOf.slice(8, 10));
    const midDay = isCurrent ? Math.min(15, asOfDay) : 15;
    records.push({
      year: y,
      month: m,
      key: `${String(y).padStart(4, "0")}-${pad2(m)}`,
      midDate: dateAt(y, m, midDay),
      firstDate: dateAt(y, m, 1),
      lastDate: isCurrent ? dateAt(y, m, Math.min(asOfDay, daysInMonth(y, m))) : dateAt(y, m, daysInMonth(y, m)),
      isCurrentMonth: isCurrent,
    });
  }
  return records;
}

async function createDeterministicAccounts(
  ctx: SeedContext,
  template: CoaTemplate,
): Promise<void> {
  const { store, companyId, bookId, usd, driver } = ctx;
  const idByCode = new Map<string, string>();
  for (const account of template.accounts) {
    const id = `demo-acct-${account.code}`;
    const parentId = account.parentCode ? idByCode.get(account.parentCode) ?? null : null;
    await store.createAccount({
      id,
      companyId,
      bookId,
      code: account.code,
      name: account.name,
      accountType: account.accountType,
      commodityId: usd.id,
      commodityScu: 100n,
      parentId,
      placeholder: Boolean(account.placeholder),
      hidden: Boolean(account.hidden),
      normalBalance: account.normalBalance,
      now: ctx.now,
    });
    idByCode.set(account.code, id);
    ctx.accounts.set(account.code, id);
  }
  // Required extra accounts for the demo dataset (created through the normal API).
  const extras: Array<{ code: string; name: string; type: string; parentCode: string; normalBalance: string; commodityId: string }> = [
    { code: "5750", name: "Interest Expense", type: "EXPENSE", parentCode: "5000", normalBalance: "DEBIT", commodityId: usd.id },
    { code: "1015", name: "EUR Business Checking", type: "BANK", parentCode: "1000", normalBalance: "DEBIT", commodityId: ctx.eur.id },
    { code: "1120", name: "EUR Accounts Receivable", type: "RECEIVABLE", parentCode: "1000", normalBalance: "DEBIT", commodityId: ctx.eur.id },
    { code: "2030", name: "EUR Accounts Payable", type: "PAYABLE", parentCode: "2000", normalBalance: "CREDIT", commodityId: ctx.eur.id },
    { code: "4030", name: "EUR Service Revenue", type: "INCOME", parentCode: "4000", normalBalance: "CREDIT", commodityId: ctx.eur.id },
    { code: "5705", name: "EUR Professional Fees", type: "EXPENSE", parentCode: "5000", normalBalance: "DEBIT", commodityId: ctx.eur.id },
  ];
  for (const extra of extras) {
    const id = `demo-acct-${extra.code}`;
    await store.createAccount({
      id,
      companyId,
      bookId,
      code: extra.code,
      name: extra.name,
      accountType: extra.type,
      commodityId: extra.commodityId,
      commodityScu: 100n,
      parentId: idByCode.get(extra.parentCode) ?? null,
      normalBalance: extra.normalBalance,
      now: ctx.now,
    });
    idByCode.set(extra.code, id);
    ctx.accounts.set(extra.code, id);
  }
  const rootId = ctx.accounts.get("0000") ?? null;
  await driver.execute(
    `UPDATE books SET root_account_id = ${ph(driver, 1)}, root_template_id = ${ph(driver, 2)}, updated_at = ${ph(driver, 3)} WHERE id = ${ph(driver, 4)} AND company_id = ${ph(driver, 5)}`,
    [rootId, EXAMPLE_COA_TEMPLATE, ctx.now().toISOString(), bookId, companyId],
  );
}

async function postGlJournalTx(
  tx: Parameters<Parameters<StoreDriver["withTransaction"]>[0]>[0],
  ctx: SeedContext,
  input: {
    id: string;
    key: string;
    date: string;
    description: string;
    num?: string;
    currencyId?: string;
    status?: "posted" | "draft";
    splits: AmountSplit[];
  },
): Promise<void> {
  const { store, companyId, bookId } = ctx;
  const status = input.status ?? "posted";
  const postDate = input.date > ctx.asOf ? ctx.asOf : input.date;
  await store.createTransactionInTransaction(
    tx,
    {
      id: input.id,
      companyId,
      bookId,
      currencyId: input.currencyId ?? ctx.usd.id,
      postDate,
      description: input.description,
      num: input.num ?? null,
      status,
      idempotencyKey: input.key,
      createdBy: "demo:controller",
      approvedBy: "demo:controller",
      postedBy: status === "posted" ? "demo:controller" : null,
      splits: input.splits as never,
      now: ctx.now,
    },
    { wormSchema: false },
  );
}

async function seedGl(ctx: SeedContext, months: MonthRecord[]): Promise<void> {
  const { driver, store, companyId, bookId, accounts, prng } = ctx;
  const account = (code: string): string => {
    const id = accounts.get(code);
    if (!id) throw new AccountingError("E_CLI_FAILED", `demo account code ${code} is missing`);
    return id;
  };
  const currentYear = ctx.ids.currentYear;
  const priorYear = ctx.ids.priorYear;
  let txCounter = 0;
  const nextId = (): string => {
    txCounter += 1;
    return `demo-tx-gl-${String(txCounter).padStart(3, "0")}`;
  };
  const nextKey = (): string => `demo:tx:gl:${String(txCounter).padStart(3, "0")}`;

  await driver.withTransaction(async (tx) => {
    const openingDate = dateAt(priorYear, 1, 1);
    await postGlJournalTx(tx, ctx, {
      id: nextId(),
      key: nextKey(),
      date: openingDate,
      description: "Opening balances — owner investment, equipment, inventory and loan",
      num: "DEMO-OPEN",
      splits: [
        rationalSplit(account("1010"), "25000.00", "debit"),
        rationalSplit(account("1500"), "12000.00", "debit"),
        rationalSplit(account("1200"), "8000.00", "debit"),
        rationalSplit(account("2500"), "10000.00", "credit"),
        rationalSplit(account("3010"), "35000.00", "credit"),
      ],
    });
    // Dedicated savings-account movements used by the completed reconciliation.
    const savingsDate1 = shiftDate(ctx.asOf, -75);
    const savingsDate2 = shiftDate(ctx.asOf, -73);
    await postGlJournalTx(tx, ctx, {
      id: "demo-tx-savings-01",
      key: "demo:tx:savings:01",
      date: savingsDate1,
      description: "Transfer to Business Savings (synthetic demo)",
      num: "DEMO-SAV-01",
      splits: [
        rationalSplit(account("1020"), "2500.00", "debit"),
        rationalSplit(account("3010"), "2500.00", "credit"),
      ],
    });
    await postGlJournalTx(tx, ctx, {
      id: "demo-tx-savings-02",
      key: "demo:tx:savings:02",
      date: savingsDate2,
      description: "Equipment purchase from Business Savings (synthetic demo)",
      num: "DEMO-SAV-02",
      splits: [
        rationalSplit(account("1500"), "500.00", "debit"),
        rationalSplit(account("1020"), "500.00", "credit"),
      ],
    });
    for (let monthIndex = 0; monthIndex < months.length; monthIndex += 1) {
      const month = months[monthIndex]!;
      const date = month.midDate;
      // Core monthly sales with sales tax.
      const productCents = 340000 + (prng() % 90000);
      const serviceCents = 420000 + (prng() % 120000);
      const taxCents = Number((BigInt(productCents + serviceCents) * 825n) / 10000n);
      const salesCash = productCents + serviceCents + taxCents;
      const salesId = nextId();
      const salesKey = nextKey();
      await postGlJournalTx(tx, ctx, {
        id: salesId,
        key: salesKey,
        date,
        description: `Monthly sales — ${month.key}`,
        num: `DEMO-SALES-${month.key}`,
        splits: [
          rationalSplit(account("1010"), cents(salesCash), "debit"),
          rationalSplit(account("4010"), cents(productCents), "credit"),
          rationalSplit(account("4020"), cents(serviceCents), "credit"),
          rationalSplit(account("2100"), cents(taxCents), "credit"),
        ],
      });
      ctx.ids.salesTx.push(salesId);
      // Inventory purchase and COGS.
      const purchaseCents = 160000 + (prng() % 40000);
      await postGlJournalTx(tx, ctx, {
        id: nextId(),
        key: nextKey(),
        date: shiftDate(date, 1),
        description: `Inventory purchase — ${month.key}`,
        splits: [
          rationalSplit(account("1200"), cents(purchaseCents), "debit"),
          rationalSplit(account("1010"), cents(purchaseCents), "credit"),
        ],
      });
      const cogsCents = 120000 + (prng() % 35000);
      await postGlJournalTx(tx, ctx, {
        id: nextId(),
        key: nextKey(),
        date: shiftDate(date, 2),
        description: `Cost of goods sold — ${month.key}`,
        splits: [
          rationalSplit(account("5010"), cents(cogsCents), "debit"),
          rationalSplit(account("1200"), cents(cogsCents), "credit"),
        ],
      });
      // Rent.
      const rentCents = 220000;
      const rentId = nextId();
      await postGlJournalTx(tx, ctx, {
        id: rentId,
        key: nextKey(),
        date: shiftDate(date, 3),
        description: `Monthly rent — ${month.key}`,
        splits: [
          rationalSplit(account("5600"), cents(rentCents), "debit"),
          rationalSplit(account("1010"), cents(rentCents), "credit"),
        ],
      });
      ctx.ids.rentTx.push(rentId);
      // Payroll with withholding liability.
      await postGlJournalTx(tx, ctx, {
        id: nextId(),
        key: nextKey(),
        date: shiftDate(date, 4),
        description: `Payroll — ${month.key}`,
        splits: [
          rationalSplit(account("5500"), "3800.00", "debit"),
          rationalSplit(account("1010"), "3000.00", "credit"),
          rationalSplit(account("2200"), "800.00", "credit"),
        ],
      });
      // Utilities.
      const utilityCents = 26000 + (prng() % 9000);
      await postGlJournalTx(tx, ctx, {
        id: nextId(),
        key: nextKey(),
        date: shiftDate(date, 5),
        description: `Utilities — ${month.key}`,
        splits: [
          rationalSplit(account("5800"), cents(utilityCents), "debit"),
          rationalSplit(account("1010"), cents(utilityCents), "credit"),
        ],
      });
      // Depreciation.
      await postGlJournalTx(tx, ctx, {
        id: nextId(),
        key: nextKey(),
        date: shiftDate(date, 6),
        description: `Depreciation — ${month.key}`,
        splits: [
          rationalSplit(account("5900"), "200.00", "debit"),
          rationalSplit(account("1590"), "200.00", "credit"),
        ],
      });
      // Loan payment (principal + interest).
      await postGlJournalTx(tx, ctx, {
        id: nextId(),
        key: nextKey(),
        date: shiftDate(date, 7),
        description: `Loan payment — ${month.key}`,
        splits: [
          rationalSplit(account("2500"), "250.00", "debit"),
          rationalSplit(account("5750"), "65.00", "debit"),
          rationalSplit(account("1010"), "315.00", "credit"),
        ],
      });
      // Quarterly extras (insurance, professional fees, office supplies, owner draw).
      if (month.month % 3 === 1) {
        await postGlJournalTx(tx, ctx, {
          id: nextId(),
          key: nextKey(),
          date: shiftDate(date, 8),
          description: `Insurance premium — ${month.key}`,
          splits: [
            rationalSplit(account("5300"), "480.00", "debit"),
            rationalSplit(account("1010"), "480.00", "credit"),
          ],
        });
        await postGlJournalTx(tx, ctx, {
          id: nextId(),
          key: nextKey(),
          date: shiftDate(date, 9),
          description: `Professional fees — ${month.key}`,
          splits: [
            rationalSplit(account("5700"), "450.00", "debit"),
            rationalSplit(account("1010"), "450.00", "credit"),
          ],
        });
        await postGlJournalTx(tx, ctx, {
          id: nextId(),
          key: nextKey(),
          date: shiftDate(date, 10),
          description: `Office supplies — ${month.key}`,
          splits: [
            rationalSplit(account("5400"), "120.00", "debit"),
            rationalSplit(account("1010"), "120.00", "credit"),
          ],
        });
        await postGlJournalTx(tx, ctx, {
          id: nextId(),
          key: nextKey(),
          date: shiftDate(date, 11),
          description: `Owner draw — ${month.key}`,
          splits: [
            rationalSplit(account("3030"), "500.00", "debit"),
            rationalSplit(account("1010"), "500.00", "credit"),
          ],
        });
      }
      // Marketing and bank fees on alternating months.
      if (month.month % 2 === 0) {
        await postGlJournalTx(tx, ctx, {
          id: nextId(),
          key: nextKey(),
          date: shiftDate(date, 8),
          description: `Advertising and marketing — ${month.key}`,
          splits: [
            rationalSplit(account("5100"), "250.00", "debit"),
            rationalSplit(account("1010"), "250.00", "credit"),
          ],
        });
      }
      await postGlJournalTx(tx, ctx, {
        id: nextId(),
        key: nextKey(),
        date: shiftDate(date, 9),
        description: `Bank and merchant fees — ${month.key}`,
        splits: [
          rationalSplit(account("5200"), "25.00", "debit"),
          rationalSplit(account("1010"), "25.00", "credit"),
        ],
      });
    }
    // Erroneous entry to be reversed (adds an explicit reversal example).
    const reversalDate = dateAt(currentYear, 1, Math.min(20, Number(ctx.asOf.slice(8, 10))));
    await postGlJournalTx(tx, ctx, {
      id: "demo-tx-gl-reversal-original",
      key: "demo:tx:reversal:original",
      date: reversalDate,
      description: "Duplicate office supplies entry (reversed)",
      num: "DEMO-ERR-01",
      splits: [
        rationalSplit(account("5400"), "150.00", "debit"),
        rationalSplit(account("1010"), "150.00", "credit"),
      ],
    });
    // Draft journal for training and a draft to be voided.
    await postGlJournalTx(tx, ctx, {
      id: "demo-tx-draft-training",
      key: "demo:tx:draft:training",
      date: ctx.asOf,
      description: "Training draft — prepaid insurance allocation (unposted)",
      num: "DEMO-DRAFT-01",
      status: "draft",
      splits: [
        rationalSplit(account("5300"), "120.00", "debit"),
        rationalSplit(account("1300"), "120.00", "credit"),
      ],
    });
    await postGlJournalTx(tx, ctx, {
      id: "demo-tx-void-example",
      key: "demo:tx:void:example",
      date: ctx.asOf,
      description: "Voided example — duplicate entry",
      num: "DEMO-VOID-01",
      status: "draft",
      splits: [
        rationalSplit(account("5400"), "99.99", "debit"),
        rationalSplit(account("1010"), "99.99", "credit"),
      ],
    });
  });

  // Reverse the erroneous posted entry using the normal reversal API and a
  // deterministic idempotency key/id remap.
  const reversal = await store.reverseTransaction("demo-tx-gl-reversal-original", {
    companyId,
    bookId,
    postDate: ctx.asOf,
    description: "Reversal of duplicate office supplies entry",
    idempotencyKey: "demo:tx:reversal:posted",
    createdBy: "demo:controller",
    postedBy: "demo:controller",
    actorRoles: ["company_owner"],
  });
  await store.voidTransaction("demo-tx-void-example", {
    companyId,
    bookId,
    actor: "demo:controller",
    expectedVersion: 1,
    actorRoles: ["company_owner"],
  });
}

function bucketIssueDue(asOf: string, bucket: "current" | "1_30" | "31_60" | "61_90" | "90_plus"): { issueDate: string; dueDate: string } {
  const dueOffset = bucket === "current" ? 15 : bucket === "1_30" ? -10 : bucket === "31_60" ? -45 : bucket === "61_90" ? -75 : -120;
  const dueDate = shiftDate(asOf, dueOffset);
  const issueDate = shiftDate(dueDate, -30);
  return { issueDate, dueDate };
}

async function seedContactsAndDimensions(ctx: SeedContext): Promise<void> {
  const { driver, store, companyId, bookId } = ctx;
  const customerNames = [
    "Acme Example LLC",
    "Blue Harbor Consulting",
    "Cedar Grove Services",
    "Delta Training Studio",
    "Evergreen Office Supply",
    "Foothill Fabrication",
    "Nordic Example GmbH",
  ];
  const vendorNames = [
    "Synthetic Supply Co.",
    "Example Consulting Partners",
    "Demo Properties LLC",
    "Sample Utilities Inc.",
    "Clean-Room Insurance Co.",
    "Training Equipment Vendor",
    "Euro Example Supplies GmbH",
  ];
  for (let index = 0; index < customerNames.length; index += 1) {
    const id = `demo-customer-${String(index + 1).padStart(2, "0")}`;
    const isEur = index === customerNames.length - 1;
    await sub.createCustomer(driver, store, {
      id,
      companyId,
      bookId,
      name: customerNames[index]!,
      email: demoEmail(`billing${index + 1}`),
      phone: `+1-555-010${index}`,
      billingAddress: `${100 + index} Synthetic Way, Demo City, ST 00000`,
      currencyId: isEur ? ctx.eur.id : ctx.usd.id,
      termsDays: 30,
      taxId: index % 2 === 0 ? `00-0000${100 + index}` : null,
    });
    ctx.customers.push(id);
  }
  for (let index = 0; index < vendorNames.length; index += 1) {
    const id = `demo-vendor-${String(index + 1).padStart(2, "0")}`;
    const isEur = index === vendorNames.length - 1;
    const is1099 = index === 0 || index === 1;
    await sub.createVendor(driver, store, {
      id,
      companyId,
      bookId,
      name: vendorNames[index]!,
      email: demoEmail(`ap${index + 1}`),
      phone: `+1-555-020${index}`,
      address: `${200 + index} Synthetic Avenue, Demo City, ST 00000`,
      currencyId: isEur ? ctx.eur.id : ctx.usd.id,
      termsDays: 30,
      taxId: is1099 ? `00-0000100${index + 1}` : null,
      is1099,
      defaultExpenseAccountId: ctx.accounts.get(index % 2 === 0 ? "5400" : "5700") ?? null,
    });
    ctx.vendors.push(id);
  }
  const cc1 = "demo-cc-01";
  const cc2 = "demo-cc-02";
  await sub.createCostCenter(driver, { id: cc1, companyId, bookId, code: "CC-OPS", name: "Operations" });
  await sub.createCostCenter(driver, { id: cc2, companyId, bookId, code: "CC-SALES", name: "Sales & Marketing" });
  const job1 = "demo-job-01";
  const job2 = "demo-job-02";
  await sub.createJob(driver, { id: job1, companyId, bookId, code: "JOB-001", name: "Onboarding engagement", customerId: ctx.customers[0] ?? null });
  await sub.createJob(driver, { id: job2, companyId, bookId, code: "JOB-002", name: "Advisory retainer", customerId: ctx.customers[1] ?? null });
  ctx.costCenters.push(cc1, cc2);
  ctx.jobs.push(job1, job2);
}

async function seedArInvoices(ctx: SeedContext, months: MonthRecord[]): Promise<void> {
  const { driver, store, companyId, bookId, accounts } = ctx;
  const account = (code: string): string => {
    const id = accounts.get(code);
    if (!id) throw new AccountingError("E_CLI_FAILED", `demo account code ${code} is missing`);
    return id;
  };
  const specs: Array<{ bucket: "current" | "1_30" | "31_60" | "61_90" | "90_plus"; customerIndex: number; lines: Array<{ description: string; account: string; amountCents: number }>; pay: "none" | "full" | "partial"; payPercent?: number; taxRate?: number; dims?: { cc: string; job: string }; branded?: boolean; }> = [
    { bucket: "current", customerIndex: 0, lines: [{ description: "Advisory services", account: "4020", amountCents: 125000 }, { description: "Training materials", account: "4010", amountCents: 45000 }], pay: "none", taxRate: 825, branded: true },
    { bucket: "1_30", customerIndex: 1, lines: [{ description: "Consulting sprint", account: "4020", amountCents: 98000 }], pay: "partial", payPercent: 40, taxRate: 825 },
    { bucket: "1_30", customerIndex: 2, lines: [{ description: "Workshop package", account: "4020", amountCents: 76000 }, { description: "Workbook printing", account: "4010", amountCents: 24000 }], pay: "full", taxRate: 825 },
    { bucket: "31_60", customerIndex: 3, lines: [{ description: "Monthly retainer", account: "4020", amountCents: 110000 }], pay: "partial", payPercent: 25, taxRate: 825 },
    { bucket: "31_60", customerIndex: 4, lines: [{ description: "Product bundle", account: "4010", amountCents: 88000 }], pay: "none", taxRate: 825 },
    { bucket: "61_90", customerIndex: 5, lines: [{ description: "Implementation services", account: "4020", amountCents: 132000 }], pay: "partial", payPercent: 50, taxRate: 825 },
    { bucket: "61_90", customerIndex: 0, lines: [{ description: "Support hours", account: "4020", amountCents: 64000 }], pay: "none", taxRate: 0 },
    { bucket: "90_plus", customerIndex: 1, lines: [{ description: "Discovery project", account: "4020", amountCents: 150000 }], pay: "partial", payPercent: 30, taxRate: 825 },
    { bucket: "90_plus", customerIndex: 2, lines: [{ description: "Legacy product order", account: "4010", amountCents: 72000 }], pay: "none", taxRate: 825 },
    { bucket: "current", customerIndex: 3, lines: [{ description: "Advisory session", account: "4020", amountCents: 86000 }], pay: "partial", payPercent: 20, taxRate: 825 },
    { bucket: "current", customerIndex: 4, lines: [{ description: "Training license", account: "4010", amountCents: 54000 }], pay: "full", taxRate: 0 },
    { bucket: "1_30", customerIndex: 5, lines: [{ description: "Field services", account: "4020", amountCents: 104000 }], pay: "none", taxRate: 825 },
    { bucket: "31_60", customerIndex: 6, lines: [{ description: "International advisory", account: "4020", amountCents: 93000 }], pay: "full", taxRate: 0 },
    { bucket: "61_90", customerIndex: 0, lines: [{ description: "Data cleanup", account: "4020", amountCents: 81000 }], pay: "none", taxRate: 825, dims: { cc: ctx.costCenters[0]!, job: ctx.jobs[0]! } },
    { bucket: "90_plus", customerIndex: 1, lines: [{ description: "Older services invoice", account: "4020", amountCents: 69000 }], pay: "none", taxRate: 0 },
  ];
  let paymentCounter = 0;
  for (let index = 0; index < specs.length; index += 1) {
    const spec = specs[index]!;
    const { issueDate, dueDate } = bucketIssueDue(ctx.asOf, spec.bucket);
    const id = `demo-inv-${String(index + 1).padStart(2, "0")}`;
    const number = `DEMO-INV-${1001 + index}`;
    const lines = spec.lines.map((line) => {
      const lineTaxCents = spec.taxRate ? Number((BigInt(line.amountCents) * BigInt(spec.taxRate)) / 10000n) : 0;
      return {
        description: line.description,
        accountId: account(line.account),
        quantity: "1",
        unitPrice: cents(line.amountCents),
        amount: cents(line.amountCents),
        ...(lineTaxCents > 0 ? { taxAmount: cents(lineTaxCents) } : {}),
        ...(spec.dims?.cc ? { costCenterId: spec.dims.cc } : {}),
        ...(spec.dims?.job ? { jobId: spec.dims.job } : {}),
      };
    });
    const subtotalCents = sumCents(spec.lines.map((line) => line.amountCents));
    const taxCents = spec.lines.reduce(
      (total, line) => total + (spec.taxRate ? Number((BigInt(line.amountCents) * BigInt(spec.taxRate)) / 10000n) : 0),
      0,
    );
    const totalCents = subtotalCents + taxCents;
    const created = await sub.createInvoice(driver, store, {
      id,
      companyId,
      bookId,
      docType: "invoice",
      number,
      contactId: ctx.customers[spec.customerIndex]!,
      issueDate,
      dueDate,
      currencyId: ctx.usd.id,
      memo: spec.branded ? "Branded sample invoice for the Example Company demo document." : null,
      lines,
      createdBy: "demo:clerk",
      idempotencyKey: `demo:invoice:${index + 1}:create`,
    });
    await sub.approveInvoice(driver, store, {
      id: created.invoice.id,
      companyId,
      bookId,
      approvedBy: "demo:controller",
    });
    await sub.postInvoice(driver, store, {
      id: created.invoice.id,
      companyId,
      bookId,
      postedBy: "demo:controller",
      actorRoles: ["controller", "company_owner"],
    });
    ctx.postedInvoiceIds.push(created.invoice.id);
    if (spec.branded) {
      ctx.ids.brandedInvoiceId = created.invoice.id;
      ctx.ids.brandedInvoiceNumber = number;
    }
    if (spec.pay !== "none") {
      paymentCounter += 1;
      const amountCents = spec.pay === "full" ? totalCents : Math.max(1, Math.floor((totalCents * (spec.payPercent ?? 50)) / 100));
      const paymentDate = shiftDate(issueDate, Math.min(20, Math.max(1, Math.floor((taxCents > 0 ? 12 : 10) + (index % 5)))));
      await sub.applyPayment(driver, store, {
        id: `demo-pay-ar-${String(paymentCounter).padStart(2, "0")}`,
        companyId,
        bookId,
        invoiceId: created.invoice.id,
        paymentDate: paymentDate > ctx.asOf ? ctx.asOf : paymentDate,
        amount: cents(amountCents),
        method: "bank-transfer",
        reference: `DEMO-AR-${paymentCounter}`,
        bankAccountId: account("1010"),
        idempotencyKey: `demo:payment:ar:${paymentCounter}`,
        createdBy: "demo:clerk",
        postedBy: "demo:controller",
        actorRoles: ["controller", "company_owner"],
      });
    }
  }
  // One posted credit note.
  const credit = await sub.createInvoice(driver, store, {
    id: "demo-inv-credit-01",
    companyId,
    bookId,
    docType: "credit_note",
    number: "DEMO-CN-1001",
    contactId: ctx.customers[0]!,
    issueDate: shiftDate(ctx.asOf, -5),
    dueDate: shiftDate(ctx.asOf, 10),
    currencyId: ctx.usd.id,
    memo: "Training credit note",
    lines: [{ description: "Credit for training material return", accountId: account("4020"), quantity: "1", unitPrice: "75.00", amount: "75.00" }],
    createdBy: "demo:clerk",
    idempotencyKey: "demo:credit_note:create",
  });
  await sub.approveInvoice(driver, store, { id: credit.invoice.id, companyId, bookId, approvedBy: "demo:controller" });
  await sub.postInvoice(driver, store, { id: credit.invoice.id, companyId, bookId, postedBy: "demo:controller", actorRoles: ["controller", "company_owner"] });
  ctx.postedInvoiceIds.push(credit.invoice.id);
  // Draft and approved-unposted invoices for training.
  await sub.createInvoice(driver, store, {
    id: "demo-inv-draft",
    companyId,
    bookId,
    docType: "invoice",
    number: "DEMO-INV-9001",
    contactId: ctx.customers[1]!,
    issueDate: ctx.asOf,
    dueDate: shiftDate(ctx.asOf, 30),
    currencyId: ctx.usd.id,
    memo: "Draft training invoice (unposted)",
    lines: [{ description: "Draft advisory services", accountId: account("4020"), quantity: "1", unitPrice: "125.00", amount: "125.00" }],
    createdBy: "demo:clerk",
    idempotencyKey: "demo:invoice:draft:create",
  });
  const approved = await sub.createInvoice(driver, store, {
    id: "demo-inv-approved",
    companyId,
    bookId,
    docType: "invoice",
    number: "DEMO-INV-9002",
    contactId: ctx.customers[2]!,
    issueDate: ctx.asOf,
    dueDate: shiftDate(ctx.asOf, 30),
    currencyId: ctx.usd.id,
    memo: "Approved invoice awaiting posting",
    lines: [{ description: "Approved training services", accountId: account("4020"), quantity: "1", unitPrice: "220.00", amount: "220.00" }],
    createdBy: "demo:clerk",
    idempotencyKey: "demo:invoice:approved:create",
  });
  await sub.approveInvoice(driver, store, { id: approved.invoice.id, companyId, bookId, approvedBy: "demo:controller" });
  void months;
}

async function seedApBills(ctx: SeedContext): Promise<void> {
  const { driver, store, companyId, bookId, accounts } = ctx;
  const account = (code: string): string => {
    const id = accounts.get(code);
    if (!id) throw new AccountingError("E_CLI_FAILED", `demo account code ${code} is missing`);
    return id;
  };
  const specs: Array<{ bucket: "current" | "1_30" | "31_60" | "61_90" | "90_plus"; vendorIndex: number; description: string; account: string; amountCents: number; taxRate?: number; pay: "none" | "full" | "partial"; payPercent?: number; }> = [
    { bucket: "current", vendorIndex: 0, description: "Office supply restock", account: "5400", amountCents: 52000, pay: "none" },
    { bucket: "1_30", vendorIndex: 1, description: "Professional services", account: "5700", amountCents: 76000, pay: "partial", payPercent: 50, taxRate: 825 },
    { bucket: "1_30", vendorIndex: 2, description: "Monthly rent — external", account: "5600", amountCents: 110000, pay: "full" },
    { bucket: "31_60", vendorIndex: 3, description: "Utilities invoice", account: "5800", amountCents: 46000, pay: "none", taxRate: 825 },
    { bucket: "31_60", vendorIndex: 4, description: "Insurance invoice", account: "5300", amountCents: 84000, pay: "partial", payPercent: 25 },
    { bucket: "61_90", vendorIndex: 5, description: "Equipment purchase", account: "1500", amountCents: 190000, pay: "none" },
    { bucket: "61_90", vendorIndex: 0, description: "Packaging supplies", account: "5400", amountCents: 38000, pay: "none" },
    { bucket: "90_plus", vendorIndex: 1, description: "Advisory invoice", account: "5700", amountCents: 92000, pay: "none", taxRate: 825 },
    { bucket: "90_plus", vendorIndex: 2, description: "Older property invoice", account: "5600", amountCents: 65000, pay: "none" },
    { bucket: "current", vendorIndex: 3, description: "Current utilities", account: "5800", amountCents: 41000, pay: "partial", payPercent: 50 },
    { bucket: "current", vendorIndex: 4, description: "Current insurance", account: "5300", amountCents: 62000, pay: "none" },
    { bucket: "1_30", vendorIndex: 5, description: "Maintenance supplies", account: "5400", amountCents: 34000, pay: "none", taxRate: 825 },
    { bucket: "31_60", vendorIndex: 0, description: "Product inventory purchase", account: "1200", amountCents: 155000, pay: "none" },
  ];
  let paymentCounter = 0;
  for (let index = 0; index < specs.length; index += 1) {
    const spec = specs[index]!;
    const { issueDate, dueDate } = bucketIssueDue(ctx.asOf, spec.bucket);
    const id = `demo-bill-${String(index + 1).padStart(2, "0")}`;
    const number = `DEMO-BILL-${2001 + index}`;
    const taxCents = spec.taxRate ? Number((BigInt(spec.amountCents) * BigInt(spec.taxRate)) / 10000n) : 0;
    const totalCents = spec.amountCents + taxCents;
    const created = await sub.createInvoice(driver, store, {
      id,
      companyId,
      bookId,
      docType: "bill",
      number,
      contactId: ctx.vendors[spec.vendorIndex]!,
      issueDate,
      dueDate,
      currencyId: ctx.usd.id,
      memo: `Synthetic vendor bill — ${spec.description}`,
      lines: [
        {
          description: spec.description,
          accountId: account(spec.account),
          quantity: "1",
          unitPrice: cents(spec.amountCents),
          amount: cents(spec.amountCents),
          ...(taxCents > 0 ? { taxAmount: cents(taxCents) } : {}),
        },
      ],
      createdBy: "demo:clerk",
      idempotencyKey: `demo:bill:${index + 1}:create`,
    });
    await sub.approveInvoice(driver, store, { id: created.invoice.id, companyId, bookId, approvedBy: "demo:controller" });
    await sub.postInvoice(driver, store, { id: created.invoice.id, companyId, bookId, postedBy: "demo:controller", actorRoles: ["controller", "company_owner"] });
    ctx.postedBills.push({ id: created.invoice.id, number, contactId: ctx.vendors[spec.vendorIndex]!, totalCents, issueDate });
    if (spec.pay !== "none") {
      paymentCounter += 1;
      const amountCents = spec.pay === "full" ? totalCents : Math.max(1, Math.floor((totalCents * (spec.payPercent ?? 50)) / 100));
      const paymentDate = shiftDate(issueDate, 12 + (index % 6));
      await sub.applyPayment(driver, store, {
        id: `demo-pay-ap-${String(paymentCounter).padStart(2, "0")}`,
        companyId,
        bookId,
        invoiceId: created.invoice.id,
        paymentDate: paymentDate > ctx.asOf ? ctx.asOf : paymentDate,
        amount: cents(amountCents),
        method: "ach",
        reference: `DEMO-AP-${paymentCounter}`,
        bankAccountId: account("1010"),
        idempotencyKey: `demo:payment:ap:${paymentCounter}`,
        createdBy: "demo:clerk",
        postedBy: "demo:controller",
        actorRoles: ["controller", "company_owner"],
      });
    }
  }
  // Bill credit.
  const credit = await sub.createInvoice(driver, store, {
    id: "demo-bill-credit-01",
    companyId,
    bookId,
    docType: "bill_credit",
    number: "DEMO-BC-1001",
    contactId: ctx.vendors[0]!,
    issueDate: shiftDate(ctx.asOf, -4),
    dueDate: shiftDate(ctx.asOf, 10),
    currencyId: ctx.usd.id,
    memo: "Synthetic vendor credit",
    lines: [{ description: "Returned office supplies", accountId: account("5400"), quantity: "1", unitPrice: "45.00", amount: "45.00" }],
    createdBy: "demo:clerk",
    idempotencyKey: "demo:bill_credit:create",
  });
  await sub.approveInvoice(driver, store, { id: credit.invoice.id, companyId, bookId, approvedBy: "demo:controller" });
  await sub.postInvoice(driver, store, { id: credit.invoice.id, companyId, bookId, postedBy: "demo:controller", actorRoles: ["controller", "company_owner"] });
  // Draft bill.
  await sub.createInvoice(driver, store, {
    id: "demo-bill-draft",
    companyId,
    bookId,
    docType: "bill",
    number: "DEMO-BILL-9001",
    contactId: ctx.vendors[1]!,
    issueDate: ctx.asOf,
    dueDate: shiftDate(ctx.asOf, 30),
    currencyId: ctx.usd.id,
    memo: "Draft training bill (unposted)",
    lines: [{ description: "Draft vendor service", accountId: account("5700"), quantity: "1", unitPrice: "180.00", amount: "180.00" }],
    createdBy: "demo:clerk",
    idempotencyKey: "demo:bill:draft:create",
  });
  // Approved and posted payment batch (AP) for two posted bills.
  const batchItems: Array<{ invoiceId: string; amount?: string }> = [];
  const currentPayable = ctx.postedBills.find((bill) => bill.contactId === ctx.vendors[2] && bill.number !== "DEMO-BILL-2003");
  const olderBillWithTax = ctx.postedBills.find((bill) => bill.number === "DEMO-BILL-2002");
  if (olderBillWithTax) {
    // Remaining balance after partial payment: total - 50%.
    const remainingCents = olderBillWithTax.totalCents - Math.floor((olderBillWithTax.totalCents * 50) / 100);
    batchItems.push({ invoiceId: olderBillWithTax.id, amount: cents(remainingCents) });
  }
  if (currentPayable) batchItems.push({ invoiceId: currentPayable.id });
  if (batchItems.length > 0) {
    const batch = await sub.createPaymentBatch(driver, store, {
      id: "demo-batch-01",
      companyId,
      bookId,
      batchDate: shiftDate(ctx.asOf, -2),
      items: batchItems,
      memo: "Demo AP payment batch",
      createdBy: "demo:clerk",
    });
    await sub.approvePaymentBatch(driver, store, {
      id: batch.id,
      companyId,
      bookId,
      approvedBy: "demo:controller",
    });
    await sub.postPaymentBatch(driver, store, {
      id: batch.id,
      companyId,
      bookId,
      postedBy: "demo:controller",
      bankAccountId: account("1010"),
      actorRoles: ["controller", "company_owner"],
    });
  }
}

async function remapBankLineIds(ctx: SeedContext, statementId: string): Promise<void> {
  const { driver, companyId } = ctx;
  const rows = await driver.query(
    `SELECT id, line_no FROM bank_statement_lines WHERE statement_id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} ORDER BY line_no`,
    [statementId, companyId],
  );
  for (const row of rows) {
    const newId = `demo-bankline-${statementId}-${String(row.line_no)}`;
    if (String(row.id) !== newId) {
      await driver.execute(
        `UPDATE bank_statement_lines SET id = ${ph(driver, 1)} WHERE id = ${ph(driver, 2)} AND company_id = ${ph(driver, 3)}`,
        [newId, String(row.id), companyId],
      );
    }
  }
}

function rationalToDecimal2(num: unknown, denom: unknown): string {
  const n = typeof num === "bigint" ? num : BigInt(String(num));
  const d = typeof denom === "bigint" ? denom : BigInt(String(denom));
  if (d <= 0n) throw new AccountingError("E_NUMERIC_OVERFLOW", "invalid rational denominator");
  const centsValue = (n * 100n) / d;
  return cents(centsValue);
}

async function seedBanking(ctx: SeedContext): Promise<void> {
  const { driver, store, companyId, bookId, accounts } = ctx;
  const account = (code: string): string => {
    const id = accounts.get(code);
    if (!id) throw new AccountingError("E_CLI_FAILED", `demo account code ${code} is missing`);
    return id;
  };
  await sub.createBankRule(driver, {
    id: "demo-rule-savings",
    companyId,
    bookId,
    name: "Demo savings movement",
    pattern: "DEMO SAVINGS",
    matchField: "description",
    accountId: account("1020"),
    memo: "Matched by demo savings rule",
    priority: 10,
  });
  await sub.createBankRule(driver, {
    id: "demo-rule-rent",
    companyId,
    bookId,
    name: "Demo rent",
    pattern: "RENT",
    matchField: "description",
    accountId: account("5600"),
    memo: "Matched by demo rent rule",
    priority: 20,
  });
  // Prior-period CSV statement for Business Savings, fully reconciled.
  const savingsDate1 = shiftDate(ctx.asOf, -75);
  const savingsDate2 = shiftDate(ctx.asOf, -73);
  const savingsCsv = [
    "Date,Description,Amount,Reference,Fitid",
    `${savingsDate1},DEMO SAVINGS DEPOSIT,2500.00,SAV-001,FIT-DEMO-001`,
    `${savingsDate2},DEMO EQUIPMENT WITHDRAWAL,-500.00,SAV-002,FIT-DEMO-002`,
    "",
  ].join("\n");
  await sub.importBankStatement(driver, store, {
    id: "demo-stmt-savings",
    companyId,
    bookId,
    accountId: account("1020"),
    filename: "demo-savings-prior.csv",
    format: "csv",
    content: savingsCsv,
    importedBy: "demo:controller",
  });
  await remapBankLineIds(ctx, "demo-stmt-savings");
  await sub.matchBankStatement(driver, store, {
    companyId,
    bookId,
    statementId: "demo-stmt-savings",
    actor: "demo:controller",
  });
  await sub.startReconciliationSession(driver, store, {
    id: "demo-session-completed",
    companyId,
    bookId,
    accountId: account("1020"),
    statementId: "demo-stmt-savings",
    startedBy: "demo:controller",
  });
  await sub.completeReconciliationSession(driver, store, {
    companyId,
    bookId,
    sessionId: "demo-session-completed",
    closedBy: "demo:controller",
  });
  // Current-period OFX statement for Business Checking, partially matched and
  // left in an open reconciliation session.
  const salesRows = await driver.query(
    `SELECT t.id, t.post_date, s.value_num, s.value_denom
     FROM transactions t JOIN splits s ON s.tx_id = t.id
     WHERE t.company_id = ${ph(driver, 1)} AND t.book_id = ${ph(driver, 2)} AND t.status = ${ph(driver, 3)}
       AND s.account_id = ${ph(driver, 4)} AND t.description LIKE 'Monthly sales%' AND s.value_num > 0
     ORDER BY t.post_date DESC LIMIT 1`,
    [companyId, bookId, "posted", account("1010")],
  );
  if (!salesRows[0]) throw new AccountingError("E_CLI_FAILED", "demo checking sales deposit not found for bank statement");
  const salesDate = String(salesRows[0].post_date);
  const salesAmount = rationalToDecimal2(salesRows[0].value_num, salesRows[0].value_denom);
  const ofxDate = (date: string): string => `${date.replace(/-/g, "")}120000`;
  const ofx = [
    "OFXHEADER:100",
    "DATA:OFXSGML",
    "VERSION:102",
    "<OFX>",
    "<BANKMSGSRSV1>",
    "<STMTTRNRS>",
    "<STMTRS>",
    "<BANKTRANLIST>",
    "<STMTTRN>",
    "<TRNTYPE>CREDIT",
    `<DTPOSTED>${ofxDate(salesDate)}`,
    `<TRNAMT>${salesAmount}`,
    "<FITID>DEMO-OFX-001",
    "<NAME>DEMO SALES DEPOSIT",
    "<MEMO>Monthly synthetic sales deposit",
    "</STMTTRN>",
    "<STMTTRN>",
    "<TRNTYPE>DEBIT",
    `<DTPOSTED>${ofxDate(ctx.asOf)}`,
    "<TRNAMT>-12.50",
    "<FITID>DEMO-OFX-002",
    "<NAME>UNKNOWN ACH DEBIT",
    "<MEMO>Unmatched synthetic line for training",
    "</STMTTRN>",
    "</BANKTRANLIST>",
    "</STMTRS>",
    "</STMTTRNRS>",
    "</BANKMSGSRSV1>",
    "</OFX>",
    "",
  ].join("\n");
  await sub.importBankStatement(driver, store, {
    id: "demo-stmt-checking",
    companyId,
    bookId,
    accountId: account("1010"),
    filename: "demo-checking-current.ofx",
    format: "ofx",
    content: ofx,
    importedBy: "demo:controller",
  });
  await remapBankLineIds(ctx, "demo-stmt-checking");
  await sub.matchBankStatement(driver, store, {
    companyId,
    bookId,
    statementId: "demo-stmt-checking",
    actor: "demo:controller",
  });
  await sub.startReconciliationSession(driver, store, {
    id: "demo-session-open",
    companyId,
    bookId,
    accountId: account("1010"),
    statementId: "demo-stmt-checking",
    startedBy: "demo:controller",
  });
}

async function seedFx(ctx: SeedContext, months: MonthRecord[]): Promise<void> {
  const { driver, store, companyId, bookId, accounts } = ctx;
  const account = (code: string): string => {
    const id = accounts.get(code);
    if (!id) throw new AccountingError("E_CLI_FAILED", `demo account code ${code} is missing`);
    return id;
  };
  for (let index = 0; index < months.length; index += 1) {
    const month = months[index]!;
    const bps = 10500 + (index % 5) * 100;
    await sub.setFxRate(driver, {
      companyId,
      fromCurrency: "EUR",
      toCurrency: "USD",
      rate: basisPoints(bps),
      date: month.firstDate,
      source: "demo-seed",
    });
  }
  await sub.setFxRate(driver, {
    companyId,
    fromCurrency: "EUR",
    toCurrency: "USD",
    rate: "1.1050",
    date: ctx.asOf,
    source: "demo-seed",
  });
  const issueMonth = months[Math.max(0, months.length - 4)]!;
  const paymentMonth = months[Math.max(0, months.length - 2)]!;
  const eurIssueDate = dateAt(issueMonth.year, issueMonth.month, 10);
  const eurPaymentDate = dateAt(paymentMonth.year, paymentMonth.month, 15);
  const eurInvoice = await sub.createInvoice(driver, store, {
    id: "demo-inv-eur-01",
    companyId,
    bookId,
    docType: "invoice",
    number: "DEMO-INV-EUR-1001",
    contactId: ctx.customers[6]!,
    issueDate: eurIssueDate,
    dueDate: dateAt(issueMonth.year, issueMonth.month, 30),
    currencyId: ctx.eur.id,
    memo: "EUR international advisory retainer (synthetic)",
    lines: [{ description: "International advisory retainer", accountId: account("4030"), quantity: "1", unitPrice: "1200.00", amount: "1200.00" }],
    createdBy: "demo:clerk",
    idempotencyKey: "demo:invoice:eur:create",
  });
  await sub.approveInvoice(driver, store, { id: eurInvoice.invoice.id, companyId, bookId, approvedBy: "demo:controller" });
  await sub.postInvoice(driver, store, { id: eurInvoice.invoice.id, companyId, bookId, postedBy: "demo:controller", actorRoles: ["controller", "company_owner"] });
  ctx.postedInvoiceIds.push(eurInvoice.invoice.id);
  await sub.applyPayment(driver, store, {
    id: "demo-pay-eur-ar-01",
    companyId,
    bookId,
    invoiceId: eurInvoice.invoice.id,
    paymentDate: eurPaymentDate,
    amount: "500.00",
    method: "wire",
    reference: "DEMO-EUR-AR-01",
    bankAccountId: account("1015"),
    idempotencyKey: "demo:payment:eur:ar",
    createdBy: "demo:clerk",
    postedBy: "demo:controller",
    actorRoles: ["controller", "company_owner"],
  });
  const eurBill = await sub.createInvoice(driver, store, {
    id: "demo-bill-eur-01",
    companyId,
    bookId,
    docType: "bill",
    number: "DEMO-BILL-EUR-2001",
    contactId: ctx.vendors[6]!,
    issueDate: dateAt(issueMonth.year, issueMonth.month, 12),
    dueDate: dateAt(issueMonth.year, issueMonth.month, 30),
    currencyId: ctx.eur.id,
    memo: "EUR professional fees (synthetic)",
    lines: [{ description: "EUR professional fees", accountId: account("5705"), quantity: "1", unitPrice: "600.00", amount: "600.00" }],
    createdBy: "demo:clerk",
    idempotencyKey: "demo:bill:eur:create",
  });
  await sub.approveInvoice(driver, store, { id: eurBill.invoice.id, companyId, bookId, approvedBy: "demo:controller" });
  await sub.postInvoice(driver, store, { id: eurBill.invoice.id, companyId, bookId, postedBy: "demo:controller", actorRoles: ["controller", "company_owner"] });
  ctx.postedBills.push({ id: eurBill.invoice.id, number: "DEMO-BILL-EUR-2001", contactId: ctx.vendors[6]!, totalCents: 60000, issueDate: dateAt(issueMonth.year, issueMonth.month, 12) });
  await sub.applyPayment(driver, store, {
    id: "demo-pay-eur-ap-01",
    companyId,
    bookId,
    invoiceId: eurBill.invoice.id,
    paymentDate: eurPaymentDate,
    amount: "200.00",
    method: "wire",
    reference: "DEMO-EUR-AP-01",
    bankAccountId: account("1015"),
    idempotencyKey: "demo:payment:eur:ap",
    createdBy: "demo:clerk",
    postedBy: "demo:controller",
    actorRoles: ["controller", "company_owner"],
  });
  await sub.postRealizedFx(driver, store, {
    companyId,
    bookId,
    invoiceId: eurInvoice.invoice.id,
    settlementDate: eurPaymentDate,
    baseCurrency: "USD",
    createdBy: "demo:controller",
    actorRoles: ["controller", "company_owner"],
  });
  await sub.postFxRevaluation(driver, store, {
    companyId,
    bookId,
    asOf: ctx.asOf,
    baseCurrency: "USD",
    createdBy: "demo:controller",
    actorRoles: ["controller", "company_owner"],
  });
  await sub.fxConsolidationReport(driver, {
    companyId,
    bookId,
    asOf: ctx.asOf,
    baseCurrency: "USD",
  });
}

async function seedBudgets(ctx: SeedContext, months: MonthRecord[]): Promise<void> {
  const { driver, store, companyId, bookId, accounts } = ctx;
  const account = (code: string): string => {
    const id = accounts.get(code);
    if (!id) throw new AccountingError("E_CLI_FAILED", `demo account code ${code} is missing`);
    return id;
  };
  const currentYear = ctx.ids.currentYear;
  const budget = await sub.createBudget(driver, {
    id: "demo-budget-current",
    companyId,
    bookId,
    name: `FY${currentYear} Operating Budget`,
    fiscalYear: currentYear,
    status: "active",
    createdBy: "demo:controller",
  });
  ctx.ids.budgetId = budget.id;
  const plans: Array<{ code: string; amount: string; costCenterId?: string }> = [
    { code: "4010", amount: "3800.00" },
    { code: "4020", amount: "4800.00" },
    { code: "5600", amount: "2200.00" },
    { code: "5500", amount: "3800.00" },
  ];
  for (const plan of plans) {
    for (let month = 1; month <= 12; month += 1) {
      const period = `${String(currentYear).padStart(4, "0")}-${pad2(month)}`;
      await sub.setBudgetAmount(driver, {
        companyId,
        bookId,
        budgetId: budget.id,
        accountId: account(plan.code),
        period,
        amount: plan.amount,
        ...(plan.costCenterId ? { costCenterId: plan.costCenterId } : {}),
      });
    }
  }
  // Tag representative current-period transactions with cost-center/job dimensions.
  const recentRentTx = ctx.ids.rentTx.slice(-2);
  if (recentRentTx[0]) {
    await sub.tagTransactionDimension(driver, store, {
      companyId,
      bookId,
      txId: recentRentTx[0],
      costCenterId: ctx.costCenters[0] ?? null,
      jobId: ctx.jobs[0] ?? null,
    });
  }
  if (recentRentTx[1]) {
    await sub.tagTransactionDimension(driver, store, {
      companyId,
      bookId,
      txId: recentRentTx[1],
      costCenterId: ctx.costCenters[1] ?? null,
      jobId: ctx.jobs[1] ?? null,
    });
  }
  void months;
}

async function seedSchedules(ctx: SeedContext): Promise<void> {
  const { driver, store, companyId, bookId, accounts } = ctx;
  const account = (code: string): string => {
    const id = accounts.get(code);
    if (!id) throw new AccountingError("E_CLI_FAILED", `demo account code ${code} is missing`);
    return id;
  };
  const [year, month] = ctx.asOf.split("-").map(Number) as [number, number, number];
  let startYear = year;
  let startMonth = month - 3;
  while (startMonth <= 0) {
    startMonth += 12;
    startYear -= 1;
  }
  const historyStart = dateAt(startYear, startMonth, 1);
  const history = await sub.createScheduledTransaction(driver, store, {
    id: "demo-schedule-history",
    companyId,
    bookId,
    name: "Monthly office supplies (history)",
    template: {
      currencyId: ctx.usd.id,
      description: "Recurring office supplies — synthetic demo",
      num: "DEMO-SCHED-OFFICE",
      splits: [
        { accountId: account("5400"), value: "75.00" },
        { accountId: account("1010"), value: "-75.00" },
      ],
    },
    frequency: "monthly",
    intervalCount: 1,
    startDate: historyStart,
    createdBy: "demo:controller",
  });
  await sub.runScheduledTransactions(driver, store, {
    companyId,
    bookId,
    asOf: ctx.asOf,
    createdBy: "demo:controller",
    postedBy: "demo:controller",
    actorRoles: ["controller", "company_owner"],
  });
  await sub.createScheduledTransaction(driver, store, {
    id: "demo-schedule-due",
    companyId,
    bookId,
    name: "Monthly training subscription (due)",
    template: {
      currencyId: ctx.usd.id,
      description: "Recurring training subscription — synthetic demo (due)",
      num: "DEMO-SCHED-TRAIN",
      splits: [
        { accountId: account("5400"), value: "75.00" },
        { accountId: account("1010"), value: "-75.00" },
      ],
    },
    frequency: "monthly",
    intervalCount: 1,
    startDate: dateAt(year, month, 1),
    createdBy: "demo:controller",
  });
  void history;
}

const DEMO_LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 48"><title>Example Company logo</title><rect x="0" y="6" width="36" height="36" rx="6" fill="#1f5f8b"/><path d="M8 24 L18 14 L28 24 L18 34 Z" fill="#ffffff"/><text x="48" y="31" font-size="18" font-weight="bold" fill="#1f5f8b">Example Company</text></svg>`;

async function seedBranding(ctx: SeedContext): Promise<void> {
  const branding = await import("./branding.js");
  await branding.setBranding(ctx.driver, {
    companyId: ctx.companyId,
    displayName: "Example Company",
    legalName: EXAMPLE_COMPANY_LEGAL_NAME,
    addressLines: ["100 Synthetic Way", "Demo City, ST 00000"],
    email: demoEmail("billing"),
    phone: "+1-555-0100",
    website: "https://example.invalid",
    taxId: "00-0000000",
    invoiceFooter: "Synthetic demo data — no real transactions or PII.",
    invoiceTerms: "Net 30. Example Company (Demo & Training) is a synthetic training company.",
    paymentInstructions: "Demo only: no payment is due. Replace these instructions for production use.",
    invoicePrefix: "DEMO-INV-",
    invoiceNumberPattern: "{prefix}{year}-{seq}",
    accentColor: "#1f5f8b",
  });
  await branding.setBrandingLogo(ctx.driver, {
    companyId: ctx.companyId,
    svg: DEMO_LOGO_SVG,
    alt: "Example Company logo",
    maxHeight: 44,
    monochrome: false,
  });
}

async function seedAi(ctx: SeedContext): Promise<void> {
  const { driver, store, companyId, bookId } = ctx;
  const receiptText = [
    "Vendor: Synthetic Supply Co.",
    `Date: ${ctx.asOf}`,
    `Due: ${shiftDate(ctx.asOf, 30)}`,
    "Total: 84.50",
    "Tax: 6.50",
    "Account: 5400",
    "Description: Synthetic receipt for office supplies training",
  ].join("\n");
  const receiptBytes = Buffer.from(receiptText, "utf8");
  const sourceSha256 = createHash("sha256").update(receiptBytes).digest("hex");
  const ingested = await ai.ingestDocument(driver, store, {
    id: "demo-ai-proposal-doc",
    companyId,
    bookId,
    filename: "demo-receipt.txt",
    mimeType: "text/plain",
    bytes: receiptBytes,
    extractedText: receiptText,
    createdBy: "demo:clerk",
    currencyId: ctx.usd.id,
  });
  // Deterministic attachment metadata/hash without touching WORM/S3.
  let attachmentId: string | null = null;
  if (await tableExists(driver, "attachments")) {
    attachmentId = "demo-attachment-doc-01";
    const oldId = ingested.attachment ? String((ingested.attachment as Record<string, unknown>).id ?? "") : "";
    if (oldId && oldId !== attachmentId) {
      await driver.execute(
        `UPDATE attachments SET id = ${ph(driver, 1)} WHERE id = ${ph(driver, 2)} AND company_id = ${ph(driver, 3)}`,
        [attachmentId, oldId, companyId],
      );
    }
    if (!oldId) {
      const now = new Date().toISOString();
      const values: StoreValue[] = [
        attachmentId,
        companyId,
        "ai_proposal",
        "demo-ai-proposal-doc",
        "demo-receipt.txt",
        "text/plain",
        receiptBytes.byteLength,
        sourceSha256,
        `blobs/sha256/${sourceSha256.slice(0, 2)}/${sourceSha256.slice(2, 4)}/${sourceSha256}`,
        null,
        "upload",
        "demo:clerk",
        now,
      ];
      const marks = values.map((_, index) => ph(driver, index + 1)).join(", ");
      await driver.execute(
        `INSERT INTO attachments (id, company_id, obj_type, obj_id, filename, mime_type, byte_size, sha256, storage_uri, worm_key, source, created_by, created_at) VALUES (${marks})`,
        values,
      );
    }
    const payload = { ...ingested.proposal.proposedPayload, attachmentId };
    await driver.execute(
      `UPDATE ai_proposals SET source_attachment_id = ${ph(driver, 1)}, proposed_payload_json = ${ph(driver, 2)} WHERE id = ${ph(driver, 3)} AND company_id = ${ph(driver, 4)}`,
      [attachmentId, payload_json(payload), ingested.proposal.id, companyId],
    );
  }
  const now = new Date().toISOString();
  const metaValues: StoreValue[] = [
    "demo-meta-attachment",
    companyId,
    "ai_proposal",
    "demo-ai-proposal-doc",
    "attachment.metadata",
    "json",
    null,
    null,
    null,
    null,
    JSON.stringify({
      filename: "demo-receipt.txt",
      mimeType: "text/plain",
      byteSize: receiptBytes.byteLength,
      sha256: sourceSha256,
      ...(attachmentId ? { attachmentId } : {}),
      synthetic: true,
    }),
    null,
  ];
  const metaMarks = metaValues.map((_, index) => ph(driver, index + 1)).join(", ");
  const existingMeta = await driver.query(
    `SELECT id FROM metadata_slots WHERE obj_type = ${ph(driver, 1)} AND obj_id = ${ph(driver, 2)} AND company_id = ${ph(driver, 3)} AND slot_key = ${ph(driver, 4)} LIMIT 1`,
    ["ai_proposal", "demo-ai-proposal-doc", companyId, "attachment.metadata"],
  );
  if (!existingMeta[0]) {
    await driver.execute(
      `INSERT INTO metadata_slots (id, company_id, obj_type, obj_id, slot_key, slot_type, int_val, num_val, denom_val, string_val, json_val, guid_val) VALUES (${metaMarks})`,
      metaValues,
    );
  }
  await ai.autoCategorizeProposal(driver, store, {
    id: "demo-ai-proposal-cat",
    companyId,
    bookId,
    description: "Synthetic office supplies purchase for training",
    contactName: "Synthetic Supply Co.",
    amount: "42.50",
    createdBy: "demo:clerk",
  });
  // Read-only offline Q&A and month-end checklist exercise the AI APIs.
  await ai.qaFinancial(driver, store, {
    companyId,
    bookId,
    question: "Show the trial balance cash and revenue balances",
  });
  await ai.monthEndChecklist(driver, store, { companyId, bookId, asOf: ctx.asOf });
  void now;
}

function payload_json(value: Record<string, unknown>): string {
  return JSON.stringify(value);
}

async function normalizeDemoIds(ctx: SeedContext): Promise<void> {
  const { driver, companyId } = ctx;
  const existingTables = new Set<string>();
  for (const table of ["transactions", "splits", "invoices", "invoice_entries", "invoice_payments", "payment_batches", "bank_statement_lines", "scheduled_runs", "recurrences", "scheduled_transactions", "budget_amounts", "metadata_slots", "prices", "company_branding", "attachments", "ai_proposals"]) {
    if (await tableExists(driver, table)) existingTables.add(table);
  }
  await driver.withTransaction(async (tx) => {
    const p = (index: number) => placeholderFor(tx as never, index);
    if (existingTables.has("transactions")) {
      const rows = await tx.query(
        `SELECT id, idempotency_key FROM transactions WHERE company_id = ${p(1)} ORDER BY created_at, id`,
        [companyId],
      );
      const mapping = new Map<string, string>();
      for (const row of rows) {
        const oldId = String(row.id);
        if (oldId.startsWith("demo-")) continue;
        const key = row.idempotency_key == null ? oldId : String(row.idempotency_key);
        const suffix = createHash("sha256").update(key, "utf8").digest("hex").slice(0, 16);
        const newId = key === "demo:tx:reversal:posted" ? "demo-tx-reversal-01" : `demo-tx-${suffix}`;
        mapping.set(oldId, newId);
      }
      for (const [oldId, newId] of mapping) {
        const oldRow = await tx.query(
          `SELECT idempotency_key, reverses_tx_id FROM transactions WHERE id = ${p(1)} AND company_id = ${p(2)}`,
          [oldId, companyId],
        );
        const rawKey = oldRow[0]?.idempotency_key == null ? null : String(oldRow[0].idempotency_key);
        const rawReverses = oldRow[0]?.reverses_tx_id == null ? null : String(oldRow[0].reverses_tx_id);
        const newKey = rawKey && rawKey.startsWith("demo:") ? rawKey : rawKey ? `demo:${rawKey}` : `demo:tx:${newId}`;
        // Insert the new parent row first, then repoint children, then delete the old row (FK-safe on all engines).
        await tx.execute(
          `UPDATE transactions SET idempotency_key = NULL, reverses_tx_id = NULL WHERE id = ${p(1)} AND company_id = ${p(2)}`,
          [oldId, companyId],
        );
        await tx.execute(
          `INSERT INTO transactions (id, company_id, book_id, currency_id, num, post_date, enter_date, description, status, idempotency_key, reverses_tx_id, created_by, approved_by, posted_by, posted_at, period_id, version, created_at, updated_at)
           SELECT ${p(1)}, company_id, book_id, currency_id, num, post_date, enter_date, description, status, ${p(2)}, ${p(3)}, created_by, approved_by, posted_by, posted_at, period_id, version, created_at, updated_at FROM transactions WHERE id = ${p(4)} AND company_id = ${p(5)}`,
          [newId, newKey, rawReverses, oldId, companyId],
        );
        if (existingTables.has("splits")) {
          await tx.execute(`UPDATE splits SET tx_id = ${p(1)} WHERE tx_id = ${p(2)} AND company_id = ${p(3)}`, [newId, oldId, companyId]);
        }
        if (existingTables.has("invoices")) {
          await tx.execute(`UPDATE invoices SET gl_tx_id = ${p(1)} WHERE gl_tx_id = ${p(2)} AND company_id = ${p(3)}`, [newId, oldId, companyId]);
        }
        if (existingTables.has("invoice_payments")) {
          await tx.execute(`UPDATE invoice_payments SET gl_tx_id = ${p(1)} WHERE gl_tx_id = ${p(2)} AND company_id = ${p(3)}`, [newId, oldId, companyId]);
        }
        if (existingTables.has("payment_batches")) {
          await tx.execute(`UPDATE payment_batches SET gl_tx_id = ${p(1)} WHERE gl_tx_id = ${p(2)} AND company_id = ${p(3)}`, [newId, oldId, companyId]);
        }
        if (existingTables.has("bank_statement_lines")) {
          await tx.execute(`UPDATE bank_statement_lines SET matched_tx_id = ${p(1)} WHERE matched_tx_id = ${p(2)} AND company_id = ${p(3)}`, [newId, oldId, companyId]);
        }
        if (existingTables.has("scheduled_runs")) {
          await tx.execute(`UPDATE scheduled_runs SET tx_id = ${p(1)} WHERE tx_id = ${p(2)} AND company_id = ${p(3)}`, [newId, oldId, companyId]);
        }
        await tx.execute(`UPDATE transactions SET reverses_tx_id = ${p(1)} WHERE reverses_tx_id = ${p(2)} AND company_id = ${p(3)}`, [newId, oldId, companyId]);
        if (existingTables.has("metadata_slots")) {
          await tx.execute(
            `UPDATE metadata_slots SET obj_id = ${p(1)} WHERE obj_type = 'transaction' AND obj_id = ${p(2)} AND company_id = ${p(3)}`,
            [newId, oldId, companyId],
          );
        }
        await tx.execute(`DELETE FROM transactions WHERE id = ${p(1)} AND company_id = ${p(2)}`, [oldId, companyId]);
      }
    }
    if (existingTables.has("splits")) {
      const rows = await tx.query(
        `SELECT s.id, s.tx_id, s.line_order FROM splits s JOIN transactions t ON t.id = s.tx_id
         WHERE s.company_id = ${p(1)} AND t.company_id = ${p(2)} ORDER BY t.post_date, s.tx_id, s.line_order, s.id`,
        [companyId, companyId],
      );
      const splitMap = new Map<string, string>();
      const used = new Set<string>();
      for (const row of rows) {
        const oldId = String(row.id);
        let newId = `demo-split-${String(row.tx_id)}-${String(row.line_order)}`;
        if (used.has(newId)) {
          let suffix = 1;
          while (used.has(`${newId}-${suffix}`)) suffix += 1;
          newId = `${newId}-${suffix}`;
        }
        used.add(newId);
        splitMap.set(oldId, newId);
      }
      if (existingTables.has("bank_statement_lines")) {
        const lineRows = await tx.query(
          `SELECT id, matched_split_id FROM bank_statement_lines WHERE company_id = ${p(1)} AND matched_split_id IS NOT NULL`,
          [companyId],
        );
        for (const line of lineRows) {
          const mapped = splitMap.get(String(line.matched_split_id));
          if (mapped) {
            await tx.execute(
              `UPDATE bank_statement_lines SET matched_split_id = ${p(1)} WHERE id = ${p(2)} AND company_id = ${p(3)}`,
              [mapped, String(line.id), companyId],
            );
          }
        }
      }
      for (const [oldId, newId] of splitMap) {
        if (oldId === newId) continue;
        await tx.execute(`UPDATE splits SET id = ${p(1)} WHERE id = ${p(2)} AND company_id = ${p(3)}`, [newId, oldId, companyId]);
      }
    }
    if (existingTables.has("invoice_entries")) {
      const rows = await tx.query(
        `SELECT id, invoice_id, line_no FROM invoice_entries WHERE company_id = ${p(1)} ORDER BY invoice_id, line_no`,
        [companyId],
      );
      for (const row of rows) {
        const newId = `demo-ie-${String(row.invoice_id)}-${String(row.line_no)}`;
        if (String(row.id) !== newId) {
          await tx.execute(`UPDATE invoice_entries SET id = ${p(1)} WHERE id = ${p(2)} AND company_id = ${p(3)}`, [newId, String(row.id), companyId]);
        }
      }
    }
    if (existingTables.has("invoice_payments")) {
      const rows = await tx.query(
        `SELECT id, invoice_id, batch_id, payment_date, created_at FROM invoice_payments WHERE company_id = ${p(1)} ORDER BY payment_date, created_at, id`,
        [companyId],
      );
      const used = new Set(rows.map((row) => String(row.id)));
      for (const row of rows) {
        const oldId = String(row.id);
        if (oldId.startsWith("demo-")) continue;
        let newId = row.batch_id ? `demo-pay-batch-${String(row.batch_id)}-${String(row.invoice_id)}` : `demo-pay-${String(row.invoice_id)}-${String(row.payment_date)}`;
        if (used.has(newId)) {
          let suffix = 2;
          while (used.has(`${newId}-${suffix}`)) suffix += 1;
          newId = `${newId}-${suffix}`;
        }
        used.delete(oldId);
        used.add(newId);
        await tx.execute(`UPDATE invoice_payments SET id = ${p(1)} WHERE id = ${p(2)} AND company_id = ${p(3)}`, [newId, oldId, companyId]);
      }
    }
    if (existingTables.has("budget_amounts")) {
      const rows = await tx.query(
        `SELECT id, budget_id, account_id, period, cost_center_id, job_id FROM budget_amounts WHERE company_id = ${p(1)} ORDER BY id`,
        [companyId],
      );
      let counter = 0;
      for (const row of rows) {
        counter += 1;
        const newId = `demo-budget-amt-${String(row.account_id)}-${String(row.period)}-${counter}`;
        if (String(row.id) !== newId) {
          await tx.execute(`UPDATE budget_amounts SET id = ${p(1)} WHERE id = ${p(2)} AND company_id = ${p(3)}`, [newId, String(row.id), companyId]);
        }
      }
    }
    if (existingTables.has("recurrences") && existingTables.has("scheduled_transactions")) {
      const rows = await tx.query(
        `SELECT r.id, r.scheduled_tx_id FROM recurrences r JOIN scheduled_transactions s ON s.id = r.scheduled_tx_id WHERE s.company_id = ${p(1)}`,
        [companyId],
      );
      for (const row of rows) {
        const newId = `demo-rec-${String(row.scheduled_tx_id)}`;
        if (String(row.id) !== newId) {
          await tx.execute(`UPDATE recurrences SET id = ${p(1)} WHERE id = ${p(2)}`, [newId, String(row.id)]);
        }
      }
    }
    if (existingTables.has("scheduled_runs")) {
      const rows = await tx.query(
        `SELECT id, scheduled_tx_id, run_date, idempotency_key FROM scheduled_runs WHERE company_id = ${p(1)} ORDER BY run_date, id`,
        [companyId],
      );
      for (const row of rows) {
        const newId = `demo-run-${String(row.scheduled_tx_id)}-${String(row.run_date)}`;
        const newKey = `demo:schedule:${String(row.scheduled_tx_id)}:${String(row.run_date)}`;
        if (String(row.id) !== newId || String(row.idempotency_key) !== newKey) {
          await tx.execute(
            `UPDATE scheduled_runs SET id = ${p(1)}, idempotency_key = ${p(2)} WHERE id = ${p(3)} AND company_id = ${p(4)}`,
            [newId, newKey, String(row.id), companyId],
          );
        }
      }
      const txRows = await tx.query(
        `SELECT t.id, t.idempotency_key FROM transactions t WHERE t.company_id = ${p(1)} AND t.idempotency_key LIKE 'schedule:%'`,
        [companyId],
      );
      for (const row of txRows) {
        const key = String(row.idempotency_key);
        const newKey = key.startsWith("demo:schedule:") ? key : key.replace(/^schedule:/, "demo:schedule:");
        await tx.execute(`UPDATE transactions SET idempotency_key = ${p(1)} WHERE id = ${p(2)} AND company_id = ${p(3)}`, [newKey, String(row.id), companyId]);
      }
    }
    if (existingTables.has("metadata_slots")) {
      const rows = await tx.query(
        `SELECT id FROM metadata_slots WHERE company_id = ${p(1)} ORDER BY obj_type, obj_id, slot_key, id`,
        [companyId],
      );
      const used = new Set(rows.map((row) => String(row.id)));
      let counter = 0;
      for (const row of rows) {
        const oldId = String(row.id);
        if (oldId.startsWith("demo-")) continue;
        let newId: string;
        do {
          counter += 1;
          newId = `demo-meta-${counter}`;
        } while (used.has(newId));
        used.add(newId);
        await tx.execute(`UPDATE metadata_slots SET id = ${p(1)} WHERE id = ${p(2)} AND company_id = ${p(3)}`, [newId, oldId, companyId]);
      }
    }
    if (existingTables.has("prices")) {
      const rows = await tx.query(
        `SELECT id FROM prices WHERE company_id = ${p(1)} ORDER BY price_date, id`,
        [companyId],
      );
      let counter = 0;
      for (const row of rows) {
        counter += 1;
        const newId = `demo-price-${counter}`;
        if (String(row.id) !== newId) {
          await tx.execute(`UPDATE prices SET id = ${p(1)} WHERE id = ${p(2)} AND company_id = ${p(3)}`, [newId, String(row.id), companyId]);
        }
      }
    }
    if (existingTables.has("company_branding")) {
      await tx.execute(
        `UPDATE company_branding SET id = ${p(1)} WHERE company_id = ${p(2)} AND id <> ${p(3)}`,
        ["demo-branding-example-company", companyId, "demo-branding-example-company"],
      );
    }
  });
}

async function applyDemoSchema(driver: StoreDriver): Promise<void> {
  try {
    await applySchema(driver, { modules: [...DEMO_REQUIRED_MODULES] });
  } catch (error) {
    if (error instanceof AccountingError) throw error;
    throw new AccountingError(
      "E_CLI_FAILED",
      `required demo schema modules could not be applied safely: ${error instanceof Error ? error.message : String(error)}`,
      undefined,
      { cause: error },
    );
  }
  const [companies, branding, customers, invoices, prices, proposals] = await Promise.all([
    tableExists(driver, "companies"),
    tableExists(driver, "company_branding"),
    tableExists(driver, "customers"),
    tableExists(driver, "invoices"),
    tableExists(driver, "prices"),
    tableExists(driver, "ai_proposals"),
  ]);
  if (!companies || !branding || !customers || !invoices || !prices || !proposals) {
    throw new AccountingError("E_CLI_FAILED", "required demo schema tables are missing after migration");
  }
}

async function assertNoReservedCollisionBeforeSchema(driver: StoreDriver): Promise<{ existingDemo: boolean }> {
  const { row, conflict } = await resolveCompanyRow(driver);
  if (conflict) {
    throw new AccountingError(
      "E_CONFLICT",
      `reserved company "${EXAMPLE_COMPANY_ID}" already exists without is_demo=true; refusing to overwrite production data`,
    );
  }
  if ((await tableExists(driver, "books"))) {
    const booked = await driver.query(
      `SELECT id FROM books WHERE company_id = ${ph(driver, 1)} OR id = ${ph(driver, 2)} LIMIT 1`,
      [EXAMPLE_COMPANY_ID, DEMO_BOOK_ID],
    );
    if (booked[0] && !row) {
      throw new AccountingError(
        "E_CONFLICT",
        `reserved demo identity collides with existing production book data ("${String(booked[0].id)}"); refusing to overwrite`,
      );
    }
    if (booked[0] && row && String(booked[0].id) === DEMO_BOOK_ID) {
      const bookCompany = await driver.query(
        `SELECT company_id FROM books WHERE id = ${ph(driver, 1)} LIMIT 1`,
        [DEMO_BOOK_ID],
      );
      if (bookCompany[0] && String(bookCompany[0].company_id) !== EXAMPLE_COMPANY_ID) {
        throw new AccountingError("E_CONFLICT", "reserved demo book id collides with another company");
      }
    }
  }
  return { existingDemo: Boolean(row) };
}

async function createReservedRows(driver: StoreDriver, asOf: string, now: () => Date): Promise<{ companyId: string; bookId: string; usd: { id: string; mnemonic: string }; eur: { id: string; mnemonic: string }; createdAt: string }> {
  const companyId = EXAMPLE_COMPANY_ID;
  const timestamp = now().toISOString();
  const boolFalse = boolParam(driver, false);
  await driver.withTransaction(async (tx) => {
    const p = (index: number) => placeholderFor(tx as never, index);
    const companyValues: StoreValue[] = [
      companyId,
      EXAMPLE_COMPANY_SLUG,
      EXAMPLE_COMPANY_LEGAL_NAME,
      EXAMPLE_BASE_CURRENCY,
      1,
      "off",
      0n,
      1n,
      boolFalse,
      "outbox",
      "active",
      boolParam(driver, true),
      1,
      timestamp,
      timestamp,
    ];
    const companyMarks = companyValues.map((_, index) => p(index + 1)).join(", ");
    await tx.execute(
      `INSERT INTO companies (id, slug, legal_name, base_currency_code, fiscal_year_start_month, mfa_policy, sod_threshold_num, sod_threshold_denom, worm_enabled, worm_mode, status, is_demo, version, created_at, updated_at) VALUES (${companyMarks})`,
      companyValues,
    );
    const bookValues: StoreValue[] = [
      DEMO_BOOK_ID,
      companyId,
      EXAMPLE_COMPANY_LEGAL_NAME,
      null,
      null,
      0n,
      ZERO_HASH,
      1,
      timestamp,
      timestamp,
    ];
    const bookMarks = bookValues.map((_, index) => p(index + 1)).join(", ");
    await tx.execute(
      `INSERT INTO books (id, company_id, name, root_account_id, root_template_id, worm_seq_no, worm_head_hash, version, created_at, updated_at) VALUES (${bookMarks})`,
      bookValues,
    );
    for (const [id, mnemonic, fullname] of [
      ["demo-commodity-USD", "USD", "US Dollar"],
      ["demo-commodity-EUR", "EUR", "Euro"],
    ] as const) {
      const commodityValues: StoreValue[] = [
        id,
        companyId,
        "CURRENCY",
        mnemonic,
        fullname,
        null,
        100n,
        boolFalse,
        null,
        1,
      ];
      const commodityMarks = commodityValues.map((_, index) => p(index + 1)).join(", ");
      await tx.execute(
        `INSERT INTO commodities (id, company_id, namespace, mnemonic, fullname, cusip, fraction, quote_flag, quote_source, version) VALUES (${commodityMarks})`,
        commodityValues,
      );
    }
  });
  void asOf;
  return {
    companyId,
    bookId: DEMO_BOOK_ID,
    usd: { id: "demo-commodity-USD", mnemonic: "USD" },
    eur: { id: "demo-commodity-EUR", mnemonic: "EUR" },
    createdAt: timestamp,
  };
}

async function assertNoWormRowsForDemo(driver: StoreDriver, companyId: string): Promise<void> {
  if (!(await tableExists(driver, "worm_archives"))) return;
  const rows = await driver.query(
    `SELECT COUNT(*) AS count FROM worm_archives WHERE company_id = ${ph(driver, 1)}`,
    [companyId],
  );
  if (Number(rows[0]?.count ?? 0) > 0) {
    throw new AccountingError("E_WORM_VERIFY_FAILED", "demo company must not create WORM archive rows");
  }
}

async function validateDemoSeed(ctx: SeedContext): Promise<{ reportsValidated: number; invoiceDocument: DemoCreateResult["invoiceDocument"] }> {
  const reports = await import("@shing.wong/sure-accounting-reports");
  const scope = { companyId: ctx.companyId, bookId: ctx.bookId };
  const asOf = ctx.asOf;
  const year = ctx.ids.currentYear;
  const base = { generatedAt: asOf, currency: "USD" };
  const requests: Array<{ type: string; options: Record<string, unknown> }> = [
    { type: "trial-balance", options: { ...base, asOf } },
    { type: "gl-detail", options: { ...base, fromDate: `${year}-01-01`, toDate: asOf } },
    { type: "income-statement", options: { ...base, fromDate: `${year}-01-01`, toDate: asOf } },
    { type: "balance-sheet", options: { ...base, asOf } },
    { type: "cash-flow", options: { ...base, fromDate: `${year}-01-01`, toDate: asOf } },
    { type: "journal-register", options: { ...base } },
    { type: "ar-aging", options: { ...base, asOf } },
    { type: "ap-aging", options: { ...base, asOf } },
    { type: "vendor-tax", options: { ...base, year } },
    { type: "budget-variance", options: { ...base, budgetId: ctx.ids.budgetId } },
  ];
  const sureDocument = await import("@shing.wong/sure-document");
  for (const request of requests) {
    const payload = await reports.buildReportPayload(
      ctx.driver,
      request.type as never,
      scope,
      request.options as never,
    );
    const view = reports.buildReportView(payload);
    for (const guard of view.guards) {
      const passed = sureDocument.evaluateGuard(guard, {
        rows: view.renderData.rows,
        params: view.renderData.params,
      });
      if (!passed) {
        throw new AccountingError("E_REPORT_GUARD", `demo report ${request.type} guard failed: ${guard}`);
      }
    }
  }
  // Also validate EUR aging and the branded invoice document.
  for (const type of ["ar-aging", "ap-aging"]) {
    const payload = await reports.buildReportPayload(
      ctx.driver,
      type as never,
      scope,
      { ...base, currency: "EUR", asOf } as never,
    );
    const view = reports.buildReportView(payload);
    for (const guard of view.guards) {
      const passed = sureDocument.evaluateGuard(guard, {
        rows: view.renderData.rows,
        params: view.renderData.params,
      });
      if (!passed) {
        throw new AccountingError("E_REPORT_GUARD", `demo EUR report ${type} guard failed: ${guard}`);
      }
    }
  }
  const invoiceHtml = await reports.generateInvoiceDocument({
    driver: ctx.driver,
    scope,
    invoiceId: ctx.ids.brandedInvoiceId,
    format: "html",
    generatedAt: asOf,
  });
  if (/<img\b|<script\b|<link\b|@import/i.test(invoiceHtml.html) || /\bsrc\s*=\s*["'][a-z]+:/i.test(invoiceHtml.html)) {
    throw new AccountingError("E_REPORT_GUARD", "branded invoice document contains a forbidden resource reference");
  }
  return {
    reportsValidated: requests.length,
    invoiceDocument: {
      format: "html",
      invoiceNumber: ctx.ids.brandedInvoiceNumber,
      logoIncluded: Boolean(ctx.ids.brandedInvoiceId),
      guardStatus: "passed",
    },
  };
}

async function seedDemoCompany(
  driver: StoreDriver,
  store: AccountingStore,
  rows: { companyId: string; bookId: string; usd: { id: string; mnemonic: string }; eur: { id: string; mnemonic: string } },
  asOf: string,
  options: DemoOptions,
): Promise<{ reportsValidated: number; invoiceDocument: DemoCreateResult["invoiceDocument"] }> {
  const template: CoaTemplate = getCoaTemplate(EXAMPLE_COA_TEMPLATE);
  const [year] = asOf.split("-").map(Number) as [number, number, number];
  const ctx: SeedContext = {
    driver,
    store,
    companyId: rows.companyId,
    bookId: rows.bookId,
    asOf,
    now: options.now ?? (() => new Date()),
    prng: makePrng(DEMO_SEED),
    usd: rows.usd,
    eur: rows.eur,
    accounts: new Map(),
    ids: {
      monthlyTx: [],
      rentTx: [],
      salesTx: [],
      currentYear: year,
      priorYear: year - 1,
      budgetId: "demo-budget-current",
      brandedInvoiceId: "demo-inv-01",
      brandedInvoiceNumber: "DEMO-INV-1001",
    },
    costCenters: [],
    jobs: [],
    postedInvoiceIds: [],
    postedBills: [],
    customers: [],
    vendors: [],
  };
  await createDeterministicAccounts(ctx, template);
  const months = buildMonths(asOf);
  await seedGl(ctx, months);
  await seedContactsAndDimensions(ctx);
  await seedArInvoices(ctx, months);
  await seedApBills(ctx);
  await seedBanking(ctx);
  await seedFx(ctx, months);
  await seedBudgets(ctx, months);
  await seedSchedules(ctx);
  await seedBranding(ctx);
  await seedAi(ctx);
  const [currentYear, priorYear] = [ctx.ids.currentYear, ctx.ids.priorYear];
  await store.openPeriod({
    id: "demo-period-prior",
    companyId: rows.companyId,
    bookId: rows.bookId,
    name: `FY${priorYear}`,
    startDate: dateAt(priorYear, 1, 1),
    endDate: dateAt(priorYear, 12, 31),
    actor: "demo:controller",
    actorRoles: ["company_owner"],
    now: ctx.now,
  });
  await store.closePeriod({
    companyId: rows.companyId,
    bookId: rows.bookId,
    periodId: "demo-period-prior",
    status: "hard_closed",
    actor: "demo:controller",
    actorRoles: ["company_owner"],
    now: ctx.now,
  });
  await store.openPeriod({
    id: "demo-period-current",
    companyId: rows.companyId,
    bookId: rows.bookId,
    name: `FY${currentYear}`,
    startDate: dateAt(currentYear, 1, 1),
    endDate: dateAt(currentYear, 12, 31),
    actor: "demo:controller",
    actorRoles: ["company_owner"],
    now: ctx.now,
  });
  await normalizeDemoIds(ctx);
  await assertNoWormRowsForDemo(driver, rows.companyId);
  let validation: { reportsValidated: number; invoiceDocument: DemoCreateResult["invoiceDocument"] } = {
    reportsValidated: 0,
    invoiceDocument: null,
  };
  if (options.validateReports !== false) {
    validation = await validateDemoSeed(ctx);
  }
  await driver.execute(
    `UPDATE companies SET is_demo = ${ph(driver, 1)}, worm_enabled = ${ph(driver, 2)}, worm_mode = ${ph(driver, 3)}, updated_at = ${ph(driver, 4)} WHERE id = ${ph(driver, 5)}`,
    [boolParam(driver, true), boolParam(driver, false), "outbox", new Date().toISOString(), rows.companyId],
  );
  const markerValues: StoreValue[] = [
    "demo-meta-seed",
    rows.companyId,
    "company",
    rows.companyId,
    "demo.seed",
    "json",
    null,
    null,
    null,
    null,
    JSON.stringify({ version: DEMO_SEED_VERSION, asOf, seed: DEMO_SEED }),
    null,
  ];
  const p = (index: number) => ph(driver, index);
  const marks = markerValues.map((_, index) => p(index + 1)).join(", ");
  await driver.execute(
    `INSERT INTO metadata_slots (id, company_id, obj_type, obj_id, slot_key, slot_type, int_val, num_val, denom_val, string_val, json_val, guid_val) VALUES (${marks})`,
    markerValues,
  );
  return validation;
}

async function refreshCompanyCountsStatus(driver: StoreDriver, companyId: string): Promise<DemoStatus> {
  return buildStatus(driver, companyId);
}

const demoMutexChains = new Map<string, Promise<unknown>>();

function withDemoMutex<T>(driver: StoreDriver, fn: () => Promise<T>): Promise<T> {
  // Serialize demo lifecycle operations across requests/connections within this
  // process. Cross-process safety still relies on the in-transaction is_demo
  // check and FOR UPDATE row lock in cleanupDemoRows.
  const key = `demo:${driver.engineName}`;
  const previous = demoMutexChains.get(key) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  demoMutexChains.set(key, run.then(() => undefined, () => undefined));
  return run;
}

export async function createDemoCompany(
  driver: StoreDriver,
  store: AccountingStore,
  options: DemoOptions = {},
): Promise<DemoCreateResult> {
  return withDemoMutex(driver, () => createDemoCompanyUnlocked(driver, store, options));
}

async function createDemoCompanyUnlocked(
  driver: StoreDriver,
  store: AccountingStore,
  options: DemoOptions = {},
): Promise<DemoCreateResult> {
  const companyId = validateCompanyId(options.companyId);
  const asOf = isoDate(options.asOf, "asOf");
  await assertDemoAuthorization(driver, options);
  const precheck = await assertNoReservedCollisionBeforeSchema(driver);
  const marker = precheck.existingDemo ? await demoMarker(driver) : null;
  if (precheck.existingDemo && marker) {
    await applyDemoSchema(driver);
    await grantDemoMemberships(driver, options);
    const status = await refreshCompanyCountsStatus(driver, companyId);
    return {
      created: false,
      existing: true,
      seeded: true,
      status,
      invoiceId: "demo-inv-01",
      invoiceDocument: null,
      reportsValidated: 0,
    };
  }
  await applyDemoSchema(driver);
  const postSchemaCheck = await resolveCompanyRow(driver);
  if (postSchemaCheck.conflict) {
    throw new AccountingError(
      "E_CONFLICT",
      `reserved company "${EXAMPLE_COMPANY_ID}" exists without is_demo=true; refusing to overwrite production data`,
    );
  }
  if (postSchemaCheck.row && !readBool(postSchemaCheck.row.is_demo)) {
    throw new AccountingError("E_CONFLICT", "reserved company identity is not marked as demo; refusing to overwrite");
  }
  if (precheck.existingDemo || postSchemaCheck.row) {
    // Unseeded/interrupted demo state: clean only demo-scoped rows and reseed.
    await cleanupDemoRows(driver, companyId);
  }
  let validation: { reportsValidated: number; invoiceDocument: DemoCreateResult["invoiceDocument"] } = {
    reportsValidated: 0,
    invoiceDocument: null,
  };
  let createdAt: string | null = null;
  try {
    const rows = await createReservedRows(driver, asOf, options.now ?? (() => new Date()));
    createdAt = rows.createdAt;
    validation = await seedDemoCompany(driver, store, rows, asOf, options);
    await grantDemoMemberships(driver, options);
    const status = await refreshCompanyCountsStatus(driver, companyId);
    return {
      created: true,
      existing: false,
      seeded: true,
      status,
      invoiceId: "demo-inv-01",
      invoiceDocument: validation.invoiceDocument,
      reportsValidated: validation.reportsValidated,
    };
  } catch (error) {
    try {
      const current = await resolveCompanyRow(driver);
      if (createdAt && current.row && String(current.row.created_at ?? "") === createdAt) {
        await cleanupDemoRows(driver, companyId);
      }
    } catch {
      // preserve the original failure
    }
    throw error;
  }
}

export async function resetDemoCompany(
  driver: StoreDriver,
  store: AccountingStore,
  options: DemoOptions = {},
): Promise<DemoCreateResult> {
  return withDemoMutex(driver, () => resetDemoCompanyUnlocked(driver, store, options));
}

async function resetDemoCompanyUnlocked(
  driver: StoreDriver,
  store: AccountingStore,
  options: DemoOptions = {},
): Promise<DemoCreateResult> {
  const companyId = validateCompanyId(options.companyId);
  if (options.confirm !== true) {
    throw new AccountingError("E_CLI_ARGS", "demo reset requires explicit confirmation (--yes / confirm:true)");
  }
  const asOf = isoDate(options.asOf, "asOf");
  await assertDemoAuthorization(driver, options);
  const { row, conflict } = await resolveCompanyRow(driver);
  if (conflict) {
    throw new AccountingError(
      "E_CONFLICT",
      `reserved company "${EXAMPLE_COMPANY_ID}" exists without is_demo=true; refusing to reset production data`,
    );
  }
  if (!row) {
    throw new AccountingError("E_CLI_ARGS", "demo company is not installed; run demo create first");
  }
  await applyDemoSchema(driver);
  await cleanupDemoRows(driver, companyId);
  let validation: { reportsValidated: number; invoiceDocument: DemoCreateResult["invoiceDocument"] } = {
    reportsValidated: 0,
    invoiceDocument: null,
  };
  let createdAt: string | null = null;
  try {
    const rows = await createReservedRows(driver, asOf, options.now ?? (() => new Date()));
    createdAt = rows.createdAt;
    validation = await seedDemoCompany(driver, store, rows, asOf, options);
    await grantDemoMemberships(driver, options);
    const status = await refreshCompanyCountsStatus(driver, companyId);
    return {
      created: true,
      existing: false,
      seeded: true,
      status,
      invoiceId: "demo-inv-01",
      invoiceDocument: validation.invoiceDocument,
      reportsValidated: validation.reportsValidated,
    };
  } catch (error) {
    try {
      const current = await resolveCompanyRow(driver);
      if (createdAt && current.row && String(current.row.created_at ?? "") === createdAt) {
        await cleanupDemoRows(driver, companyId);
      }
    } catch {
      // preserve original error
    }
    throw error;
  }
}

export async function removeDemoCompany(
  driver: StoreDriver,
  store: AccountingStore,
  options: DemoOptions = {},
): Promise<DemoRemoveResult> {
  return withDemoMutex(driver, () => removeDemoCompanyUnlocked(driver, store, options));
}

async function removeDemoCompanyUnlocked(
  driver: StoreDriver,
  _store: AccountingStore,
  options: DemoOptions = {},
): Promise<DemoRemoveResult> {
  const companyId = validateCompanyId(options.companyId);
  if (options.confirm !== true) {
    throw new AccountingError("E_CLI_ARGS", "demo remove requires explicit confirmation (--yes / confirm:true)");
  }
  await assertDemoAuthorization(driver, options);
  const { row, conflict } = await resolveCompanyRow(driver);
  if (conflict) {
    throw new AccountingError(
      "E_CONFLICT",
      `reserved company "${EXAMPLE_COMPANY_ID}" exists without is_demo=true; refusing to remove production data`,
    );
  }
  if (!row) {
    return {
      removed: false,
      companyId,
      deletedRows: 0,
      status: await buildStatus(driver, companyId),
    };
  }
  const deletedRows = await cleanupDemoRows(driver, companyId);
  return {
    removed: true,
    companyId,
    deletedRows,
    status: await buildStatus(driver, companyId),
  };
}
