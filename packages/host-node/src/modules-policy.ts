// SPDX-License-Identifier: MIT
// Two-dimensional optional-module authorization (build flag && company opt-in
// && prerequisites) plus fail-closed, non-destructive module disable policy.

import type { StoreDriver } from "@shing.wong/sure-store";
import { AccountingError } from "./errors.js";
import { placeholderFor } from "./driver.js";

export interface CompanyOptionalModules {
  readonly inventory: boolean;
  readonly payroll: boolean;
  readonly projects: boolean;
  readonly selfEmployedTax: boolean;
  readonly verticals: Readonly<Record<string, boolean>>;
}

export interface OptionalBuildFlags {
  readonly inventory: boolean;
  readonly payroll: boolean;
  readonly projects: boolean;
  readonly enterpriseDemo?: boolean;
}

export type CompanyModuleKey = "inventory" | "payroll" | "projects" | "selfEmployedTax";

export const COMPANY_MODULE_KEYS: readonly CompanyModuleKey[] = [
  "inventory",
  "payroll",
  "projects",
  "selfEmployedTax",
];

export const DEFAULT_COMPANY_OPTIONAL_MODULES: CompanyOptionalModules = attachVerticals(
  { inventory: false, payroll: false, projects: false, selfEmployedTax: false },
  Object.freeze({}),
);

function attachVerticals<T extends { inventory: boolean; payroll: boolean; projects: boolean; selfEmployedTax: boolean }>(
  base: T,
  verticals: Readonly<Record<string, boolean>>,
): T & { readonly verticals: Readonly<Record<string, boolean>> } {
  return Object.freeze({
    ...base,
    verticals: Object.freeze({ ...verticals }),
  });
}

function parseVerticalMap(value: unknown): Readonly<Record<string, boolean>> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return Object.freeze({});
  const out: Record<string, boolean> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (/^[a-z][a-z0-9-]{1,31}$/.test(key)) out[key] = raw === true;
  }
  return Object.freeze(out);
}

export function parseCompanyOptionalModules(value: unknown): CompanyOptionalModules {
  let record: unknown = value;
  if (typeof record === "string") {
    if (record.trim() === "") return attachVerticals({ ...DEFAULT_COMPANY_OPTIONAL_MODULES }, {});
    try {
      record = JSON.parse(record);
    } catch {
      return attachVerticals({ ...DEFAULT_COMPANY_OPTIONAL_MODULES }, {});
    }
  }
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    return attachVerticals({ ...DEFAULT_COMPANY_OPTIONAL_MODULES }, {});
  }
  const raw = record as Record<string, unknown>;
  return attachVerticals({
    inventory: raw.inventory === true,
    payroll: raw.payroll === true,
    projects: raw.projects === true,
    selfEmployedTax: raw.selfEmployedTax === true,
  }, parseVerticalMap(raw.verticals));
}

export function buildFlagForModule(
  moduleKey: CompanyModuleKey,
  flags: OptionalBuildFlags,
): boolean {
  switch (moduleKey) {
    case "inventory":
      return flags.inventory === true;
    case "payroll":
    case "selfEmployedTax":
      return flags.payroll === true;
    case "projects":
      return flags.projects === true;
  }
}

export function resolveEffectiveModules(input: {
  readonly buildFlags: OptionalBuildFlags & { readonly verticals?: readonly string[] };
  readonly companyModules?: Partial<CompanyOptionalModules> | null;
  readonly installedModules?: Record<string, boolean> | null;
  readonly registeredVerticalIds?: readonly string[];
}): CompanyOptionalModules {
  const stored = parseCompanyOptionalModules(input.companyModules);
  const subledgers = input.installedModules?.subledgers === true;
  const registered = new Set<string>(
    input.registeredVerticalIds ?? input.buildFlags.verticals ?? [],
  );
  const verticals: Record<string, boolean> = {};
  for (const [id, enabled] of Object.entries(stored.verticals)) {
    verticals[id] = registered.has(id) && enabled && subledgers;
  }
  return attachVerticals({
    inventory: input.buildFlags.inventory === true && stored.inventory && subledgers,
    payroll: input.buildFlags.payroll === true && stored.payroll && subledgers,
    projects: input.buildFlags.projects === true && stored.projects && subledgers,
    selfEmployedTax: input.buildFlags.payroll === true && stored.selfEmployedTax,
  }, verticals);
}

