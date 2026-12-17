// SPDX-License-Identifier: MIT
// Product-domain journal split-line composer with real account pickers. Reuses
// the generated sure-factor split-line-editor its exact BigInt decimal parser
// and balance totals, and renders controls only through sure-ui h().

import { h, replaceChildren } from "@shing.wong/sure-ui";
import { accountOptions, type OptionSet, type Rec } from "./workbench.ts";
import { notify } from "./helpers.ts";
import { addRat, formatRatFixed, parseDecimal, rat, RAT_ZERO, subRat, type Rat } from "./rational.ts";
import { parseDecimalToMinor, resolveDecimals, splitTotals } from "./generated/split-line-editor.ts";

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

interface JournalTotals {
  debit: string;
  credit: string;
  difference: string;
  balanced: boolean;
  valid: boolean;
  errors: string[];
}

function journalTotals(lines: readonly JournalLineDraft[], currency: string): JournalTotals {
  const mapped = lines.map((line) => ({
    accountCode: line.accountId,
    memo: line.memo,
    debit: line.debit,
    credit: line.credit,
  }));
  const hasFraction = mapped.some(
    (line) => String(line.debit ?? "").trim().includes("/") || String(line.credit ?? "").trim().includes("/"),
  );
  if (!hasFraction) {
    const totals = splitTotals(mapped, { currency });
    return {
      debit: totals.debit,
      credit: totals.credit,
      difference: totals.difference,
      balanced: totals.valid && totals.balanced,
      valid: totals.valid,
      errors: totals.errors,
    };
  }
  // Generated split-line-editor parses decimal strings only; product wrapper
  // accepts exact rational fractions (for example non-terminating "1/3"
  // drafts) while still delegating decimal-only input to the generated parser.
  const resolved = resolveDecimals({ currency });
  if (!resolved.ok) {
    return { debit: "0", credit: "0", difference: "0", balanced: false, valid: false, errors: [resolved.error] };
  }
  const decimals = resolved.decimals;
  let debit: Rat = RAT_ZERO;
  let credit: Rat = RAT_ZERO;
  const errors: string[] = [];
  const parseSide = (raw: unknown, side: string, index: number): Rat => {
    const text = String(raw ?? "").trim();
    if (text === "") return RAT_ZERO;
    if (text.includes("/")) {
      const value = parseDecimal(text);
      if (!value) {
        errors.push(`Line ${index + 1} ${side}: invalid exact rational`);
        return RAT_ZERO;
      }
      if (value.n < 0n) {
        errors.push(`Line ${index + 1} ${side}: amount must not be negative`);
        return RAT_ZERO;
      }
      return value;
    }
    const parsed = parseDecimalToMinor(text, decimals);
    if (!parsed.ok) {
      errors.push(`Line ${index + 1} ${side}: ${parsed.error}`);
      return RAT_ZERO;
    }
    return rat(parsed.minor, 10n ** BigInt(decimals));
  };
  mapped.forEach((line, index) => {
    debit = addRat(debit, parseSide(line.debit, "debit", index));
    credit = addRat(credit, parseSide(line.credit, "credit", index));
  });
  const difference = subRat(debit, credit);
  const valid = errors.length === 0;
  return {
    debit: formatRatFixed(debit, decimals),
    credit: formatRatFixed(credit, decimals),
    difference: formatRatFixed(difference, decimals),
    balanced: valid && difference.n === 0n,
    valid,
    errors,
  };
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
  const alertHost = h("p", { class: "sure-form__error", role: "alert" });
  alertHost.hidden = true;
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
  form.append(wrap, alertHost, actions);

  const totalsNow = () => journalTotals(lines, currency);

  const validateLines = (): string[] => {
    const errors: string[] = [];
    lines.forEach((line, index) => {
      const debitText = String(line.debit ?? "").trim();
      const creditText = String(line.credit ?? "").trim();
      if (!line.accountId || !accountSet.values.has(line.accountId)) {
        errors.push(`Line ${index + 1}: choose an account`);
      }
      if (!debitText && !creditText) {
        errors.push(`Line ${index + 1}: enter a debit or credit amount`);
        return;
      }
      const debit = parseDecimal(debitText);
      const credit = parseDecimal(creditText);
      if ((debitText && !debit) || (creditText && !credit)) {
        errors.push(`Line ${index + 1}: amount must be an exact decimal`);
        return;
      }
      if (debit && debit.n < 0n) errors.push(`Line ${index + 1}: debit must not be negative`);
      if (credit && credit.n < 0n) errors.push(`Line ${index + 1}: credit must not be negative`);
      if (debit && credit && debit.n !== 0n && credit.n !== 0n) {
        errors.push(`Line ${index + 1}: cannot set both debit and credit`);
      }
      if (debit && credit && debitText && creditText && (debit.n !== 0n || credit.n !== 0n)) {
        errors.push(`Line ${index + 1}: from-to must use one side only`);
      }
    });
    return errors;
  };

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
    statusCell.className = `sure-table__cell sure-table--total ${balanced ? "sure-num" : "sure-table__error"}`;
    statusCell.title = allErrors.join("; ");
    submitButton.disabled = busy || readOnly || !valid || !balanced;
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
    submitButton.disabled = true;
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
  };
}
