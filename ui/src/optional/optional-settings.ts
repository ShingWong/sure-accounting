// SPDX-License-Identifier: MIT
// Optional Settings extensions: Company Optional Modules toggles and the
// 4-company Louisiana Example Companies lifecycle panel. Rendered only when
// the optional UI registry is compiled into the bundle.

import { h, replaceChildren } from "@shing.wong/sure-ui";
import { api } from "../api.ts";
import {
  canCompanyManage,
  canDemoAdmin,
  canDemoRead,
  canReportRead,
  clearConflictBanner,
  errorMessage,
  isSystemAdminSession,
  muted,
  notify,
  statusBadge,
} from "../helpers.ts";
import { openConfirmDialog } from "../dialogs.ts";

type Rec = Record<string, any>;

let pendingClerkNotice: { email: string; password: string } | null = null;
let panelDisposed = false;

function errorWithCode(error: unknown): string {
  if (error && typeof error === "object" && "code" in error) {
    const code = String((error as { code?: unknown }).code ?? "");
    const message = errorMessage(error);
    return code ? `${code}: ${message}` : message;
  }
  return errorMessage(error);
}

function captureClerkNotice(result: Rec): void {
  const clerk = result?.clerk ?? result?.demoCredentials ?? null;
  const email = String(clerk?.email ?? result?.clerkEmail ?? "");
  const password = String(clerk?.password ?? result?.password ?? "");
  if (email && password) pendingClerkNotice = { email, password };
}

function activeCompanyId(ctx: Rec): string {
  return String(ctx.session?.activeCompanyId ?? "default");
}

export function renderOptionalModulesSettings(ctx: Rec, host: HTMLElement): boolean {
  panelDisposed = false;
  const canManage = canCompanyManage(ctx.session);
  const buildFlags = ctx.session?.buildFlags ?? { inventory: true, payroll: true, projects: true, enterpriseDemo: true };
  const modules: Array<{ key: "inventory" | "payroll" | "projects" | "selfEmployedTax"; id: string; label: string; buildKey: "inventory" | "payroll" | "projects" | "payroll" }> = [
    { key: "inventory", id: "sa-mod-inventory", label: "Inventory", buildKey: "inventory" },
    { key: "payroll", id: "sa-mod-payroll", label: "Payroll", buildKey: "payroll" },
    { key: "projects", id: "sa-mod-projects", label: "Projects, Proposals & Commissions", buildKey: "projects" },
    { key: "selfEmployedTax", id: "sa-mod-self-employed", label: "Self-Employed Tax & Draws", buildKey: "payroll" },
  ];
  const status = h("p", { class: "sa-muted", role: "status" }, "Optional modules extend the active company only; production companies default OFF.");
  const error = h("p", { class: "sure-form__error", role: "alert" });
  error.hidden = true;
  const list = h("div", { class: "sa-optional-module-list" });
  for (const module of modules) {
    const compiled = buildFlags[module.buildKey] === true;
    const checked = ctx.session?.companyModules?.[module.key] === true;
    const input = h("input", {
      id: module.id,
      type: "checkbox",
      name: module.key,
      checked,
      disabled: !canManage || !compiled,
      onchange: async (event: Event) => {
        if (!canManage) return;
        const target = event.target as HTMLInputElement;
        const next = target.checked;
        target.disabled = true;
        error.hidden = true;
        try {
          await api(`/api/companies/${encodeURIComponent(activeCompanyId(ctx))}/modules`, {
            method: "PATCH",
            body: { [module.key]: next },
          });
          clearConflictBanner();
          status.textContent = `${module.label} ${next ? "enabled" : "disabled"} for ${activeCompanyId(ctx)}.`;
          notify("success", `${module.label} ${next ? "enabled" : "disabled"}.`);
          await ctx.refreshSession();
        } catch (caught) {
          target.checked = !next;
          target.disabled = !canManage || !compiled;
          error.textContent = errorWithCode(caught);
          error.hidden = false;
          notify("error", errorWithCode(caught));
        }
      },
    }) as HTMLInputElement;
    list.appendChild(
      h(
        "label",
        { class: "sa-check sa-optional-module-toggle", for: module.id },
        input,
        h("span", null, module.label),
        compiled ? null : h("span", { class: "sa-muted" }, " (not compiled in this build)"),
      ),
    );
  }
  if (!canManage) {
    error.textContent = "Changing company modules requires company_owner or system_admin.";
    error.hidden = false;
  }
  replaceChildren(
    host,
    h("h3", null, "Company Optional Modules"),
    muted("Enable or disable Inventory, Payroll, Projects and Self-Employed Tax for the active company. Disable is fail-closed and non-destructive."),
    list,
    status,
    error,
  );
  return true;
}