export interface CompanyModulePatch {
  readonly inventory?: boolean;
  readonly payroll?: boolean;
  readonly projects?: boolean;
  readonly selfEmployedTax?: boolean;
  readonly verticals?: Readonly<Record<string, boolean>>;
}

export function validateCompanyModulePatch(
  body: Record<string, unknown>,
  registeredVerticalIds?: readonly string[],
): CompanyModulePatch {
  const patch: {
    inventory?: boolean;
    payroll?: boolean;
    projects?: boolean;
    selfEmployedTax?: boolean;
    verticals?: Readonly<Record<string, boolean>>;
  } = {};
  const keys = Object.keys(body);
  if (keys.length === 0) {
    throw new AccountingError("E_CLI_ARGS", "at least one optional module setting is required");
  }
  for (const key of keys) {
    if (key === "verticals") {
      const value = body.verticals;
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new AccountingError("E_CLI_ARGS", "optional module field \"verticals\" must be an object map");
      }
      const map: Record<string, boolean> = {};
      for (const [id, flag] of Object.entries(value as Record<string, unknown>)) {
        if (!/^[a-z][a-z0-9-]{1,31}$/.test(id)) {
          throw new AccountingError("E_CLI_ARGS", `invalid vertical id "${id}"`, { field: "verticals" });
        }
        if (registeredVerticalIds && !registeredVerticalIds.includes(id)) {
          throw new AccountingError("E_MODULE_DISABLED", `vertical "${id}" is not compiled into this build`);
        }
        if (typeof flag !== "boolean") {
          throw new AccountingError("E_CLI_ARGS", `vertical "${id}" must be a boolean`, { field: "verticals" });
        }
        map[id] = flag;
      }
      if (Object.keys(map).length === 0) {
        throw new AccountingError("E_CLI_ARGS", "optional module field \"verticals\" must not be empty");
      }
      patch.verticals = Object.freeze(map);
      continue;
    }
    if (!(COMPANY_MODULE_KEYS as readonly string[]).includes(key)) {
      throw new AccountingError("E_CLI_ARGS", `unknown optional module field "${key}"`);
    }
    const value = body[key];
    if (typeof value !== "boolean") {
      throw new AccountingError("E_CLI_ARGS", `optional module field "${key}" must be a boolean`);
    }
    patch[key as CompanyModuleKey] = value;
  }
  return patch;
}

export interface ModuleDisableEvidence {
  readonly inFlightInventoryCounts?: boolean;
  readonly activeInventoryReservations?: boolean;
  readonly inFlightPayrollRuns?: boolean;
  readonly activeProjectReservations?: boolean;
  readonly inFlightProjectDocuments?: boolean;
}

export function assertModuleDisablePolicy(
  current: CompanyOptionalModules,
  next: CompanyOptionalModules,
  evidence: ModuleDisableEvidence,
): void {
  if (current.inventory && !next.inventory) {
    if (evidence.inFlightInventoryCounts) {
      throw new AccountingError(
        "E_MODULE_DEPENDENCY_BLOCKED",
        "cannot disable inventory while draft or approved inventory counts exist",
        { module: "inventory", reason: "in_flight_inventory_counts" },
      );
    }
    if (evidence.activeInventoryReservations) {
      throw new AccountingError(
        "E_MODULE_DEPENDENCY_BLOCKED",
        "cannot disable inventory while active stock or serial reservations exist",
        { module: "inventory", reason: "active_inventory_reservations" },
      );
    }
  }
  if (current.payroll && !next.payroll) {
    if (evidence.inFlightPayrollRuns) {
      throw new AccountingError(
        "E_MODULE_DEPENDENCY_BLOCKED",
        "cannot disable payroll while draft, calculated or approved payroll runs exist",
        { module: "payroll", reason: "in_flight_payroll_runs" },
      );
    }
  }
  if (current.projects && !next.projects) {
    if (evidence.activeProjectReservations) {
      throw new AccountingError(
        "E_MODULE_DEPENDENCY_BLOCKED",
        "cannot disable projects while active inventory reservations exist",
        { module: "projects", reason: "active_project_reservations" },
      );
    }
    if (evidence.inFlightProjectDocuments) {
      throw new AccountingError(
        "E_MODULE_DEPENDENCY_BLOCKED",
        "cannot disable projects while draft/sent proposals or draft/approved billable time and expenses exist",
        { module: "projects", reason: "in_flight_project_documents" },
      );
    }
  }
}

