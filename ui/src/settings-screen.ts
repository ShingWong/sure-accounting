// SPDX-License-Identifier: MIT
// Two-pane Settings modal (.sure-dialog.sure-settings): 13rem left section
// list on desktop, top tabs on tablet/phone, Esc/Close button. Sections:
// Appearance (Skin · Layout · Theme), Companies, Invoice Branding, Example
// Company, Security & MFA, Users & Roles and Modules & integrations.
// Preserves RBAC/module gating and unique DOM IDs across every panel.

import { h, replaceChildren } from "@shing.wong/sure-ui";
import renderForm from "./generated/form.ts";
import renderTable from "./generated/data-table.ts";
import renderApprovalBanner from "./generated/approval-banner.ts";
import { api } from "./api.ts";
import {
  actionButton,
  activeCompany,
  canCompanyManage,
  canDemoRead,
  canReportRead,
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
  ACCOUNTING_ROLES,
  companyCreateSpec,
  companySwitchSpec,
  mfaCodeSpec,
  passwordChangeSpec,
  statusSpec,
  userCreateSpec,
} from "./forms.ts";
import { renderDemoPanel } from "./demo-panel.ts";
import {
  optionalRenderDemoPanel,
  optionalRenderSettingsPanel,
  optionalSettingsLabel,
} from "./generated/optional-ui.ts";
import { renderBrandingPanel } from "./branding-panel.ts";
import { SKIN_OPTIONS, THEMES, getPresentation, setPreference } from "./skins/presentation.ts";
import { openFormDialog } from "./dialogs.ts";
import type { ScreenContext, ScreenHandle } from "./screens.ts";

type Rec = Record<string, any>;

function restoreFocusTo(previous: HTMLElement | null): void {
  if (!previous || !previous.isConnected) return;
  try {
    previous.focus();
  } catch {
    // focus restore is best-effort
  }
}

function errorWithCode(error: unknown): string {
  if (error && typeof error === "object" && "code" in error) {
    const code = String((error as { code?: unknown }).code ?? "");
    const message = errorMessage(error);
    return code ? `${code}: ${message}` : message;
  }
  return errorMessage(error);
}

export const SETTINGS_SECTIONS: ReadonlyArray<{ id: string; label: string }> = [
  { id: "appearance", label: "Appearance" },
  { id: "companies", label: "Companies" },
  { id: "branding", label: "Invoice Branding" },
  { id: "example-company", label: "Example Company" },
  { id: "security-mfa", label: "Security & MFA" },
  { id: "users-roles", label: "Users & Roles" },
  { id: "modules", label: "Modules & integrations" },
];

export interface SettingsOptions {
  initialSection?: string;
  onClose?: () => void;
}

let activeSettingsDialog: HTMLDialogElement | null = null;
let activeSettingsFinalize: (() => void) | null = null;

