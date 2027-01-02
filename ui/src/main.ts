// SPDX-License-Identifier: MIT
// Entry point for the server-hosted, zero-hydration UI. The server is the
// source of truth (sure-state server-first stores + WebSocket push); no
// client framework or hydration bundle is involved. The shell is a single
// DOM adapted by CSS across Skin × Layout × Theme, with top-left accounting
// menus/groups, a center company switcher + live WS dot and a top-right
// monochrome toolbar. Generated renderMenu/applyTheme are intentionally not
// used (they set inline style attributes under strict style-src 'self').

import { h, replaceChildren } from "@shing.wong/sure-ui";
import { api, setActiveScope, setCsrfToken } from "./api.ts";
import { mfaSpec, registerSpec, loginSpec } from "./forms.ts";
import {
  activeCompany,
  canAccountManage,
  canAiManage,
  canAiRead,
  canBankManage,
  canBillManage,
  canBudgetManage,
  canCustomerManage,
  canFxManage,
  canInvoiceManage,
  canJournalDraft,
  canJournalPost,
  canPaymentManage,
  canPeriodManage,
  canReportRead,
  canSubledgers,
  canVendorManage,
  canGnucashAccess,
  canQuickbooksAccess,
  canWormVerify,
  clearConflictBanner,
  errorMessage,
  isDemoSession,
  mountForm,
  notify,
  showConflictBanner,
  val,
} from "./helpers.ts";
import { PushBus } from "./ws.ts";
import { createStores, type AppStores } from "./stores.ts";
import { clearWorkbenchCaches, requestFormOpen, requestReportPreset } from "./workbench.ts";
import {
  accountsScreen,
  gnucashScreen,
  quickbooksScreen,
  periodsScreen,
  registerScreen,
  reportsScreen,
  trialBalanceScreen,
  wormScreen,
  type ScreenContext,
  type ScreenHandle,
  type SessionData,
} from "./screens.ts";
import { journalsScreen } from "./journals-screen.ts";
import { overviewScreen } from "./overview-screen.ts";
import { closeSettingsDialog, openSettingsDialog } from "./settings-screen.ts";
import { closeOpenFormDialogs } from "./dialogs.ts";
import { contactsScreen, arPaymentsScreen, paymentBatchesScreen, agingScreen, vendorTaxScreen } from "./contacts-payments-screens.ts";
import { invoicesScreen, billsScreen } from "./document-workbench.ts";
import { bankScreen, budgetsScreen, scheduledScreen, fxScreen, aiScreen } from "./treasury-screens.ts";
import renderForm from "./generated/form.ts";
import { icon } from "./icons.ts";
import { getPresentation, initPresentation, setPreference, SKIN_OPTIONS, THEMES, toggleSidebar } from "./skins/presentation.ts";
import {
  optionalCanAccessScreen,
  optionalNavGroups,
  optionalQuickNewItems,
  optionalScreen as buildOptionalScreen,
  optionalScreenTitle,
} from "./generated/optional-ui.ts";
import {
  isCompiledVerticalScreen,
  isVerticalPortalScreen,
  portalHomeScreen,
  verticalNavGroups,
  verticalPortalNavItems,
  verticalScreenHandle,
  verticalScreenTitle,
} from "./vertical-ui-runtime.ts";

const renderLoginForm = renderForm;
const renderRegisterForm = renderForm;

const appRoot = document.getElementById("app") as HTMLElement;
const pushBus = new PushBus();
let session: SessionData | null = null;
let stores: AppStores | null = null;
let currentScreen = "overview";
let currentCleanup: Array<() => void> = [];
let mainHost: HTMLElement | null = null;
let metaHost: HTMLElement | null = null;
let demoBannerHost: HTMLElement | null = null;
let navHost: HTMLElement | null = null;
let currentTitleEl: HTMLElement | null = null;
let toolbarHost: HTMLElement | null = null;
let bottomBarHost: HTMLElement | null = null;
let navToggleEl: HTMLButtonElement | null = null;
let sidebarToggleEl: HTMLButtonElement | null = null;
let authMode: "login" | "register" | "mfa" = "login";
let statusUnsubscribe: (() => void) | null = null;
let lastProductionCompanyId = "";
let lastActiveCompanyId = "";
let quickNewMenuEl: HTMLElement | null = null;
let aiBadgeEl: HTMLElement | null = null;
let wormBadgeEl: HTMLElement | null = null;
let bottomAiBadgeEl: HTMLElement | null = null;

// Shell-level DOM listeners: installed once per shell render, removed on
// logout / session end / rebuild so no duplicate listeners accumulate.
let docClickHandler: ((event: MouseEvent) => void) | null = null;
let docKeyHandler: ((event: KeyboardEvent) => void) | null = null;
let presentationHandler: (() => void) | null = null;
let themeMenuSync: (() => void) | null = null;
let sessionSeq = 0;
let currentPrintHandler: (() => boolean) | null = null;
let portalHashHandler: (() => void) | null = null;
const shellSubscriptions: Array<() => void> = [];

const SCREEN_TITLES: Record<string, string> = {
  overview: "Overview",
  accounts: "Chart of Accounts",
  journals: "Journals",
  register: "Account Register",
  "trial-balance": "Trial Balance",
  reports: "Reports",
  periods: "Periods & Locks",
  gnucash: "GnuCash Import/Export",
  quickbooks: "QuickBooks Import/Export",
  worm: "WORM & Backups",
  customers: "Customers",
  vendors: "Vendors",
  invoices: "Invoices & Credit Notes",
  bills: "Bills & Bill Credits",
  "ar-payments": "Customer Payments",
  "payment-batches": "Payment Batches",
  "ar-aging": "AR Aging",
  "ap-aging": "AP Aging",
  "vendor-tax": "Vendor 1099/Tax",
  bank: "Bank Reconciliation",
  budgets: "Budgets & Dimensions",
  scheduled: "Scheduled Journals",
  fx: "Multi-Currency FX",
  ai: "AI Assistant",
  settings: "Settings",
};

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA" || target.isContentEditable;
}

try {
  lastProductionCompanyId = localStorage.getItem("sure-accounting-production-company") ?? "";
  lastActiveCompanyId = localStorage.getItem("sure-accounting-active-company") ?? "";
} catch {
  lastProductionCompanyId = "";
  lastActiveCompanyId = "";
}

function rememberProductionCompany(data: SessionData): void {
  if (isDemoSession(data)) return;
  const id = data.activeCompanyId ?? "";
  if (!id) return;
  lastProductionCompanyId = id;
  try {
    localStorage.setItem("sure-accounting-production-company", id);
  } catch {
    // localStorage unavailable
  }
}

function rememberActiveCompany(data: SessionData): void {
  const id = data.activeCompanyId ?? "";
  if (!id) return;
  lastActiveCompanyId = id;
  try {
    localStorage.setItem("sure-accounting-active-company", id);
  } catch {
    // localStorage unavailable
  }
}

function forgetActiveCompany(): void {
  lastActiveCompanyId = "";
  try {
    localStorage.removeItem("sure-accounting-active-company");
  } catch {
    // localStorage unavailable
  }
}

function sessionHeadersForRememberedCompany(): Record<string, string> | undefined {
  return lastActiveCompanyId ? { "x-company-id": lastActiveCompanyId } : undefined;
}

function productionCompanyId(data: SessionData): string {
  const companies = Array.isArray(data.companies) ? data.companies : [];
  const nonDemo = companies.filter((company) => !company.isDemo);
  if (nonDemo.length === 0) return "";
  if (lastProductionCompanyId && nonDemo.some((company) => company.id === lastProductionCompanyId)) {
    return lastProductionCompanyId;
  }
  return nonDemo[0]!.id;
}

function isAdvancedGlEnabled(data: SessionData): boolean {
  return Boolean(data.modules["advanced-gl"] ?? (data.modules as Record<string, boolean>).advancedGl);
}

