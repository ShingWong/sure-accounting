// SPDX-License-Identifier: MIT
// Product-domain journal split-line composer with real account pickers. Delegates
// exact decimal and rational totals to the generated sure-factor split-line-editor
// (splitTotals with allowRationals: true), keeps line-level validation here, and
// renders controls only through sure-ui h().

import { h, replaceChildren } from "@shing.wong/sure-ui";
import { accountOptions, type OptionSet, type Rec } from "./workbench.ts";
import { notify } from "./helpers.ts";
import { parseDecimal } from "./rational.ts";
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
  isValid: () => boolean;
  submit: () => void;
}

export interface JournalTotals {
  debit: string;
  credit: string;
  difference: string;
  balanced: boolean;
  valid: boolean;
  errors: string[];
}

export function journalTotals(lines: readonly JournalLineDraft[], currency: string): JournalTotals {
  const mapped = lines.map((line) => ({
    accountCode: line.accountId,
    memo: line.memo,
    debit: line.debit,
    credit: line.credit,
  }));
  const totals = splitTotals(mapped, { currency, allowRationals: true });
  return {
    debit: totals.debit,
    credit: totals.credit,
    difference: totals.difference,
    balanced: totals.valid && totals.balanced,
    valid: totals.valid,
    errors: totals.errors,
  };
}

export function validateJournalLines(
  lines: readonly JournalLineDraft[],
  validAccountIds: ReadonlySet<string>,
): string[] {
  const errors: string[] = [];
  lines.forEach((line, index) => {
    const debitText = String(line.debit ?? "").trim();
    const creditText = String(line.credit ?? "").trim();
    if (!line.accountId || !validAccountIds.has(line.accountId)) {
      errors.push(`Line ${index + 1}: choose an account`);
    }
    if (!debitText && !creditText) {
      errors.push(`Line ${index + 1}: enter a debit or credit amount`);
      return;
    }
    const debit = parseDecimal(debitText);
    const credit = parseDecimal(creditText);
    const reportInvalid = (raw: string, side: "debit" | "credit"): void => {
      errors.push(
        raw.includes("/")
          ? `Line ${index + 1}: ${side} must be an exact fraction with a non-zero denominator`
          : `Line ${index + 1}: ${side} must be an exact decimal`,
      );
    };
    if (debitText && !debit) reportInvalid(debitText, "debit");
    if (creditText && !credit) reportInvalid(creditText, "credit");
    if (!debit || !credit) return;
    if (debit.n < 0n) errors.push(`Line ${index + 1}: debit must not be negative`);
    if (credit.n < 0n) errors.push(`Line ${index + 1}: credit must not be negative`);
    if (debit.n !== 0n && credit.n !== 0n) {
      errors.push(`Line ${index + 1}: cannot set both debit and credit`);
    }
    if (debitText && creditText && (debit.n !== 0n || credit.n !== 0n)) {
      errors.push(`Line ${index + 1}: from-to must use one side only`);
    }
  });
  return errors;
}