export function renderOptionalDemoPanel(ctx: Rec): HTMLElement | null {
  if (!__SURE_ENTERPRISE_DEMO__) return null;
  panelDisposed = false;
  const root = h("div", { class: "sa-demo-panel sa-demo-la-panel" });
  if (!canReportRead(ctx.session)) {
    replaceChildren(root, muted("This role cannot read demo status."));
    return root;
  }
  if (!canDemoRead(ctx.session)) {
    replaceChildren(root, muted("Demo status and details require system_admin or membership on a demo company."));
    return root;
  }
  const admin = canDemoAdmin(ctx.session);
  const statusHost = h("div");
  const summaryHost = h("div", { class: "sa-table-wrap" });
  const messageHost = h("p", { class: "sa-muted", role: "status" });
  const errorHost = h("p", { class: "sure-form__error", role: "alert" });
  errorHost.hidden = true;
  const actionsHost = h("div", { class: "sa-form__actions" });
  const noticeHost = h("div", { id: "sa-demo-clerk-notice", class: "sa-banner sa-banner--warning", role: "status" });
  let suiteStatus: Rec | null = null;
  let busy = false;

  const setError = (message: string): void => {
    errorHost.textContent = message;
    errorHost.hidden = message.length === 0;
  };

  const renderNotice = (): void => {
    if (!pendingClerkNotice) {
      noticeHost.hidden = true;
      replaceChildren(noticeHost);
      return;
    }
    noticeHost.hidden = false;
    replaceChildren(
      noticeHost,
      h("strong", null, "One-time demo payroll_clerk credentials"),
      h("p", { class: "sa-muted" }, "This password is generated at runtime, shown once, and is not written to logs, audit or WORM."),
      h(
        "p",
        { class: "sa-optional-credential-line" },
        "Email: ",
        h("code", { id: "sa-demo-clerk-email" }, pendingClerkNotice.email),
        " · Password: ",
        h("code", { id: "sa-demo-clerk-password" }, pendingClerkNotice.password),
      ),
    );
  };

  const render = (): void => {
    if (panelDisposed) return;
    const profiles: Rec[] = Array.isArray(suiteStatus?.companies)
      ? suiteStatus!.companies
      : Array.isArray(suiteStatus?.profiles)
        ? suiteStatus!.profiles
        : [];
    const installed = profiles.some((profile) => profile.exists && profile.isDemo);
    const allSeeded = profiles.length === 4 && profiles.every((profile) => profile.seeded);
    const anyConflict = suiteStatus?.companyStatus === "conflict" || profiles.some((profile) => profile.companyStatus === "conflict");
    const totalW2 = profiles.reduce((sum, profile) => sum + Number(profile.headcount ?? profile.payrollEmployeeCount ?? 0), 0);
    const soloCount = profiles.filter((profile) => profile.enabledModules?.selfEmployedTax && !profile.enabledModules?.payroll).length;
    replaceChildren(
      statusHost,
      h(
        "p",
        { class: "sa-banner sa-banner--warning", role: "note" },
        `Synthetic Louisiana training data only: ${totalW2} W-2 employees + ${soloCount} Solo self-employed consultant. Customers, employees, tax IDs, wages and transactions are fictional. Do not enter real data in demo companies.`,
      ),
      h(
        "p",
        { class: "sa-banner", role: "note" },
        "NO WORM: demo companies are created with worm_enabled=false and never write WORM rows or contact S3. Production companies are never modified.",
      ),
    );
    const rows = profiles.map((profile) => ({
      id: String(profile.id ?? profile.companyId ?? ""),
      legalName: String(profile.legalName ?? ""),
      modules: profile.enabledModulesJson ?? JSON.stringify(profile.enabledModules ?? {}),
      headcount: String(profile.headcount ?? profile.payrollEmployeeCount ?? 0),
      runs: `${String(profile.postedRunCount ?? 0)} posted / ${String(profile.runCount ?? 0)} total`,
      status: statusBadge(profile.companyStatus ?? "absent"),
    }));
    if (rows.length > 0) {
      const table = h("table", { class: "sure-table sa-optional-demo-table" });
      const thead = h(
        "thead",
        null,
        h(
          "tr",
          null,
          ...["Company", "Legal name", "Enabled modules", "W-2", "Payroll runs", "Status", "Open"].map((label) =>
            h("th", { class: "sure-table__cell" }, label),
          ),
        ),
      );
      const tbody = h("tbody");
      for (const profile of profiles) {
        const id = String(profile.id ?? profile.companyId ?? "");
        const available = (ctx.session?.companies ?? []).some((company: Rec) => company.id === id);
        tbody.appendChild(
          h(
            "tr",
            { class: "sure-table__row", "data-demo-company": id },
            h("td", { class: "sure-table__cell" }, id),
            h("td", { class: "sure-table__cell" }, String(profile.legalName ?? "")),
            h("td", { class: "sure-table__cell sa-optional-modules-cell" }, profile.enabledModulesJson ?? JSON.stringify(profile.enabledModules ?? {})),
            h("td", { class: "sure-table__cell sure-num" }, String(profile.headcount ?? profile.payrollEmployeeCount ?? 0)),
            h("td", { class: "sure-table__cell" }, `${String(profile.postedRunCount ?? 0)} posted / ${String(profile.runCount ?? 0)} total`),
            h("td", { class: "sure-table__cell" }, statusBadge(profile.companyStatus ?? "absent")),
            h(
              "td",
              { class: "sure-table__cell" },
              h(
                "button",
                {
                  type: "button",
                  class: "btn-secondary sa-screen-action",
                  "data-demo-open": id,
                  disabled: busy || !available,
                  onclick: async () => {
                    if (busy || !available) return;
                    busy = true;
                    render();
                    const dialog = document.getElementById("sa-settings-dialog") as HTMLDialogElement | null;
                    if (dialog) {
                      try {
                        if (dialog.open) dialog.close();
                        else dialog.remove();
                      } catch {
                        dialog.remove();
                      }
                    }
                    try {
                      await ctx.setActiveCompany(id);
                      ctx.navigate("overview");
                    } catch (error) {
                      busy = false;
                      setError(errorWithCode(error));
                      render();
                    }
                  },
                },
                "Open",
              ),
            ),
          ),
        );
      }
      replaceChildren(summaryHost, h("table", { class: "sure-table" }, thead, tbody));
      void table;
      void rows;
    } else {
      replaceChildren(summaryHost, muted("No demo suite companies are installed."));
    }

    const createButton = h(
      "button",
      {
        id: "sa-demo-create",
        type: "button",
        class: "btn-primary",
        disabled: busy || !admin || anyConflict || allSeeded,
        onclick: async () => {
          if (busy || !admin || anyConflict || allSeeded) return;
          busy = true;
          setError("");
          render();
          try {
            const result = await api<Rec>("/api/demo/create", { method: "POST", body: {} });
            captureClerkNotice(result);
            clearConflictBanner();
            notify("success", "Louisiana 4-company demo suite created.");
            busy = false;
            await ctx.refreshWorkspace();
          } catch (error) {
            busy = false;
            setError(errorWithCode(error));
            notify("error", errorWithCode(error));
            render();
          }
        },
      },
      "Create Louisiana Demo Suite",
    );
    const resetButton = h(
      "button",
      {
        id: "sa-demo-reset",
        type: "button",
        class: "btn-secondary",
        disabled: busy || !admin || !installed || anyConflict,
        onclick: async () => {
          if (busy || !admin || !installed || anyConflict) return;
          const confirmed = await openConfirmDialog({
            title: "Reset Louisiana Demo Suite?",
            detail:
              "Reset permanently deletes and reseeds ONLY the 4 reserved Louisiana demo companies and demo credentials. Production companies are untouched.",
            confirmLabel: "Reset demo suite",
            danger: true,
          });
          if (!confirmed) return;
          busy = true;
          setError("");
          render();
          try {
            const result = await api<Rec>("/api/demo/reset", { method: "POST", body: { confirm: true } });
            captureClerkNotice(result);
            clearConflictBanner();
            notify("success", "Louisiana 4-company demo suite reset.");
            busy = false;
            await ctx.refreshWorkspace();
          } catch (error) {
            busy = false;
            setError(errorWithCode(error));
            notify("error", errorWithCode(error));
            render();
          }
        },
      },
      "Reset demo suite",
    );
    const removeButton = h(
      "button",
      {
        id: "sa-demo-remove",
        type: "button",
        class: "btn-secondary",
        disabled: busy || !admin || (!installed && !pendingClerkNotice),
        onclick: async () => {
          if (busy || !admin || (!installed && !pendingClerkNotice)) return;
          const confirmed = await openConfirmDialog({
            title: "Remove Louisiana Demo Suite?",
            detail:
              "Remove permanently deletes all 4 Louisiana demo companies, any legacy example-company marked is_demo=1, and demo credentials. Production companies are untouched.",
            confirmLabel: "Remove demo suite",
            danger: true,
          });
          if (!confirmed) return;
          busy = true;
          setError("");
          render();
          try {
            await api("/api/demo", { method: "DELETE", body: { confirm: true } });
            pendingClerkNotice = null;
            clearConflictBanner();
            notify("success", "Louisiana demo suite removed; production data untouched.");
            busy = false;
            await ctx.refreshWorkspace();
          } catch (error) {
            busy = false;
            setError(errorWithCode(error));
            notify("error", errorWithCode(error));
            render();
          }
        },
      },
      "Remove demo suite",
    );
    replaceChildren(actionsHost, createButton, resetButton, removeButton);
    messageHost.textContent = admin
      ? allSeeded
        ? "The 4-company Louisiana demo suite is installed. Reset and Remove require confirmation."
        : "Create the deterministic 4-company Louisiana demo suite: 152 W-2 employees + 1 Solo consulting company."
      : "Demo create/reset/remove require system_admin. Status is read-only for this role.";
    renderNotice();
    void rows;
  };

  const load = async (): Promise<void> => {
    try {
      const data = await api<{ status: Rec }>("/api/demo/status");
      suiteStatus = data.status;
      render();
    } catch (error) {
      setError(errorWithCode(error));
      replaceChildren(statusHost, muted(errorWithCode(error)));
    }
  };

  replaceChildren(root, statusHost, summaryHost, messageHost, actionsHost, noticeHost, errorHost);
  void load();
  return root;
}

