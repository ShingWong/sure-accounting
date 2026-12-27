// SPDX-License-Identifier: MIT
// Optional enterprise UI registry. This module is imported only by the
// generated optional-ui.ts when at least one optional build flag is enabled;
// Flag-OFF builds tree-shake it out entirely.

import { renderOptionalDemoPanel, renderOptionalModulesSettings, renderOptionalTryDemoCard, markOptionalPanelsDisposed } from "./optional-settings.ts";
import {
  commissionsScreen,
  inventoryCountsScreen,
  inventoryItemsScreen,
  inventoryMovementsScreen,
  payrollEmployeesScreen,
  payrollRunsScreen,
  payrollSettingsScreen,
  portfolioScreen,
  proposalsScreen,
  projectTeScreen,
  selfEmployedTaxScreen,
} from "./optional-screens.ts";
import {
  canCommissionApprove,
  canCommissionRead,
  canInventoryManage,
  canInventoryRead,
  canPayrollRead,
  canPayrollPrepare,
  canPortfolioRead,
  canProjectManage,
  canProjectRead,
  canSelfEmployedRead,
} from "../helpers.ts";
import type { ScreenContext, ScreenHandle, SessionData } from "../screens.ts";

export const OPTIONAL_SCREEN_IDS = [
  "portfolio",
  "inventory-items",
  "inventory-movements",
  "inventory-counts",
  "proposals",
  "project-te",
  "commissions",
  "payroll-runs",
  "payroll-employees",
  "payroll-settings",
  "self-employed-tax",
] as const;

const SCREEN_TITLES: Record<string, string> = {
  portfolio: "Portfolio",
  "inventory-items": "Inventory Items",
  "inventory-movements": "Movements & Serials",
  "inventory-counts": "Inventory Counts & Waste",
  proposals: "Proposals",
  "project-te": "Project Time & Expenses",
  commissions: "Sales Commissions",
  "payroll-runs": "Payroll Runs",
  "payroll-employees": "Payroll Employees",
  "payroll-settings": "Payroll Settings",
  "self-employed-tax": "Self-Employed Tax & Draws",
};

function hasBuild(session: SessionData, key: "inventory" | "payroll" | "projects"): boolean {
  return session.buildFlags?.[key] !== false;
}

export function registerOptionalUi(_context: unknown): void {
  markOptionalPanelsDisposed();
}

export function optionalNavGroups(session: SessionData): any[] {
  if (!session) return [];
  const groups: any[] = [];
  const buildFlags = session.buildFlags ?? { inventory: true, payroll: true, projects: true, enterpriseDemo: true };
  const companies = Array.isArray(session.companies) ? session.companies : [];
  const hasAnyBuild = buildFlags.inventory || buildFlags.payroll || buildFlags.projects;
  if (hasAnyBuild && companies.length >= 2 && canPortfolioRead(session)) {
    groups.push({
      id: "portfolio",
      label: "Portfolio",
      icon: "portfolio",
      title: "Owner Portfolio",
      direct: true,
      screen: "portfolio",
    });
  }
  const leaf = (screen: string, label: string, title: string, report?: string): any => ({
    screen,
    label,
    title,
    ...(report ? { report } : {}),
  });
  if (hasBuild(session, "inventory") && session.companyModules?.inventory && canInventoryRead(session)) {
    groups.push({
      id: "inventory",
      label: "Inventory",
      icon: "inventory",
      title: "Inventory",
      items: [
        leaf("inventory-items", "Items", "Inventory items"),
        leaf("inventory-movements", "Movements & Serials", "Inventory movements and serialized equipment"),
        leaf("inventory-counts", "Counts & Waste", "Inventory counts and waste"),
        { divider: true },
        leaf("reports", "Inventory Valuation", "Inventory valuation report", "inventory-valuation"),
        leaf("reports", "Reorder Alerts", "Inventory reorder report", "inventory-reorder"),
      ],
    });
  }
  if (hasBuild(session, "projects") && session.companyModules?.projects) {
    const items: any[] = [];
    if (canProjectRead(session)) {
      items.push(leaf("proposals", "Proposals", "Proposals and quotes"));
      items.push(leaf("project-te", "Time & Expenses", "Project time and expenses"));
    }
    if (canCommissionRead(session)) {
      items.push(leaf("commissions", "Commissions", "Sales commissions"));
    }
    if (items.length > 0) {
      if (canProjectRead(session)) {
        items.push({ divider: true });
        items.push(leaf("reports", "Project Profitability", "Project profitability report", "project-profitability"));
      }
      groups.push({ id: "projects", label: "Projects", icon: "projects", title: "Projects & Proposals", items });
    }
  }
  if (hasBuild(session, "payroll") && session.companyModules?.payroll && canPayrollRead(session)) {
    groups.push({
      id: "payroll",
      label: "Payroll",
      icon: "payroll",
      title: "Louisiana Payroll",
      items: [
        leaf("payroll-runs", "Payroll Runs", "Payroll runs and approvals"),
        leaf("payroll-employees", "Employees", "Payroll employees"),
        leaf("payroll-settings", "Payroll Settings", "Payroll schedules and deduction plans"),
        { divider: true },
        leaf("reports", "Payroll Tax Summary", "Payroll tax summary preview", "payroll-tax-summary"),
      ],
    });
  } else if (hasBuild(session, "payroll") && session.companyModules?.selfEmployedTax && canSelfEmployedRead(session)) {
    groups.push({
      id: "payroll",
      label: "Self-Employed Tax",
      icon: "payroll",
      title: "Self-Employed Tax & Draws",
      items: [leaf("self-employed-tax", "Self-Employed Tax & Draws", "2026 Schedule C and SE estimator")],
    });
  }
  return groups;
}