function canAccessScreen(data: SessionData, name: string): boolean {
  if (data.portalOnly) return isVerticalPortalScreen(data as any, name);
  if (isCompiledVerticalScreen(name)) return true;
  switch (name) {
    case "overview":
    case "accounts":
    case "journals":
    case "register":
    case "trial-balance":
    case "periods":
    case "settings":
      return true;
    case "gnucash":
      return canGnucashAccess(data);
    case "quickbooks":
      return canQuickbooksAccess(data);
    case "reports":
      return canReportRead(data);
    case "worm":
      return canWormVerify(data);
    case "customers":
    case "invoices":
    case "ar-payments":
    case "ar-aging":
    case "vendors":
    case "bills":
    case "payment-batches":
    case "ap-aging":
    case "vendor-tax":
    case "bank":
    case "budgets":
      return canSubledgers(data) && canReportRead(data);
    case "scheduled":
    case "fx":
      return canSubledgers(data) && canReportRead(data) && isAdvancedGlEnabled(data);
    case "ai":
      return canSubledgers(data) && canAiRead(data);
    default:
      return optionalCanAccessScreen(data, name);
  }
}

// ────────────────────────────────────────────────────────────── Navigation
interface NavLeaf {
  screen: string;
  label: string;
  title: string;
  report?: string;
}

interface NavDivider {
  divider: true;
}

interface NavGroup {
  id: string;
  label: string;
  icon: string;
  title?: string;
  direct?: boolean;
  screen?: string;
  items?: Array<NavLeaf | NavDivider>;
}

function navSpec(data: SessionData): NavGroup[] {
  const leaf = (screen: string, label: string, title: string, report?: string): NavLeaf => ({
    screen,
    label,
    title,
    ...(report ? { report } : {}),
  });
  if (data.portalOnly) {
    const items = verticalPortalNavItems(data as any);
    return items.map((item, index) => ({
      id: `vertical-portal-${index}`,
      label: item.label,
      icon: "ledger",
      title: item.title ?? item.label,
      direct: true,
      screen: item.screen,
    }));
  }
  const subledgers = canSubledgers(data) && canReportRead(data);
  const reportRead = canReportRead(data);
  const ledgerItems: Array<NavLeaf | NavDivider> = [
    leaf("accounts", "Chart of Accounts", "Chart of accounts"),
    leaf("journals", "Journals", "Journal entries"),
    leaf("register", "Account Register", "Account register"),
    leaf("trial-balance", "Trial Balance", "Trial balance"),
    leaf("periods", "Periods & Locks", "Accounting periods & locks"),
  ];
  if (canGnucashAccess(data)) {
    ledgerItems.push({ divider: true }, leaf("gnucash", "GnuCash Import/Export", "GnuCash import/export"));
  }
  if (canQuickbooksAccess(data)) {
    ledgerItems.push(leaf("quickbooks", "QuickBooks Import/Export", "QuickBooks import/export"));
  }
  const groups: NavGroup[] = [
    { id: "overview", label: "Overview", icon: "overview", title: "Overview", direct: true, screen: "overview" },
    {
      id: "ledger",
      label: "Ledger",
      icon: "ledger",
      title: "General Ledger",
      items: ledgerItems,
    },
  ];
  if (subledgers) {
    groups.push({
      id: "receivables",
      label: "Receivables",
      icon: "receivables",
      title: "Receivables (AR)",
      items: [
        leaf("customers", "Customers", "AR customers"),
        leaf("invoices", "Invoices & Credit Notes", "AR invoices & credit notes"),
        leaf("ar-payments", "Customer Payments", "AR payment application"),
        { divider: true },
        leaf("ar-aging", "AR Aging", "Accounts receivable aging"),
      ],
    });
    groups.push({
      id: "payables",
      label: "Payables",
      icon: "payables",
      title: "Payables (AP)",
      items: [
        leaf("vendors", "Vendors", "AP vendors & 1099"),
        leaf("bills", "Bills & Bill Credits", "AP bills & bill credits"),
        leaf("payment-batches", "Payment Batches", "AP payment batches"),
        { divider: true },
        leaf("ap-aging", "AP Aging", "Accounts payable aging"),
        leaf("vendor-tax", "Vendor 1099/Tax", "Vendor 1099/tax summary"),
      ],
    });
    const treasuryItems: Array<NavLeaf | NavDivider> = [
      leaf("bank", "Bank Reconciliation", "Bank import & reconciliation"),
      leaf("budgets", "Budgets & Dimensions", "Budgets, cost centers & jobs"),
    ];
    if (isAdvancedGlEnabled(data)) {
      treasuryItems.push(leaf("scheduled", "Scheduled Journals", "Recurring journals"));
      treasuryItems.push(leaf("fx", "Multi-Currency FX", "FX rates, revaluation & consolidation"));
    }
    groups.push({
      id: "treasury",
      label: "Treasury",
      icon: "treasury",
      title: "Treasury & Planning",
      items: treasuryItems,
    });
  }
  if (reportRead) {
    const reportItems: Array<NavLeaf | NavDivider> = [
      leaf("reports", "All Financial Reports", "Financial reports & exports"),
      { divider: true },
      leaf("reports", "Trial Balance", "Trial Balance report (pre-selected)", "trial-balance"),
      leaf("reports", "Income Statement", "Income Statement report (pre-selected)", "income-statement"),
      leaf("reports", "Balance Sheet", "Balance Sheet report (pre-selected)", "balance-sheet"),
      leaf("reports", "Cash Flows", "Statement of Cash Flows report (pre-selected)", "cash-flow"),
    ];
    const extra: Array<NavLeaf | NavDivider> = [];
    if (canWormVerify(data)) extra.push(leaf("worm", "WORM & Backups", "WORM archival & backups"));
    if (canSubledgers(data) && canAiRead(data)) extra.push(leaf("ai", "AI Assistant", "Optional AI review, Q&A & checklist"));
    if (extra.length > 0) reportItems.push({ divider: true }, ...extra);
    groups.push({ id: "reports", label: "Reports", icon: "reports", title: "Reports, WORM & AI", items: reportItems });
  }
  const optionalGroups = optionalNavGroups(data);
  if (optionalGroups.length > 0) {
    const portfolio = optionalGroups.filter((group: any) => group.id === "portfolio");
    const rest = optionalGroups.filter((group: any) => group.id !== "portfolio");
    const reportIndex = groups.findIndex((group) => group.id === "reports");
    const insertAt = reportIndex >= 0 ? reportIndex : groups.length;
    if (rest.length > 0) groups.splice(insertAt, 0, ...rest);
    if (portfolio.length > 0) groups.splice(Math.min(1, groups.length), 0, ...portfolio);
  }
  const verticalGroups = verticalNavGroups(data as any);
  if (verticalGroups.length > 0) {
    const insertAt = groups.findIndex((group) => group.id === "reports");
    if (insertAt >= 0) groups.splice(insertAt, 0, ...(verticalGroups as unknown as NavGroup[]));
    else groups.push(...(verticalGroups as unknown as NavGroup[]));
  }
  return groups;
}

function closeAllMenus(): void {
  document.querySelectorAll<HTMLElement>(".sa-menu[data-open='true']").forEach((menu) => {
    menu.dataset.open = "false";
    const trigger = menu.querySelector<HTMLElement>(".sa-menu__trigger, .sa-tool-menu__trigger");
    trigger?.setAttribute("aria-expanded", "false");
  });
  document.querySelectorAll<HTMLElement>(".sa-company-menu").forEach((menu) => {
    menu.hidden = true;
  });
  document.querySelectorAll<HTMLElement>("#sa-active-company").forEach((chip) => {
    chip.setAttribute("aria-expanded", "false");
  });
}

function closeDrawer(): void {
  if (navHost) navHost.classList.remove("is-open");
  document.documentElement.dataset.drawer = "closed";
  navToggleEl?.setAttribute("aria-expanded", "false");
}

function closeAllDialogs(): void {
  closeOpenFormDialogs();
  closeSettingsDialog();
  document.querySelectorAll<HTMLDialogElement>("dialog[open]").forEach((dialog) => {
    try {
      dialog.close();
    } catch {
      // ignore
    }
    dialog.remove();
  });
}

function handleMenuTrigger(event: MouseEvent, menu: HTMLElement, trigger: HTMLElement): void {
  event.stopPropagation();
  const mode = document.documentElement.dataset.navMode ?? "dropdown";
  if (mode === "dropdown") {
    const wasOpen = menu.dataset.open === "true";
    closeAllMenus();
    menu.dataset.open = wasOpen ? "false" : "true";
    trigger.setAttribute("aria-expanded", wasOpen ? "false" : "true");
    if (!wasOpen) {
      const first = menu.querySelector<HTMLElement>(".sa-menu__item");
      if (first && event.detail === 0) first.focus();
    }
    return;
  }
  // Sidebar/drawer variants: collapsible groups. On a collapsed icon rail,
  // expanding the sidebar first makes the group readable.
  if (mode === "sidebar" && document.documentElement.dataset.sidebar === "collapsed") {
    toggleSidebar(false);
    menu.dataset.collapsed = "false";
    trigger.setAttribute("aria-expanded", "true");
    return;
  }
  const collapsed = menu.dataset.collapsed === "true";
  menu.dataset.collapsed = collapsed ? "false" : "true";
  trigger.setAttribute("aria-expanded", collapsed ? "true" : "false");
}

