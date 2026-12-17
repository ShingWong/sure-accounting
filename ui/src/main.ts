// SPDX-License-Identifier: MIT
// Entry point for the server-hosted, zero-hydration UI. The server is the
// source of truth (sure-state server-first stores + WebSocket push); no
// client framework or hydration bundle is involved. Navigation is grouped by
// General Ledger / AR / AP / Planning & Treasury / Reports, WORM, AI & Settings
// and every route is RBAC/module/demo-guarded.

import { applyTheme, h, replaceChildren } from "@shing.wong/sure-ui";
import { api, setActiveScope, setCsrfToken } from "./api.ts";
import { mfaSpec, registerSpec, loginSpec } from "./forms.ts";
import {
  activeCompany,
  canAiRead,
  canReportRead,
  canSubledgers,
  canWormVerify,
  clearConflictBanner,
  errorMessage,
  isDemoSession,
  mountForm,
  notify,
  showConflictBanner,
  statusBadge,
  val,
} from "./helpers.ts";
import { PushBus } from "./ws.ts";
import { createStores, type AppStores } from "./stores.ts";
import { clearWorkbenchCaches } from "./workbench.ts";
import {
  accountsScreen,
  gnucashScreen,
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
import { settingsScreen } from "./settings-screen.ts";
import { contactsScreen, arPaymentsScreen, paymentBatchesScreen, agingScreen, vendorTaxScreen } from "./contacts-payments-screens.ts";
import { invoicesScreen, billsScreen } from "./document-workbench.ts";
import { bankScreen, budgetsScreen, scheduledScreen, fxScreen, aiScreen } from "./treasury-screens.ts";
import renderMenu from "./generated/menu.ts";
import renderForm from "./generated/form.ts";

const renderLoginForm = renderForm;
const renderRegisterForm = renderForm;

const appRoot = document.getElementById("app") as HTMLElement;
const pushBus = new PushBus();
let session: SessionData | null = null;
let stores: AppStores | null = null;
let currentScreen = "accounts";
let currentCleanup: Array<() => void> = [];
let mainHost: HTMLElement | null = null;
let metaHost: HTMLElement | null = null;
let demoBannerHost: HTMLElement | null = null;
let navHost: HTMLElement | null = null;
let authMode: "login" | "register" | "mfa" = "login";
let statusUnsubscribe: (() => void) | null = null;
let lastProductionCompanyId = "";

try {
  lastProductionCompanyId = localStorage.getItem("sure-accounting-production-company") ?? "";
} catch {
  lastProductionCompanyId = "";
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
  switch (name) {
    case "accounts":
    case "journals":
    case "register":
    case "trial-balance":
    case "periods":
    case "gnucash":
    case "settings":
      return true;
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
      return false;
  }
}

interface NavGroupSpec {
  label: string;
  items: Array<Record<string, unknown>>;
}

function navGroups(): NavGroupSpec[] {
  if (!session) return [];
  const item = (id: string, label: string, title: string): Record<string, unknown> => ({
    id,
    label,
    title,
    active: currentScreen === id,
  });
  const subledgers = canSubledgers(session) && canReportRead(session);
  const groups: NavGroupSpec[] = [
    {
      label: "General Ledger",
      items: [
        item("accounts", "Accounts", "Chart of accounts"),
        item("journals", "Journals", "Journal entries"),
        item("register", "Register", "Account register"),
        item("trial-balance", "Trial Balance", "Trial balance"),
        item("periods", "Periods", "Accounting periods & locks"),
        item("gnucash", "GnuCash", "GnuCash import/export"),
      ],
    },
  ];
  if (subledgers) {
    groups.push({
      label: "Receivables (AR)",
      items: [
        item("customers", "Customers", "AR customers"),
        item("invoices", "Invoices", "AR invoices & credit notes"),
        item("ar-payments", "Payments", "AR payment application"),
        item("ar-aging", "AR Aging", "Accounts receivable aging"),
      ],
    });
    groups.push({
      label: "Payables (AP)",
      items: [
        item("vendors", "Vendors", "AP vendors & 1099"),
        item("bills", "Bills", "AP bills & bill credits"),
        item("payment-batches", "Payment Batches", "AP payment batches"),
        item("ap-aging", "AP Aging", "Accounts payable aging"),
        item("vendor-tax", "Vendor 1099/Tax", "Vendor 1099/tax summary"),
      ],
    });
    const planning: Array<Record<string, unknown>> = [
      item("bank", "Bank Reconciliation", "Bank import & reconciliation"),
      item("budgets", "Budgets & Dimensions", "Budgets, cost centers & jobs"),
    ];
    if (isAdvancedGlEnabled(session)) {
      planning.push(item("scheduled", "Scheduled Journals", "Recurring journals"));
      planning.push(item("fx", "Multi-Currency FX", "FX rates, revaluation & consolidation"));
    }
    groups.push({ label: "Planning & Treasury", items: planning });
  }
  const lastItems: Array<Record<string, unknown>> = [];
  if (canReportRead(session)) lastItems.push(item("reports", "Reports", "Financial reports & exports"));
  if (canWormVerify(session)) lastItems.push(item("worm", "WORM", "WORM archival & backups"));
  if (canSubledgers(session) && canAiRead(session)) lastItems.push(item("ai", "AI", "Optional AI review, Q&A & checklist"));
  lastItems.push(item("settings", "Settings", "Settings, users, demo & branding"));
  lastItems.push({ id: "logout", label: "Sign out", title: "Sign out", dividerBefore: true, align: "end" });
  groups.push({ label: "Reports, WORM, AI & Settings", items: lastItems });
  return groups;
}

function disposeScreen(): void {
  for (const fn of currentCleanup) {
    try {
      fn();
    } catch {
      // ignore cleanup failures
    }
  }
  currentCleanup = [];
}

function renderAuth(): void {
  disposeScreen();
  const menuHost = h("div");
  const formHost = h("div");
  const errorHost = h("p", { class: "sure-form__error", role: "alert" });
  const items: Array<Record<string, unknown>> = [
    { id: "login", label: "Sign in", title: "Sign in", active: authMode === "login" },
  ];
  if (session?.registrationOpen) {
    items.push({ id: "register", label: "Register", title: "Create owner account", active: authMode === "register" });
  }
  const menu = renderMenu({
    label: "Authentication",
    position: "left",
    items,
    onSelect: (item: any) => {
      if (item.id === "login" || item.id === "register") {
        authMode = item.id;
        renderAuth();
      }
    },
  });
  replaceChildren(menuHost, menu);
  replaceChildren(appRoot, h("main", { class: "sa-auth" }, h("h1", null, "sure-accounting"), menuHost, formHost, errorHost));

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

async function reloadCoreStores(): Promise<void> {
  if (!stores) return;
  await Promise.all([
    stores.accounts.fetch().catch(() => undefined),
    stores.transactions.fetch().catch(() => undefined),
    stores.periods.fetch().catch(() => undefined),
    stores.worm.fetch().catch(() => undefined),
  ]);
}

async function enterApp(data: SessionData): Promise<void> {
  session = data;
  rememberProductionCompany(data);
  currentScreen = canAccessScreen(data, "accounts") ? "accounts" : "accounts";
  clearWorkbenchCaches();
  setActiveScope(data.activeCompanyId, data.activeBookId);
  setCsrfToken(data.csrfToken);
  clearConflictBanner();
  pushBus.clearHandlers();
  stores = createStores(pushBus);
  try {
    await Promise.all([stores.accounts.fetch(), stores.transactions.fetch(), stores.periods.fetch()]);
  } catch (error) {
    notify("error", errorMessage(error));
  }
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
      return settingsScreen(ctx);
    default:
      return accountsScreen(ctx);
  }
}

function navigate(name: string): void {
  if (!session || !stores || !mainHost) return;
  if (!canAccessScreen(session, name)) name = "accounts";
  disposeScreen();
  currentScreen = name;
  const ctx = createContext();
  const handle = buildScreen(name, ctx);
  replaceChildren(mainHost, handle.element);
  renderNav();
  renderDemoBanner();
}

function renderNav(): void {
  if (!navHost) navHost = document.getElementById("sa-nav");
  if (!navHost) return;
  const groups = navGroups();
  const content = groups.map((group) =>
    h(
      "div",
      { class: "sa-nav-group", role: "group", "aria-label": group.label },
      h("span", { class: "sa-nav-group__label" }, group.label),
      renderMenu({
        label: group.label,
        position: "left",
        items: group.items,
        onSelect: (item: any) => {
          if (item.id === "logout") void logout();
          else navigate(item.id);
        },
      }),
    ),
  );
  replaceChildren(navHost, ...content);
}

function renderDemoBanner(): void {
  if (!demoBannerHost || !session) return;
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
      class: "btn-primary",
      disabled: !productionId,
      onclick: async () => {
        if (!productionId) return;
        await setActiveCompany(productionId);
      },
    },
    productionId ? `Return to production company${production ? `: ${production.name}` : ""}` : "No production company yet",
  );
  const settingsButton = h(
    "button",
    {
      id: "sa-demo-settings",
      type: "button",
      class: "btn-secondary",
      onclick: () => navigate("settings"),
    },
    "Demo & training settings",
  );
  replaceChildren(
    demoBannerHost,
    h(
      "div",
      { id: "sa-demo-banner", class: "sa-banner sa-banner--warning sa-demo-banner", role: "status" },
      h("strong", null, "Example Company — synthetic training data"),
      h("span", null, "All customers, vendors, tax IDs and transactions are fictional. Demo has no WORM actions."),
      h("span", { class: "sa-demo-banner__actions" }, returnButton, settingsButton),
    ),
  );
}