export function settingsScreen(ctx: ScreenContext, options: SettingsOptions = {}): ScreenHandle {
  const companyHost = h("div");
  const demoHost = h("div", { class: "sa-demo-panel-host" });
  const brandingHost = h("div", { class: "sa-branding-panel-host" });
  const mfaHost = h("div");
  const usersHost = h("div");
  const modulesHost = h("div", { class: "sa-table-wrap" });
  const verticalModulesHost = h("div", { id: "sa-compiled-verticals" });
  const verticalDemoHost = h("div", { id: "sa-vertical-demo-contributors" });
  const mfaResult = h("pre", { class: "sa-pre", role: "status" });
  let selectedUserId: string | null = null;
  let users: Rec[] = [];
  let dialogClosed = false;
  const userAdmin = canCompanyManage(ctx.session);

  // ── Appearance: Skin · Layout · Theme (live, zero reload, persisted) ──
  const prefs = getPresentation();
  const skinSelect = h("select", { id: "sa-skin-select", name: "skin" }) as HTMLSelectElement;
  for (const skin of SKIN_OPTIONS) {
    skinSelect.appendChild(h("option", { value: skin.id }, `${skin.name} (${skin.id})`));
  }
  skinSelect.value = prefs.skin;
  skinSelect.addEventListener("change", () => {
    setPreference("skin", skinSelect.value);
  });

  const layoutSelect = h("select", { id: "sa-layout-select", name: "layout" }) as HTMLSelectElement;
  for (const [value, label] of [
    ["auto", "Auto (responsive)"],
    ["desktop", "Desktop"],
    ["tablet", "Tablet"],
    ["phone", "Phone"],
  ] as Array<[string, string]>) {
    layoutSelect.appendChild(h("option", { value }, label));
  }
  layoutSelect.value = prefs.layout;
  layoutSelect.addEventListener("change", () => {
    setPreference("layout", layoutSelect.value);
  });

  const themeSelect = h("select", { id: "sure-theme-switcher", name: "theme" }) as HTMLSelectElement;
  for (const theme of THEMES) {
    themeSelect.appendChild(h("option", { value: theme }, theme));
  }
  themeSelect.value = prefs.theme;
  themeSelect.addEventListener("change", () => {
    setPreference("theme", themeSelect.value);
  });

  const syncAppearance = (): void => {
    const next = getPresentation();
    if (skinSelect.value !== next.skin) skinSelect.value = next.skin;
    if (layoutSelect.value !== next.layout) layoutSelect.value = next.layout;
    if (themeSelect.value !== next.theme) themeSelect.value = next.theme;
  };

  const appearancePanel = h(
    "div",
    { class: "sa-appearance-panel" },
    muted("Platform skin, device layout preview and sure-ui color theme are independent axes. Changes apply live with zero reload and persist across reloads."),
    h(
      "label",
      { class: "sa-field", for: "sa-skin-select" },
      h("span", { class: "sure-form__label" }, "Skin"),
      skinSelect,
      h("span", { class: "sa-muted" }, "Classic (Sure Console), macOS, Windows or Linux (Adwaita)."),
    ),
    h(
      "label",
      { class: "sa-field", for: "sa-layout-select" },
      h("span", { class: "sure-form__label" }, "Layout"),
      layoutSelect,
      h("span", { class: "sa-muted" }, "Auto adapts to the viewport; Desktop/Tablet/Phone preview those shells explicitly."),
    ),
    h(
      "label",
      { class: "sa-field", for: "sure-theme-switcher" },
      h("span", { class: "sure-form__label" }, "Theme"),
      themeSelect,
      h("span", { class: "sa-muted" }, "Swaps the layered sure-ui theme stylesheet (/themes/<name>.css) without injection."),
    ),
  );

  // ── Companies panel (switch/create/table + demo badges) ──
  const companyList = ctx.session.companies ?? [];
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

  const openCreateCompanyDialog = (): void => {
    if (!isSystemAdminSession(ctx.session)) {
      notify("error", "Creating companies requires system_admin in auth-active mode.");
      return;
    }
    void openFormDialog({
      title: "Create company",
      spec: companyCreateSpec(),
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
  };
  const createCompanyHost = h("div");
  if (isSystemAdminSession(ctx.session)) {
    replaceChildren(
      createCompanyHost,
      h("div", { class: "sa-form__actions" }, actionButton("sa-company-new", "+ New Company", openCreateCompanyDialog, { primary: true })),
    );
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

  // ── Security & MFA ──
  const renderMfa = (): void => {
    if (!ctx.session.authActive) {
      replaceChildren(mfaHost, muted("MFA is available when the opt-in auth module is enabled."));
      return;
    }
    const passwordHost = h("div");
    mountForm(passwordHost, renderForm, passwordChangeSpec(), {
      initial: { currentPassword: "", newPassword: "", confirmPassword: "" },
      submitLabel: "Change password",
      onSubmit: async (values) => {
        const currentPassword = values.currentPassword ?? "";
        const newPassword = values.newPassword ?? "";
        if (newPassword !== (values.confirmPassword ?? "")) {
          throw new Error("New password and confirmation do not match.");
        }
        await api("/api/auth/password", {
          method: "POST",
          body: { currentPassword, newPassword },
        });
        notify("success", "Password changed. Other sessions have been signed out.");
      },
    });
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
    replaceChildren(
      mfaHost,
      section(
        "Change password",
        passwordHost,
        muted("Use at least 8 characters with an uppercase letter and a digit. Changing the password signs out other sessions."),
      ),
      enrollBanner,
      mfaResult,
      confirmHost,
      disableHost,
    );
  };

  // ── Users & Roles ──
  const renderUsers = (): void => {
    if (dialogClosed) return;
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
      const openCreateUserDialog = (): void => {
        void openFormDialog({
          title: "Create user",
          spec: userCreateSpec(),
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
      };
      replaceChildren(
        createHost,
        h("div", { class: "sa-form__actions" }, actionButton("sa-user-new", "+ New User", openCreateUserDialog, { primary: true })),
      );
    } else {
      replaceChildren(createHost, muted("Creating global users requires system_admin."));
    }
    const selected = users.find((user) => String(user.id) === selectedUserId);
    const roleHost = h("div");
    const statusHost = h("div");
    if (selected) {
      const selectedRoles = new Set<string>(
        Array.isArray(selected.roles) ? selected.roles.map((role: unknown) => String(role)) : [],
      );
      const roleError = h("p", { class: "sure-form__error", role: "alert" });
      roleError.hidden = true;
      const roleCheckboxes = ACCOUNTING_ROLES.map((role) => {
        const id = `sa-user-role-${role}`;
        const input = h("input", {
          id,
          type: "checkbox",
          value: role,
          checked: selectedRoles.has(role),
        }) as HTMLInputElement;
        return { role, input };
      });
      const compiledVerticalRoles: Array<{ role: string; verticalId: string; label: string }> = [];
      for (const vertical of Array.isArray(ctx.session.verticals) ? ctx.session.verticals : []) {
        for (const roleDef of Array.isArray(vertical.roles) ? vertical.roles : []) {
          const role = String(roleDef?.id ?? "");
          if (!role || compiledVerticalRoles.some((entry) => entry.role === role)) continue;
          compiledVerticalRoles.push({
            role,
            verticalId: vertical.id,
            label: `${vertical.displayName} · ${role} (${String(roleDef?.audience ?? "internal")})`,
          });
        }
      }
      for (const entry of compiledVerticalRoles) {
        const id = `sa-user-role-${entry.role}`;
        const input = h("input", {
          id,
          type: "checkbox",
          value: entry.role,
          checked: selectedRoles.has(entry.role),
        }) as HTMLInputElement;
        roleCheckboxes.push({ role: entry.role, input });
      }
      const roleOptions = h(
        "div",
        { class: "sa-role-options", role: "group", "aria-label": "Company roles" },
        ...roleCheckboxes.map(({ role, input }) =>
          h("label", { class: "sa-check", for: input.id }, input, h("span", null, role)),
        ),
      );
      let roleBusy = false;
      const saveRoles = async (): Promise<void> => {
        if (roleBusy) return;
        const roles = roleCheckboxes.filter((entry) => entry.input.checked).map((entry) => entry.role);
        if (roles.length === 0) {
          roleError.textContent = "Select at least one role.";
          roleError.hidden = false;
          return;
        }
        roleBusy = true;
        roleError.hidden = true;
        const saveButton = document.getElementById("sa-user-roles-save") as HTMLButtonElement | null;
        if (saveButton) saveButton.disabled = true;
        try {
          await api(`/api/roster/${encodeURIComponent(String(selected.id))}/role`, {
            method: "PATCH",
            body: { roles },
          });
          clearConflictBanner();
          notify("success", "Roles updated.");
          await loadUsers();
        } catch (error) {
          const message = errorWithCode(error);
          roleError.textContent = message;
          roleError.hidden = false;
          notify("error", message);
        } finally {
          roleBusy = false;
          const current = document.getElementById("sa-user-roles-save") as HTMLButtonElement | null;
          if (current) current.disabled = false;
        }
      };
      replaceChildren(
        roleHost,
        h("h3", null, "User roles"),
        muted("Select one or more roles for this user."),
        roleOptions,
        h(
          "div",
          { class: "sa-form__actions" },
          actionButton("sa-user-roles-save", "Update roles", () => void saveRoles(), { primary: true }),
        ),
        roleError,
      );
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
    const scopesHost = h("div", { id: "sa-user-scopes" });
    const renderScopes = async (): Promise<void> => {
      if (!selected || dialogClosed) return;
      const userId = String(selected.id);
      if (!ctx.session.authActive) {
        replaceChildren(scopesHost, muted("Assignment-level scopes require the opt-in auth module."));
        return;
      }
      try {
        const data = await api<{ memberships: Rec[] }>(
          `/api/users/${encodeURIComponent(userId)}/memberships`,
        );
        if (dialogClosed || selectedUserId !== userId) return;
        const memberships = (Array.isArray(data.memberships) ? data.memberships : []).filter(
          (membership) => membership.revokedAt == null && membership.verticalId,
        );
        if (memberships.length === 0) {
          replaceChildren(
            scopesHost,
            h("h3", null, "Assignment-level vertical scopes"),
            muted("Select a user with a vertical role membership to manage membership-bound scopes."),
          );
          return;
        }
        const children: Node[] = [h("h3", null, "Assignment-level vertical scopes")];
        for (const membership of memberships) {
          const membershipId = String(membership.id);
          const scopeList = h("div", { class: "sa-scope-list", "data-membership-id": membershipId });
          const scopes = Array.isArray(membership.scopes) ? membership.scopes : [];
          if (scopes.length === 0) {
            scopeList.appendChild(muted("No scopes on this membership."));
          }
          for (const scope of scopes) {
            const scopeId = String(scope.id);
            scopeList.appendChild(
              h(
                "div",
                { class: "sa-scope-row", "data-scope-id": scopeId },
                h("code", null, `${String(scope.scopeKey)}=${String(scope.scopeValue)}`),
                actionButton(
                  `sa-scope-delete-${scopeId}`,
                  "Remove",
                  async () => {
                    try {
                      await api(
                        `/api/users/${encodeURIComponent(userId)}/memberships/${encodeURIComponent(membershipId)}/scopes/${encodeURIComponent(scopeId)}`,
                        { method: "DELETE" },
                      );
                      notify("success", "Scope assignment removed.");
                      await renderScopes();
                    } catch (error) {
                      notify("error", errorWithCode(error));
                    }
                  },
                ),
              ),
            );
          }
          const keyInput = h("input", {
            type: "text",
            class: "sure-input",
            placeholder: "scope key (e.g. branch_id)",
            "aria-label": "Scope key",
          }) as HTMLInputElement;
          const valueInput = h("input", {
            type: "text",
            class: "sure-input",
            placeholder: "scope value",
            "aria-label": "Scope value",
          }) as HTMLInputElement;
          scopeList.appendChild(
            h(
              "div",
              { class: "sa-scope-add" },
              keyInput,
              valueInput,
              actionButton(
                `sa-scope-add-${membershipId}`,
                "Add scope",
                async () => {
                  const scopeKey = keyInput.value.trim();
                  const scopeValue = valueInput.value.trim();
                  if (!scopeKey || !scopeValue) {
                    notify("error", "Scope key and value are required.");
                    return;
                  }
                  try {
                    await api(
                      `/api/users/${encodeURIComponent(userId)}/memberships/${encodeURIComponent(membershipId)}/scopes`,
                      { method: "POST", body: { scopeKey, scopeValue } },
                    );
                    notify("success", "Scope assignment added.");
                    await renderScopes();
                  } catch (error) {
                    notify("error", errorWithCode(error));
                  }
                },
              ),
            ),
          );
          children.push(
            muted(`${String(membership.role)} · vertical ${String(membership.verticalId)} · membership ${membershipId}`),
            scopeList,
          );
        }
        replaceChildren(scopesHost, ...children);
      } catch (error) {
        if (dialogClosed) return;
        replaceChildren(scopesHost, muted(errorWithCode(error)));
      }
    };
    replaceChildren(
      usersHost,
      h("div", { class: "sa-table-wrap" }, table),
      selected ? muted(`Selected user: ${selected.email}`) : muted("Select a user to update roles or status."),
      createHost,
      selected ? roleHost : null,
      selected ? statusHost : null,
      selected ? scopesHost : null,
    );
    if (selected) void renderScopes();
  };

  const loadUsers = async (): Promise<void> => {
    if (dialogClosed) return;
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

  // ── Modules & integrations ──
  const optionalModulesHost = h("div", { id: "sa-optional-modules-host" });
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
  const renderVerticalModuleToggles = (): void => {
    const verticals = Array.isArray(ctx.session.verticals) ? ctx.session.verticals : [];
    verticalModulesHost.hidden = verticals.length === 0;
    if (verticals.length === 0) {
      replaceChildren(verticalModulesHost);
      return;
    }
    const canManageModules = isSystemAdminSession(ctx.session) || canCompanyManage(ctx.session);
    const status = h("p", { class: "sa-muted", role: "status" });
    const error = h("p", { class: "sure-form__error", role: "alert" });
    error.hidden = true;
    const list = h("div", { class: "sa-vertical-module-list" });
    for (const vertical of verticals) {
      const id = `sa-vertical-module-${vertical.id}`;
      const input = h("input", {
        id,
        type: "checkbox",
        role: "switch",
        name: `vertical-${vertical.id}`,
        checked: vertical.enabled === true,
        disabled: !canManageModules,
      }) as HTMLInputElement;
      input.addEventListener("change", async () => {
        if (!canManageModules) return;
        const next = input.checked;
        input.disabled = true;
        error.hidden = true;
        try {
          await api(`/api/companies/${encodeURIComponent(String(ctx.session.activeCompanyId ?? "default"))}/modules`, {
            method: "PATCH",
            body: { verticals: { [vertical.id]: next } },
          });
          clearConflictBanner();
          status.textContent = `${vertical.displayName} ${next ? "enabled" : "disabled"}.`;
          notify("success", `${vertical.displayName} ${next ? "enabled" : "disabled"}.`);
          await ctx.refreshSession();
        } catch (caught) {
          input.checked = !next;
          input.disabled = false;
          const message = errorWithCode(caught);
          const friendly = message.includes("E_MODULE_DEPENDENCY_BLOCKED")
            ? `E_MODULE_DEPENDENCY_BLOCKED: ${message.replace(/^E_MODULE_DEPENDENCY_BLOCKED:\s*/, "")}`
            : message;
          error.textContent = friendly;
          error.hidden = false;
          notify("error", friendly);
        }
      });
      list.appendChild(
        h(
          "label",
          { class: "sa-check sa-vertical-module-toggle", for: id, "data-vertical-module": vertical.id },
          input,
          h("span", null, vertical.displayName),
          h("span", { class: "sa-muted" }, ` (${vertical.id})`),
        ),
      );
    }
    replaceChildren(
      verticalModulesHost,
      h("h3", null, "Vertical modules"),
      muted("Enable or disable compiled verticals for the active company. Disable is blocked while vertical data exists."),
      list,
      status,
      error,
    );
  };
  renderVerticalModuleToggles();
  const renderVerticalDemoContributors = (): void => {
    const contributors = (Array.isArray(ctx.session.verticals) ? ctx.session.verticals : []).filter(
      (vertical) => Boolean(vertical.demoContributor),
    );
    verticalDemoHost.hidden = contributors.length === 0;
    if (contributors.length === 0) {
      replaceChildren(verticalDemoHost);
      return;
    }
    replaceChildren(
      verticalDemoHost,
      h("h3", null, "Vertical example-company contributors"),
      ...contributors.map((vertical) =>
        h(
          "div",
          { class: "sa-vertical-demo-contributor", "data-vertical-demo-contributor": vertical.id },
          h("strong", null, vertical.displayName),
          h("span", { class: "sa-muted" }, ` · ${vertical.demoContributor?.id ?? vertical.id}`),
          h(
            "p",
            { class: "sa-muted" },
            `Reserved example companies: ${(vertical.demoContributor?.reservedCompanyIds ?? []).join(", ")}`,
          ),
        ),
      ),
    );
  };
  renderVerticalDemoContributors();

  // ── Panels keyed by section id; visible tabs are RBAC/module filtered and
  // panel data loads lazily on tab activation (no eager admin/demo fetches).
  const visibleSections = SETTINGS_SECTIONS.filter((item) => {
    if (ctx.session.portalOnly) return item.id === "security-mfa";
    switch (item.id) {
      case "appearance":
      case "companies":
        return true;
      case "branding":
        return Boolean(ctx.session.modules?.subledgers) && canReportRead(ctx.session);
      case "example-company":
        return canReportRead(ctx.session) && canDemoRead(ctx.session);
      case "security-mfa":
        return Boolean(ctx.session.authActive);
      case "users-roles":
        return Boolean(ctx.session.authActive) && userAdmin;
      case "modules":
        return isSystemAdminSession(ctx.session) || canCompanyManage(ctx.session);
      default:
        return false;
    }
  });
  const panelContent: Record<string, Node[]> = {
    appearance: [appearancePanel],
    companies: [section("Companies", companyHost)],
    branding: [section("Invoice Branding", brandingHost)],
    "example-company": [
      section(optionalSettingsLabel("example-company", "Example Company (Demo & Training)"), demoHost, verticalDemoHost),
    ],
    "security-mfa": [section("Security & MFA", mfaHost)],
    "users-roles": [section("Users & Roles", usersHost)],
    modules: [
      section(
        "Modules & integrations",
        modulesHost,
        verticalModulesHost,
        muted("WORM, Mail and AI adapters stay opt-in and lazy-loaded."),
        optionalModulesHost,
      ),
    ],
  };
  const panels = new Map<string, HTMLElement>();
  for (const item of visibleSections) {
    const panel = h(
      "section",
      {
        class: "sa-settings__panel",
        role: "tabpanel",
        "data-settings-panel": item.id,
        "aria-label": optionalSettingsLabel(item.id, item.label),
      },
      ...(panelContent[item.id] ?? []),
    );
    panel.hidden = true;
    panels.set(item.id, panel);
  }

  let activeSection =
    options.initialSection && visibleSections.some((entry) => entry.id === options.initialSection)
      ? options.initialSection
      : "appearance";
  let demoBuilt = false;
  let brandingBuilt = false;
  let mfaBuilt = false;
  let usersBuilt = false;
  let optionalModulesBuilt = false;
  const ensurePanelData = (id: string): void => {
    if (id === "example-company" && !demoBuilt) {
      demoBuilt = true;
      const optionalDemo = optionalRenderDemoPanel(ctx);
      replaceChildren(demoHost, optionalDemo ?? renderDemoPanel(ctx));
    } else if (id === "modules" && !optionalModulesBuilt) {
      optionalModulesBuilt = true;
      if (!optionalRenderSettingsPanel("modules", ctx, optionalModulesHost)) {
        replaceChildren(optionalModulesHost);
      }
    } else if (id === "branding" && !brandingBuilt) {
      brandingBuilt = true;
      replaceChildren(brandingHost, renderBrandingPanel(ctx));
    } else if (id === "security-mfa" && !mfaBuilt) {
      mfaBuilt = true;
      if (typeof renderMfa === "function") renderMfa();
    } else if (id === "users-roles" && !usersBuilt) {
      usersBuilt = true;
      void loadUsers();
    }
  };

  const navButtons = new Map<string, HTMLButtonElement>();
  let dialogEl: HTMLDialogElement | null = null;
  const activateSection = (id: string): void => {
    if (!panels.has(id)) return;
    activeSection = id;
    for (const [key, panel] of panels) panel.hidden = key !== id;
    for (const [key, button] of navButtons) {
      const selected = key === id;
      button.setAttribute("aria-selected", selected ? "true" : "false");
      button.classList.toggle("is-active", selected);
      button.tabIndex = selected ? 0 : -1;
    }
    if (dialogEl) dialogEl.dataset.section = id;
    ensurePanelData(id);
  };
  const nav = h("div", {
    class: "sure-settings__nav",
    role: "tablist",
    "aria-label": "Settings sections",
    "aria-orientation": "vertical",
  });
  const syncNavOrientation = (): void => {
    nav.setAttribute(
      "aria-orientation",
      document.documentElement.dataset.device === "desktop" ? "vertical" : "horizontal",
    );
  };
  for (const item of visibleSections) {
    const label = optionalSettingsLabel(item.id, item.label);
    const button = h(
      "button",
      {
        type: "button",
        class: "sure-settings__tab sa-settings__tab",
        role: "tab",
        "data-settings-section": item.id,
        "aria-controls": `sa-settings-panel-${item.id}`,
        "aria-selected": "false",
        onclick: () => activateSection(item.id),
      },
      label,
    ) as HTMLButtonElement;
    navButtons.set(item.id, button);
    nav.appendChild(button);
  }
  nav.addEventListener("keydown", (event: KeyboardEvent) => {
    const keys = ["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Home", "End"];
    if (!keys.includes(event.key)) return;
    const order = visibleSections.map((entry) => entry.id);
    const index = order.indexOf(activeSection);
    if (index < 0 || order.length === 0) return;
    event.preventDefault();
    let next = index;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") next = (index + 1) % order.length;
    else if (event.key === "ArrowUp" || event.key === "ArrowLeft") next = (index - 1 + order.length) % order.length;
    else if (event.key === "Home") next = 0;
    else next = order.length - 1;
    const nextId = order[next]!;
    activateSection(nextId);
    navButtons.get(nextId)?.focus();
  });
  for (const [id, panel] of panels) panel.id = `sa-settings-panel-${id}`;

  const dialog = h(
    "dialog",
    {
      id: "sa-settings-dialog",
      class: "sure-dialog sure-settings",
      "aria-labelledby": "sa-settings-title",
    },
    h(
      "div",
      { class: "sure-dialog__header sa-settings__header" },
      h("span", { id: "sa-settings-title", class: "sure-dialog__title" }, "Settings"),
      h(
        "button",
        {
          id: "sa-settings-close",
          type: "button",
          class: "sure-dialog__close sa-settings__close",
          "aria-label": "Close settings",
          onclick: () => closeDialog(),
        },
        "Close",
      ),
    ),
    h(
      "div",
      { class: "sure-settings__body sure-settings__body--two-pane" },
      nav,
      h("div", { class: "sa-settings__panels" }, ...[...panels.values()]),
    ),
  ) as HTMLDialogElement;
  dialogEl = dialog;

  const onPresentation = (): void => {
    syncAppearance();
    syncNavOrientation();
  };
  try {
    window.addEventListener("sa:presentation", onPresentation);
  } catch {
    // non-DOM tests
  }

  let finalized = false;
  const finalize = (): void => {
    if (finalized) return;
    finalized = true;
    dialogClosed = true;
    try {
      window.removeEventListener("sa:presentation", onPresentation);
    } catch {
      // ignore
    }
    if (activeSettingsFinalize === finalize) activeSettingsFinalize = null;
    if (activeSettingsDialog === dialog) activeSettingsDialog = null;
    if (dialog.open) {
      try {
        dialog.close();
      } catch {
        // already closed
      }
    }
    dialog.remove();
    options.onClose?.();
  };
  activeSettingsFinalize = finalize;
  const closeDialog = (): void => {
    if (dialog.open) {
      try {
        dialog.close();
      } catch {
        finalize();
      }
    } else {
      finalize();
    }
  };
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeDialog();
  });
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) closeDialog();
  });
  dialog.addEventListener("close", () => finalize());

  syncNavOrientation();
  activateSection(activeSection);
  return { element: dialog };
}

/** Deterministically close and finalize the active Settings modal (navigation/logout). */
export function closeSettingsDialog(): void {
  if (activeSettingsFinalize) {
    const finalize = activeSettingsFinalize;
    finalize();
    return;
  }
  const dialog = activeSettingsDialog;
  if (!dialog) {
    const stray = document.getElementById("sa-settings-dialog");
    if (stray) stray.remove();
    return;
  }
  if (dialog.open) {
    try {
      dialog.close();
    } catch {
      dialog.dispatchEvent(new Event("close"));
    }
  } else {
    dialog.remove();
  }
}

/** Append and show the two-pane Settings modal; returns its controller. */
export function openSettingsDialog(
  ctx: ScreenContext,
  options: SettingsOptions = {},
): { dialog: HTMLDialogElement; close: () => void } {
  if (activeSettingsDialog && activeSettingsDialog.isConnected) {
    const existing = activeSettingsDialog;
    if (options.initialSection) {
      const tab = existing.querySelector<HTMLButtonElement>(
        `[data-settings-section="${options.initialSection}"]`,
      );
      tab?.click();
    }
    try {
      existing.focus();
    } catch {
      // ignore
    }
    return { dialog: existing, close: closeSettingsDialog };
  }
  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const userOnClose = options.onClose;
  let restored = false;
  const handle = settingsScreen(ctx, {
    ...options,
    onClose: () => {
      if (!restored) {
        restored = true;
        restoreFocusTo(previousFocus);
      }
      userOnClose?.();
    },
  });
  const dialog = handle.element as HTMLDialogElement;
  activeSettingsDialog = dialog;
  document.body.appendChild(dialog);
  try {
    dialog.showModal();
  } catch {
    dialog.setAttribute("open", "");
  }
  return {
    dialog,
    close: closeSettingsDialog,
  };
}