function renderNav(): void {
  if (!navHost || !session) return;
  const groups = navSpec(session);
  const children: HTMLElement[] = [];
  for (const group of groups) {
    if (group.direct && group.screen) {
      const screen = group.screen;
      const active = currentScreen === screen;
      children.push(
        h(
          "button",
          {
            type: "button",
            class: "sa-nav__direct",
            "data-screen": screen,
            title: group.title ?? group.label,
            ...(active ? { "aria-current": "page" } : {}),
            onclick: () => {
              closeAllMenus();
              closeDrawer();
              navigate(screen);
            },
          },
          h("span", { class: "sa-menu__icon" }, icon(group.icon)),
          h("span", { class: "sa-nav-label" }, group.label),
        ),
      );
      continue;
    }
    const trigger = h(
      "button",
      {
        type: "button",
        class: "sa-menu__trigger",
        "data-menu-trigger": group.id,
        "aria-haspopup": "menu",
        "aria-expanded": "false",
        title: group.title ?? group.label,
      },
      h("span", { class: "sa-menu__icon" }, icon(group.icon)),
      h("span", { class: "sa-menu__label" }, group.label),
      h("span", { class: "sa-menu__caret", "aria-hidden": "true" }, "▾"),
    ) as HTMLButtonElement;
    const panel = h("div", { class: "sa-menu__panel", role: "menu", "data-menu-panel": group.id });
    for (const item of group.items ?? []) {
      if ("divider" in item) {
        panel.appendChild(h("div", { class: "sure-menu__divider", role: "separator" }));
        continue;
      }
      const active = !item.report && currentScreen === item.screen;
      const button = h(
        "button",
        {
          type: "button",
          role: "menuitem",
          class: "sa-menu__item",
          "data-screen": item.screen,
          ...(item.report ? { "data-report-link": item.report } : {}),
          title: item.title,
          ...(active ? { "aria-current": "page" } : {}),
          onclick: () => {
            closeAllMenus();
            closeDrawer();
            if (item.report) {
              requestReportPreset(item.report);
              navigate("reports");
            } else {
              navigate(item.screen);
            }
          },
        },
        h("span", { class: "sa-nav-label" }, item.label),
      );
      panel.appendChild(button);
    }
    const menu = h("div", { class: "sa-menu", "data-menu": group.id }, trigger, panel) as HTMLElement;
    trigger.addEventListener("click", (event) => handleMenuTrigger(event, menu, trigger));
    children.push(menu);
  }
  replaceChildren(navHost, ...children);
  navToggleEl?.setAttribute("aria-expanded", navHost.classList.contains("is-open") ? "true" : "false");
}

// ─────────────────────────────────────────────────────── Toolbar / menus
const QUICK_NEW_GROUPS = ["Sales / AR", "Purchases / AP", "Accounting", "Banking & AI"] as const;

interface QuickNewItem {
  kind: string;
  screen: string;
  label: string;
  group: (typeof QUICK_NEW_GROUPS)[number];
}

function quickNewItems(data: SessionData): QuickNewItem[] {
  const items: QuickNewItem[] = [];
  if (data.portalOnly) return items;
  const subledgers = canSubledgers(data) && canReportRead(data);
  // Sales / AR
  if (subledgers && canInvoiceManage(data)) {
    items.push({ kind: "invoice", screen: "invoices", label: "New Invoice", group: "Sales / AR" });
  }
  if (subledgers && canPaymentManage(data) && canJournalPost(data)) {
    items.push({ kind: "ar-payment", screen: "ar-payments", label: "Record Customer Payment", group: "Sales / AR" });
  }
  if (canCustomerManage(data) && canReportRead(data)) {
    items.push({ kind: "customer", screen: "customers", label: "New Customer", group: "Sales / AR" });
  }
  // Purchases / AP
  if (subledgers && canBillManage(data)) {
    items.push({ kind: "bill", screen: "bills", label: "New Bill", group: "Purchases / AP" });
  }
  if (subledgers && canPaymentManage(data)) {
    items.push({ kind: "payment-batch", screen: "payment-batches", label: "New Payment Batch", group: "Purchases / AP" });
  }
  if (canVendorManage(data) && canReportRead(data)) {
    items.push({ kind: "vendor", screen: "vendors", label: "New Vendor", group: "Purchases / AP" });
  }
  // Accounting
  if (canJournalDraft(data)) {
    items.push({ kind: "journal", screen: "journals", label: "New Journal Entry", group: "Accounting" });
  }
  if (canAccountManage(data)) {
    items.push({ kind: "account", screen: "accounts", label: "New Account", group: "Accounting" });
  }
  if (canPeriodManage(data)) {
    items.push({ kind: "period", screen: "periods", label: "Open Period", group: "Accounting" });
  }
  if (subledgers && canBudgetManage(data)) {
    items.push({ kind: "budget", screen: "budgets", label: "New Budget", group: "Accounting" });
  }
  if (subledgers && isAdvancedGlEnabled(data) && canFxManage(data)) {
    items.push({ kind: "fx", screen: "fx", label: "Set FX Rate", group: "Accounting" });
  }
  // Banking & AI
  if (subledgers && canBankManage(data)) {
    items.push({ kind: "bank-import", screen: "bank", label: "Import Bank Statement", group: "Banking & AI" });
  }
  if (canSubledgers(data) && canAiRead(data) && canAiManage(data)) {
    items.push({ kind: "ai-ingest", screen: "ai", label: "Ingest Document (AI)", group: "Banking & AI" });
  }
  items.push(...optionalQuickNewItems(data));
  return items;
}

function runQuickNew(item: QuickNewItem): void {
  closeAllMenus();
  closeDrawer();
  requestFormOpen(item.kind);
  navigate(item.screen);
}

function openQuickNewSheet(): void {
  if (!session) return;
  closeAllMenus();
  const items = quickNewItems(session);
  const dialog = h("dialog", {
    id: "sa-quick-new-sheet",
    class: "sure-dialog sa-sheet sa-quick-new-sheet",
    "aria-labelledby": "sa-quick-new-title",
  }) as HTMLDialogElement;
  const close = (): void => {
    try {
      if (dialog.open) dialog.close();
    } catch {
      // ignore
    }
    dialog.remove();
  };
  const body = h("div", { class: "sa-sheet__items" });
  if (items.length === 0) {
    body.appendChild(h("p", { class: "sa-muted" }, "No quick actions are available for this role."));
  }
  for (const item of items) {
    body.appendChild(
      h(
        "button",
        {
          type: "button",
          class: "btn-secondary sa-sheet__item",
          "data-quick-new": item.kind,
          onclick: () => {
            close();
            runQuickNew(item);
          },
        },
        item.label,
      ),
    );
  }
  replaceChildren(
    dialog,
    h(
      "div",
      { class: "sure-dialog__header" },
      h("span", { id: "sa-quick-new-title", class: "sure-dialog__title" }, "Quick New"),
      h("button", { type: "button", class: "sure-dialog__close", "aria-label": "Close", onclick: close }, "×"),
    ),
    h("div", { class: "sure-dialog__body" }, body),
  );
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    close();
  });
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) close();
  });
  dialog.addEventListener("close", () => dialog.remove());
  document.body.appendChild(dialog);
  try {
    dialog.showModal();
  } catch {
    dialog.setAttribute("open", "");
  }
}

function openSettingsModal(initialSection?: string): void {
  if (!session || !stores) return;
  const ctx = createContext();
  openSettingsDialog(ctx, initialSection ? { initialSection } : {});
}

function goReports(): void {
  if (!session) return;
  closeAllMenus();
  if (!canReportRead(session)) {
    notify("error", "Reports require report:read for this role.");
    return;
  }
  navigate("reports");
}