function updateMeta(): void {
  if (!metaHost || !session) return;
  const active = activeCompany(session);
  const companyLabel = active?.name ?? session.activeCompanyName ?? "Default";
  replaceChildren(
    metaHost,
    h(
      "span",
      {
        id: "sa-active-company",
        class: "sa-company-chip",
        "data-company-id": session.activeCompanyId ?? "",
        "data-book-id": session.activeBookId ?? "",
        "data-demo": active?.isDemo ? "true" : "false",
      },
      `Company: ${companyLabel}`,
      active?.isDemo ? statusBadge("demo") : null,
    ),
    h("span", null, session.user?.email ?? "local"),
    h("span", { id: "sa-connection-status" }, pushBus.status === "connected" ? "Live" : pushBus.status),
  );
}

function renderShell(): void {
  if (!session || !stores) return;
  disposeScreen();
  navHost = h("nav", { id: "sa-nav", class: "sa-nav" });
  renderNav();
  metaHost = h("div", { class: "sa-header__meta" });
  demoBannerHost = h("div", { class: "sa-demo-banner-host" });
  updateMeta();
  statusUnsubscribe?.();
  statusUnsubscribe = pushBus.onStatus(updateMeta);
  updateMeta();
  mainHost = h("main", { class: "sa-main" });
  const banner = h("div", { id: "sa-conflict-banner", class: "sa-banner sa-banner--error", role: "alert" });
  banner.hidden = true;
  const shell = h(
    "div",
    { class: "sa-shell" },
    h(
      "header",
      { class: "sa-header" },
      h("h1", null, "sure-accounting"),
      metaHost,
    ),
    demoBannerHost,
    navHost,
    banner,
    mainHost,
  );
  replaceChildren(appRoot, shell);
  renderDemoBanner();
  navigate(currentScreen);
}