async function tableExistsForPolicy(driver: StoreDriver, table: string): Promise<boolean> {
  try {
    await driver.query(`SELECT 1 AS ok FROM "${table}" LIMIT 0`);
    return true;
  } catch {
    return false;
  }
}

async function queryHasRows(
  driver: StoreDriver,
  sql: string,
  params: readonly unknown[],
): Promise<boolean> {
  try {
    const rows = await driver.query(sql, params as never[]);
    return rows.length > 0;
  } catch {
    return false;
  }
}

async function queryCountPositive(
  driver: StoreDriver,
  sql: string,
  params: readonly unknown[],
): Promise<boolean> {
  try {
    const rows = await driver.query(sql, params as never[]);
    return Number(rows[0]?.n ?? 0) > 0;
  } catch {
    return false;
  }
}

export async function collectModuleDisableEvidence(
  driver: StoreDriver,
  companyId: string,
): Promise<ModuleDisableEvidence> {
  const ph1 = placeholderFor(driver, 1);
  const [inventoryCounts, stocks, serials, projectSerials, projectReservations, projectDocs, payrollRuns] = await Promise.all([
    tableExistsForPolicy(driver, "inventory_counts").then((exists) =>
      exists
        ? queryCountPositive(
            driver,
            `SELECT COUNT(*) AS n FROM "inventory_counts" WHERE company_id = ${ph1} AND status IN ('draft', 'approved')`,
            [companyId],
          )
        : false,
    ),
    tableExistsForPolicy(driver, "inventory_stock").then((exists) =>
      exists
        ? queryHasRows(
            driver,
            `SELECT 1 AS one FROM "inventory_stock" WHERE company_id = ${ph1} AND qty_reserved_num > 0 LIMIT 1`,
            [companyId],
          )
        : false,
    ),
    tableExistsForPolicy(driver, "inventory_serials").then((exists) =>
      exists
        ? queryHasRows(
            driver,
            `SELECT 1 AS one FROM "inventory_serials" WHERE company_id = ${ph1} AND status = 'reserved' LIMIT 1`,
            [companyId],
          )
        : false,
    ),
    tableExistsForPolicy(driver, "inventory_serials").then((exists) =>
      exists
        ? queryHasRows(
            driver,
            `SELECT 1 AS one FROM "inventory_serials" WHERE company_id = ${ph1} AND status = 'reserved' AND reserved_proposal_id IS NOT NULL LIMIT 1`,
            [companyId],
          )
        : false,
    ),
    tableExistsForPolicy(driver, "project_proposals").then((exists) =>
      exists
        ? queryCountPositive(
            driver,
            `SELECT COUNT(*) AS n FROM "project_proposals" WHERE company_id = ${ph1} AND status = 'won' AND converted_invoice_id IS NULL`,
            [companyId],
          )
        : false,
    ),
    Promise.all([
      tableExistsForPolicy(driver, "project_proposals").then((exists) =>
        exists
          ? queryCountPositive(
              driver,
              `SELECT COUNT(*) AS n FROM "project_proposals" WHERE company_id = ${ph1} AND (status IN ('draft', 'sent') OR (status = 'won' AND converted_invoice_id IS NULL))`,
              [companyId],
            )
          : false,
      ),
      tableExistsForPolicy(driver, "project_time_entries").then((exists) =>
        exists
          ? queryCountPositive(
              driver,
              `SELECT COUNT(*) AS n FROM "project_time_entries" WHERE company_id = ${ph1} AND status IN ('draft', 'approved')`,
              [companyId],
            )
          : false,
      ),
      tableExistsForPolicy(driver, "project_expenses").then((exists) =>
        exists
          ? queryCountPositive(
              driver,
              `SELECT COUNT(*) AS n FROM "project_expenses" WHERE company_id = ${ph1} AND status IN ('draft', 'approved')`,
              [companyId],
            )
          : false,
      ),
    ]).then((results) => results.some(Boolean)),
    tableExistsForPolicy(driver, "payroll_runs")
      .then((exists) =>
        exists
          ? queryCountPositive(
              driver,
              `SELECT COUNT(*) AS n FROM "payroll_runs" WHERE company_id = ${ph1} AND accounting_status IN ('draft', 'calculated', 'approved')`,
              [companyId],
            )
          : false,
      )
      .then((blocked) =>
        blocked
          ? true
          : tableExistsForPolicy(driver, "payroll_runs").then((exists) =>
              exists
                ? queryCountPositive(
                    driver,
                    `SELECT COUNT(*) AS n FROM "payroll_runs" WHERE company_id = ${ph1} AND status IN ('draft', 'calculated', 'approved')`,
                    [companyId],
                  )
                : false,
            ),
      ),
  ]);
  return {
    inFlightInventoryCounts: inventoryCounts,
    activeInventoryReservations: stocks || serials,
    activeProjectReservations: projectReservations || projectSerials,
    inFlightProjectDocuments: projectDocs,
    inFlightPayrollRuns: payrollRuns,
  };
}

