// SPDX-License-Identifier: MIT
// Settings workspace grouped into focused cards: Appearance, Company
// management (switch/create/company table with demo badges), Demo & Training,
// Invoice branding, Authentication & MFA, Users & roles and Modules.

import { h, replaceChildren } from "@shing.wong/sure-ui";
import renderForm from "./generated/form.ts";
import renderTable from "./generated/data-table.ts";
import renderApprovalBanner from "./generated/approval-banner.ts";
import { api } from "./api.ts";
import {
  activeCompany,
  canCompanyManage,
  clearConflictBanner,
  isSystemAdminSession,
  errorMessage,
  isConflictError,
  mountForm,
  muted,
  notify,
  section,
  statusBadge,
  val,
} from "./helpers.ts";
import {
  companyCreateSpec,
  companySwitchSpec,
  mfaCodeSpec,
  roleSpec,
  statusSpec,
  userCreateSpec,
} from "./forms.ts";
import { renderDemoPanel } from "./demo-panel.ts";
import { renderBrandingPanel } from "./branding-panel.ts";
import type { ScreenContext, ScreenHandle } from "./screens.ts";

type Rec = Record<string, any>;
type FormCtrl = ReturnType<typeof mountForm>;

function errorWithCode(error: unknown): string {
  if (error && typeof error === "object" && "code" in error) {
    const code = String((error as { code?: unknown }).code ?? "");
    const message = errorMessage(error);
    return code ? `${code}: ${message}` : message;
  }
  return errorMessage(error);
}