function goPrintOrReports(): void {
  if (!session) return;
  closeAllMenus();
  if (!canReportRead(session)) {
    notify("error", "Reports require report:read for this role.");
    return;
  }
  if (currentPrintHandler && currentPrintHandler()) return;
  if (currentScreen === "reports") return;
  navigate("reports");
}

function goAi(): void {
  if (!session) return;
  closeAllMenus();
  if (!(canSubledgers(session) && canAiRead(session))) return;
  navigate("ai");
}

function goWorm(): void {
  if (!session) return;
  closeAllMenus();
  if (!canWormVerify(session)) return;
  navigate("worm");
}

function setBadge(el: HTMLElement | null, count: number): void {
  if (!el) return;
  el.textContent = String(count);
  el.hidden = count <= 0;
}

async function refreshBadges(): Promise<void> {
  if (!session) return;
  const active = session;
  if (active.portalOnly) return;
  if (canSubledgers(active) && canAiRead(active) && (aiBadgeEl || bottomAiBadgeEl)) {
    try {
      const data = await api<{ proposals?: Array<Record<string, any>> }>("/api/ai/proposals");
      const count = (data.proposals ?? []).filter((proposal) => proposal.status === "pending").length;
      if (session === active) {
        setBadge(aiBadgeEl, count);
        setBadge(bottomAiBadgeEl, count);
      }
    } catch {
      // module disabled / not authorized: badge stays hidden
    }
  }
  if (canWormVerify(active) && wormBadgeEl) {
    try {
      const status = await api<Record<string, any>>("/api/worm/status");
      const pending = Number(status.pending ?? 0) || 0;
      if (session === active) setBadge(wormBadgeEl, pending);
    } catch {
      // WORM unavailable for this scope
    }
  }
}

function toolbarPanel(items: QuickNewItem[]): HTMLElement {
  const panel = h("div", {
    class: "sa-menu__panel sa-menu__panel--toolbar sa-tool-menu__panel sa-quick-new-panel",
    role: "menu",
  });
  if (items.length === 0) {
    panel.appendChild(h("p", { class: "sa-muted sa-tool-menu__empty" }, "No quick actions are available for this role."));
  }
  for (const group of QUICK_NEW_GROUPS) {
    const groupItems = items.filter((item) => item.group === group);
    if (groupItems.length === 0) continue;
    const column = h(
      "div",
      { class: "sa-quick-new__column", role: "group", "aria-label": group, "data-quick-group": group },
      h("h3", { class: "sa-quick-new__heading" }, group),
      ...groupItems.map((item) =>
        h(
          "button",
          {
            type: "button",
            role: "menuitem",
            class: "sa-menu__item",
            "data-quick-new": item.kind,
            onclick: () => runQuickNew(item),
          },
          item.label,
        ),
      ),
    );
    panel.appendChild(column);
  }
  return panel;
}

function themeToolbarMenu(): { menu: HTMLElement; sync: () => void } {
  const trigger = h(
    "button",
    {
      id: "sa-toolbar-theme",
      type: "button",
      class: "sa-tool-btn sa-tool-menu__trigger",
      "aria-haspopup": "menu",
      "aria-expanded": "false",
      "aria-label": "Theme & skin",
      title: "Theme & skin",
    },
    icon("theme"),
  ) as HTMLButtonElement;
  const panel = h("div", {
    class: "sa-menu__panel sa-menu__panel--toolbar sa-tool-menu__panel sa-theme-menu__panel",
    role: "menu",
  });
  const themeButtons = new Map<string, HTMLButtonElement>();
  const skinButtons = new Map<string, HTMLButtonElement>();
  for (const theme of THEMES) {
    const button = h(
      "button",
      {
        type: "button",
        role: "menuitem",
        class: "sa-menu__item",
        "data-theme-choice": theme,
        onclick: (event: MouseEvent) => {
          event.stopPropagation();
          setPreference("theme", theme);
          sync();
        },
      },
      theme,
    ) as HTMLButtonElement;
    themeButtons.set(theme, button);
    panel.appendChild(button);
  }
  panel.appendChild(h("div", { class: "sure-menu__divider", role: "separator" }));
  for (const skin of SKIN_OPTIONS) {
    const button = h(
      "button",
      {
        type: "button",
        role: "menuitem",
        class: "sa-menu__item",
        "data-skin-choice": skin.id,
        onclick: (event: MouseEvent) => {
          event.stopPropagation();
          setPreference("skin", skin.id);
          sync();
        },
      },
      skin.name,
    ) as HTMLButtonElement;
    skinButtons.set(skin.id, button);
    panel.appendChild(button);
  }
  const sync = (): void => {
    const prefs = getPresentation();
    for (const [theme, button] of themeButtons) {
      if (theme === prefs.theme) button.setAttribute("aria-current", "true");
      else button.removeAttribute("aria-current");
    }
    for (const [skin, button] of skinButtons) {
      if (skin === prefs.skin) button.setAttribute("aria-current", "true");
      else button.removeAttribute("aria-current");
    }
  };
  sync();
  const menu = h("div", { class: "sa-menu sa-tool-menu", "data-menu": "theme" }, trigger, panel) as HTMLElement;
  trigger.addEventListener("click", (event) => {
    event.stopPropagation();
    const wasOpen = menu.dataset.open === "true";
    closeAllMenus();
    sync();
    menu.dataset.open = wasOpen ? "false" : "true";
    trigger.setAttribute("aria-expanded", wasOpen ? "false" : "true");
  });
  return { menu, sync };
}

function renderToolbar(): void {
  if (!toolbarHost || !session) return;
  const data = session;
  const children: HTMLElement[] = [];
  if (data.portalOnly) {
    children.push(
      h(
        "button",
        {
          id: "sa-portal-security",
          type: "button",
          class: "sa-tool-btn",
          title: "Account security",
          "aria-label": "Account security",
          onclick: () => openSettingsModal("security-mfa"),
        },
        icon("gear"),
      ),
    );
    if (data.authActive) {
      children.push(
        h(
          "button",
          {
            id: "sa-portal-logout",
            type: "button",
            class: "sa-tool-btn",
            title: "Sign out",
            "aria-label": "Sign out",
            onclick: () => void logout(),
          },
          icon("logout"),
        ),
      );
    }
    replaceChildren(toolbarHost, ...children);
    return;
  }
  const items = quickNewItems(data);

  const newTrigger = h(
    "button",
    {
      id: "sa-toolbar-new",
      type: "button",
      class: "sa-tool-btn sa-tool-menu__trigger",
      "aria-haspopup": "menu",
      "aria-expanded": "false",
      "aria-label": "Quick New (Alt+N)",
      title: "Quick New (Alt+N)",
    },
    icon("plus"),
  ) as HTMLButtonElement;
  quickNewMenuEl = h("div", { class: "sa-menu sa-tool-menu", "data-menu": "quick-new" }, newTrigger, toolbarPanel(items)) as HTMLElement;
  newTrigger.addEventListener("click", (event) => {
    event.stopPropagation();
    const wasOpen = quickNewMenuEl?.dataset.open === "true";
    closeAllMenus();
    if (quickNewMenuEl) quickNewMenuEl.dataset.open = wasOpen ? "false" : "true";
    newTrigger.setAttribute("aria-expanded", wasOpen ? "false" : "true");
  });
  children.push(quickNewMenuEl);

  if (canReportRead(data)) {
    children.push(
      h(
        "button",
        {
          id: "sa-toolbar-reports",
          type: "button",
          class: "sa-tool-btn",
          title: "Reports / Print (Alt+P)",
          "aria-label": "Reports / Print (Alt+P)",
          onclick: goReports,
        },
        icon("printer"),
      ),
    );
  }

  if (canSubledgers(data) && canAiRead(data)) {
    aiBadgeEl = h("span", { id: "sa-ai-badge", class: "sure-menu__badge", hidden: true }, "0") as HTMLElement;
    children.push(
      h(
        "button",
        {
          id: "sa-toolbar-ai",
          type: "button",
          class: "sa-tool-btn",
          title: "AI & Approvals (Alt+A)",
          "aria-label": "AI & Approvals (Alt+A)",
          onclick: goAi,
        },
        icon("sparkle"),
        aiBadgeEl,
      ),
    );
  } else {
    aiBadgeEl = null;
  }

  if (canWormVerify(data)) {
    wormBadgeEl = h("span", { id: "sa-worm-badge", class: "sure-menu__badge", hidden: true }, "0") as HTMLElement;
    children.push(
      h(
        "button",
        {
          id: "sa-toolbar-worm",
          type: "button",
          class: "sa-tool-btn",
          title: "WORM (Alt+W)",
          "aria-label": "WORM (Alt+W)",
          onclick: goWorm,
        },
        icon("shield"),
        wormBadgeEl,
      ),
    );
  } else {
    wormBadgeEl = null;
  }

  const themeMenu = themeToolbarMenu();
  themeMenuSync = themeMenu.sync;
  children.push(
    h("span", { class: "sure-menu__divider sa-toolbar__divider", role: "separator" }),
    themeMenu.menu,
    h(
      "button",
      {
        id: "sa-toolbar-settings",
        type: "button",
        class: "sa-tool-btn",
        title: "Settings (Alt+,)",
        "aria-label": "Settings (Alt+,)",
        onclick: () => openSettingsModal(),
      },
      icon("gear"),
    ),
  );

  if (data.authActive) {
    children.push(
      h(
        "button",
        {
          id: "sa-toolbar-logout",
          type: "button",
          class: "sa-tool-btn",
          title: "Sign out (⎋)",
          "aria-label": "Sign out (⎋)",
          onclick: () => void logout(),
        },
        icon("logout"),
      ),
    );
  }
  replaceChildren(toolbarHost, ...children);
}

