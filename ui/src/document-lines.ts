// SPDX-License-Identifier: MIT
// Product-domain reusable line-item editor for invoices, credit notes, bills
// and bill credits. Uses exact BigInt rational math (quantity * unit price,
// tax, subtotal, total) and shared sure-ui h() controls with real account /
// dimension pickers; no HTML sinks or local DOM factories.

import { h, replaceChildren } from "@shing.wong/sure-ui";
import { accountOptions, makeOptions, type OptionSet, type Rec } from "./workbench.ts";
import {
  addRat,
  formatRatFixed,
  mulRat,
  parseDecimal,
  RAT_ZERO,
  sumRats,
  wireOf,
  type Rat,
} from "./rational.ts";

export interface DocumentLineDraft {
  description: string;
  accountId: string;
  quantity: string;
  unitPrice: string;
  taxCode: string;
  taxAmount: string;
  costCenterId: string;
  jobId: string;
}

export interface DocumentLineTotals {
  subtotal: Rat;
  tax: Rat;
  total: Rat;
  balance: Rat;
  valid: boolean;
  errors: string[];
}

export interface DocumentLinesController {
  element: HTMLElement;
  getLines: () => DocumentLineDraft[];
  setLines: (lines: DocumentLineDraft[]) => void;
  getTotals: () => DocumentLineTotals;
  update: (options: {
    accounts?: readonly Rec[];
    currencyId?: string;
    currencyMnemonic?: string;
    decimals?: number;
    costCenters?: readonly Rec[];
    jobs?: readonly Rec[];
    readOnly?: boolean;
  }) => void;
  isReadOnly: () => boolean;
}

function emptyLine(): DocumentLineDraft {
  return {
    description: "",
    accountId: "",
    quantity: "1",
    unitPrice: "",
    taxCode: "",
    taxAmount: "",
    costCenterId: "",
    jobId: "",
  };
}

export function parseDocumentLines(entries: readonly Rec[]): DocumentLineDraft[] {
  return entries.map((entry) => ({
    description: String(entry.description ?? ""),
    accountId: String(entry.accountId ?? ""),
    quantity: rationalText(entry.quantity, "1"),
    unitPrice: rationalText(entry.unitPrice, ""),
    taxCode: String(entry.taxCode ?? ""),
    taxAmount: rationalText(entry.taxAmount, ""),
    costCenterId: String(entry.costCenterId ?? ""),
    jobId: String(entry.jobId ?? ""),
  }));
}

function rationalText(value: unknown, fallback: string): string {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "object" && value !== null && "num" in (value as Rec)) {
    const record = value as Rec;
    const rawNum = String(record.num ?? "").trim();
    const rawDenom = String(record.denom ?? "1").trim();
    if (/^-?\d+$/.test(rawNum) && /^-?\d+$/.test(rawDenom)) {
      const num = BigInt(rawNum);
      const denom = BigInt(rawDenom);
      if (denom === 0n) return fallback;
      let reducedDenom = denom < 0n ? -denom : denom;
      const signedNum = denom < 0n ? -num : num;
      while (reducedDenom % 2n === 0n) reducedDenom /= 2n;
      while (reducedDenom % 5n === 0n) reducedDenom /= 5n;
      if (reducedDenom !== 1n) return `${signedNum}/${denom < 0n ? -denom : denom}`;
    }
    const parsed = parseDecimal(`${record.num}/${record.denom}`);
    return parsed ? formatRatFixed(parsed, 8).replace(/\.?0+$/, "") || "0" : fallback;
  }
  return String(value);
}

function decimal(rational: Rat): string {
  const text = formatRatFixed(rational, 8);
  return text.includes(".") ? text.replace(/0+$/, "").replace(/\.$/, "") : text;
}

export function linePayload(line: DocumentLineDraft): Record<string, unknown> {
  const quantity = parseDecimal(line.quantity) ?? RAT_ZERO;
  const unitPrice = parseDecimal(line.unitPrice) ?? RAT_ZERO;
  const taxAmount = parseDecimal(line.taxAmount) ?? RAT_ZERO;
  const amount = mulRat(quantity, unitPrice);
  return {
    description: line.description.trim() || undefined,
    accountId: line.accountId,
    quantity: wireOf(quantity),
    unitPrice: wireOf(unitPrice),
    amount: wireOf(amount),
    ...(line.taxCode.trim() ? { taxCode: line.taxCode.trim() } : {}),
    taxAmount: wireOf(taxAmount),
    ...(line.costCenterId ? { costCenterId: line.costCenterId } : {}),
    ...(line.jobId ? { jobId: line.jobId } : {}),
  };
}

