// SPDX-License-Identifier: MIT
// Shared product-domain workbench helpers for the GL/AR/AP screens. Uses only
// the shared sure-ui h() element factory and generated sure-factor renderers;
// no HTML strings, HTML sinks or local DOM factories live here.

import { h } from "@shing.wong/sure-ui";
import { api, rawDownload, setActiveScope, setCsrfToken } from "./api.ts";
import {
  clearConflictBanner,
  errorMessage,
  isConflictError,
  notify,
  type RationalWire,
} from "./helpers.ts";
import { ratFromWire, compareRat, subRat, type Rat } from "./rational.ts";
import type { ScreenContext } from "./screens.ts";

export type Rec = Record<string, any>;
export type FormCtrl = ReturnType<typeof import("./helpers.ts").mountForm>;

export interface OptionSet {
  options: string[];
  labels: Map<string, string>;
  values: Map<string, string>;
  resolve: (label: string, fallback?: string) => string;
  labelFor: (value: string) => string;
}

export function makeOptions(
  items: readonly Rec[],
  labelFn: (item: Rec) => string,
  valueFn: (item: Rec) => string,
): OptionSet {
  const options: string[] = [];
  const labels = new Map<string, string>();
  const values = new Map<string, string>();
  const used = new Set<string>();
  for (const item of items) {
    const value = String(valueFn(item));
    if (!value) continue;
    const base = String(labelFn(item)).trim() || value;
    let label = base;
    let suffix = 2;
    while (used.has(label)) {
      label = `${base} (${suffix})`;
      suffix += 1;
    }
    used.add(label);
    options.push(label);
    labels.set(label, value);
    values.set(value, label);
  }
  return {
    options,
    labels,
    values,
    resolve: (label: string, fallback = "") => labels.get(label) ?? fallback,
    labelFor: (value: string) => values.get(value) ?? "",
  };
}

export function accountLabel(account: Rec): string {
  return `${account.code ? `${account.code} ` : ""}${account.name}`;
}

export function accountOptions(
  accounts: readonly Rec[],
  options: { includePlaceholder?: boolean; includeRoot?: boolean; accountTypes?: string[]; currencyId?: string } = {},
): OptionSet {
  const filtered = accounts.filter((account) => {
    if (account.archived) return false;
    if (!options.includePlaceholder && account.placeholder) return false;
    if (!options.includeRoot && account.accountType === "ROOT") return false;
    if (options.accountTypes && !options.accountTypes.includes(String(account.accountType))) return false;
    if (options.currencyId && account.commodityId && String(account.commodityId) !== options.currencyId) return false;
    return true;
  });
  return makeOptions(filtered, accountLabel, (account) => String(account.id));
}

export function currencyOptions(currencies: readonly Rec[]): OptionSet {
  return makeOptions(currencies, (currency) => String(currency.mnemonic), (currency) => String(currency.id));
}

export function contactOptions(contacts: readonly Rec[]): OptionSet {
  return makeOptions(
    contacts,
    (contact) => `${contact.name}${contact.email ? ` — ${contact.email}` : ""}`,
    (contact) => String(contact.id),
  );
}

export function idOptions(items: readonly Rec[], labelFn: (item: Rec) => string): OptionSet {
  return makeOptions(items, labelFn, (item) => String(item.id));
}

const currencyCache = new Map<string, Promise<{ currencies: Rec[]; defaultCurrency: string }>>();
let pendingFormOpen: string | null = null;
let pendingReportPreset: string | null = null;

export function clearWorkbenchCaches(): void {
  currencyCache.clear();
  pendingInvoiceOpen = null;
  pendingPaymentInvoiceId = null;
  pendingFormOpen = null;
  pendingReportPreset = null;
  setActiveScope(null, null);
  setCsrfToken("");
}

/** Queue a pending "open new form" request consumed by the destination screen. */
export function requestFormOpen(kind: string): void {
  pendingFormOpen = kind;
}

/** Consume a pending open-form request (optionally matching one kind). */
export function consumeFormOpen(kind?: string): string | null {
  if (!pendingFormOpen) return null;
  if (kind && pendingFormOpen !== kind) return null;
  const value = pendingFormOpen;
  pendingFormOpen = null;
  return value;
}

/** Queue a report type preset for the next Reports screen render. */
export function requestReportPreset(type: string): void {
  pendingReportPreset = type;
}

/** Consume a pending report-type preset (deep link from the Reports menu). */
export function consumeReportPreset(): string | null {
  const value = pendingReportPreset;
  pendingReportPreset = null;
  return value;
}