function renderBottomBar(): void {
  if (!bottomBarHost || !session) return;
  const data = session;
  if (data.portalOnly) {
    bottomBarHost.hidden = true;
    replaceChildren(bottomBarHost);
    return;
  }
  bottomBarHost.hidden = false;
  const children: HTMLElement[] = [];
  const bottomButton = (
    id: string,
    iconName: string,
    label: string,
    onclick: () => void,
    badge?: HTMLElement | null,
  ): HTMLElement =>
    h(
      "button",
      { id, type: "button", class: "sa-bottom-btn", onclick },
      icon(iconName, 20),
      h("span", { class: "sa-bottom-btn__label" }, label),
      badge ?? null,
    );

  children.push(bottomButton("sa-bottom-overview", "overview", "Overview", () => {
    closeDrawer();
    navigate("overview");
  }));
  children.push(bottomButton("sa-bottom-new", "plus", "New", () => openQuickNewSheet()));
  if (canReportRead(data)) {
    children.push(bottomButton("sa-bottom-reports", "printer", "Reports", () => goReports()));
  }
  if (canSubledgers(data) && canAiRead(data)) {
    bottomAiBadgeEl = h("span", { id: "sa-bottom-ai-badge", class: "sure-menu__badge", hidden: true }, "0") as HTMLElement;
    children.push(bottomButton("sa-bottom-ai", "sparkle", "AI", () => goAi(), bottomAiBadgeEl));
  } else {
    bottomAiBadgeEl = null;
  }
  children.push(bottomButton("sa-bottom-settings", "gear", "Settings", () => openSettingsModal()));
  replaceChildren(bottomBarHost, ...children);
}

// ──────────────────────────────────────────────────────────────── Dialogs
// Shared native <dialog> primitives live in ./dialogs.ts; confirmations below
// never call window.confirm.

// ────────────────────────────────────────────────────────────── Shell state
function disposeShellListeners(): void {
  if (docClickHandler) document.removeEventListener("click", docClickHandler, true);
  if (docKeyHandler) document.removeEventListener("keydown", docKeyHandler);
  if (presentationHandler) window.removeEventListener("sa:presentation", presentationHandler);
  if (portalHashHandler) window.removeEventListener("hashchange", portalHashHandler);
  docClickHandler = null;
  docKeyHandler = null;
  presentationHandler = null;
  portalHashHandler = null;
  themeMenuSync = null;
  while (shellSubscriptions.length > 0) {
    const unsub = shellSubscriptions.pop();
    try {
      unsub?.();
    } catch {
      // ignore
    }
  }
  statusUnsubscribe?.();
  statusUnsubscribe = null;
}

function installShellListeners(): void {
  portalHashHandler = () => {
    if (!session?.portalOnly) return;
    const raw = window.location.hash.replace(/^#\/?/, "");
    let requested = "";
    try {
      requested = decodeURIComponent(raw);
    } catch {
      requested = "";
    }
    const home = portalHomeScreen(session as any);
    if (!requested || !isVerticalPortalScreen(session as any, requested)) {
      try {
        if (home) window.history.replaceState(null, "", `#${home}`);
      } catch {
        // ignore history failures
      }
      if (home) navigate(home);
      return;
    }
    navigate(requested);
  };
  window.addEventListener("hashchange", portalHashHandler);
  docClickHandler = (event: MouseEvent) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const insideMenu = target.closest(".sa-menu, .sa-company-switcher");
    if (!insideMenu) closeAllMenus();
    if (document.documentElement.dataset.drawer === "open") {
      if (!target.closest("#sa-nav") && !target.closest("#sa-nav-toggle")) closeDrawer();
    }
  };
  document.addEventListener("click", docClickHandler, true);

  docKeyHandler = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      if (document.querySelector("dialog[open]")) return; // native dialog handles cancel
      const active = event.target instanceof HTMLElement ? event.target : null;
      const activeMenu = active?.closest<HTMLElement>(".sa-menu") ?? null;
      closeAllMenus();
      closeDrawer();
      if (activeMenu) {
        activeMenu.querySelector<HTMLElement>(".sa-menu__trigger, .sa-tool-menu__trigger")?.focus();
      }
      return;
    }
    // Modal <dialog>s own all keys (shortcuts/menu nav must not close dirty
    // forms or stack sheets while a modal is open). A slide-over detail drawer
    // is read-only, so Alt+P (print) remains available from a selected row;
    // every other shortcut/menu key is ignored while the drawer is open.
    const openDialogs = Array.from(document.querySelectorAll("dialog[open]"));
    const blockingModal = openDialogs.some((dialog) => !dialog.classList.contains("sure-drawer"));
    if (blockingModal) return;
    if (isEditableTarget(event.target)) return;
    if (event.altKey && !event.ctrlKey && !event.metaKey) {
      const key = event.key.toLowerCase();
      if (key === "p") {
        event.preventDefault();
        goPrintOrReports();
        return;
      }
      if (openDialogs.length > 0) return;
      if (key === "n") {
        event.preventDefault();
        if (document.documentElement.dataset.device === "phone") openQuickNewSheet();
        else if (quickNewMenuEl) {
          const trigger = quickNewMenuEl.querySelector<HTMLElement>(".sa-tool-menu__trigger");
          const wasOpen = quickNewMenuEl.dataset.open === "true";
          closeAllMenus();
          quickNewMenuEl.dataset.open = wasOpen ? "false" : "true";
          trigger?.setAttribute("aria-expanded", wasOpen ? "false" : "true");
        }
        return;
      }
      if (key === "a") {
        event.preventDefault();
        goAi();
        return;
      }
      if (key === "w") {
        event.preventDefault();
        goWorm();
        return;
      }
      if (key === "," || event.code === "Comma") {
        event.preventDefault();
        openSettingsModal();
        return;
      }
    }
    if (openDialogs.length > 0) return;
    // Arrow/Home/End keyboard navigation inside a dropdown menu.
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (!target) return;
    const menu = target.closest<HTMLElement>(".sa-menu");
    if (!menu) return;
    const items = Array.from(menu.querySelectorAll<HTMLElement>(".sa-menu__item"));
    if (items.length === 0) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Home" || event.key === "End") {
      if (
        (target.classList.contains("sa-menu__trigger") || target.classList.contains("sa-tool-menu__trigger")) &&
        event.key === "ArrowDown"
      ) {
        if (menu.dataset.open !== "true") target.click();
        items[0]?.focus();
        event.preventDefault();
        return;
      }
      const index = items.indexOf(target);
      if (index !== -1) {
        event.preventDefault();
        let next = index;
        if (event.key === "ArrowDown") next = (index + 1) % items.length;
        else if (event.key === "ArrowUp") next = (index - 1 + items.length) % items.length;
        else if (event.key === "Home") next = 0;
        else next = items.length - 1;
        items[next]?.focus();
      }
    }
  };
  document.addEventListener("keydown", docKeyHandler);

  presentationHandler = () => {
    closeAllMenus();
    themeMenuSync?.();
  };
  window.addEventListener("sa:presentation", presentationHandler);
  shellSubscriptions.push(pushBus.subscribe("ai", () => void refreshBadges()));
  shellSubscriptions.push(pushBus.subscribe("worm", () => void refreshBadges()));
}

