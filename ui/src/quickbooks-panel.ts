// SPDX-License-Identifier: MIT
// Product-domain QuickBooks import/export panel. Uses only the shared sure-ui
// h() element factory and the sure-factor generated form renderer.

import { h, replaceChildren } from "@shing.wong/sure-ui";
import { rawDownload, rawUpload } from "./api.ts";
import { quickbooksExportSpec } from "./forms.ts";
import {
  canQuickbooksImport,
  canReportExport,
  errorMessage,
  muted,
  notify,
  screenHeader,
  section,
} from "./helpers.ts";

const IMPORT_FORMATS = [
  "auto",
  "iif",
  "qbo-csv",
  "qbo-zip",
  "qbo-coa",
  "qbo-customers",
  "qbo-vendors",
  "qbo-journal",
  "qbo-invoices",
  "qbo-bills",
  "qbo-trial-balance",
];

function badgeFor(label: string, status: string | undefined): HTMLElement {
  const value = String(status ?? "NOT_CHECKED");
  const tone = value === "PASS" ? "posted" : value === "FAIL" ? "voided" : "imported";
  return h("span", { class: `sa-badge sa-badge--${tone}`, "data-status": value }, `${label}: ${value}`);
}

function reconciliationBadges(result: Record<string, any>): HTMLElement {
  const reconciliation = result?.reconciliation ?? {};
  return h(
    "div",
    { class: "sa-row", "aria-label": "QuickBooks L1-L4 reconciliation" },
    badgeFor("L1 Journal", reconciliation.journalBalance),
    badgeFor("L2 Trial Balance", reconciliation.trialBalance),
    badgeFor("L3 AR", reconciliation.accountsReceivable),
    badgeFor("L3 AP", reconciliation.accountsPayable),
    badgeFor("L4 Completeness", reconciliation.sourceCompleteness),
  );
}

