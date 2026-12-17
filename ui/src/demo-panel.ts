// SPDX-License-Identifier: MIT
// Product-domain Example Company (Demo & Training) panel and first-run
// empty-state prompt. Every action is explicit (never automatic), confirmed
// for reset/remove, RBAC-gated, and refreshes session/workspace state.

import { h, replaceChildren } from "@shing.wong/sure-ui";
import renderTable from "./generated/data-table.ts";
import { api } from "./api.ts";
import {
  canDemoAdmin,
  canDemoRead,
  canReportRead,
  clearConflictBanner,
  errorMessage,
  muted,
  notify,
} from "./helpers.ts";
import type { ScreenContext } from "./screens.ts";
import { openConfirmDialog } from "./dialogs.ts";

type Rec = Record<string, any>;

function errorWithCode(error: unknown): string {
  if (error && typeof error === "object" && "code" in error) {
    const code = String((error as { code?: unknown }).code ?? "");
    const message = errorMessage(error);
    return code ? `${code}: ${message}` : message;
  }
  return errorMessage(error);
}

function statusSummaryRows(status: Rec): Rec[] {
  const rows: Rec[] = [
    { id: "companyStatus", field: "Status", value: String(status.companyStatus ?? "absent") },
    { id: "exists", field: "Exists / seeded", value: `${status.exists ? "yes" : "no"} / ${status.seeded ? "yes" : "no"}` },
    { id: "legalName", field: "Legal name", value: String(status.legalName ?? "Example Company (Demo & Training)") },
    { id: "baseCurrency", field: "Base currency", value: String(status.baseCurrency ?? "USD") },
    { id: "asOf", field: "Seeded as of", value: String(status.asOf ?? "—") },
    { id: "worm", field: "WORM", value: "disabled (NO WORM rows, actions or S3 calls)" },
  ];
  if (Array.isArray(status.warnings) && status.warnings.length > 0) {
    rows.push({ id: "warnings", field: "Warnings", value: status.warnings.join("; ") });
  }
  return rows;
}

function countRows(status: Rec): Rec[] {
  const counts = status.counts && typeof status.counts === "object" ? status.counts : {};
  const labels: Array<[string, string]> = [
    ["accounts", "Accounts"],
    ["transactions", "Transactions"],
    ["splits", "Splits"],
    ["customers", "Customers"],
    ["vendors", "Vendors"],
    ["invoices", "Invoices & credit notes"],
    ["bills", "Bills & bill credits"],
    ["payments", "Payments"],
    ["paymentBatches", "Payment batches"],
    ["bankStatements", "Bank statements"],
    ["bankRules", "Bank rules"],
    ["reconciliationSessions", "Reconciliation sessions"],
    ["budgets", "Budgets"],
    ["scheduledTransactions", "Scheduled journals"],
    ["aiProposals", "AI proposals"],
    ["accountsPeriods", "Accounting periods"],
  ];
  return labels
    .filter(([key]) => counts[key] !== undefined)
    .map(([key, label]) => ({ id: key, item: label, count: String(counts[key]) }));
}