export function optionalQuickNewItems(session: SessionData): any[] {
  if (!session) return [];
  const items: any[] = [];
  if (session.companyModules?.projects && canProjectManage(session)) {
    items.push({ kind: "proposal", screen: "proposals", label: "New Proposal", group: "Sales / AR" });
    items.push({ kind: "time-entry", screen: "project-te", label: "New Time Entry", group: "Sales / AR" });
    items.push({ kind: "project-expense", screen: "project-te", label: "New Project Expense", group: "Purchases / AP" });
  }
  if (session.companyModules?.inventory && canInventoryManage(session)) {
    items.push({ kind: "inventory-item", screen: "inventory-items", label: "New Inventory Item", group: "Purchases / AP" });
    items.push({ kind: "inventory-receipt", screen: "inventory-items", label: "Receive Inventory", group: "Purchases / AP" });
  }
  if (session.companyModules?.payroll && canPayrollPrepare(session)) {
    items.push({ kind: "payroll-run", screen: "payroll-runs", label: "New Payroll Run", group: "Accounting" });
    items.push({ kind: "employee", screen: "payroll-employees", label: "New Employee", group: "Accounting" });
  }
  return items;
}

export function optionalCanAccessScreen(session: SessionData, name: string): boolean {
  switch (name) {
    case "portfolio":
      return canPortfolioRead(session) &&
        Boolean(session.buildFlags?.inventory || session.buildFlags?.payroll || session.buildFlags?.projects) &&
        (session.companies?.length ?? 0) >= 2;
    case "inventory-items":
    case "inventory-movements":
    case "inventory-counts":
      return Boolean(session.companyModules?.inventory) && canInventoryRead(session);
    case "proposals":
    case "project-te":
      return Boolean(session.companyModules?.projects) && canProjectRead(session);
    case "commissions":
      return Boolean(session.companyModules?.projects) && canCommissionRead(session);
    case "payroll-runs":
    case "payroll-employees":
    case "payroll-settings":
      return Boolean(session.companyModules?.payroll) && canPayrollRead(session);
    case "self-employed-tax":
      return Boolean(session.companyModules?.selfEmployedTax) && canSelfEmployedRead(session);
    default:
      return false;
  }
}

export function optionalScreen(name: string, ctx: ScreenContext): ScreenHandle | null {
  switch (name) {
    case "portfolio":
      return portfolioScreen(ctx);
    case "inventory-items":
      return inventoryItemsScreen(ctx);
    case "inventory-movements":
      return inventoryMovementsScreen(ctx);
    case "inventory-counts":
      return inventoryCountsScreen(ctx);
    case "proposals":
      return proposalsScreen(ctx);
    case "project-te":
      return projectTeScreen(ctx);
    case "commissions":
      return commissionsScreen(ctx);
    case "payroll-runs":
      return payrollRunsScreen(ctx);
    case "payroll-employees":
      return payrollEmployeesScreen(ctx);
    case "payroll-settings":
      return payrollSettingsScreen(ctx);
    case "self-employed-tax":
      return selfEmployedTaxScreen(ctx);
    default:
      return null;
  }
}

export function optionalScreenTitle(name: string): string | null {
  return SCREEN_TITLES[name] ?? null;
}

export function optionalSettingsLabel(id: string, fallback: string): string {
  if (id === "example-company" && __SURE_ENTERPRISE_DEMO__) return "Example Companies";
  return fallback;
}

export function optionalRenderSettingsPanel(id: string, ctx: ScreenContext, host: HTMLElement): boolean {
  if (id === "modules") return renderOptionalModulesSettings(ctx, host);
  return false;
}

export function optionalRenderDemoPanel(ctx: ScreenContext): HTMLElement | null {
  return renderOptionalDemoPanel(ctx);
}

export function optionalRenderTryDemoCard(ctx: ScreenContext): HTMLElement | null {
  return renderOptionalTryDemoCard(ctx);
}

export { OPTIONAL_FORM_SPECS, OPTIONAL_FORM_IDS, getOptionalFormSpec } from "./optional-forms.ts";
