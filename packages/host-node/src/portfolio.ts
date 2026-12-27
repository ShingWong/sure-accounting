// SPDX-License-Identifier: MIT
// Host-owned cross-company owner portfolio aggregation. Optional modules are
// consulted through the generated registry only when compiled and effectively
// enabled for the active company; Flag-OFF builds keep zero optional imports.

import type { StoreDriver } from "@shing.wong/sure-store";
import { placeholderFor } from "./driver.js";
import {
  BUILD_FLAGS,
  OPTIONAL_MODULE_NAMES,
  loadInventoryPackage,
  loadPayrollPackage,
  loadProjectsPackage,
} from "./generated/optional-registry.js";
import {
  COMPANY_MODULE_KEYS,
  DEFAULT_COMPANY_OPTIONAL_MODULES,
  parseCompanyOptionalModules,
  resolveEffectiveModules,
  type CompanyOptionalModules,
} from "./modules-policy.js";

export interface PortfolioCompanyInput {
  readonly id: string;
  readonly name: string;
  readonly isDemo?: boolean;
}

export interface OwnerPortfolioCompany {
  readonly companyId: string;
  readonly name: string;
  readonly isDemo: boolean;
  readonly enabledModules: CompanyOptionalModules;
  readonly summary: Record<string, unknown> | null;
}

export interface OwnerPortfolio {
  readonly generatedAt: string;
  readonly compiledModules: readonly string[];
  readonly companies: OwnerPortfolioCompany[];
}

async function loadSummaryForCompany(
  driver: StoreDriver,
  companyId: string,
  bookId: string | null,
  effective: CompanyOptionalModules,
): Promise<Record<string, unknown> | null> {
  if (!bookId) return null;
  const loaders: Array<[keyof CompanyOptionalModules, () => Promise<unknown | null>]> = [
    ["inventory", loadInventoryPackage],
    ["payroll", loadPayrollPackage],
    ["projects", loadProjectsPackage],
  ];
  const summary: Record<string, unknown> = {};
  for (const [moduleKey, loader] of loaders) {
    if (!effective[moduleKey] || !(OPTIONAL_MODULE_NAMES as readonly string[]).includes(moduleKey)) continue;
    const pkg = (await loader()) as {
      getPortfolioSummary?: (input: {
        driver: StoreDriver;
        companyId: string;
        bookId: string;
        effective: CompanyOptionalModules;
      }) => Promise<Record<string, unknown> | null> | Record<string, unknown> | null;
    } | null;
    if (!pkg || typeof pkg.getPortfolioSummary !== "function") continue;
    const result = await pkg.getPortfolioSummary({ driver, companyId, bookId, effective });
    if (result && typeof result === "object") summary[moduleKey] = result;
  }
  return Object.keys(summary).length > 0 ? summary : null;
}

export async function buildOwnerPortfolio(input: {
  readonly driver: StoreDriver;
  readonly companies: readonly PortfolioCompanyInput[];
  readonly installedModules?: Record<string, boolean>;
  readonly storedModulesByCompany?: Map<string, unknown>;
}): Promise<OwnerPortfolio> {
  const installedModules = input.installedModules ?? { subledgers: false };
  const companies: OwnerPortfolioCompany[] = [];
  for (const company of input.companies) {
    let stored = input.storedModulesByCompany?.get(company.id);
    if (stored === undefined) {
      try {
        const rows = await input.driver.query(
          `SELECT enabled_modules_json FROM companies WHERE id = ${placeholderFor(input.driver, 1)} LIMIT 1`,
          [company.id],
        );
        stored = rows[0]?.enabled_modules_json;
      } catch {
        stored = DEFAULT_COMPANY_OPTIONAL_MODULES;
      }
    }
    const parsed = parseCompanyOptionalModules(stored);
    const effective = resolveEffectiveModules({
      buildFlags: BUILD_FLAGS,
      companyModules: parsed,
      installedModules,
    });
    let bookId: string | null = null;
    try {
      const rows = await input.driver.query(
        `SELECT id FROM books WHERE company_id = ${placeholderFor(input.driver, 1)} ORDER BY created_at LIMIT 1`,
        [company.id],
      );
      bookId = rows[0]?.id ? String(rows[0].id) : null;
    } catch {
      bookId = null;
    }
    const summary = await loadSummaryForCompany(input.driver, company.id, bookId, effective);
    companies.push({
      companyId: company.id,
      name: company.name,
      isDemo: company.isDemo === true,
      enabledModules: effective,
      summary,
    });
  }
  return {
    generatedAt: new Date().toISOString(),
    compiledModules: (OPTIONAL_MODULE_NAMES as readonly string[]).slice(),
    companies,
  };
}

export const PORTFOLIO_COMPANY_MODULE_KEYS = COMPANY_MODULE_KEYS;