function screenTitle(name: string): string {
  return SCREEN_TITLES[name] ?? optionalScreenTitle(name) ?? verticalScreenTitle(name) ?? name;
}

function updateTitle(): void {
  if (currentTitleEl) currentTitleEl.textContent = screenTitle(currentScreen);
}

function renderAuth(): void {
  disposeScreen();
  disposeShellListeners();
  const formHost = h("div");
  const errorHost = h("p", { class: "sure-form__error", role: "alert" });
  const switchButtons: HTMLElement[] = [
    h(
      "button",
      {
        type: "button",
        class: authMode === "login" ? "btn-primary" : "btn-secondary",
        "aria-pressed": authMode === "login" ? "true" : "false",
        onclick: () => {
          authMode = "login";
          renderAuth();
        },
      },
      "Sign in",
    ),
  ];
  if (session?.registrationOpen) {
    switchButtons.push(
      h(
        "button",
        {
          type: "button",
          class: authMode === "register" ? "btn-primary" : "btn-secondary",
          "aria-pressed": authMode === "register" ? "true" : "false",
          onclick: () => {
            authMode = "register";
            renderAuth();
          },
        },
        "Register",
      ),
    );
  }
  replaceChildren(
    appRoot,
    h(
      "main",
      { class: "sa-auth" },
      h("h1", null, "sure-accounting"),
      h("div", { class: "sa-auth__switch", role: "group", "aria-label": "Authentication" }, ...switchButtons),
      formHost,
      errorHost,
    ),
  );

  if (authMode === "mfa") {
    mountForm(formHost, renderForm, mfaSpec(), {
      initial: { code: "" },
      submitLabel: "Verify MFA",
      onSubmit: async (values) => {
        try {
          const data = await api<SessionData>("/api/auth/mfa/verify", {
            method: "POST",
            body: { code: val(values, "code") },
          });
          if (data.authenticated) await enterApp(data);
          else errorHost.textContent = "MFA verification did not complete.";
        } catch (error) {
          errorHost.textContent = errorMessage(error);
          throw error;
        }
      },
    });
    return;
  }

  if (authMode === "register") {
    mountForm(formHost, renderRegisterForm, registerSpec(), {
      initial: { displayName: "", email: "", password: "" },
      submitLabel: "Create owner account",
      onSubmit: async (values) => {
        try {
          const data = await api<SessionData>("/api/auth/register", {
            method: "POST",
            body: {
              email: val(values, "email"),
              password: values.password ?? "",
              displayName: val(values, "displayName"),
            },
          });
          if (data.authenticated) await enterApp(data);
          else errorHost.textContent = "Registration did not return a session.";
        } catch (error) {
          errorHost.textContent = errorMessage(error);
          throw error;
        }
      },
    });
    return;
  }

  mountForm(formHost, renderLoginForm, loginSpec(), {
    initial: { email: "", password: "" },
    submitLabel: "Sign in",
    onSubmit: async (values) => {
      try {
        const data = await api<SessionData>("/api/auth/login", {
          method: "POST",
          body: { email: val(values, "email"), password: values.password ?? "" },
          headers: sessionHeadersForRememberedCompany(),
        });
        if (data.authenticated) {
          await enterApp(data);
        } else if (data.mfaRequired) {
          authMode = "mfa";
          renderAuth();
        } else {
          errorHost.textContent = "Login did not return a session.";
        }
      } catch (error) {
        errorHost.textContent = errorMessage(error);
        throw error;
      }
    },
  });
}

function shouldLoadCoreStores(data: SessionData): boolean {
  if (data.portalOnly) return false;
  return !data.authActive || canReportRead(data) || canJournalDraft(data);
}

async function reloadCoreStores(): Promise<void> {
  if (!stores) return;
  if (session?.portalOnly) return;
  if (session && !shouldLoadCoreStores(session)) return;
  const tasks: Array<Promise<unknown>> = [
    stores.accounts.fetch().catch(() => undefined),
    stores.transactions.fetch().catch(() => undefined),
    stores.periods.fetch().catch(() => undefined),
  ];
  if (session && canWormVerify(session)) tasks.push(stores.worm.fetch().catch(() => undefined));
  await Promise.all(tasks);
}

async function enterApp(data: SessionData): Promise<void> {
  const seq = ++sessionSeq;
  session = data;
  rememberProductionCompany(data);
  rememberActiveCompany(data);
  currentScreen = data.portalOnly ? (portalHomeScreen(data as any) ?? "overview") : "overview";
  clearWorkbenchCaches();
  setActiveScope(data.activeCompanyId, data.activeBookId);
  setCsrfToken(data.csrfToken);
  clearConflictBanner();
  pushBus.clearHandlers();
  stores = createStores(pushBus);
  if (shouldLoadCoreStores(data)) {
    try {
      await Promise.all([stores.accounts.fetch(), stores.transactions.fetch(), stores.periods.fetch()]);
    } catch (error) {
      if (seq === sessionSeq) notify("error", errorMessage(error));
    }
  }
  if (seq !== sessionSeq) return;
  renderShell();
  pushBus.connect({ companyId: data.activeCompanyId ?? "", bookId: data.activeBookId ?? "" });
}

function createContext(): ScreenContext {
  return {
    session: session!,
    stores: stores!,
    onCleanup: (fn) => currentCleanup.push(fn),
    navigate,
    logout,
    refreshSession,
    refreshWorkspace,
    setActiveCompany,
    resync: async (error, refresh) => {
      showConflictBanner(
        `Conflict detected (409): ${errorMessage(error)} Resynced to the latest server state.`,
      );
      notify("error", "Conflict detected — data was resynced.");
      await refresh();
      return true;
    },
    subscribePush: (entityType, handler) => pushBus.subscribe(entityType, () => handler()),
  };
}

function buildScreen(name: string, ctx: ScreenContext): ScreenHandle {
  switch (name) {
    case "overview":
      return overviewScreen(ctx);
    case "accounts":
      return accountsScreen(ctx);
    case "journals":
      return journalsScreen(ctx);
    case "register":
      return registerScreen(ctx);
    case "trial-balance":
      return trialBalanceScreen(ctx);
    case "reports":
      return reportsScreen(ctx);
    case "periods":
      return periodsScreen(ctx);
    case "gnucash":
      return gnucashScreen(ctx);
    case "quickbooks":
      return quickbooksScreen(ctx);
    case "worm":
      return wormScreen(ctx);
    case "customers":
      return contactsScreen(ctx, "customer");
    case "vendors":
      return contactsScreen(ctx, "vendor");
    case "invoices":
      return invoicesScreen(ctx);
    case "bills":
      return billsScreen(ctx);
    case "ar-payments":
      return arPaymentsScreen(ctx);
    case "payment-batches":
      return paymentBatchesScreen(ctx);
    case "ar-aging":
      return agingScreen(ctx, "ar");
    case "ap-aging":
      return agingScreen(ctx, "ap");
    case "vendor-tax":
      return vendorTaxScreen(ctx);
    case "bank":
      return bankScreen(ctx);
    case "budgets":
      return budgetsScreen(ctx);
    case "scheduled":
      return scheduledScreen(ctx);
    case "fx":
      return fxScreen(ctx);
    case "ai":
      return aiScreen(ctx);
    case "settings":
      return overviewScreen(ctx);
    default: {
      const vertical = verticalScreenHandle(name, ctx);
      if (vertical) return vertical;
      return buildOptionalScreen(name, ctx) ?? overviewScreen(ctx);
    }
  }
}

function navigate(name: string): void {
  if (!session || !stores || !mainHost) return;
  if (name === "settings") {
    if (session.portalOnly) {
      openSettingsModal("security-mfa");
      return;
    }
    navigate("overview");
    openSettingsModal();
    return;
  }
  if (session.portalOnly) {
    if (!isVerticalPortalScreen(session as any, name)) {
      const home = portalHomeScreen(session as any);
      if (!home) {
        disposeScreen();
        replaceChildren(mainHost, h("p", { class: "sa-muted" }, "No vertical portal screens are available."));
        closeDrawer();
        renderNav();
        updateTitle();
        return;
      }
      name = home;
    }
  } else if (!canAccessScreen(session, name)) {
    name = "overview";
  }
  disposeScreen();
  currentScreen = name;
  if (session.portalOnly) {
    try {
      const desired = `#${name}`;
      if (window.location.hash !== desired) window.history.replaceState(null, "", desired);
    } catch {
      // history may be unavailable in non-browser tests
    }
  }
  const ctx = createContext();
  const handle = buildScreen(name, ctx);
  currentPrintHandler = handle.print ?? null;
  replaceChildren(mainHost, handle.element);
  closeDrawer();
  renderNav();
  updateTitle();
  renderDemoBanner();
  void refreshBadges();
}