export async function loadCurrencies(ctx: ScreenContext): Promise<{ currencies: Rec[]; defaultCurrency: string }> {
  const key = `${ctx.session.activeCompanyId ?? ""}:${ctx.session.activeBookId ?? ""}`;
  let pending = currencyCache.get(key);
  if (!pending) {
    pending = (async () => {
      try {
        const data = await api<{
          currencies?: Rec[];
          defaultCurrency?: string;
        }>("/api/reports");
        const fallbackCode = ctx.session.baseCurrency ?? data.defaultCurrency ?? "USD";
        const currencies = Array.isArray(data.currencies) && data.currencies.length > 0
          ? data.currencies
          : [{ id: ctx.session.baseCurrencyId ?? fallbackCode, mnemonic: fallbackCode, fraction: "100" }];
        return { currencies, defaultCurrency: data.defaultCurrency ?? fallbackCode };
      } catch {
        const fallbackCode = ctx.session.baseCurrency ?? "USD";
        return {
          currencies: [{ id: ctx.session.baseCurrencyId ?? fallbackCode, mnemonic: fallbackCode, fraction: "100" }],
          defaultCurrency: fallbackCode,
        };
      }
    })();
    currencyCache.set(key, pending);
  }
  return pending;
}

export function formSpec(id: string, title: string, fields: Array<Record<string, unknown>>): Record<string, unknown> {
  return { id, title, fields };
}

export function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

export function defaultDueDate(days = 30): string {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function rationalOf(value: RationalWire | undefined | null): Rat {
  return ratFromWire(value);
}

export function outstandingFor(invoice: Rec, payments: readonly Rec[]): Rat {
  const total = ratFromWire(invoice.total);
  const paid = payments
    .filter((payment) => String(payment.invoiceId) === String(invoice.id))
    .reduce<Rat>((sum, payment) => {
      const amount = ratFromWire(payment.amount);
      return { n: sum.n * amount.d + amount.n * sum.d, d: sum.d * amount.d };
    }, { n: 0n, d: 1n });
  return subRat(total, paid);
}

export function outstandingAmount(invoice: Rec, payments: readonly Rec[]): string {
  const value = outstandingFor(invoice, payments);
  return compareRat(value, { n: 0n, d: 1n }) > 0 ? `${value.n}/${value.d}` : "0/1";
}

export async function handleActionError(
  ctx: ScreenContext,
  error: unknown,
  refresh: () => Promise<void>,
): Promise<void> {
  if (isConflictError(error)) {
    await ctx.resync(error, refresh);
    return;
  }
  notify("error", errorMessage(error));
}

export async function downloadFromUrl(url: string, filename: string): Promise<number> {
  const response = await rawDownload(url);
  const blob = await response.blob();
  const objectUrl = URL.createObjectURL(blob);
  const anchor = h("a", { href: objectUrl, download: filename });
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  return blob.size;
}

export function openScopedPrint(ctx: ScreenContext, path: string, params: URLSearchParams): Window | null {
  const scoped = new URLSearchParams(params);
  const companyId = ctx.session.activeCompanyId ?? "";
  const bookId = ctx.session.activeBookId ?? "";
  if (companyId) scoped.set("companyId", companyId);
  if (bookId) scoped.set("bookId", bookId);
  return window.open(`${path}?${scoped.toString()}`, "_blank", "noopener");
}

export function appendPager(
  host: HTMLElement,
  state: { nextCursor: string | null; cursorHistory: string[]; onLoad: (cursor: string | undefined) => void | Promise<void> },
): void {
  const row = h("div", { class: "sa-pager" });
  const previous = h(
    "button",
    {
      type: "button",
      class: "btn-secondary",
      disabled: state.cursorHistory.length === 0,
      onclick: () => {
        state.cursorHistory.pop();
        const previousCursor = state.cursorHistory[state.cursorHistory.length - 1];
        void state.onLoad(previousCursor);
      },
    },
    "Previous page",
  );
  const next = h(
    "button",
    {
      type: "button",
      class: "btn-secondary",
      disabled: !state.nextCursor,
      onclick: () => {
        if (!state.nextCursor) return;
        state.cursorHistory.push(state.nextCursor);
        void state.onLoad(state.nextCursor);
      },
    },
    "Next page",
  );
  row.append(previous, next);
  host.append(row);
}

export function statusText(status: unknown): string {
  return String(status ?? "");
}

export function clearBannerOnSuccess(): void {
  clearConflictBanner();
}

// Cross-screen drill-down/preselect requests (set before navigate()).
let pendingInvoiceOpen: { id: string; side: "ar" | "ap" } | null = null;
let pendingPaymentInvoiceId: string | null = null;

export function requestInvoiceOpen(id: string, side: "ar" | "ap"): void {
  pendingInvoiceOpen = { id, side };
}

export function consumeInvoiceOpen(side: "ar" | "ap"): string | null {
  if (pendingInvoiceOpen && pendingInvoiceOpen.side === side) {
    const id = pendingInvoiceOpen.id;
    pendingInvoiceOpen = null;
    return id;
  }
  return null;
}

export function requestPaymentInvoice(id: string): void {
  pendingPaymentInvoiceId = id;
}

export function consumePaymentInvoice(): string | null {
  const id = pendingPaymentInvoiceId;
  pendingPaymentInvoiceId = null;
  return id;
}