async function applySession(data: SessionData, options: { forceStores?: boolean } = {}): Promise<void> {
  if (!data.authenticated) {
    statusUnsubscribe?.();
    statusUnsubscribe = null;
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
  if (!canAccessScreen(session, currentScreen)) currentScreen = "accounts";
  if (changedCompany || options.forceStores) {
    clearWorkbenchCaches();
    setActiveScope(data.activeCompanyId, data.activeBookId);
    setCsrfToken(data.csrfToken);
    if (changedCompany) clearConflictBanner();
    await reloadCoreStores();
  } else {
    setActiveScope(data.activeCompanyId, data.activeBookId);
    setCsrfToken(data.csrfToken);
  }
  if (changedCompany) {
    pushBus.setScope({ companyId: data.activeCompanyId ?? "", bookId: data.activeBookId ?? "" });
  }
  renderShell();
}

async function refreshSession(): Promise<void> {
  const data = await api<SessionData>("/api/session");
  await applySession(data);
}

async function refreshWorkspace(): Promise<void> {
  const data = await api<SessionData>("/api/session");
  await applySession(data, { forceStores: true });
}

async function setActiveCompany(companyId: string): Promise<void> {
  const previousCompany = session?.activeCompanyId ?? null;
  const previousBook = session?.activeBookId ?? null;
  setActiveScope(companyId, null);
  try {
    await refreshSession();
  } catch (error) {
    setActiveScope(previousCompany, previousBook);
    if (session) setCsrfToken(session.csrfToken ?? "");
    throw error;
  }
}

async function logout(): Promise<void> {
  let freshCsrf = "";
  try {
    const data = await api<SessionData>("/api/auth/logout", { method: "POST", body: {} });
    freshCsrf = data.csrfToken ?? "";
  } catch {
    // clear local state even if the session was already gone
  }
  statusUnsubscribe?.();
  statusUnsubscribe = null;
  pushBus.close();
  pushBus.clearHandlers();
  session = null;
  stores = null;
  disposeScreen();
  clearWorkbenchCaches();
  setActiveScope(null, null);
  setCsrfToken(freshCsrf);
  authMode = "login";
  renderAuth();
}

function restoreTheme(): void {
  try {
    const stored = localStorage.getItem("sure-accounting-theme");
    if (stored) applyTheme(stored as never, "nord");
  } catch {
    // localStorage or theme runtime unavailable
  }
}

async function bootstrap(): Promise<void> {
  restoreTheme();
  try {
    const data = await api<SessionData>("/api/session");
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