function disposeScreen(): void {
  closeOpenFormDialogs();
  currentPrintHandler = null;
  for (const fn of currentCleanup) {
    try {
      fn();
    } catch {
      // ignore cleanup failures
    }
  }
  currentCleanup = [];
}

// ─────────────────────────────────────────────────── Demo banner / meta
function renderDemoBanner(): void {
  if (!demoBannerHost || !session) return;
  if (session.portalOnly) {
    replaceChildren(demoBannerHost);
    return;
  }
  if (!isDemoSession(session)) {
    replaceChildren(demoBannerHost);
    return;
  }
  const productionId = productionCompanyId(session);
  const production = (session.companies ?? []).find((company) => company.id === productionId);
  const returnButton = h(
    "button",
    {
      id: "sa-demo-return",
      type: "button",
      class: "sa-demo-strip__link",
      disabled: !productionId,
      onclick: async () => {
        if (!productionId) return;
        await setActiveCompany(productionId);
      },
    },
    productionId ? `Switch to ${production?.name ?? "production"}` : "No production company",
  );
  const settingsButton = h(
    "button",
    {
      id: "sa-demo-settings",
      type: "button",
      class: "sa-demo-strip__link",
      onclick: () => openSettingsModal("example-company"),
    },
    "Demo settings",
  );
  replaceChildren(
    demoBannerHost,
    h(
      "div",
      { id: "sa-demo-banner", class: "sa-demo-strip", role: "status" },
      h("span", { class: "sa-badge sa-badge--demo" }, "DEMO"),
      h(
        "span",
        {
          class: "sa-demo-strip__text",
          title: "All customers, vendors, tax IDs and transactions are fictional. Demo has no WORM actions.",
        },
        `${(activeCompany(session)?.name ?? "Demo company").replace(/\s*\(Demo & Training\)\s*$/i, "")} · Synthetic training data (no WORM)`,
      ),
      h(
        "span",
        { class: "sa-demo-strip__actions" },
        returnButton,
        settingsButton,
      ),
    ),
  );
}

function updateMeta(): void {
  if (!metaHost || !session) return;
  if (session.portalOnly) {
    const activePortal = activeCompany(session);
    replaceChildren(
      metaHost,
      h(
        "span",
        { id: "sa-portal-company", class: "sa-company-chip__name" },
        activePortal?.name ?? session.activeCompanyName ?? "Company",
      ),
      h("span", { class: "sa-user-email sa-muted" }, session.user?.email ?? ""),
    );
    return;
  }
  const active = activeCompany(session);
  const companyLabel = active?.name ?? session.activeCompanyName ?? "Default";
  const menu = h("div", { class: "sa-company-menu", role: "menu", hidden: true });
  const companies = Array.isArray(session.companies) ? session.companies : [];
  for (const company of companies) {
    const isActive = company.id === session.activeCompanyId;
    const label = `${company.name}${company.isDemo ? " [DEMO]" : ""}`;
    menu.appendChild(
      h(
        "button",
        {
          type: "button",
          role: "menuitem",
          class: "sa-menu__item sa-company-menu__item",
          "data-company-id": company.id,
          ...(isActive ? { "aria-current": "true" } : {}),
          onclick: async () => {
            closeAllMenus();
            if (isActive) return;
            try {
              await setActiveCompany(company.id);
            } catch (error) {
              notify("error", errorMessage(error));
            }
          },
        },
        label,
      ),
    );
  }
  if (active?.isDemo) {
    const productionId = productionCompanyId(session);
    if (productionId) {
      menu.appendChild(h("div", { class: "sure-menu__divider", role: "separator" }));
      const production = companies.find((company) => company.id === productionId);
      menu.appendChild(
        h(
          "button",
          {
            id: "sa-company-return",
            type: "button",
            role: "menuitem",
            class: "sa-menu__item",
            onclick: async () => {
              closeAllMenus();
              try {
                await setActiveCompany(productionId);
              } catch (error) {
                notify("error", errorMessage(error));
              }
            },
          },
          `Return to production company${production ? `: ${production.name}` : ""}`,
        ),
      );
    }
  }
  menu.appendChild(h("div", { class: "sure-menu__divider", role: "separator" }));
  menu.appendChild(
    h(
      "button",
      {
        type: "button",
        role: "menuitem",
        class: "sa-menu__item",
        onclick: () => {
          closeAllMenus();
          openSettingsModal("companies");
        },
      },
      "Manage companies…",
    ),
  );
  const chip = h(
    "button",
    {
      id: "sa-active-company",
      type: "button",
      class: "sa-company-chip",
      "data-company-id": session.activeCompanyId ?? "",
      "data-book-id": session.activeBookId ?? "",
      "data-demo": active?.isDemo ? "true" : "false",
      "aria-haspopup": "menu",
      "aria-expanded": "false",
      title: "Switch company",
    },
    h("span", { class: "sa-company-chip__name" }, companyLabel),
    active?.isDemo ? h("span", { class: "sa-badge sa-badge--demo" }, "DEMO") : null,
    h("span", { class: "sa-company-chip__caret", "aria-hidden": "true" }, "▾"),
  ) as HTMLButtonElement;
  chip.addEventListener("click", (event) => {
    event.stopPropagation();
    const wasOpen = !menu.hidden;
    closeAllMenus();
    menu.hidden = wasOpen;
    chip.setAttribute("aria-expanded", wasOpen ? "false" : "true");
  });

  const statusRaw = pushBus.status;
  const statusLabel = statusRaw === "connected" ? "Live" : statusRaw;
  const statusEl = h(
    "span",
    {
      id: "sa-connection-status",
      class: "sa-connection-status",
      "data-status": statusRaw,
      role: "status",
    },
    statusLabel,
  );
  replaceChildren(
    metaHost,
    h("div", { class: "sa-company-switcher" }, chip, menu),
    statusEl,
    h("span", { class: "sa-user-email sa-muted" }, session.user?.email ?? "local"),
  );
}

function portalSanitizedLogo(source: string): Element | null {
  try {
    const parsed = new DOMParser().parseFromString(source, "image/svg+xml");
    const root = parsed.documentElement;
    if (!root || root.tagName.toLowerCase() !== "svg") return null;
    for (const bad of Array.from(root.querySelectorAll("script, foreignObject, style, image, use"))) bad.remove();
    for (const node of [root, ...Array.from(root.querySelectorAll("*"))]) {
      for (const attr of Array.from(node.attributes)) {
        if (/^on/i.test(attr.name) || /javascript:|data:|vbscript:/i.test(attr.value)) {
          node.removeAttribute(attr.name);
        }
      }
    }
    root.setAttribute("role", "img");
    root.setAttribute("aria-label", "Company logo");
    return document.importNode(root, true);
  } catch {
    return null;
  }
}

async function hydratePortalBranding(brand: HTMLElement): Promise<void> {
  try {
    const data = await api<{ branding?: Record<string, any> }>("/api/branding");
    const branding = data.branding ?? {};
    const label = String(branding.displayName ?? branding.wordmark ?? "").trim();
    if (label) brand.textContent = label;
    if (branding.wordmark) brand.setAttribute("data-wordmark", String(branding.wordmark));
    if (branding.accentColor) brand.setAttribute("data-accent-color", String(branding.accentColor));
    if (typeof branding.logoSvg === "string" && branding.logoSvg.trim().length > 0) {
      const logo = portalSanitizedLogo(branding.logoSvg);
      if (logo) {
        const logoHost = h("span", { class: "sa-portal-logo" }, logo);
        brand.appendChild(logoHost);
      }
    }
  } catch {
    // branding is optional
  }
}