export function settingsScreen(ctx: ScreenContext): ScreenHandle {
  const root = h("div", { class: "sa-screen" });
  const themeHost = h("div");
  const companyHost = h("div");
  const demoHost = h("section", { class: "sa-section" }, h("h2", null, "Demo & Training"), renderDemoPanel(ctx));
  const brandingHost = h("section", { class: "sa-section" }, h("h2", null, "Invoice branding"), renderBrandingPanel(ctx));
  const mfaHost = h("div");
  const usersHost = h("div");
  const modulesHost = h("div", { class: "sa-table-wrap" });
  const mfaResult = h("pre", { class: "sa-pre", role: "status" });
  let selectedUserId: string | null = null;
  let users: Rec[] = [];

  const themeTarget = h("div", { id: "sa-theme-switcher" });
  replaceChildren(themeHost, themeTarget);

  const companyList = activeCompany(ctx.session)
    ? (ctx.session.companies ?? [])
    : (ctx.session.companies ?? []);
  const active = activeCompany(ctx.session);
  const activeSummary = h(
    "div",
    { class: "sa-company-summary" },
    h(
      "p",
      { class: "sa-muted", role: "status" },
      `Active company: ${active?.name ?? ctx.session.activeCompanyName ?? "Default"} (${ctx.session.activeCompanyId ?? "default"})` +
        ` · base currency ${ctx.session.baseCurrency ?? active?.baseCurrency ?? "USD"}`,
    ),
    active?.isDemo
      ? h(
          "p",
          { class: "sa-banner sa-banner--warning", role: "note" },
          "Active company is the Example Company (Demo & Training) — synthetic training data only. Return to your production company from the banner or switch below.",
        )
      : null,
  );
  const companyRows = companyList.map((company: Rec) => ({
    id: company.id,
    name: company.name,
    slug: company.slug ?? company.id,
    currency: company.baseCurrency ?? "",
    fiscal: company.fiscalYearStartMonth ? `Month ${company.fiscalYearStartMonth}` : "",
    mode: company.isDemo ? statusBadge("demo") : statusBadge("production"),
    active: company.id === ctx.session.activeCompanyId ? "yes" : "",
    roles: Array.isArray(company.roles) ? company.roles.join(", ") : "",
  }));
  const companyTable = renderTable({
    columns: [
      { name: "name", label: "Company" },
      { name: "slug", label: "Slug" },
      { name: "currency", label: "Currency" },
      { name: "fiscal", label: "Fiscal start" },
      { name: "mode", label: "Mode" },
      { name: "active", label: "Active" },
      { name: "roles", label: "Roles" },
    ],
    rows: companyRows,
    idKey: "id",
    emptyText: "No companies.",
  }) as HTMLElement;

  const switchHost = h("div");
  if (companyList.length > 1) {
    const labelFor = (company: Rec): string => `${company.name}${company.isDemo ? " [DEMO]" : ""} (${company.id})`;
    const byLabel = new Map(companyList.map((company: Rec) => [labelFor(company), String(company.id)]));
    const activeLabel = labelFor(companyList.find((company: Rec) => company.id === ctx.session.activeCompanyId) ?? companyList[0]!);
    mountForm(switchHost, renderForm, companySwitchSpec(companyList as never), {
      initial: { companyId: activeLabel },
      submitLabel: "Switch company",
      onSubmit: async (values) => {
        const companyId = byLabel.get(val(values, "companyId")) ?? val(values, "companyId");
        await ctx.setActiveCompany(companyId);
      },
    });
  } else {
    replaceChildren(switchHost, muted("Only one company is available in this session."));
  }

  const createCompanyHost = h("div");
  if (isSystemAdminSession(ctx.session)) {
    mountForm(createCompanyHost, renderForm, companyCreateSpec(), {
      initial: { newCompanyId: "", newCompanySlug: "", newCompanyLegalName: "", newCompanyBaseCurrency: ctx.session.baseCurrency ?? "USD", newCompanyFiscalYearStartMonth: "1" },
      submitLabel: "Create company",
      onSubmit: async (values) => {
        try {
          const result = await api<{ company: Rec }>("/api/companies", {
            method: "POST",
            body: {
              id: val(values, "newCompanyId"),
              slug: val(values, "newCompanySlug"),
              legalName: val(values, "newCompanyLegalName"),
              baseCurrency: val(values, "newCompanyBaseCurrency"),
              fiscalYearStartMonth: Number(val(values, "newCompanyFiscalYearStartMonth") || "1"),
            },
          });
          clearConflictBanner();
          notify("success", `Company ${String(result.company?.name ?? result.company?.id ?? "created")} created.`);
          const newId = String(result.company?.id ?? val(values, "newCompanyId"));
          if (newId) await ctx.setActiveCompany(newId);
          else await ctx.refreshWorkspace();
        } catch (error) {
          if (isConflictError(error)) {
            await ctx.resync(error, async () => {
              await ctx.refreshSession();
            });
            return;
          }
          throw new Error(errorWithCode(error));
        }
      },
    });
  } else {
    replaceChildren(createCompanyHost, muted("Creating companies requires system_admin in auth-active mode."));
  }
  replaceChildren(
    companyHost,
    activeSummary,
    h("div", { class: "sa-table-wrap" }, companyTable),
    switchHost,
    h("h3", null, "Create new company"),
    createCompanyHost,
  );

  const renderMfa = (): void => {
    if (!ctx.session.authActive) {
      replaceChildren(mfaHost, muted("MFA is available when the opt-in auth module is enabled."));
      return;
    }
    const enrollBanner = renderApprovalBanner({
      title: "TOTP MFA enrollment",
      message: "Enroll an authenticator app, then confirm with a 6-digit code.",
      status: "pending",
      actions: [{ id: "enroll", label: "Enroll MFA", kind: "approve" }],
      onAction: async (id: string) => {
        if (id !== "enroll") return;
        try {
          const result = await api<{ secret: string; otpauthUri: string; recoveryCodes: string[] }>("/api/mfa/enroll", {
            method: "POST",
            body: {},
          });
          mfaResult.textContent = JSON.stringify(result, null, 2);
          notify("success", "MFA enrollment started.");
          renderMfaConfirm();
        } catch (error) {
          notify("error", errorWithCode(error));
        }
      },
    });
    const confirmHost = h("div");
    const disableHost = h("div");
    const renderMfaConfirm = (): void => {
      mountForm(confirmHost, renderForm, mfaCodeSpec("Confirm MFA enrollment", "confirmCode"), {
        initial: { confirmCode: "" },
        submitLabel: "Confirm MFA",
        onSubmit: async (values) => {
          await api("/api/mfa/confirm", { method: "POST", body: { code: val(values, "confirmCode") } });
          notify("success", "MFA enabled.");
          await ctx.refreshSession();
        },
      });
    };
    renderMfaConfirm();
    mountForm(disableHost, renderForm, mfaCodeSpec("Disable MFA", "disableCode"), {
      initial: { disableCode: "" },
      submitLabel: "Disable MFA",
      onSubmit: async (values) => {
        await api("/api/mfa/disable", { method: "POST", body: { code: val(values, "disableCode") } });
        notify("success", "MFA disabled.");
        await ctx.refreshSession();
      },
    });
    replaceChildren(mfaHost, enrollBanner, mfaResult, confirmHost, disableHost);
  };

  const userAdmin = canCompanyManage(ctx.session);
  const renderUsers = (): void => {
    if (!ctx.session.authActive) {
      replaceChildren(usersHost, muted("User management is enabled with the opt-in auth module."));
      return;
    }
    if (!userAdmin) {
      replaceChildren(usersHost, muted("User and role management requires company_owner or system_admin."));
      return;
    }
    const rows = users.map((user) => ({
      id: user.id,
      email: user.email,
      displayName: user.displayName,
      status: statusBadge(user.status),
      roles: Array.isArray(user.roles) ? user.roles.join(", ") : "",
      mfa: user.mfaEnabled ? "enabled" : "off",
    }));
    const table = renderTable({
      columns: [
        { name: "email", label: "Email" },
        { name: "displayName", label: "Name" },
        { name: "roles", label: "Roles" },
        { name: "status", label: "Status" },
        { name: "mfa", label: "MFA" },
      ],
      rows,
      idKey: "id",
      selectedId: selectedUserId,
      emptyText: "No users.",
      onRowClick: (row: Rec) => {
        selectedUserId = String(row.id);
        renderUsers();
      },
    }) as HTMLElement;
    const createHost = h("div");
    if (isSystemAdminSession(ctx.session)) {
      mountForm(createHost, renderForm, userCreateSpec(), {
        initial: { email: "", password: "", displayName: "", newRole: "bookkeeper" },
        submitLabel: "Create user",
        onSubmit: async (values) => {
          try {
            await api("/api/roster", {
              method: "POST",
              body: {
                email: val(values, "email"),
                password: val(values, "password"),
                displayName: val(values, "displayName"),
                role: val(values, "newRole"),
              },
            });
            clearConflictBanner();
            notify("success", "User created.");
            await loadUsers();
          } catch (error) {
            if (isConflictError(error)) {
              selectedUserId = null;
              await ctx.resync(error, async () => {
                await loadUsers();
              });
              return;
            }
            throw new Error(errorWithCode(error));
          }
        },
      });
    } else {
      replaceChildren(createHost, muted("Creating global users requires system_admin."));
    }
    const selected = users.find((user) => String(user.id) === selectedUserId);
    const roleHost = h("div");
    const statusHost = h("div");
    if (selected) {
      mountForm(roleHost, renderForm, roleSpec(), {
        initial: { role: Array.isArray(selected.roles) && selected.roles[0] ? selected.roles[0] : "bookkeeper" },
        submitLabel: "Update role",
        onSubmit: async (values) => {
          await api(`/api/roster/${encodeURIComponent(String(selected.id))}/role`, {
            method: "PATCH",
            body: { role: val(values, "role") },
          });
          clearConflictBanner();
          notify("success", "Role updated.");
          await loadUsers();
        },
      });
      mountForm(statusHost, renderForm, statusSpec(), {
        initial: { status: String(selected.status ?? "active") },
        submitLabel: "Update status",
        onSubmit: async (values) => {
          await api(`/api/roster/${encodeURIComponent(String(selected.id))}/status`, {
            method: "PATCH",
            body: { status: val(values, "status") },
          });
          notify("success", "Status updated.");
          await loadUsers();
        },
      });
    }
    replaceChildren(
      usersHost,
      h("div", { class: "sa-table-wrap" }, table),
      selected ? muted(`Selected user: ${selected.email}`) : muted("Select a user to change role or status."),
      createHost,
      selected ? roleHost : null,
      selected ? statusHost : null,
    );
  };

  const loadUsers = async (): Promise<void> => {
    if (!ctx.session.authActive || !userAdmin) {
      renderUsers();
      return;
    }
    try {
      const data = await api<{ users: Rec[] }>("/api/roster");
      users = data.users;
    } catch (error) {
      notify("error", errorWithCode(error));
      users = [];
    }
    renderUsers();
  };

  const modulesRows = Object.entries(ctx.session.modules).map(([name, enabled]) => ({
    id: name,
    module: name,
    status: enabled ? "enabled" : "disabled",
  }));
  replaceChildren(
    modulesHost,
    renderTable({
      columns: [
        { name: "module", label: "Module" },
        { name: "status", label: "Status" },
      ],
      rows: modulesRows,
      idKey: "id",
    }) as HTMLElement,
  );

  replaceChildren(
    root,
    section("Appearance", themeHost),
    section("Company", companyHost),
    demoHost,
    brandingHost,
    section("Authentication & MFA", mfaHost),
    section("Users & roles", usersHost),
    section("Modules & integrations", modulesHost, muted("WORM, Mail and AI adapters stay opt-in and lazy-loaded.")),
  );
  renderMfa();
  void loadUsers();
  // Mount the shared sure-ui theme switcher once the host is in the DOM.
  queueMicrotask(() => {
    if (!themeTarget.isConnected) return;
    void import("@shing.wong/sure-ui").then((ui) => {
      ui.mountThemeSwitcher({
        target: themeTarget,
        label: "Theme",
        storageKey: "sure-accounting-theme",
        defaultTheme: "nord",
      });
    });
  });
  return { element: root };
}