export function renderDemoPanel(ctx: ScreenContext): HTMLElement {
  const root = h("div", { class: "sa-demo-panel" });
  if (!canReportRead(ctx.session)) {
    replaceChildren(root, muted("This role cannot read demo status."));
    return root;
  }
  if (!canDemoRead(ctx.session)) {
    replaceChildren(root, muted("Demo status and details require system_admin or membership on example-company."));
    return root;
  }
  const admin = canDemoAdmin(ctx.session);
  const statusHost = h("div");
  const countsHost = h("div", { class: "sa-table-wrap" });
  const messageHost = h("p", { class: "sa-muted", role: "status" });
  const actionMessage = h("p", { class: "sure-form__error", role: "alert" });
  actionMessage.hidden = true;
  const buttonRow = h("div", { class: "sa-form__actions" });
  let status: Rec | null = null;
  let busy = false;

  const setActionError = (message: string): void => {
    actionMessage.textContent = message;
    actionMessage.hidden = message.length === 0;
  };

  const render = (): void => {
    if (!status) {
      replaceChildren(statusHost, muted("Loading demo status…"));
      replaceChildren(countsHost);
      return;
    }
    replaceChildren(
      statusHost,
      h(
        "p",
        { class: "sa-banner sa-banner--warning", role: "note" },
        "Synthetic training data only: customers, vendors, tax IDs, documents and transactions are fictional. Do not enter real data in the Example Company.",
      ),
      h(
        "p",
        { class: "sa-banner", role: "note" },
        "NO WORM: the Example Company is created with worm_enabled=false, has no WORM UI/actions and never writes WORM rows or contacts S3.",
      ),
      renderTable({
        columns: [
          { name: "field", label: "Demo property" },
          { name: "value", label: "Value" },
        ],
        rows: statusSummaryRows(status),
        idKey: "id",
      }) as HTMLElement,
    );
    const rows = countRows(status);
    replaceChildren(
      countsHost,
      rows.length > 0
        ? renderTable({
            columns: [
              { name: "item", label: "Synthetic dataset" },
              { name: "count", label: "Count" },
            ],
            rows,
            idKey: "id",
          }) as HTMLElement
        : muted("No demo dataset rows yet."),
    );
    const exists = Boolean(status.exists && status.isDemo && status.seeded);
    const canCreate = admin && !exists && status.companyStatus !== "conflict";
    const canOpen = exists && Array.isArray(ctx.session.companies) && ctx.session.companies.some((company) => company.id === (status!.reservedCompanyId ?? "example-company"));
    const createButton = h(
      "button",
      {
        id: "sa-demo-create",
        type: "button",
        class: "btn-primary",
        disabled: busy || !canCreate,
        onclick: async () => {
          if (busy) return;
          busy = true;
          setActionError("");
          render();
          try {
            await api("/api/demo/create", { method: "POST", body: {} });
            clearConflictBanner();
            notify("success", "Example Company created with synthetic training data.");
            busy = false;
            await ctx.refreshWorkspace();
          } catch (error) {
            busy = false;
            setActionError(errorWithCode(error));
            notify("error", errorWithCode(error));
            render();
          }
        },
      },
      "Create Example Company",
    );
    const openButton = h(
      "button",
      {
        id: "sa-demo-open",
        type: "button",
        class: "btn-secondary",
        disabled: busy || !canOpen,
        onclick: async () => {
          if (busy || !canOpen) return;
          busy = true;
          render();
          const settingsDialog = document.getElementById("sa-settings-dialog") as HTMLDialogElement | null;
          if (settingsDialog) {
            try {
              if (settingsDialog.open) settingsDialog.close();
              else settingsDialog.remove();
            } catch {
              settingsDialog.remove();
            }
          }
          try {
            await ctx.setActiveCompany(String(status!.reservedCompanyId ?? "example-company"));
            ctx.navigate("invoices");
          } catch (error) {
            busy = false;
            setActionError(errorWithCode(error));
            notify("error", errorWithCode(error));
            render();
          }
        },
      },
      "Open Example Company",
    );
    const resetButton = h(
      "button",
      {
        id: "sa-demo-reset",
        type: "button",
        class: "btn-secondary",
        disabled: busy || !admin || !exists,
        onclick: async () => {
          if (busy || !admin || !exists) return;
          const confirmed = await openConfirmDialog({
            title: "Reset Example Company data?",
            detail: "Reset demo data? This permanently deletes and recreates ONLY the Example Company synthetic dataset. Production companies are untouched.",
            confirmLabel: "Reset demo data",
            danger: true,
          });
          if (!confirmed) return;
          busy = true;
          setActionError("");
          render();
          try {
            await api("/api/demo/reset", { method: "POST", body: { confirm: true } });
            clearConflictBanner();
            notify("success", "Example Company demo data reset.");
            busy = false;
            await ctx.refreshWorkspace();
          } catch (error) {
            busy = false;
            setActionError(errorWithCode(error));
            notify("error", errorWithCode(error));
            render();
          }
        },
      },
      "Reset demo data",
    );
    const removeButton = h(
      "button",
      {
        id: "sa-demo-remove",
        type: "button",
        class: "btn-secondary",
        disabled: busy || !admin || !exists,
        onclick: async () => {
          if (busy || !admin || !exists) return;
          const confirmed = await openConfirmDialog({
            title: "Remove Example Company?",
            detail: "Remove Example Company? This permanently deletes ONLY the example-company synthetic dataset. Production companies, books, accounts and transactions are untouched.",
            confirmLabel: "Remove Example Company",
            danger: true,
          });
          if (!confirmed) return;
          busy = true;
          setActionError("");
          render();
          try {
            await api("/api/demo", { method: "DELETE", body: { confirm: true } });
            clearConflictBanner();
            notify("success", "Example Company removed; production data untouched.");
            busy = false;
            await ctx.refreshWorkspace();
          } catch (error) {
            busy = false;
            setActionError(errorWithCode(error));
            notify("error", errorWithCode(error));
            render();
          }
        },
      },
      "Remove Example Company",
    );
    replaceChildren(buttonRow, createButton, openButton, resetButton, removeButton);
    messageHost.textContent = admin
      ? exists
        ? "Example Company is installed. Opening it switches the active company; Reset/Remove require confirmation."
        : "Create the Example Company to explore AR/AP, banking, FX, budgets and branded invoices with fictional data."
      : "Demo create/reset/remove require system_admin. Status is read-only for this role.";
  };

  const load = async (): Promise<void> => {
    try {
      const data = await api<{ status: Rec }>("/api/demo/status");
      status = data.status;
      render();
    } catch (error) {
      setActionError(errorWithCode(error));
      replaceChildren(statusHost, muted(errorWithCode(error)));
    }
  };

  replaceChildren(root, statusHost, countsHost, messageHost, actionMessage, buttonRow);
  void load();
  return root;
}

