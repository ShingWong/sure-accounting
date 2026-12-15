// SPDX-License-Identifier: MIT
// Product-domain GnuCash import/export panel. Uses only the shared sure-ui
// h() element factory and the sure-factor generated form renderer.

import { h, replaceChildren } from "@shing.wong/sure-ui";
import { api, rawDownload, rawUpload } from "./api.ts";
import { gnucashExportSpec } from "./forms.ts";
import { errorMessage, notify, section } from "./helpers.ts";

export function renderGnucashPanel(
  renderForm: (spec: any, options: any) => HTMLElement,
): HTMLElement {
  const exportResult = h("p", { class: "sa-muted", role: "status" }, "No export yet.");
  const exportFormHost = h("div");
  const importResult = h("pre", { class: "sa-pre", role: "status" });
  const fileInput = h("input", {
    type: "file",
    accept: ".gnucash,.xml,.sqlite,.sqlite3",
    "aria-label": "GnuCash file to import",
  }) as HTMLInputElement;
  const dryRun = h("input", {
    type: "checkbox",
    id: "sa-gnucash-dry-run",
  }) as HTMLInputElement;
  const importButton = h(
    "button",
    {
      type: "button",
      class: "btn-primary",
      onclick: async () => {
        const file = fileInput.files?.[0];
        if (!file) {
          notify("error", "Choose a GnuCash XML or SQLite file first.");
          return;
        }
        try {
          const result = await rawUpload("/api/gnucash/import", await file.arrayBuffer(), {
            "content-type": "application/octet-stream",
            "x-gnucash-filename": file.name,
            "x-gnucash-format": "auto",
            "x-gnucash-dry-run": dryRun.checked ? "true" : "false",
          });
          importResult.textContent = JSON.stringify(result, null, 2);
          notify("success", `Imported ${String(result.transactionsCreated ?? 0)} transactions.`);
        } catch (error) {
          importResult.textContent = errorMessage(error);
          notify("error", errorMessage(error));
        }
      },
    },
    "Import file",
  );

  let values: Record<string, string> = { format: "xml", includeNonPosted: "false" };
  let busy = false;
  const renderExportForm = (): void => {
    const form = renderForm(gnucashExportSpec(), {
      values,
      errors: {},
      busy,
      submitLabel: "Download export",
      validate: true,
      onChange: (name: string, value: string) => {
        values[name] = value;
      },
      onSubmit: async (submitted: Record<string, string>) => {
        values = { ...submitted };
        busy = true;
        renderExportForm();
        try {
          const params = new URLSearchParams({
            format: values.format || "xml",
            includeNonPosted: values.includeNonPosted === "true" ? "true" : "false",
          });
          const response = await rawDownload(`/api/gnucash/export?${params.toString()}`);
          const blob = await response.blob();
          const url = URL.createObjectURL(blob);
          const anchor = h("a", {
            href: url,
            download: `sure-accounting-export.${values.format === "sqlite" ? "sqlite" : "gnucash"}`,
          });
          anchor.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
          exportResult.textContent =
            `Exported ${response.headers.get("x-sure-export-transactions") ?? "0"} transactions, ` +
            `${response.headers.get("x-sure-export-accounts") ?? "0"} accounts (${blob.size} bytes).`;
          notify("success", "GnuCash export downloaded.");
        } catch (error) {
          notify("error", errorMessage(error));
        } finally {
          busy = false;
          renderExportForm();
        }
      },
    });
    replaceChildren(exportFormHost, form);
  };
  renderExportForm();

  const importControls = h(
    "div",
    { class: "sa-row" },
    h("label", { for: "sa-gnucash-dry-run" }, h("input", { type: "checkbox", id: "sa-gnucash-dry-run", disabled: false }), " Dry run"),
    fileInput,
    importButton,
  );
  // Replace the checkbox created in the label with the stateful instance.
  const label = importControls.firstElementChild as HTMLElement | null;
  if (label) {
    label.replaceChildren(dryRun, " Dry run");
    dryRun.id = "sa-gnucash-dry-run";
    label.setAttribute("for", "sa-gnucash-dry-run");
  }

  const templates = h("p", { class: "sa-muted", role: "status" });
  const templateList = h("div");
  void api<{ templates: Array<{ id: string; name: string; accountCount: number }> }>("/api/coa")
    .then((data) => {
      templates.textContent = `${data.templates.length} MIT COA templates available.`;
      replaceChildren(
        templateList,
        h(
          "ul",
          null,
          ...data.templates.map((template) =>
            h("li", null, `${template.id} — ${template.name} (${template.accountCount} accounts)`),
          ),
        ),
      );
    })
    .catch(() => {
      templates.textContent = "COA catalog unavailable.";
    });

  return h(
    "div",
    { class: "sa-screen" },
    section("GnuCash import / export (lazy clean-room bridge)", exportFormHost, exportResult),
    section("Import GnuCash XML or SQLite", importControls, importResult),
    section("COA catalog", templates, templateList),
  );
}