export function renderDocumentLines(options: {
  title: string;
  lines?: DocumentLineDraft[];
  accounts: readonly Rec[];
  currencyId?: string;
  currencyMnemonic?: string;
  decimals?: number;
  costCenters?: readonly Rec[];
  jobs?: readonly Rec[];
  readOnly?: boolean;
  onChange?: (lines: DocumentLineDraft[], totals: DocumentLineTotals) => void;
}): DocumentLinesController {
  let lines: DocumentLineDraft[] = (options.lines && options.lines.length > 0 ? options.lines : [emptyLine()]).map((line) => ({ ...line }));
  let accounts: readonly Rec[] = options.accounts;
  let currencyId = options.currencyId ?? "";
  let currencyMnemonic = options.currencyMnemonic ?? "";
  let decimals = options.decimals ?? 2;
  let costCenters: readonly Rec[] = options.costCenters ?? [];
  let jobs: readonly Rec[] = options.jobs ?? [];
  let readOnly = options.readOnly === true;
  let accountSet: OptionSet = accountOptions(accounts, currencyId ? { currencyId } : {});
  let costCenterSet: OptionSet = makeOptions(costCenters, (item) => `${item.code} ${item.name}`, (item) => String(item.id));
  let jobSet: OptionSet = makeOptions(jobs, (item) => `${item.code} ${item.name}`, (item) => String(item.id));

  const form = h("form", { class: "sure-form", "aria-label": options.title, novalidate: true });
  const wrap = h("div", { class: "sa-table-wrap" });
  const table = h("table", { class: "sure-table sure-sheet__grid" });
  const thead = h(
    "thead",
    null,
    h(
      "tr",
      null,
      h("th", { class: "sure-table__header", scope: "col" }, "Description"),
      h("th", { class: "sure-table__header", scope: "col" }, "Account"),
      h("th", { class: "sure-table__header sure-num", scope: "col" }, "Qty"),
      h("th", { class: "sure-table__header sure-num", scope: "col" }, "Unit price"),
      h("th", { class: "sure-table__header", scope: "col" }, "Tax code"),
      h("th", { class: "sure-table__header sure-num", scope: "col" }, "Tax amount"),
      h("th", { class: "sure-table__header", scope: "col" }, "Cost center"),
      h("th", { class: "sure-table__header", scope: "col" }, "Job"),
      h("th", { class: "sure-table__header sure-num", scope: "col" }, "Amount"),
      h("th", { class: "sure-table__header", scope: "col" }, ""),
    ),
  );
  const tbody = h("tbody");
  let amountCells: HTMLElement[] = [];
  table.append(thead, tbody);
  wrap.append(table);

  const subtotalValue = h("span", { class: "sure-num" }, "0.00");
  const taxValue = h("span", { class: "sure-num" }, "0.00");
  const totalValue = h("span", { class: "sure-num" }, "0.00");
  const summary = h(
    "div",
    { class: "sure-sheet__totals", "aria-label": "Document totals" },
    h("div", { class: "sure-sheet__totals-row" }, h("span", null, "Subtotal"), " ", subtotalValue),
    h("div", { class: "sure-sheet__totals-row" }, h("span", null, "Tax"), " ", taxValue),
    h("div", { class: "sure-sheet__totals-row sure-sheet__totals-row--grand" }, h("span", null, "Total"), " ", totalValue),
  );
  const errorsHost = h("p", { class: "sure-form__error", role: "alert" });
  const actions = h("div", { class: "sure-form__actions" });
  const addButton = h(
    "button",
    {
      type: "button",
      class: "btn-secondary",
      disabled: readOnly,
      onclick: () => {
        lines.push(emptyLine());
        renderRows();
        refresh();
      },
    },
    "Add line",
  );
  actions.append(addButton);
  form.append(wrap, summary, errorsHost, actions);

  const totalsNow = (): DocumentLineTotals => {
    const errors: string[] = [];
    const amounts: Rat[] = [];
    const taxes: Rat[] = [];
    lines.forEach((line, index) => {
      if (!line.accountId) errors.push(`Line ${index + 1}: choose an account`);
      else if (!accountSet.values.has(line.accountId)) errors.push(`Line ${index + 1}: account must match the document currency`);
      const quantity = parseDecimal(line.quantity);
      const unitPrice = parseDecimal(line.unitPrice);
      const tax = parseDecimal(line.taxAmount);
      if (!quantity || quantity.n <= 0n) errors.push(`Line ${index + 1}: quantity must be positive`);
      if (!unitPrice || unitPrice.n <= 0n) errors.push(`Line ${index + 1}: unit price must be positive`);
      if (!tax || tax.n < 0n) errors.push(`Line ${index + 1}: tax must be zero or positive`);
      const amount = quantity && unitPrice ? mulRat(quantity, unitPrice) : RAT_ZERO;
      amounts.push(amount);
      taxes.push(tax && tax.n >= 0n ? tax : RAT_ZERO);
    });
    const subtotal = sumRats(amounts);
    const tax = sumRats(taxes);
    const total = addRat(subtotal, tax);
    return { subtotal, tax, total, balance: total, valid: errors.length === 0, errors };
  };

  const refresh = (): void => {
    const totals = totalsNow();
    lines.forEach((line, index) => {
      const cell = amountCells[index];
      if (!cell) return;
      const quantity = parseDecimal(line.quantity) ?? RAT_ZERO;
      const unitPrice = parseDecimal(line.unitPrice) ?? RAT_ZERO;
      cell.textContent = formatRatFixed(mulRat(quantity, unitPrice), decimals);
    });
    subtotalValue.textContent = formatRatFixed(totals.subtotal, decimals);
    taxValue.textContent = formatRatFixed(totals.tax, decimals);
    totalValue.textContent = `${formatRatFixed(totals.total, decimals)} ${currencyMnemonic}`.trim();
    summary.setAttribute(
      "aria-label",
      `Subtotal ${formatRatFixed(totals.subtotal, decimals)} · Tax ${formatRatFixed(totals.tax, decimals)} · Total ${formatRatFixed(totals.total, decimals)} ${currencyMnemonic}`.trim(),
    );
    errorsHost.textContent = totals.errors.slice(0, 4).join("; ");
    errorsHost.hidden = totals.errors.length === 0;
    options.onChange?.(lines.map((line) => ({ ...line })), totals);
  };

  const makeSelect = (
    label: string,
    optionSet: OptionSet,
    current: string,
    disabled: boolean,
    onPick: (value: string) => void,
  ): HTMLSelectElement => {
    const select = h("select", {
      class: "sure-form__input",
      "aria-label": label,
      disabled,
      onchange: (event: Event) => {
        onPick(optionSet.resolve((event.target as HTMLSelectElement).value));
        refresh();
      },
    }) as HTMLSelectElement;
    select.append(h("option", { value: "" }, "—"));
    for (const option of optionSet.options) select.append(h("option", { value: option }, option));
    select.value = optionSet.labelFor(current);
    return select;
  };

  const renderRows = (): void => {
    replaceChildren(tbody);
    amountCells = [];
    lines.forEach((line, index) => {
      const descriptionInput = h("input", {
        class: "sure-form__input",
        type: "text",
        "aria-label": `Line ${index + 1} description`,
        value: line.description,
        disabled: readOnly,
        oninput: (event: Event) => {
          line.description = (event.target as HTMLInputElement).value;
          refresh();
        },
      }) as HTMLInputElement;
      const accountSelect = h(
        "select",
        {
          class: "sure-form__input",
          "aria-label": `Line ${index + 1} account`,
          disabled: readOnly,
          onchange: (event: Event) => {
            line.accountId = accountSet.resolve((event.target as HTMLSelectElement).value);
            refresh();
          },
        },
      ) as HTMLSelectElement;
      accountSelect.append(h("option", { value: "" }, "—"));
      for (const option of accountSet.options) accountSelect.append(h("option", { value: option }, option));
      accountSelect.value = accountSet.labelFor(line.accountId);

      const input = (label: string, field: keyof DocumentLineDraft, inputmode?: string): HTMLInputElement =>
        h("input", {
          class: "sure-form__input",
          type: "text",
          ...(inputmode ? { inputmode } : {}),
          "aria-label": label,
          value: line[field],
          disabled: readOnly,
          oninput: (event: Event) => {
            (line[field] as string) = (event.target as HTMLInputElement).value;
            refresh();
          },
        }) as HTMLInputElement;

      const quantityInput = input(`Line ${index + 1} quantity`, "quantity", "decimal");
      const unitPriceInput = input(`Line ${index + 1} unit price`, "unitPrice", "decimal");
      const taxCodeInput = input(`Line ${index + 1} tax code`, "taxCode");
      const taxAmountInput = input(`Line ${index + 1} tax amount`, "taxAmount", "decimal");
      const lineAddKeydown = (event: KeyboardEvent): void => {
        if (event.key !== "Enter" || readOnly || index !== lines.length - 1) return;
        if (!line.accountId || !accountSet.values.has(line.accountId)) return;
        const q = parseDecimal(line.quantity);
        const p = parseDecimal(line.unitPrice);
        const tx = parseDecimal(line.taxAmount);
        if (!q || q.n <= 0n || !p || p.n <= 0n || !tx || tx.n < 0n) return;
        event.preventDefault();
        lines.push(emptyLine());
        renderRows();
        refresh();
        const nextInput = tbody.querySelector<HTMLInputElement>("tr:last-child input");
        nextInput?.focus();
      };
      quantityInput.addEventListener("keydown", lineAddKeydown);
      unitPriceInput.addEventListener("keydown", lineAddKeydown);
      taxAmountInput.addEventListener("keydown", lineAddKeydown);
      const costCenterSelect = makeSelect(
        `Line ${index + 1} cost center`,
        costCenterSet,
        line.costCenterId,
        readOnly,
        (value) => {
          line.costCenterId = value;
        },
      );
      const jobSelect = makeSelect(`Line ${index + 1} job`, jobSet, line.jobId, readOnly, (value) => {
        line.jobId = value;
      });

      const quantity = parseDecimal(line.quantity) ?? RAT_ZERO;
      const unitPrice = parseDecimal(line.unitPrice) ?? RAT_ZERO;
      const amount = mulRat(quantity, unitPrice);
      const amountCell = h(
        "td",
        { class: "sure-table__cell sure-num", "data-line-amount": String(index + 1) },
        formatRatFixed(amount, decimals),
      );
      amountCells.push(amountCell);
      const removeButton = h(
        "button",
        {
          type: "button",
          class: "btn-secondary",
          disabled: readOnly || lines.length <= 1,
          onclick: () => {
            lines.splice(index, 1);
            renderRows();
            refresh();
          },
        },
        "Remove",
      );
      tbody.append(
        h(
          "tr",
          { class: "sure-table__row" },
          h("td", { class: "sure-table__cell" }, descriptionInput),
          h("td", { class: "sure-table__cell" }, accountSelect),
          h("td", { class: "sure-table__cell" }, quantityInput),
          h("td", { class: "sure-table__cell" }, unitPriceInput),
          h("td", { class: "sure-table__cell" }, taxCodeInput),
          h("td", { class: "sure-table__cell" }, taxAmountInput),
          h("td", { class: "sure-table__cell" }, costCenterSelect),
          h("td", { class: "sure-table__cell" }, jobSelect),
          amountCell,
          h("td", { class: "sure-table__cell" }, removeButton),
        ),
      );
    });
  };

  renderRows();
  refresh();

  return {
    element: form,
    getLines: () => lines.map((line) => ({ ...line })),
    setLines: (next) => {
      lines = (next.length > 0 ? next : [emptyLine()]).map((line) => ({ ...line }));
      renderRows();
      refresh();
    },
    getTotals: totalsNow,
    update: (next) => {
      if (next.accounts) accounts = next.accounts;
      if (next.currencyId !== undefined) currencyId = next.currencyId;
      if (next.currencyMnemonic !== undefined) currencyMnemonic = next.currencyMnemonic;
      if (next.decimals !== undefined) decimals = next.decimals;
      if (next.costCenters) costCenters = next.costCenters;
      if (next.jobs) jobs = next.jobs;
      if (next.readOnly !== undefined) readOnly = next.readOnly;
      accountSet = accountOptions(accounts, currencyId ? { currencyId } : {});
      costCenterSet = makeOptions(costCenters, (item) => `${item.code} ${item.name}`, (item) => String(item.id));
      jobSet = makeOptions(jobs, (item) => `${item.code} ${item.name}`, (item) => String(item.id));
      addButton.disabled = readOnly;
      renderRows();
      refresh();
    },
    isReadOnly: () => readOnly,
  };
}