export function renderTryDemoCard(ctx: ScreenContext): HTMLElement {
  const root = h("div", { class: "sa-demo-promo" });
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
          await api("/api/demo/create", { method: "POST", body: {} });
          clearConflictBanner();
          notify("success", "Example Company created with synthetic training data.");
          await ctx.refreshSession();
          renderReady(true);
        } catch (error) {
          notify("error", errorWithCode(error));
          createButton.disabled = false;
        }
      },
    },
    "Create Example Company",
  );
  const openButton = h(
    "button",
    {
      id: "sa-try-demo-open",
      type: "button",
      class: "btn-secondary",
      disabled: true,
      onclick: async () => {
        try {
          await ctx.setActiveCompany("example-company");
          ctx.navigate("invoices");
        } catch (error) {
          notify("error", errorWithCode(error));
        }
      },
    },
    "Open Example Company",
  );
  const renderReady = (ready: boolean): void => {
    replaceChildren(
      body,
      h("h3", null, "Try the Example Company"),
      muted(
        "Optional synthetic training data (fictional customers, invoices, bills, payments, bank statements and branded documents). Never created automatically; production companies are untouched and the Example Company has no WORM actions.",
      ),
      statusLine,
      h("div", { class: "sa-form__actions" }, ready ? null : createButton, openButton),
    );
    openButton.disabled = !ready;
    statusLine.textContent = ready
      ? "Example Company is ready. Open it to explore the demo dataset; return to your production company at any time from the banner."
      : "Create the Example Company to explore the workbenches without touching production books.";
  };
  renderReady(false);
  replaceChildren(root, body);
  void api<{ status: Rec }>("/api/demo/status")
    .then((data) => {
      if (data.status?.exists && data.status?.isDemo && data.status?.seeded) renderReady(true);
      else if (data.status?.companyStatus === "conflict") {
        statusLine.textContent = "Reserved demo identity conflicts with an existing company; demo creation is disabled.";
        createButton.disabled = true;
      }
    })
    .catch(() => undefined);
  return root;
}
