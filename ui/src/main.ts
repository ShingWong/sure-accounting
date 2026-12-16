// SPDX-License-Identifier: MIT
// Entry point for the server-hosted, zero-hydration UI. The server is the
// source of truth (sure-state server-first stores + WebSocket push); no
// client framework or hydration bundle is involved.

import { applyTheme, h, replaceChildren } from "@shing.wong/sure-ui";
import { api, setActiveScope } from "./api.ts";
import { mfaSpec, registerSpec, loginSpec } from "./forms.ts";
import { mountForm, muted, notify, showConflictBanner, errorMessage, canWormVerify, canReportRead, canSubledgers } from "./helpers.ts";
import { PushBus } from "./ws.ts";
import { createStores, type AppStores } from "./stores.ts";
import {
  accountsScreen,
  gnucashScreen,
  journalsScreen,
  periodsScreen,
  registerScreen,
  reportsScreen,
  settingsScreen,
  trialBalanceScreen,
  wormScreen,
  type ScreenContext,
  type ScreenHandle,
  type SessionData,
} from "./screens.ts";
import renderMenu from "./generated/menu.ts";
import renderForm from "./generated/form.ts";
import { subledgersScreen } from "./subledgers-screen.ts";
const renderLoginForm = renderForm;
const renderRegisterForm = renderForm;
import { val } from "./helpers.ts";

const appRoot = document.getElementById("app") as HTMLElement;
const pushBus = new PushBus();
let session: SessionData | null = null;
let stores: AppStores | null = null;
let currentScreen = "accounts";
let currentCleanup: Array<() => void> = [];
let mainHost: HTMLElement | null = null;
let metaHost: HTMLElement | null = null;
let authMode: "login" | "register" | "mfa" = "login";
let statusUnsubscribe: (() => void) | null = null;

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
        } else if (data.mfaRequired || (data as any).mfaRequired) {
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

async function enterApp(data: SessionData): Promise<void> {
  session = data;
  currentScreen = "accounts";
  setActiveScope(data.activeCompanyId, data.activeBookId);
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
    case "subledgers":
      return subledgersScreen(ctx);
    case "periods":
      return periodsScreen(ctx);
    case "gnucash":
      return gnucashScreen(ctx);
    case "worm":
      return wormScreen(ctx);
    case "settings":
      return settingsScreen(ctx);
    default:
      return accountsScreen(ctx);
  }
}

function navigate(name: string): void {
  if (!session || !stores || !mainHost) return;
  if (name === "worm" && !canWormVerify(session)) name = "accounts";
  if (name === "subledgers" && !canSubledgers(session)) name = "accounts";
  disposeScreen();
  currentScreen = name;
  const ctx = createContext();
  const handle = buildScreen(name, ctx);
  replaceChildren(mainHost, handle.element);
  refreshNavActive();
}

function refreshNavActive(): void {
  const nav = document.getElementById("sa-nav");
  if (!nav) return;
  const items = navItems();
  const menu = renderMenu({
    label: "Primary navigation",
    position: "left",
    items,
    onSelect: (item: any) => {
      if (item.id === "logout") void logout();
      else navigate(item.id);
    },
  });
  replaceChildren(nav, menu);
}

function navItems(): Array<Record<string, unknown>> {
  return [
    { id: "accounts", label: "Accounts", title: "Chart of accounts", active: currentScreen === "accounts" },
    { id: "journals", label: "Journals", title: "Journal entries", active: currentScreen === "journals" },
    { id: "register", label: "Register", title: "Account register", active: currentScreen === "register" },
    { id: "trial-balance", label: "Trial Balance", title: "Trial balance", active: currentScreen === "trial-balance" },
    ...(session && canReportRead(session)
      ? [{ id: "reports", label: "Reports", title: "Financial reports & exports", active: currentScreen === "reports" }]
      : []),
    ...(session && canSubledgers(session)
      ? [{ id: "subledgers", label: "Subledgers", title: "AR, AP, bank, FX, budgets & AI", active: currentScreen === "subledgers" }]
      : []),
    { id: "periods", label: "Periods", title: "Accounting periods & locks", active: currentScreen === "periods" },
    { id: "gnucash", label: "GnuCash", title: "GnuCash import/export", active: currentScreen === "gnucash" },
    ...(session && canWormVerify(session)
      ? [{ id: "worm", label: "WORM", title: "WORM archival & backups", active: currentScreen === "worm" }]
      : []),
    { id: "settings", label: "Settings", title: "Settings & users", active: currentScreen === "settings" },
    { id: "logout", label: "Sign out", title: "Sign out", align: "end", dividerBefore: true },
  ];
}

function renderShell(): void {
  if (!session || !stores) return;
  disposeScreen();
  const navHost = h("nav", { id: "sa-nav", class: "sa-nav" });
  const nav = renderMenu({
    label: "Primary navigation",
    position: "left",
    items: navItems(),
    onSelect: (item: any) => {
      if (item.id === "logout") void logout();
      else navigate(item.id);
    },
  });
  replaceChildren(navHost, nav);
  metaHost = h("div", { class: "sa-header__meta" });
  const updateMeta = (): void => {
    if (!metaHost || !session) return;
    replaceChildren(
      metaHost,
      h("span", null, session.user?.email ?? "local"),
      h("span", { id: "sa-connection-status" }, pushBus.status === "connected" ? "Live" : pushBus.status),
    );
  };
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
    navHost,
    banner,
    mainHost,
  );
  replaceChildren(appRoot, shell);
  navigate(currentScreen);
}

async function refreshSession(): Promise<void> {
  const data = await api<SessionData>("/api/session");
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
  const changedCompany = session?.activeCompanyId !== data.activeCompanyId || session?.activeBookId !== data.activeBookId;
  session = data;
  if (currentScreen === "reports" && !canReportRead(session)) {
    currentScreen = "accounts";
  }
  if (currentScreen === "subledgers" && !canSubledgers(session)) {
    currentScreen = "accounts";
  }
  setActiveScope(data.activeCompanyId, data.activeBookId);
  if (changedCompany && stores) {
    await Promise.all([
      stores.accounts.fetch(),
      stores.transactions.fetch(),
      stores.periods.fetch(),
      stores.worm.fetch().catch(() => undefined),
    ]);
    pushBus.setScope({ companyId: data.activeCompanyId ?? "", bookId: data.activeBookId ?? "" });
  }
  renderShell();
}

async function setActiveCompany(companyId: string): Promise<void> {
  setActiveScope(companyId, null);
  await refreshSession();
}

async function logout(): Promise<void> {
  try {
    await api("/api/auth/logout", { method: "POST", body: {} });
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
