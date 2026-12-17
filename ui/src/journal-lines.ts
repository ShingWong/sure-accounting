// SPDX-License-Identifier: MIT
// Product-domain journal split-line composer with real account pickers. Reuses
// the generated sure-factor split-line-editor its exact BigInt decimal parser
// and balance totals, and renders controls only through sure-ui h().

import { h, replaceChildren } from "@shing.wong/sure-ui";
import { accountOptions, type OptionSet, type Rec } from "./workbench.ts";
import { splitTotals } from "./generated/split-line-editor.ts";

export interface JournalLineDraft {
  accountId: string;
  memo: string;
  debit: string;
  credit: string;
}

export interface JournalLinesController {
  element: HTMLElement;
  getLines: () => JournalLineDraft[];
  setLines: (lines: JournalLineDraft[]) => void;
  setCurrency: (currency: string) => void;
}

export function renderJournalLines(options: {
  lines: JournalLineDraft[];
  accounts: readonly Rec[];
  currency: string;
  submitLabel?: string;
  readOnly?: boolean;
  onChange?: (lines: JournalLineDraft[]) => void;
  onSubmit?: (lines: JournalLineDraft[]) => void | Promise<void>;
}): JournalLinesController {
  let lines: JournalLineDraft[] = options.lines.map((line) => ({ ...line }));
  let accountSet: OptionSet = accountOptions(options.accounts);
  let currency = options.currency || "USD";
  const readOnly = options.readOnly === true;
  let busy = false;

  const form = h("form", { class: "sure-form", "aria-label": "Journal lines", novalidate: true });
  const wrap = h("div", { class: "sa-table-wrap" });
  const table = h("table", { class: "sure-table" });
  const thead = h(
    "thead",
    null,
    h(
      "tr",
      null,
      h("th", { class: "sure-table__header", scope: "col" }, "Account"),
      h("th", { class: "sure-table__header", scope: "col" }, "Memo"),
      h("th", { class: "sure-table__header", scope: "col" }, "Debit"),
      h("th", { class: "sure-table__header", scope: "col" }, "Credit"),
      h("th", { class: "sure-table__header", scope: "col" }, ""),
    ),
  );
  const tbody = h("tbody");
  const totalsFoot = h("tfoot");
  const totalRow = h("tr", { class: "sure-table__row" });
  const debitTotal = h("td", { class: "sure-table__cell sure-table--total" }, "0");
  const creditTotal = h("td", { class: "sure-table__cell sure-table--total" }, "0");
  const statusCell = h("td", { class: "sure-table__cell sure-table--total" }, "");
  totalRow.append(
    h("td", { class: "sure-table__cell sure-table--total", colspan: 2 }, "Total"),
    debitTotal,
    creditTotal,
    statusCell,
  );
  totalsFoot.append(totalRow);
  table.append(thead, tbody, totalsFoot);
  wrap.append(table);

  const actions = h("div", { class: "sure-form__actions" });
  const addButton = h(
    "button",
    {
      type: "button",
      class: "btn-secondary",
      disabled: readOnly,
      onclick: () => {
        lines.push({ accountId: "", memo: "", debit: "", credit: "" });
        renderRows();
        refreshTotals();
      },
    },
    "Add line",
  );
  const submitButton = h(
    "button",
    { type: "submit", class: "btn-primary", disabled: true },
    options.submitLabel ?? "Save draft",
  );
  actions.append(addButton, submitButton);
  form.append(wrap, actions);

  const totalsNow = () =>
    splitTotals(
      lines.map((line) => ({
        accountCode: line.accountId,
        memo: line.memo,
        debit: line.debit,
        credit: line.credit,
      })),
      { currency },
    );

  const refreshTotals = (): void => {
    const totals = totalsNow();
    debitTotal.textContent = totals.valid ? totals.debit : "—";
    creditTotal.textContent = totals.valid ? totals.credit : "—";
    statusCell.textContent = totals.valid ? (totals.balanced ? "Balanced" : totals.difference) : "Invalid amount";
    statusCell.className = `sure-table__cell sure-table--total ${totals.balanced ? "sure-num" : "sure-table__error"}`;
    statusCell.title = totals.errors.join("; ");
    submitButton.disabled = busy || readOnly || !totals.valid || !totals.balanced;
    options.onChange?.(lines.map((line) => ({ ...line })));
  };

  const renderRows = (): void => {
    replaceChildren(tbody);
    lines.forEach((line, index) => {
      const accountSelect = h("select", {
        class: "sure-form__input",
        "aria-label": `Line ${index + 1} account`,
        disabled: readOnly,
        onchange: (event: Event) => {
          const label = (event.target as HTMLSelectElement).value;
          line.accountId = accountSet.resolve(label);
          refreshTotals();
        },
      }) as HTMLSelectElement;
      accountSelect.append(h("option", { value: "" }, "—"));
      for (const label of accountSet.options) accountSelect.append(h("option", { value: label }, label));
      accountSelect.value = accountSet.labelFor(line.accountId) || "";
      const memoInput = h("input", {
        class: "sure-form__input",
        type: "text",
        "aria-label": `Line ${index + 1} memo`,
        value: line.memo,
        disabled: readOnly,
        oninput: (event: Event) => {
          line.memo = (event.target as HTMLInputElement).value;
          refreshTotals();
        },
      }) as HTMLInputElement;
      const debitInput = h("input", {
        class: "sure-form__input",
        type: "text",
        inputmode: "decimal",
        "aria-label": `Line ${index + 1} debit`,
        value: line.debit,
        disabled: readOnly,
        oninput: (event: Event) => {
          line.debit = (event.target as HTMLInputElement).value;
          refreshTotals();
        },
      }) as HTMLInputElement;
      const creditInput = h("input", {
        class: "sure-form__input",
        type: "text",
        inputmode: "decimal",
        "aria-label": `Line ${index + 1} credit`,
        value: line.credit,
        disabled: readOnly,
        oninput: (event: Event) => {
          line.credit = (event.target as HTMLInputElement).value;
          refreshTotals();
        },
      }) as HTMLInputElement;
      const removeButton = h(
        "button",
        {
          type: "button",
          class: "btn-secondary",
          disabled: readOnly || lines.length <= 1,
          onclick: () => {
            lines.splice(index, 1);
            renderRows();
            refreshTotals();
          },
        },
        "Remove",
      );
      tbody.append(
        h(
          "tr",
          { class: "sure-table__row" },
          h("td", { class: "sure-table__cell" }, accountSelect),
          h("td", { class: "sure-table__cell" }, memoInput),
          h("td", { class: "sure-table__cell" }, debitInput),
          h("td", { class: "sure-table__cell" }, creditInput),
          h("td", { class: "sure-table__cell" }, removeButton),
        ),
      );
    });
  };

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (busy || readOnly) return;
    const totals = totalsNow();
    if (!totals.valid || !totals.balanced) return;
    busy = true;
    submitButton.disabled = true;
    Promise.resolve(options.onSubmit?.(lines.map((line) => ({ ...line })))).finally(() => {
      busy = false;
      refreshTotals();
    });
  });

  renderRows();
  refreshTotals();

  return {
    element: form,
    getLines: () => lines.map((line) => ({ ...line })),
    setLines: (next) => {
      lines = next.map((line) => ({ ...line }));
      renderRows();
      refreshTotals();
    },
    setCurrency: (next) => {
      currency = next || "USD";
      refreshTotals();
    },
  };
}