export function renderJournalLines(options: {
  lines: JournalLineDraft[];
  accounts: readonly Rec[];
  currency: string;
  submitLabel?: string;
  readOnly?: boolean;
  hideSubmit?: boolean;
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
  const table = h("table", { class: "sure-table sure-sheet__grid" });
  const thead = h(
    "thead",
    null,
    h(
      "tr",
      null,
      h("th", { class: "sure-table__header", scope: "col" }, "Account"),
      h("th", { class: "sure-table__header", scope: "col" }, "Memo"),
      h("th", { class: "sure-table__header sure-num", scope: "col" }, "Debit"),
      h("th", { class: "sure-table__header sure-num", scope: "col" }, "Credit"),
      h("th", { class: "sure-table__header", scope: "col" }, ""),
    ),
  );
  const tbody = h("tbody");
  const alertHost = h("p", { class: "sure-form__error", role: "alert" });
  alertHost.hidden = true;
  const debitTotal = h("span", { class: "sure-num" }, "0");
  const creditTotal = h("span", { class: "sure-num" }, "0");
  const statusCell = h("span", { class: "sure-num" }, "");
  const totalsBox = h(
    "div",
    { class: "sure-sheet__totals", "aria-label": "Journal totals" },
    h("div", { class: "sure-sheet__totals-row" }, h("span", null, "Total Debits"), " ", debitTotal),
    h("div", { class: "sure-sheet__totals-row" }, h("span", null, "Total Credits"), " ", creditTotal),
    h("div", { class: "sure-sheet__totals-row sure-sheet__totals-row--grand" }, h("span", null, "Status"), " ", statusCell),
  );
  table.append(thead, tbody);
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
  const submitButton = options.hideSubmit
    ? null
    : h(
        "button",
        { type: "submit", class: "btn-primary", disabled: true },
        options.submitLabel ?? "Save draft",
      );
  actions.append(addButton, ...(submitButton ? [submitButton] : []));
  form.append(wrap, totalsBox, alertHost, actions);

  const totalsNow = () => journalTotals(lines, currency);

  const validateLines = (): string[] => validateJournalLines(lines, accountSet.values);
  let currentValid = false;

  const refreshTotals = (): void => {
    const lineErrors = validateLines();
    let totals: ReturnType<typeof totalsNow> | null = null;
    try {
      totals = lineErrors.length === 0 ? totalsNow() : null;
    } catch {
      totals = null;
    }
    const valid = lineErrors.length === 0 && Boolean(totals?.valid);
    const balanced = valid && Boolean(totals?.balanced);
    const allErrors = lineErrors.length > 0 ? lineErrors : (totals?.errors ?? []);
    debitTotal.textContent = valid && totals ? totals.debit : "—";
    creditTotal.textContent = valid && totals ? totals.credit : "—";
    statusCell.textContent = valid && totals ? (totals.balanced ? "Balanced" : totals.difference) : "Invalid amount";
    statusCell.className = `sure-num ${balanced ? "" : "sure-table__error"}`.trim();
    statusCell.title = allErrors.join("; ");
    currentValid = valid && balanced;
    if (submitButton) submitButton.disabled = busy || readOnly || !currentValid;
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
      const onAmountKeydown = (event: KeyboardEvent): void => {
        if (event.key !== "Enter") return;
        if (readOnly || index !== lines.length - 1) return;
        const lineErrors = validateJournalLines([line], accountSet.values);
        const amount = journalTotals([line], currency);
        if (lineErrors.length > 0 || !amount.valid) return;
        event.preventDefault();
        lines.push({ accountId: "", memo: "", debit: "", credit: "" });
        renderRows();
        refreshTotals();
        const nextSelect = tbody.querySelector<HTMLSelectElement>("tr:last-child select");
        nextSelect?.focus();
      };
      debitInput.addEventListener("keydown", onAmountKeydown);
      creditInput.addEventListener("keydown", onAmountKeydown);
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
    const lineErrors = validateLines();
    const totals = lineErrors.length === 0 ? totalsNow() : null;
    if (lineErrors.length > 0 || !totals || !totals.valid || !totals.balanced) {
      const message = (lineErrors.length > 0 ? lineErrors : totals?.errors ?? ["Journal lines are not balanced."]).join("; ");
      alertHost.textContent = message;
      alertHost.hidden = false;
      notify("error", message);
      return;
    }
    busy = true;
    alertHost.hidden = true;
    alertHost.textContent = "";
    if (submitButton) submitButton.disabled = true;
    Promise.resolve()
      .then(() => options.onSubmit?.(lines.map((line) => ({ ...line }))))
      .then(() => {
        alertHost.hidden = true;
        alertHost.textContent = "";
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        alertHost.textContent = message;
        alertHost.hidden = false;
        notify("error", message);
      })
      .finally(() => {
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
    isValid: () => currentValid,
    submit: () => form.requestSubmit(),
  };
}