export async function assertModuleDisableAllowed(
  driver: StoreDriver,
  companyId: string,
  current: CompanyOptionalModules,
  next: CompanyOptionalModules,
): Promise<void> {
  if (
    !(current.inventory && !next.inventory) &&
    !(current.payroll && !next.payroll) &&
    !(current.projects && !next.projects)
  ) {
    return;
  }
  const evidence = await collectModuleDisableEvidence(driver, companyId);
  assertModuleDisablePolicy(current, next, evidence);
}

export async function readStoredCompanyModules(
  driver: StoreDriver,
  companyId: string | null | undefined,
): Promise<CompanyOptionalModules> {
  if (!companyId) return parseCompanyOptionalModules(null);
  try {
    const rows = await driver.query(
      `SELECT enabled_modules_json FROM companies WHERE id = ${placeholderFor(driver, 1)} LIMIT 1`,
      [companyId],
    );
    if (!rows[0]) return parseCompanyOptionalModules(null);
    return parseCompanyOptionalModules(rows[0].enabled_modules_json);
  } catch {
    return parseCompanyOptionalModules(null);
  }
}

export async function writeStoredCompanyModules(
  driver: StoreDriver,
  companyId: string,
  modules: CompanyOptionalModules,
): Promise<void> {
  const normalized = {
    inventory: modules.inventory === true,
    payroll: modules.payroll === true,
    projects: modules.projects === true,
    selfEmployedTax: modules.selfEmployedTax === true,
    verticals: { ...(modules.verticals ?? {}) },
  };
  const p1 = placeholderFor(driver, 1);
  const p2 = placeholderFor(driver, 2);
  const p3 = placeholderFor(driver, 3);
  const result = await driver.execute(
    `UPDATE companies SET enabled_modules_json = ${p1}, updated_at = ${p2}, version = version + 1 WHERE id = ${p3}`,
    [JSON.stringify(normalized), new Date().toISOString(), companyId] as never[],
  );
  if (result.affectedRows === 0) {
    throw new AccountingError("E_COMPANY_NOT_FOUND", `company "${companyId}" does not exist`);
  }
}