export function renderOptionalTryDemoCard(ctx: Rec): HTMLElement | null {
  if (!__SURE_ENTERPRISE_DEMO__) return null;
  const root = h("div", { class: "sa-demo-promo sa-demo-la-promo" });
  const admin = canDemoAdmin(ctx.session);
  if (!admin || !canReportRead(ctx.session)) {
    root.hidden = true;
    return root;
  }
  const body = h("div");
  const statusLine = h("p", { class: "sa-muted", role: "status" });
  const createButton = h(
    "button",
    {
      id: "sa-try-demo-create",
      type: "button",
      class: "btn-primary",
      onclick: async () => {
        createButton.disabled = true;
        try {
          const result = await api<Rec>("/api/demo/create", { method: "POST", body: {} });
          captureClerkNotice(result);
          clearConflictBanner();
          notify("success", "Louisiana 4-company demo suite created with synthetic training data.");
          await ctx.refreshWorkspace();
        } catch (error) {
          notify("error", errorWithCode(error));
          createButton.disabled = false;
        }
      },
    },
    "Create Louisiana Demo Suite",
  );
  const openButtons = h("div", { class: "sa-form__actions" });
  const openButton = (companyId: string, label: string): HTMLElement =>
    h(
      "button",
      {
        type: "button",
        class: "btn-secondary",
        "data-try-demo-open": companyId,
        disabled: true,
        onclick: async () => {
          try {
            await ctx.setActiveCompany(companyId);
            ctx.navigate("overview");
          } catch (error) {
            notify("error", errorWithCode(error));
          }
        },
      },
      label,
    ) as HTMLButtonElement;
  const restaurantBtn = openButton("example-la-restaurant", "Open Restaurant");
  const retailBtn = openButton("example-la-retail", "Open Retail");
  const consultingBtn = openButton("example-la-consulting", "Open Consulting");
  const mechanicalBtn = openButton("example-la-mechanical", "Open Mechanical");
  const buttons = [restaurantBtn, retailBtn, consultingBtn, mechanicalBtn];
  const renderReady = (ready: boolean): void => {
    for (const button of buttons) {
      (button as HTMLButtonElement).disabled = !ready;
    }
    replaceChildren(
      body,
      h("h3", null, "Try the Louisiana Demo Suite"),
      muted(
        "4 synthetic Louisiana companies: restaurant (68 W-2), retail (44 W-2), solo consulting (SE tax), and mechanical contractor (40 W-2 with projects). Never created automatically; production companies are untouched.",
      ),
      statusLine,
      h("div", { class: "sa-form__actions" }, ready ? null : createButton, ready ? h("span", null, "Open:") : null, ready ? openButtons : null),
    );
  };
  replaceChildren(openButtons, ...buttons);
  renderReady(false);
  replaceChildren(root, body);
  void api<{ status: Rec }>("/api/demo/status")
    .then((data) => {
      const status = data.status ?? {};
      const profiles: Rec[] = Array.isArray(status.companies) ? status.companies : [];
      const ready = profiles.length === 4 && profiles.every((profile) => profile.seeded);
      if (ready) renderReady(true);
      else if (status.companyStatus === "conflict") {
        statusLine.textContent = "A reserved demo company id exists as a production company; demo creation is disabled.";
        createButton.disabled = true;
      }
    })
    .catch(() => undefined);
  return root;
}

export function markOptionalPanelsDisposed(): void {
  panelDisposed = true;
}