export function renderQuickbooksPanel(
  renderForm: (spec: any, options: any) => HTMLElement,
  session?: Record<string, any>,
): HTMLElement {
  const canExport = canReportExport(session);
  const canImport = canQuickbooksImport(session);
  const root = h("div", { class: "sa-screen" });
  if (session?.modules?.quickbooks === false) {
    replaceChildren(
      root,
      screenHeader("Ledger", "QuickBooks Import/Export"),
      section(
        "QuickBooks import / export",
        muted("The QuickBooks module is disabled for this company."),
      ),
    );
    return root;
  }
  if (!canExport && !canImport) {
    replaceChildren(
      root,
      screenHeader("Ledger", "QuickBooks Import/Export"),
      section(
        "QuickBooks import / export",
        muted("QuickBooks export requires report:export; import requires account:manage and journal:post."),
      ),
    );
    return root;
  }

  const exportResult = h("p", { class: "sa-muted", role: "status" }, "No export yet.");
  const exportFormHost = h("div");
  const importResult = h("pre", { class: "sa-pre", role: "status" });
  const badgeHost = h("div", { "aria-live": "polite" });
  const planLine = h("p", { class: "sa-muted", role: "status" }, "Run a dry-run preview to generate a plan fingerprint.");
  const fileInput = h("input", {
    id: "sa-quickbooks-file",
    type: "file",
    accept: ".iif,.zip,.csv",
    "aria-label": "QuickBooks file or ZIP to import",
  }) as HTMLInputElement;
  const formatSelect = h("select", {
    id: "sa-quickbooks-format",
    "aria-label": "QuickBooks import format",
  }) as HTMLSelectElement;
  for (const format of IMPORT_FORMATS) {
    formatSelect.append(h("option", { value: format }, format === "auto" ? "Auto-detect" : format));
  }
  const sourceIdInput = h("input", {
    id: "sa-quickbooks-source-id",
    type: "text",
    placeholder: "Optional stable source id",
    "aria-label": "QuickBooks source id",
  }) as HTMLInputElement;
  const encodingSelect = h("select", {
    id: "sa-quickbooks-encoding",
    "aria-label": "QuickBooks text encoding",
  }) as HTMLSelectElement;
  encodingSelect.append(h("option", { value: "utf-8" }, "UTF-8"));
  encodingSelect.append(h("option", { value: "windows-1252" }, "Windows-1252 (legacy IIF)"));
  const dryRun = h("input", {
    id: "sa-quickbooks-dry-run",
    type: "checkbox",
  }) as HTMLInputElement;
  dryRun.checked = true;
  let pendingPlan: { fingerprint: string; format: string; sourceId: string; encoding: string; filename: string } | null = null;
  let busy = false;

  const confirmButton = h(
    "button",
    {
      id: "sa-quickbooks-confirm",
      type: "button",
      class: "btn-primary",
      disabled: true,
      onclick: async () => {
        if (!pendingPlan) {
          notify("error", "Run a dry-run preview before committing the plan.");
          return;
        }
        const file = fileInput.files?.[0];
        if (!file) {
          notify("error", "Choose the QuickBooks file to import.");
          return;
        }
        await submitImport(false, pendingPlan.fingerprint);
      },
    },
    "Confirm & Commit Plan",
  ) as HTMLButtonElement;

  const invalidatePendingPlan = (): void => {
    if (!pendingPlan) return;
    pendingPlan = null;
    confirmButton.disabled = true;
    planLine.textContent = "Input changed; run a new dry-run preview to generate a fresh plan fingerprint.";
  };
  fileInput.addEventListener("change", invalidatePendingPlan);
  formatSelect.addEventListener("change", invalidatePendingPlan);
  sourceIdInput.addEventListener("input", invalidatePendingPlan);
  encodingSelect.addEventListener("change", invalidatePendingPlan);

  const submitImport = async (dryRunMode: boolean, planHash?: string): Promise<void> => {
    if (busy) return;
    const file = fileInput.files?.[0];
    if (!file) {
      notify("error", "Choose a QuickBooks .iif, .zip or .csv file first.");
      return;
    }
    busy = true;
    try {
      const asciiFilename =
        file.name.replace(/[^\x20-\x7E]+/g, "_").replace(/[\r\n"\\]/g, "_") || "import.iif";
      const headers: Record<string, string> = {
        "content-type": "application/octet-stream",
        "x-quickbooks-filename": asciiFilename,
        "x-quickbooks-format": formatSelect.value,
        "x-quickbooks-dry-run": dryRunMode ? "true" : "false",
        "x-quickbooks-encoding": encodingSelect.value,
      };
      const sourceId = sourceIdInput.value.trim();
      if (sourceId) headers["x-quickbooks-source-id"] = sourceId;
      if (planHash) headers["x-quickbooks-plan-hash"] = planHash;
      const result = await rawUpload("/api/quickbooks/import", await file.arrayBuffer(), headers);
      importResult.textContent = JSON.stringify(result, null, 2);
      replaceChildren(badgeHost, reconciliationBadges(result));
      if (dryRunMode) {
        pendingPlan = {
          fingerprint: String(result.planFingerprint ?? ""),
          format: formatSelect.value,
          sourceId,
          encoding: encodingSelect.value,
          filename: asciiFilename,
        };
        planLine.textContent = `Plan fingerprint: ${pendingPlan.fingerprint}`;
        confirmButton.disabled = !pendingPlan.fingerprint;
        notify("success", `Preview ready: ${String(result.transactionsCreated ?? 0)} transactions planned.`);
      } else {
        pendingPlan = null;
        confirmButton.disabled = true;
        planLine.textContent = `Committed plan ${planHash ?? ""}`.trim();
        notify("success", `Imported ${String(result.transactionsCreated ?? 0)} transactions.`);
      }
    } catch (error) {
      importResult.textContent = errorMessage(error);
      notify("error", errorMessage(error));
    } finally {
      busy = false;
    }
  };

  const importButton = h(
    "button",
    {
      id: "sa-quickbooks-import",
      type: "button",
      class: "btn-secondary",
      onclick: async () => {
        await submitImport(dryRun.checked);
      },
    },
    "Import / Preview",
  );

  const importControls = h(
    "div",
    { class: "sa-row" },
    h("label", { for: "sa-quickbooks-format" }, "Format ", formatSelect),
    h("label", { for: "sa-quickbooks-encoding" }, "Encoding ", encodingSelect),
    h("label", { for: "sa-quickbooks-source-id" }, "Source ID ", sourceIdInput),
    h("label", { for: "sa-quickbooks-dry-run" }, dryRun, " Dry run"),
    fileInput,
    importButton,
    confirmButton,
  );

  let values: Record<string, string> = { format: "qbo-zip", includeNonPosted: "false", asOfDate: "" };
  let exportBusy = false;
  const renderExportForm = (): void => {
    const form = renderForm(quickbooksExportSpec(), {
      values,
      errors: {},
      busy: exportBusy,
      submitLabel: "Download export",
      validate: true,
      onChange: (name: string, value: string) => {
        values[name] = value;
      },
      onSubmit: async (submitted: Record<string, string>) => {
        values = { ...submitted };
        exportBusy = true;
        renderExportForm();
        try {
          const params = new URLSearchParams({
            format: values.format || "qbo-zip",
            includeNonPosted: values.includeNonPosted === "true" ? "true" : "false",
          });
          if (values.asOfDate) params.set("asOfDate", values.asOfDate);
          const response = await rawDownload(`/api/quickbooks/export?${params.toString()}`);
          const blob = await response.blob();
          const url = URL.createObjectURL(blob);
          const extension = values.format === "qbo-zip" ? "zip" : values.format === "iif" ? "iif" : "csv";
          const anchor = h("a", {
            href: url,
            download: `sure-accounting-quickbooks-export.${extension}`,
          });
          anchor.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
          exportResult.textContent =
            `Exported ${response.headers.get("x-sure-export-transactions") ?? "0"} transactions, ` +
            `${response.headers.get("x-sure-export-accounts") ?? "0"} accounts (${blob.size} bytes).`;
          notify("success", "QuickBooks export downloaded.");
        } catch (error) {
          notify("error", errorMessage(error));
        } finally {
          exportBusy = false;
          renderExportForm();
        }
      },
    });
    replaceChildren(exportFormHost, form);
  };
  if (canExport) renderExportForm();

  const children: Array<Node | null> = [screenHeader("Ledger", "QuickBooks Import/Export")];
  if (canExport) {
    children.push(
      section(
        "QuickBooks export (posted-only IIF, Sure Accountant Bundle ZIP, QBO CSV)",
        exportFormHost,
        exportResult,
      ),
    );
  } else {
    children.push(section("QuickBooks export", muted("QuickBooks export requires report:export for this role.")));
  }
  if (canImport) {
    children.push(
      section(
        "Import QuickBooks IIF / QBO CSV / ZIP",
        importControls,
        badgeHost,
        planLine,
        importResult,
      ),
    );
  } else {
    children.push(
      section(
        "QuickBooks import",
        muted("QuickBooks import requires account:manage and journal:post for this role."),
      ),
    );
  }
  replaceChildren(root, ...children);
  return root;
}