function renderShell(): void {
  if (!session || !stores) return;
  disposeScreen();
  disposeShellListeners();
  const priorSettings = document.getElementById("sa-settings-dialog") as HTMLDialogElement | null;
  const reopenSection = priorSettings && priorSettings.open ? priorSettings.dataset.section || null : null;
  if (priorSettings) {
    closeSettingsDialog();
    if (priorSettings.isConnected) priorSettings.remove();
  }

  navToggleEl = h(
    "button",
    {
      id: "sa-nav-toggle",
      type: "button",
      class: "sa-icon-btn sa-nav-toggle",
      "aria-label": "Open navigation",
      "aria-controls": "sa-nav",
      "aria-expanded": "false",
      onclick: () => {
        if (!navHost) return;
        const opening = !navHost.classList.contains("is-open");
        if (opening) {
          closeAllMenus();
          navHost.classList.add("is-open");
          document.documentElement.dataset.drawer = "open";
        } else {
          closeDrawer();
          return;
        }
        navToggleEl?.setAttribute("aria-expanded", "true");
      },
    },
    icon("menu"),
  ) as HTMLButtonElement;

  sidebarToggleEl = h(
    "button",
    {
      id: "sa-sidebar-toggle",
      type: "button",
      class: "sa-icon-btn sa-sidebar-toggle",
      "aria-label": "Collapse sidebar",
      title: "Collapse sidebar",
      "aria-expanded": "true",
      onclick: () => {
        const collapsed = toggleSidebar();
        sidebarToggleEl?.setAttribute("aria-expanded", collapsed ? "false" : "true");
        sidebarToggleEl?.setAttribute("title", collapsed ? "Expand sidebar" : "Collapse sidebar");
        sidebarToggleEl?.setAttribute("aria-label", collapsed ? "Expand sidebar" : "Collapse sidebar");
      },
    },
    icon("menu"),
  ) as HTMLButtonElement;

  const portalMode = Boolean(session.portalOnly);
  const brand = h(
    "h1",
    { class: "sa-brand", ...(portalMode ? { id: "sa-portal-brand" } : {}) },
    portalMode
      ? (activeCompany(session)?.name ?? session.activeCompanyName ?? "Vertical Portal")
      : "sure-accounting",
  );
  if (portalMode) void hydratePortalBranding(brand);
  currentTitleEl = h("span", { id: "sa-current-title", class: "sa-current-title sa-muted" });
  navHost = h("nav", { id: "sa-nav", class: "sa-nav", "aria-label": "Primary navigation" }) as HTMLElement;
  const headerBrand = h(
    "div",
    { class: "sa-header__brand" },
    navToggleEl,
    sidebarToggleEl,
    brand,
    currentTitleEl,
  );
  metaHost = h("div", { class: "sa-header__center sa-header__meta" }) as HTMLElement;
  toolbarHost = h("div", {
    class: "sa-header__end sa-toolbar",
    role: "toolbar",
    "aria-label": "Primary actions",
  }) as HTMLElement;
  const header = h("header", { class: "sa-header" }, headerBrand, navHost, metaHost, toolbarHost);

  demoBannerHost = h("div", { class: "sa-demo-banner-host" }) as HTMLElement;
  const banner = h("div", { id: "sa-conflict-banner", class: "sa-banner sa-banner--error", role: "alert" }) as HTMLElement;
  banner.hidden = true;
  const bannerStack = h("div", { class: "sa-banner-stack" }, demoBannerHost, banner);

  mainHost = h("main", { id: "sa-main", class: "sa-main" }) as HTMLElement;
  bottomBarHost = h("div", {
    id: "sa-bottom-bar",
    class: "sa-bottom-bar",
    role: "navigation",
    "aria-label": "Quick actions",
  }) as HTMLElement;
  const backdrop = h("div", { class: "sa-nav-backdrop", "aria-hidden": "true", onclick: closeDrawer });
  const licenseFooter =
    portalMode && session.licenses?.hasCopyleft === true
      ? h(
          "footer",
          { id: "sa-portal-license-footer", class: "sa-license-footer" },
          h("a", { href: "/legal/license" }, "License & Source"),
        )
      : null;
  const shell = h(
    "div",
    { class: "sa-shell" },
    header,
    bannerStack,
    mainHost,
    licenseFooter,
    bottomBarHost,
    backdrop,
  );
  replaceChildren(appRoot, shell);

  renderToolbar();
  renderBottomBar();
  renderNav();
  updateTitle();
  updateMeta();
  renderDemoBanner();
  installShellListeners();
  statusUnsubscribe = pushBus.onStatus(() => updateMeta());
  void refreshBadges();

  navigate(currentScreen);
  if (reopenSection) openSettingsModal(reopenSection);
}

async function applySession(
  data: SessionData,
  seq: number,
  options: { forceStores?: boolean } = {},
): Promise<void> {
  if (seq !== sessionSeq) return;
  if (!data.authenticated) {
    disposeShellListeners();
    disposeScreen();
    closeAllDialogs();
    session = data;
    stores = null;
    pushBus.close();
    pushBus.clearHandlers();
    authMode = data.mfaRequired ? "mfa" : "login";
    renderAuth();
    return;
  }
  const changedCompany =
    session?.activeCompanyId !== data.activeCompanyId || session?.activeBookId !== data.activeBookId;
  session = data;
  rememberProductionCompany(data);
  rememberActiveCompany(data);
  if (session.portalOnly) {
    if (!isVerticalPortalScreen(session as any, currentScreen)) {
      currentScreen = portalHomeScreen(session as any) ?? currentScreen;
    }
  } else if (!canAccessScreen(session, currentScreen)) {
    currentScreen = "overview";
  }
  if (changedCompany) {
    pushBus.clearHandlers();
    stores = createStores(pushBus);
  }
  if (changedCompany || options.forceStores) {
    clearWorkbenchCaches();
    setActiveScope(data.activeCompanyId, data.activeBookId);
    setCsrfToken(data.csrfToken);
    if (changedCompany) clearConflictBanner();
    await reloadCoreStores();
    if (seq !== sessionSeq) return;
  } else {
    setActiveScope(data.activeCompanyId, data.activeBookId);
    setCsrfToken(data.csrfToken);
  }
  if (seq !== sessionSeq) return;
  if (changedCompany) {
    pushBus.setScope({ companyId: data.activeCompanyId ?? "", bookId: data.activeBookId ?? "" });
  }
  renderShell();
}

async function refreshSession(): Promise<void> {
  const seq = ++sessionSeq;
  const data = await api<SessionData>("/api/session");
  if (seq !== sessionSeq) return;
  await applySession(data, seq);
}

async function refreshWorkspace(): Promise<void> {
  const seq = ++sessionSeq;
  const data = await api<SessionData>("/api/session");
  if (seq !== sessionSeq) return;
  await applySession(data, seq, { forceStores: true });
}

async function setActiveCompany(companyId: string): Promise<void> {
  const seq = ++sessionSeq;
  try {
    const data = await api<SessionData>("/api/session", { headers: { "x-company-id": companyId } });
    if (seq !== sessionSeq) return;
    await applySession(data, seq);
  } catch (error) {
    if (seq === sessionSeq) throw error;
  }
}

async function logout(): Promise<void> {
  const seq = ++sessionSeq;
  let freshCsrf = "";
  try {
    const data = await api<SessionData>("/api/auth/logout", { method: "POST", body: {} });
    freshCsrf = data.csrfToken ?? "";
  } catch {
    // clear local state even if the session was already gone
  }
  if (seq !== sessionSeq) return;
  disposeShellListeners();
  pushBus.close();
  pushBus.clearHandlers();
  closeAllDialogs();
  session = null;
  stores = null;
  disposeScreen();
  clearWorkbenchCaches();
  setActiveScope(null, null);
  setCsrfToken(freshCsrf);
  forgetActiveCompany();
  authMode = "login";
  renderAuth();
}

async function bootstrap(): Promise<void> {
  initPresentation();
  try {
    const data = await api<SessionData>("/api/session", {
      headers: sessionHeadersForRememberedCompany(),
    });
    if (data.authenticated) {
      await enterApp(data);
    } else {
      session = data;
      authMode = data.mfaRequired ? "mfa" : "login";
      renderAuth();
    }
  } catch (error) {
    console.error(error);
    replaceChildren(
      appRoot,
      h("main", { class: "sa-auth" }, h("h1", null, "sure-accounting"), h("p", { class: "sure-form__error", role: "alert" }, errorMessage(error))),
    );
  }
}

void bootstrap();
