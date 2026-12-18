// SPDX-License-Identifier: MIT
// Focused AR/AP workbench screens: Customers, Vendors, AR Payments, Payment
// Batches, AR/AP Aging and Vendor 1099/Tax. Composed from generated
// sure-factor forms/tables/approval banners and the shared sure-ui h() factory.

import { h, replaceChildren } from "@shing.wong/sure-ui";
import renderForm from "./generated/form.ts";
import renderTable from "./generated/data-table.ts";
import renderApprovalBanner from "./generated/approval-banner.ts";
import { api } from "./api.ts";
import {
  activeCompany,
  activeRoles,
  canBillManage,
  canJournalApprove,
  canJournalPost,
  canPaymentManage,
  canCustomerManage,
  canReportRead,
  canSubledgers,
  canVendorManage,
  clearConflictBanner,
  errorMessage,
  field,
  formatRational,
  isConflictError,
  mountForm,
  muted,
  notify,
  numCell,
  screenHeader,
  actionButton,
  section,
  statusBadge,
  toBool,
  val,
} from "./helpers.ts";
import {
  accountOptions,
  appendPager,
  clearBannerOnSuccess,
  consumeFormOpen,
  consumePaymentInvoice,
  contactOptions,
  currencyOptions,
  defaultDueDate,
  downloadFromUrl,
  formSpec,
  handleActionError,
  loadCurrencies,
  makeOptions,
  openScopedPrint,
  outstandingFor,
  todayIso,
  type Rec,
} from "./workbench.ts";
import {
  compareRat,
  decimalsForFraction,
  formatRatFixed,
  parseDecimal,
  RAT_ZERO,
  wireOf,
} from "./rational.ts";
import type { ScreenContext, ScreenHandle } from "./screens.ts";
import { closeActiveDetailDrawer, openConfirmDialog, openDetailDrawer, openFormDialog, openModalDialog, updateDetailDrawer, type ModalDialogControls } from "./dialogs.ts";


function errorWithCode(error: unknown): string {
  if (error && typeof error === "object" && "code" in error) {
    const code = String((error as { code?: unknown }).code ?? "");
    const message = errorMessage(error);
    return code ? `${code}: ${message}` : message;
  }
  return errorMessage(error);
}

function resolveOption(label: string, set: ReturnType<typeof makeOptions>, noneLabel = "(none)"): string {
  if (!label || label === noneLabel) return "";
  return set.resolve(label);
}

// ------------------------------------------------------------------ contacts
export function contactsScreen(ctx: ScreenContext, kind: "customer" | "vendor"): ScreenHandle {
  const root = h("div", { class: "sa-screen" });
  const title = kind === "customer" ? "Customers" : "Vendors";
  const singular = kind === "customer" ? "Customer" : "Vendor";
  const endpoint = kind === "customer" ? "/api/customers" : "/api/vendors";
  const filterHost = h("div", { class: "sure-query-bar" });
  const summaryHost = h("h3");
  const listHost = h("div", { class: "sa-table-wrap" });
  const pagerHost = h("div");
  const detailHost = h("div");
  const manage = kind === "customer" ? canCustomerManage(ctx.session) : canVendorManage(ctx.session);
  const readAllowed = canSubledgers(ctx.session) && canReportRead(ctx.session);

  let rows: Rec[] = [];
  let nextCursor: string | null = null;
  const cursorHistory: string[] = [];
  let selectedId: string | null = null;
  let currencies: Rec[] = [];
  let currencySet = makeOptions([], (item) => String(item.mnemonic), (item) => String(item.id));
  let defaultCurrencyId = ctx.session.baseCurrencyId ?? "";
  let filterValues: Record<string, string> = { q: "", status: "All statuses", ...(kind === "vendor" ? { only1099: "All vendors" } : {}) };
  let loadSeq = 0;
  let disposed = false;

  const currencyMnemonic = (id: unknown): string => {
    const found = currencies.find((entry) => String(entry.id) === String(id));
    if (found) return String(found.mnemonic);
    if (String(id) === String(ctx.session.baseCurrencyId)) return ctx.session.baseCurrency ?? "";
    return "";
  };

  const statusFilterValue = (): string => {
    const value = filterValues.status ?? "All statuses";
    return value === "All statuses" ? "" : value;
  };

  const loadList = async (cursor?: string): Promise<void> => {
    if (!readAllowed) return;
    const seq = ++loadSeq;
    try {
      const params = new URLSearchParams({ includeArchived: "true", limit: "100" });
      if (filterValues.q) params.set("q", filterValues.q);
      const status = statusFilterValue();
      if (status) params.set("status", status);
      if (kind === "vendor" && filterValues.only1099 === "1099 only") params.set("only1099", "true");
      if (cursor) params.set("cursor", cursor);
      const data = await api<{ customers?: Rec[]; vendors?: Rec[]; nextCursor?: string }>(`${endpoint}?${params.toString()}`);
      if (disposed || seq !== loadSeq) return;
      rows = (kind === "customer" ? data.customers : data.vendors) ?? [];
      if (kind === "vendor" && filterValues.only1099 === "Non-1099") {
        rows = rows.filter((row) => !row.is1099);
      }
      nextCursor = data.nextCursor ?? null;
      renderList();
      renderDetail();
    } catch (error) {
      if (disposed || seq !== loadSeq) return;
      notify("error", errorWithCode(error));
      replaceChildren(listHost, muted(errorWithCode(error)));
    }
  };

  const renderList = (): void => {
    const filteredRows = rows;
    const activeCount = filteredRows.filter((row) => row.status === "active").length;
    const rowsForTable = filteredRows.map((row) => ({
      id: row.id,
      name: row.name,
      email: row.email ?? "",
      phone: row.phone ?? "",
      currency: currencyMnemonic(row.currencyId) || "—",
      termsDays: String(row.termsDays ?? ""),
      taxId: row.taxId ?? "",
      ...(kind === "vendor" ? { is1099: row.is1099 ? "1099" : "no" } : {}),
      status: statusBadge(row.status),
      version: `v${row.version}`,
    }));
    const columns = [
      { name: "name", label: singular },
      { name: "email", label: "Email" },
      { name: "phone", label: "Phone" },
      { name: "currency", label: "Currency" },
      { name: "termsDays", label: "Terms (days)" },
      { name: "taxId", label: "Tax ID" },
      ...(kind === "vendor" ? [{ name: "is1099", label: "1099" }] : []),
      { name: "status", label: "Status" },
      { name: "version", label: "Version" },
    ];
    replaceChildren(
      listHost,
      renderTable({
        columns,
        rows: rowsForTable,
        idKey: "id",
        selectedId,
        emptyText: `No ${title.toLowerCase()} yet.`,
        onRowClick: (row: Rec) => {
          selectedId = String(row.id);
          renderList();
          renderDetail();
          const selected = rows.find((entry) => String(entry.id) === selectedId) ?? null;
          if (selected && manage && selected.status !== "archived") openContactDialog(selected);
        },
      }) as HTMLElement,
    );
    summaryHost.textContent = `${filteredRows.length} ${title.toLowerCase()} loaded · ${activeCount} active${nextCursor ? " · more pages available" : ""}`;
    replaceChildren(pagerHost);
    if (nextCursor || cursorHistory.length > 0) {
      appendPager(pagerHost, {
        nextCursor,
        cursorHistory,
        onLoad: async (cursor) => {
          await loadList(cursor);
        },
      });
    }
  };

  const currencySelectOptions = (): string[] => ["(none)", ...currencySet.options];
  const accountSelectLabels = (): { options: string[]; set: ReturnType<typeof makeOptions> } => {
    const accounts = (ctx.stores.accounts.items as Rec[]) ?? [];
    const set = accountOptions(accounts, { accountTypes: ["EXPENSE"] });
    return { options: ["(none)", ...set.options], set };
  };

  const buildInitial = (selected: Rec | null): Record<string, string> => {
    const currencyLabel = selected
      ? currencySet.labelFor(String(selected.currencyId ?? "")) || "(none)"
      : currencySet.labelFor(defaultCurrencyId) || "(none)";
    if (kind === "customer") {
      return {
        name: selected ? String(selected.name ?? "") : "",
        email: selected ? String(selected.email ?? "") : "",
        phone: selected ? String(selected.phone ?? "") : "",
        billingAddress: selected ? String(selected.billingAddress ?? "") : "",
        currency: currencyLabel,
        termsDays: selected ? String(selected.termsDays ?? 30) : "30",
        taxId: selected ? String(selected.taxId ?? "") : "",
      };
    }
    const accounts = accountSelectLabels();
    return {
      name: selected ? String(selected.name ?? "") : "",
      email: selected ? String(selected.email ?? "") : "",
      phone: selected ? String(selected.phone ?? "") : "",
      address: selected ? String(selected.address ?? "") : "",
      currency: currencyLabel,
      termsDays: selected ? String(selected.termsDays ?? 30) : "30",
      taxId: selected ? String(selected.taxId ?? "") : "",
      is1099: selected && selected.is1099 ? "true" : "false",
      defaultExpenseAccount: selected && selected.defaultExpenseAccountId
        ? accounts.set.labelFor(String(selected.defaultExpenseAccountId)) || accounts.options[0]!
        : accounts.options[0]!,
    };
  };

  const openContactDialog = (selected: Rec | null): void => {
    if (!manage) {
      notify("error", `${singular} changes require ap_ar_clerk, bookkeeper, controller or company_owner.`);
      return;
    }
    if (selected && selected.status === "archived") {
      notify("info", "Archived contacts are read-only; create a new contact if needed.");
      return;
    }
    const initial = buildInitial(selected);
    const fields: Array<Record<string, unknown>> = [
      field("name", `${singular} name`, { required: true, type: "text", maxLength: 200 }),
      field("email", "Email", { inputType: "email", type: "email", maxLength: 254 }),
      field("phone", "Phone", { type: "text", maxLength: 64 }),
      kind === "customer"
        ? field("billingAddress", "Billing address", { control: "textarea", type: "text" })
        : field("address", "Address", { control: "textarea", type: "text" }),
      field("currency", "Default currency", { control: "select", options: currencySelectOptions() }),
      field("termsDays", "Terms (days)", { inputType: "number", type: "integer", placeholder: "30" }),
      field("taxId", "Tax ID", { type: "text", maxLength: 64 }),
    ];
    if (kind === "vendor") {
      const accounts = accountSelectLabels();
      fields.push(
        field("is1099", "1099 vendor", { control: "select", options: ["false", "true"] }),
        field("defaultExpenseAccount", "Default expense account", { control: "select", options: accounts.options }),
      );
    }
    void openFormDialog({
      title: selected ? `Edit ${singular.toLowerCase()}` : `New ${singular.toLowerCase()}`,
      spec: formSpec(`${kind}-editor`, singular, fields),
      initial,
      submitLabel: selected ? `Update ${singular.toLowerCase()}` : `Add ${singular.toLowerCase()}`,
      onSubmit: async (values) => {
        const name = val(values, "name");
        if (!name) throw new Error(`${singular} name is required`);
        const termsRaw = val(values, "termsDays");
        const termsDays = termsRaw === "" ? 30 : Number(termsRaw);
        if (!Number.isInteger(termsDays) || termsDays < 0 || termsDays > 3650) {
          throw new Error("Terms days must be an integer between 0 and 3650");
        }
        const currencyId = resolveOption(val(values, "currency"), currencySet) || null;
        const payload: Rec = {
          name,
          email: val(values, "email") || null,
          phone: val(values, "phone") || null,
          currencyId,
          termsDays,
          taxId: val(values, "taxId") || null,
        };
        if (kind === "customer") {
          payload.billingAddress = val(values, "billingAddress") || null;
        } else {
          payload.address = val(values, "address") || null;
          payload.is1099 = toBool(val(values, "is1099")) || val(values, "is1099") === "true";
          const accounts = accountSelectLabels();
          const accountLabel = val(values, "defaultExpenseAccount");
          payload.defaultExpenseAccountId = accountLabel && accountLabel !== "(none)" ? accounts.set.resolve(accountLabel) || null : null;
        }
        try {
          const result = selected
            ? await api<Rec>(`${endpoint}/${encodeURIComponent(String(selected.id))}`, {
                method: "PATCH",
                body: { ...payload, expectedVersion: selected.version },
              })
            : await api<Rec>(endpoint, { method: "POST", body: payload });
          const record = (result[kind] ?? result) as Rec;
          clearConflictBanner();
          notify("success", `${singular} ${selected ? "updated" : "created"}.`);
          if (record?.id) selectedId = String(record.id);
          await loadList();
        } catch (error) {
          if (isConflictError(error)) {
            await ctx.resync(error, async () => {
              await loadList();
            });
            return;
          }
          throw error;
        }
      },
    });
  };

  const renderDetail = (): void => {
    const selected = rows.find((row) => String(row.id) === selectedId) ?? null;
    if (!selected) {
      selectedId = null;
      replaceChildren(
        detailHost,
        muted(
          manage
            ? `Select a ${singular.toLowerCase()} row to edit it, or use + New ${singular} above.`
            : `${singular} changes require ap_ar_clerk, bookkeeper, controller or company_owner.`,
        ),
      );
      return;
    }
    const archived = selected.status === "archived";
    const actions: Array<Rec> = [];
    if (manage && !archived) actions.push({ id: "archive", label: `Archive ${singular.toLowerCase()}`, kind: "reject" });
    actions.push({ id: "clear", label: "Clear selection", kind: "neutral" });
    replaceChildren(
      detailHost,
      renderApprovalBanner({
        title: `${singular}: ${selected.name}`,
        message:
          `${selected.email ?? "no email"} · ${selected.phone ?? "no phone"} · terms ${selected.termsDays ?? 30} days · ` +
          `currency ${currencyMnemonic(selected.currencyId) || "—"} · version ${selected.version}${archived ? " · archived" : ""}`,
        status: archived ? "rejected" : "approved",
        requester: `Tax ID ${selected.taxId ?? "—"}${kind === "vendor" ? ` · 1099 ${selected.is1099 ? "yes" : "no"}` : ""}`,
        actions,
        onAction: async (actionId: string) => {
          if (actionId === "clear") {
            selectedId = null;
            renderList();
            renderDetail();
            return;
          }
          if (actionId === "archive") {
            const confirmed = await openConfirmDialog({
              title: `Archive ${singular.toLowerCase()}?`,
              detail: `Archive ${singular.toLowerCase()} "${selected.name}"? Existing documents remain intact.`,
              confirmLabel: `Archive ${singular.toLowerCase()}`,
              danger: true,
            });
            if (!confirmed) return;
            try {
              await api(`${endpoint}/${encodeURIComponent(String(selected.id))}/archive`, {
                method: "POST",
                body: { expectedVersion: selected.version },
              });
              clearConflictBanner();
              notify("success", `${singular} archived.`);
              selectedId = null;
              await loadList();
            } catch (error) {
              await handleActionError(ctx, error, async () => {
                await loadList();
              });
            }
          }
        },
      }),
    );
  };

  const mountFilters = (): void => {
    const fields: Array<Record<string, unknown>> = [
      field("q", "Search", { type: "text", placeholder: `Search ${title.toLowerCase()}` }),
      field("status", "Status", { control: "select", options: ["All statuses", "active", "archived"] }),
    ];
    if (kind === "vendor") fields.push(field("only1099", "1099 filter", { control: "select", options: ["All vendors", "1099 only", "Non-1099"] }));
    mountForm(filterHost, renderForm, formSpec(`${kind}-filters`, `${singular} filters`, fields), {
      initial: filterValues,
      layout: "inline",
      hideTitle: true,
      submitLabel: `Load ${title.toLowerCase()}`,
      onChange: (name, value) => {
        filterValues[name] = value;
      },
      onSubmit: async (values) => {
        filterValues = { ...filterValues, ...values };
        cursorHistory.length = 0;
        await loadList();
      },
    });
  };

  const subscribe = ctx.subscribePush
    ? ctx.subscribePush("subledger", () => {
        cursorHistory.length = 0;
        void loadList();
      })
    : () => undefined;
  ctx.onCleanup(subscribe);
  ctx.onCleanup(() => {
    disposed = true;
  });
  const unsubscribeAccounts = ctx.stores.accounts.subscribe(() => {
    renderDetail();
  });
  ctx.onCleanup(unsubscribeAccounts);

  replaceChildren(root);
  if (!readAllowed) {
    replaceChildren(root, muted("This role or module cannot read subledger contacts."));
    return { element: root };
  }
  const newButton = actionButton("sa-contact-new", `+ New ${singular}`, () => {
    selectedId = null;
    renderList();
    renderDetail();
    openContactDialog(null);
  }, { primary: true, disabled: true });
  replaceChildren(
    root,
    screenHeader(kind === "customer" ? "Receivables" : "Payables", title, manage ? newButton : null),
    section(
      null,
      muted(`List-first ${title.toLowerCase()} workbench with search, status filters, selection detail and on-demand create/edit dialogs.`),
      filterHost,
      summaryHost,
      listHost,
      pagerHost,
    ),
    section(`Selected ${singular.toLowerCase()}`, detailHost),
  );
  void (async () => {
    try {
      const loaded = await loadCurrencies(ctx);
      if (disposed) return;
      currencies = loaded.currencies;
      currencySet = currencyOptions(currencies);
      const defaultMnemonic = loaded.defaultCurrency || ctx.session.baseCurrency || "USD";
      defaultCurrencyId =
        String(currencies.find((currency) => String(currency.mnemonic).toUpperCase() === String(defaultMnemonic).toUpperCase())?.id ??
          ctx.session.baseCurrencyId ?? currencies[0]?.id ?? "");
    } catch {
      if (disposed) return;
      currencies = [];
    }
    if (disposed) return;
    mountFilters();
    await loadList();
    if (disposed) return;
    newButton.disabled = !manage;
    if (consumeFormOpen(kind) && manage) openContactDialog(null);
  })();
  return { element: root };
}

// ------------------------------------------------------------------ payments
export function arPaymentsScreen(ctx: ScreenContext): ScreenHandle {
  const root = h("div", { class: "sa-screen" });
  if (!canSubledgers(ctx.session) || !canReportRead(ctx.session)) {
    replaceChildren(root, muted("This role or module cannot read AR payments."));
    return { element: root };
  }
  const filterHost = h("div", { class: "sure-query-bar" });
  const listHost = h("div", { class: "sa-table-wrap" });
  const detailHost = h("div");
  const summaryHost = h("h3");
  let allPayments: Rec[] = [];
  let visiblePayments: Rec[] = [];
  let payments: Rec[] = [];
  let invoices: Rec[] = [];
  let openInvoices: Rec[] = [];
  let contacts: Rec[] = [];
  let currencies: Rec[] = [];
  let currencyById = new Map<string, Rec>();
  let invoiceById = new Map<string, Rec>();
  let contactById = new Map<string, Rec>();
  let selectedPaymentId: string | null = null;
  let selectedId = consumePaymentInvoice();
  let recordButtonRef: HTMLButtonElement | null = null;
  let loadSeq = 0;
  let disposed = false;
  let filterValues: Record<string, string> = { q: "", fromDate: "", toDate: "" };
  const canApply = canPaymentManage(ctx.session) && canJournalPost(ctx.session);
  let dataLoaded = false;

  const currencyDecimals = (currencyId: unknown): number => {
    const currency = currencyById.get(String(currencyId));
    return decimalsForFraction(currency?.fraction);
  };

  const contactName = (id: unknown): string => {
    return String(contactById.get(String(id))?.name ?? "");
  };

  const openInvoiceList = (): Rec[] => {
    return openInvoices.filter((invoice) => {
      const outstanding = outstandingFor(invoice, allPayments);
      return compareRat(outstanding, { n: 0n, d: 1n }) > 0;
    });
  };

  const renderInvoiceOptions = (): { options: string[]; resolve: (label: string) => string; labelForId: (id: string) => string } => {
    const list = openInvoiceList();
    const labels = new Map<string, string>();
    const byId = new Map<string, string>();
    const used = new Set<string>();
    for (const invoice of list) {
      const outstanding = outstandingFor(invoice, allPayments);
      const decimals = currencyDecimals(invoice.currencyId);
      const mnemonic = String(currencyById.get(String(invoice.currencyId))?.mnemonic ?? "");
      const base = `${invoice.number} — ${contactName(invoice.contactId)} — outstanding ${formatRatFixed(outstanding, decimals)} ${mnemonic}`.trim();
      let label = base;
      let suffix = 2;
      while (used.has(label)) {
        label = `${base} (${suffix})`;
        suffix += 1;
      }
      used.add(label);
      labels.set(label, String(invoice.id));
      byId.set(String(invoice.id), label);
    }
    return {
      options: ["Select open invoice", ...labels.keys()],
      resolve: (label: string) => (label === "Select open invoice" ? "" : labels.get(label) ?? ""),
      labelForId: (id: string) => byId.get(id) ?? "Select open invoice",
    };
  };

  const openRecordPayment = (invoiceIdOverride?: string): void => {
    if (!canApply) {
      notify("error", "Applying payments requires payment:manage and journal:post (controller or company_owner).");
      return;
    }
    const options = renderInvoiceOptions();
    const preferredId = invoiceIdOverride ?? (selectedId && invoices.some((invoice) => String(invoice.id) === selectedId) ? selectedId : "");
    const initialInvoice = preferredId ? options.labelForId(preferredId) : "Select open invoice";
    void openFormDialog({
      title: "Record Payment",
      spec: formSpec("payment-apply", "Apply payment", [
        field("invoice", "Open invoice", { required: true, control: "select", options: options.options }),
        field("paymentDate", "Payment date", { required: true, inputType: "date", type: "date-iso" }),
        field("amount", "Amount (blank applies full outstanding)", { type: "text", inputMode: "decimal", placeholder: "Leave blank for full outstanding" }),
        field("method", "Method", { control: "select", options: ["bank", "cash", "check", "card", "other"] }),
        field("reference", "Reference", { type: "text", maxLength: 200 }),
        field("idempotencyKey", "Idempotency key (optional)", { type: "text", maxLength: 200 }),
      ]),
      initial: {
        invoice: initialInvoice,
        paymentDate: todayIso(),
        amount: "",
        method: "bank",
        reference: "",
        idempotencyKey: "",
      },
      submitLabel: "Apply payment",
      onSubmit: async (values) => {
        const invoiceId = options.resolve(val(values, "invoice"));
        if (!invoiceId) throw new Error("Choose an open invoice to apply the payment.");
        const invoice = invoices.find((entry) => String(entry.id) === invoiceId);
        if (!invoice) throw new Error("Selected invoice is no longer available.");
        const outstanding = outstandingFor(invoice, allPayments);
        const amountRaw = val(values, "amount");
        let amountWire: unknown;
        if (amountRaw) {
          const parsed = parseDecimal(amountRaw);
          if (!parsed || parsed.n <= 0n) throw new Error("Payment amount must be a positive exact decimal.");
          if (compareRat(parsed, outstanding) > 0) {
            const decimals = currencyDecimals(invoice.currencyId);
            throw new Error(`Payment amount exceeds outstanding balance ${formatRatFixed(outstanding, decimals)}.`);
          }
          amountWire = wireOf(parsed);
        }
        try {
          const result = await api<Rec>("/api/payments", {
            method: "POST",
            body: {
              invoiceId,
              paymentDate: val(values, "paymentDate"),
              ...(amountWire !== undefined ? { amount: amountWire } : {}),
              method: val(values, "method") || null,
              reference: val(values, "reference") || null,
              ...(val(values, "idempotencyKey") ? { idempotencyKey: val(values, "idempotencyKey") } : {}),
            },
          });
          selectedId = null;
          clearConflictBanner();
          notify("success", `Payment applied to ${String(result.invoice?.number ?? "invoice")}.`);
          await loadAll();
        } catch (error) {
          if (isConflictError(error)) {
            await ctx.resync(error, async () => {
              await loadAll();
            });
            return;
          }
          throw error;
        }
      },
    });
  };

  const renderListAndDetail = (): void => {
    const rowsForTable = visiblePayments.map((payment) => {
      const invoice = invoiceById.get(String(payment.invoiceId));
      return {
        id: payment.id,
        paymentDate: payment.paymentDate,
        invoice: invoice?.number ?? String(payment.invoiceId),
        contact: invoice ? contactName(invoice.contactId) : "",
        amount: numCell(formatRational(payment.amount, currencyDecimals(invoice?.currencyId))),
        method: payment.method ?? "",
        reference: payment.reference ?? "",
        batch: payment.batchId ? "batch" : "",
        glTx: payment.glTxId ? "posted" : "pending",
      };
    });
    replaceChildren(
      listHost,
      renderTable({
        columns: [
          { name: "paymentDate", label: "Date" },
          { name: "invoice", label: "Invoice" },
          { name: "contact", label: "Customer" },
          { name: "amount", label: "Amount", numeric: true },
          { name: "method", label: "Method" },
          { name: "reference", label: "Reference" },
          { name: "batch", label: "Batch" },
          { name: "glTx", label: "GL" },
        ],
        rows: rowsForTable,
        idKey: "id",
        selectedId: selectedPaymentId,
        emptyText: "No payments applied yet.",
        onRowClick: (row: Rec) => {
          selectedPaymentId = String(row.id);
          renderListAndDetail();
          const payment = visiblePayments.find((entry) => String(entry.id) === selectedPaymentId);
          if (payment) {
            void openDetailDrawer({
              id: "sa-payment-drawer",
              title: `Payment ${String(payment.paymentDate)}`,
              subtitle: "Payment application details",
              status: payment.glTxId ? "approved" : "pending",
              content: detailHost,
            });
          }
        },
      }) as HTMLElement,
    );
    summaryHost.textContent = `${visiblePayments.length} payments loaded.`;
    const selectedPayment = visiblePayments.find((payment) => String(payment.id) === selectedPaymentId) ?? null;
    if (!selectedPayment) {
      replaceChildren(detailHost, muted("Select a payment to inspect its detail."));
      return;
    }
    const invoice = invoiceById.get(String(selectedPayment.invoiceId));
    replaceChildren(
      detailHost,
      renderApprovalBanner({
        title: `Payment ${selectedPayment.paymentDate}`,
        message:
          `${selectedPayment.reference ?? "no reference"} · method ${selectedPayment.method ?? "—"} · amount ` +
          `${formatRational(selectedPayment.amount, currencyDecimals(invoice?.currencyId))} · invoice ${invoice?.number ?? String(selectedPayment.invoiceId)}`,
        status: selectedPayment.glTxId ? "approved" : "pending",
        requester: `${selectedPayment.batchId ? `Batch ${String(selectedPayment.batchId).slice(0, 8)} · ` : ""}created by ${selectedPayment.createdBy ?? "local"} · GL ${selectedPayment.glTxId ? "posted" : "unposted"}`,
        actions: [{ id: "clear", label: "Clear selection", kind: "neutral" }],
        onAction: (actionId: string) => {
          if (actionId === "clear") {
            closeActiveDetailDrawer();
            selectedPaymentId = null;
            renderListAndDetail();
          }
        },
      }),
    );
    updateDetailDrawer({
      title: `Payment ${String(selectedPayment.paymentDate)}`,
      subtitle: "Payment application details",
      status: selectedPayment.glTxId ? "approved" : "pending",
    });
  };

  const loadAll = async (): Promise<void> => {
    const seq = ++loadSeq;
    try {
      const [currencyData, contactData, invoiceData, paymentData] = await Promise.all([
        loadCurrencies(ctx),
        api<{ customers: Rec[] }>("/api/customers?includeArchived=true&limit=1000"),
        api<{ invoices: Rec[] }>("/api/invoices?docType=invoice&limit=500"),
        api<{ payments: Rec[] }>("/api/payments?limit=500"),
      ]);
      if (disposed || seq !== loadSeq) return;
      currencies = currencyData.currencies;
      currencyById = new Map(currencies.map((currency) => [String(currency.id), currency]));
      contacts = contactData.customers ?? [];
      contactById = new Map(contacts.map((contact) => [String(contact.id), contact]));
      invoices = invoiceData.invoices ?? [];
      invoiceById = new Map(invoices.map((invoice) => [String(invoice.id), invoice]));
      allPayments = paymentData.payments ?? [];
      payments = allPayments;
      visiblePayments = [...allPayments];
      openInvoices = invoices.filter((invoice) => ["posted", "paid"].includes(String(invoice.status)));
      dataLoaded = true;
      if (recordButtonRef) recordButtonRef.disabled = !canApply || !dataLoaded;
      renderListAndDetail();
    } catch (error) {
      if (disposed || seq !== loadSeq) return;
      notify("error", errorWithCode(error));
    }
  };

  const loadPaymentsFiltered = async (): Promise<void> => {
    const seq = ++loadSeq;
    try {
      const params = new URLSearchParams({ limit: "500" });
      if (filterValues.q) params.set("q", filterValues.q);
      if (filterValues.fromDate) params.set("from", filterValues.fromDate);
      if (filterValues.toDate) params.set("to", filterValues.toDate);
      const data = await api<{ payments: Rec[] }>(`/api/payments?${params.toString()}`);
      if (disposed || seq !== loadSeq) return;
      visiblePayments = data.payments ?? [];
      payments = visiblePayments;
      renderListAndDetail();
    } catch (error) {
      if (disposed || seq !== loadSeq) return;
      notify("error", errorWithCode(error));
    }
  };

  const subscribe = ctx.subscribePush
    ? ctx.subscribePush("subledger", () => {
        void loadAll();
      })
    : () => undefined;
  ctx.onCleanup(subscribe);
  ctx.onCleanup(() => {
    disposed = true;
  });

  const recordButton = actionButton("sa-payment-new", "+ Record Payment", () => openRecordPayment(), {
    primary: true,
    disabled: true,
    title: canApply ? "Record a customer invoice payment" : "Applying payments requires payment:manage and journal:post",
  });
  recordButtonRef = recordButton;
  replaceChildren(
    root,
    screenHeader("Receivables", "Customer Payments", recordButton),
    section(
      null,
      muted("AR payments apply customer invoice payments with open-invoice outstanding pickers, exact amounts and optional idempotency keys. Record Payment opens in a dialog on demand."),
      filterHost,
      summaryHost,
      listHost,
    ),
  );
  mountForm(filterHost, renderForm, formSpec("payment-filters", "Payment filters", [
    field("q", "Search reference or method", { type: "text" }),
    field("fromDate", "From date", { inputType: "date", type: "date-iso" }),
    field("toDate", "To date", { inputType: "date", type: "date-iso" }),
  ]), {
    initial: filterValues,
    layout: "inline",
    hideTitle: true,
    submitLabel: "Filter payments",
    onChange: (name, value) => {
      filterValues[name] = value;
    },
    onSubmit: async (values) => {
      filterValues = { ...filterValues, ...values };
      await loadPaymentsFiltered();
    },
  });
  void (async () => {
    const pendingInvoice = selectedId;
    await loadAll();
    if (disposed) return;
    if (pendingInvoice && canApply) openRecordPayment(pendingInvoice);
    if (!pendingInvoice && consumeFormOpen("ar-payment") && canApply) openRecordPayment();
  })();
  return { element: root };
}

// ----------------------------------------------------------- payment batches
export function paymentBatchesScreen(ctx: ScreenContext): ScreenHandle {
  const root = h("div", { class: "sa-screen" });
  if (!canSubledgers(ctx.session) || !canReportRead(ctx.session)) {
    replaceChildren(root, muted("This role or module cannot read payment batches."));
    return { element: root };
  }
  const summaryHost = h("h3");
  const listHost = h("div", { class: "sa-table-wrap" });
  const pagerHost = h("div");
  const detailHost = h("div");
  const filterHost = h("div", { class: "sure-query-bar" });
  const manager = canPaymentManage(ctx.session);
  const approver = canJournalApprove(ctx.session);
  const poster = canJournalPost(ctx.session);

  let currencies: Rec[] = [];
  let currencyById = new Map<string, Rec>();
  let docs: Rec[] = [];
  let docById = new Map<string, Rec>();
  let payments: Rec[] = [];
  let contacts: Rec[] = [];
  let contactById = new Map<string, Rec>();
  let batches: Rec[] = [];
  let nextCursor: string | null = null;
  const cursorHistory: string[] = [];
  let selectedBatchId: string | null = null;
  let selectedBatch: Rec | null = null;
  let filterValues: Record<string, string> = { status: "All statuses", q: "", fromDate: "", toDate: "" };
  let loadSeq = 0;
  let disposed = false;

  const currencyDecimals = (id: unknown): number => decimalsForFraction(currencyById.get(String(id))?.fraction);
  const currencyMnemonic = (id: unknown): string => String(currencyById.get(String(id))?.mnemonic ?? "");
  const contactName = (id: unknown): string => String(contactById.get(String(id))?.name ?? "");
  const batchCurrencyFor = (batch: Rec): string => {
    const direct = String(batch.currencyId ?? "").trim();
    if (direct) return direct;
    const firstInvoiceId = String(batch.payments?.[0]?.invoiceId ?? "");
    if (!firstInvoiceId) return "";
    return String(docById.get(firstInvoiceId)?.currencyId ?? "");
  };

  const openBatchDialog = (): void => {
    if (!manager) {
      notify("error", "Creating payment batches requires payment:manage.");
      return;
    }
    // Batch draft state is scoped to this dialog invocation so Discard (or a
    // reopened dialog) always starts from a clean slate.
    let batchSide: "AP" | "AR" = "AP";
    let batchCurrencyId = "";
    let batchDate = todayIso();
    let batchMemo = "";
    const included = new Set<string>();
    const amountDrafts = new Map<string, string>();
    let submitting = false;
    const eligibleDocs = (): Rec[] => {
      const wantedType = batchSide === "AP" ? "bill" : "invoice";
      return docs.filter((doc) => {
        if (String(doc.docType) !== wantedType) return false;
        if (!["posted", "paid"].includes(String(doc.status))) return false;
        if (batchCurrencyId && String(doc.currencyId) !== String(batchCurrencyId)) return false;
        return compareRat(outstandingFor(doc, payments), { n: 0n, d: 1n }) > 0;
      });
    };
    const builderTotals = (): { valid: boolean; errors: string[]; totalByCurrency: Map<string, { total: { n: bigint; d: bigint }; decimals: number }> } => {
      const errors: string[] = [];
      const totalByCurrency = new Map<string, { total: { n: bigint; d: bigint }; decimals: number }>();
      for (const id of included) {
        const doc = docById.get(id);
        if (!doc) continue;
        const outstanding = outstandingFor(doc, payments);
        const raw = amountDrafts.get(id) ?? "";
        let amount = outstanding;
        if (raw.trim() !== "") {
          const parsed = parseDecimal(raw);
          if (!parsed || parsed.n <= 0n) {
            errors.push(`${String(doc.number)}: amount must be positive`);
            continue;
          }
          if (compareRat(parsed, outstanding) > 0) {
            errors.push(`${String(doc.number)}: amount exceeds outstanding balance`);
            continue;
          }
          amount = parsed;
        }
        const key = String(doc.currencyId);
        const existing = totalByCurrency.get(key);
        if (!existing) {
          totalByCurrency.set(key, { total: amount, decimals: currencyDecimals(key) });
        } else {
          existing.total = {
            n: existing.total.n * amount.d + amount.n * existing.total.d,
            d: existing.total.d * amount.d,
          };
        }
      }
      if (included.size === 0) errors.push("Select at least one posted document");
      return { valid: errors.length === 0, errors, totalByCurrency };
    };
    void openModalDialog({
      title: "New Payment Batch",
      hideHeader: true,
      wide: true,
      sheet: true,
      onBuild: (controls) => {
        const renderBuilder = (): void => {
          const docRows = eligibleDocs();
          if (!batchCurrencyId) {
            const present = [...new Set(docRows.map((doc) => String(doc.currencyId)).filter(Boolean))];
            batchCurrencyId = present[0] ?? currencies[0]?.id ?? ctx.session.baseCurrencyId ?? "";
          }
          const sideSelect = h("select", {
            id: "sa-batch-side",
            class: "sure-form__input",
            "aria-label": "Document set",
            onchange: (event: Event) => {
              const next = (event.target as HTMLSelectElement).value === "AR" ? "AR" : "AP";
              if (next === batchSide) return;
              batchSide = next;
              included.clear();
              amountDrafts.clear();
              controls.setDirty(true);
              renderBuilder();
            },
          }) as HTMLSelectElement;
          sideSelect.append(h("option", { value: "AP" }, "AP bills"));
          sideSelect.append(h("option", { value: "AR" }, "AR invoices"));
          sideSelect.value = batchSide;

          const presentCurrencies = currencies.filter((currency) => docs.some((doc) => String(doc.currencyId) === String(currency.id) && String(doc.docType) === (batchSide === "AP" ? "bill" : "invoice") && ["posted", "paid"].includes(String(doc.status))));
          if (!presentCurrencies.some((currency) => String(currency.id) === batchCurrencyId)) {
            batchCurrencyId = presentCurrencies[0]?.id ? String(presentCurrencies[0].id) : String(batchCurrencyId);
          }
          const currencySelect = h("select", {
            id: "sa-batch-currency",
            class: "sure-form__input",
            "aria-label": "Batch currency",
            onchange: (event: Event) => {
              batchCurrencyId = (event.target as HTMLSelectElement).value;
              included.clear();
              amountDrafts.clear();
              controls.setDirty(true);
              renderBuilder();
            },
          }) as HTMLSelectElement;
          for (const currency of presentCurrencies) {
            currencySelect.append(h("option", { value: String(currency.id) }, String(currency.mnemonic)));
          }
          currencySelect.value = batchCurrencyId;

          const dateInput = h("input", {
            id: "sa-batch-date",
            class: "sure-form__input",
            type: "date",
            "aria-label": "Batch date",
            value: batchDate,
            oninput: (event: Event) => {
              batchDate = (event.target as HTMLInputElement).value;
              controls.setDirty(true);
            },
          }) as HTMLInputElement;
          const memoInput = h("input", {
            id: "sa-batch-memo",
            class: "sure-form__input",
            type: "text",
            "aria-label": "Batch memo",
            value: batchMemo,
            oninput: (event: Event) => {
              batchMemo = (event.target as HTMLInputElement).value;
              controls.setDirty(true);
            },
          }) as HTMLInputElement;

          const table = h("table", { class: "sure-table sure-sheet__grid" });
          table.append(
            h(
              "thead",
              null,
              h(
                "tr",
                null,
                h("th", { class: "sure-table__header", scope: "col" }, "Include"),
                h("th", { class: "sure-table__header", scope: "col" }, "Document"),
                h("th", { class: "sure-table__header", scope: "col" }, batchSide === "AP" ? "Vendor" : "Customer"),
                h("th", { class: "sure-table__header", scope: "col" }, "Issue date"),
                h("th", { class: "sure-table__header sure-num", scope: "col" }, "Outstanding"),
                h("th", { class: "sure-table__header sure-num", scope: "col" }, "Amount (blank = full)"),
              ),
            ),
          );
          const tbody = h("tbody");
          const summaryLine = h("p", { id: "sa-batch-summary", class: "sa-muted", role: "status" });
          const errorLine = h("p", { class: "sure-form__error", role: "alert" });
          const batchTotalValue = h("span", { class: "sure-sheet__total-value", id: "sa-batch-total" }, "0.00");
          errorLine.hidden = true;
          const refreshSummary = (): void => {
            const totals = builderTotals();
            const parts: string[] = [];
            for (const [currencyId, entry] of totals.totalByCurrency) {
              parts.push(`${formatRatFixed(entry.total as never, entry.decimals)} ${currencyMnemonic(currencyId)}`);
            }
            summaryLine.textContent = `${included.size} document(s) selected · total ${parts.join(" + ") || "0.00"}`;
            batchTotalValue.textContent = parts.join(" + ") || "0.00";
            errorLine.textContent = totals.valid ? "" : totals.errors.slice(0, 4).join("; ");
            errorLine.hidden = totals.valid;
            createButton.disabled = submitting || !totals.valid || !batchDate;
          };
          for (const doc of docRows) {
            const outstanding = outstandingFor(doc, payments);
            const decimals = currencyDecimals(doc.currencyId);
            const checkbox = h("input", {
              type: "checkbox",
              "aria-label": `Include ${String(doc.number)}`,
              checked: included.has(String(doc.id)),
              onchange: (event: Event) => {
                const checked = (event.target as HTMLInputElement).checked;
                if (checked) included.add(String(doc.id));
                else {
                  included.delete(String(doc.id));
                  amountDrafts.delete(String(doc.id));
                }
                controls.setDirty(true);
                refreshSummary();
              },
            }) as HTMLInputElement;
            const amountInput = h("input", {
              class: "sure-form__input sure-num",
              type: "text",
              inputMode: "decimal",
              "aria-label": `Amount ${String(doc.number)}`,
              placeholder: formatRatFixed(outstanding, decimals),
              value: amountDrafts.get(String(doc.id)) ?? "",
              oninput: (event: Event) => {
                amountDrafts.set(String(doc.id), (event.target as HTMLInputElement).value);
                controls.setDirty(true);
                refreshSummary();
              },
            }) as HTMLInputElement;
            tbody.append(
              h(
                "tr",
                { class: "sure-table__row" },
                h("td", { class: "sure-table__cell" }, checkbox),
                h("td", { class: "sure-table__cell" }, `${String(doc.number)} `, statusBadge(doc.status)),
                h("td", { class: "sure-table__cell" }, contactName(doc.contactId)),
                h("td", { class: "sure-table__cell" }, String(doc.issueDate ?? "")),
                h("td", { class: "sure-table__cell sure-num" }, numCell(formatRatFixed(outstanding, decimals))),
                h("td", { class: "sure-table__cell" }, amountInput),
              ),
            );
          }
          table.append(tbody);

          const createButton = h(
            "button",
            {
              id: "sa-batch-create",
              type: "button",
              class: "btn-primary",
              onclick: async () => {
                if (submitting) return;
                const totals = builderTotals();
                if (!totals.valid || !batchDate) {
                  errorLine.textContent = totals.errors.slice(0, 4).join("; ") || "Batch date is required";
                  errorLine.hidden = false;
                  return;
                }
                const items = [...included].map((id) => {
                  const raw = amountDrafts.get(id) ?? "";
                  return { invoiceId: id, ...(raw.trim() !== "" ? { amount: wireOf(parseDecimal(raw)!) } : {}) };
                });
                submitting = true;
                createButton.disabled = true;
                controls.setBusy(true);
                try {
                  const result = await api<{ batch: Rec }>("/api/payment-batches", {
                    method: "POST",
                    body: { batchDate, memo: batchMemo || null, items },
                  });
                  clearConflictBanner();
                  notify("success", `Payment batch ${String(result.batch?.id ?? "").slice(0, 8)} created.`);
                  included.clear();
                  amountDrafts.clear();
                  controls.setDirty(false);
                  selectedBatchId = String(result.batch?.id ?? "") || selectedBatchId;
                  selectedBatch = result.batch ?? null;
                  controls.close();
                  await loadAll();
                  if (selectedBatchId) await selectBatch(selectedBatchId);
                } catch (error) {
                  if (isConflictError(error)) {
                    controls.setDirty(false);
                    controls.close();
                    await ctx.resync(error, async () => {
                      await loadAll();
                    });
                    return;
                  }
                  errorLine.textContent = errorWithCode(error);
                  errorLine.hidden = false;
                  controls.setError(errorWithCode(error));
                  notify("error", errorWithCode(error));
                } finally {
                  submitting = false;
                  controls.setBusy(false);
                  if (createButton.isConnected) {
                    createButton.disabled = submitting || !builderTotals().valid || !batchDate;
                  }
                }
              },
            },
            "Create payment batch",
          );

          const closeSheetButton = h(
            "button",
            {
              id: "sa-form-dialog-close",
              type: "button",
              class: "sure-dialog__close",
              "aria-label": "Close dialog",
              onclick: () => controls.requestClose(),
            },
            "×",
          );
          const form = h(
            "form",
            {
              class: "sure-sheet",
              "aria-label": "Create payment batch",
              onsubmit: (event: Event) => {
                event.preventDefault();
                if (!submitting) createButton.click();
              },
            },
            h(
              "div",
              { class: "sure-sheet__header" },
              h(
                "div",
                { class: "sure-sheet__heading" },
                h("h2", { id: "sa-form-dialog-title", class: "sure-sheet__title" }, "New Payment Batch"),
                statusBadge("draft"),
              ),
              h(
                "div",
                { class: "sure-sheet__total" },
                h("span", { class: "sure-sheet__total-label" }, "BATCH TOTAL"),
                batchTotalValue,
              ),
              closeSheetButton,
            ),
            h(
              "div",
              { class: "sure-sheet__body" },
              h(
                "div",
                { class: "sure-sheet__meta" },
                h(
                  "div",
                  { class: "sure-form sure-form--grid" },
                  h("div", { class: "sure-form__field" }, h("label", { class: "sure-form__label", for: "sa-batch-side" }, "Document set"), sideSelect),
                  h("div", { class: "sure-form__field" }, h("label", { class: "sure-form__label", for: "sa-batch-currency" }, "Currency"), currencySelect),
                  h("div", { class: "sure-form__field" }, h("label", { class: "sure-form__label", for: "sa-batch-date" }, "Batch date"), dateInput),
                  h("div", { class: "sure-form__field sure-form__field--wide" }, h("label", { class: "sure-form__label", for: "sa-batch-memo" }, "Memo"), memoInput),
                ),
              ),
              h("div", { class: "sa-table-wrap" }, table),
              h("div", { class: "sure-sheet__totals" }, summaryLine),
              errorLine,
            ),
            h(
              "div",
              { class: "sure-sheet__footer" },
              h("button", { id: "sa-batch-cancel", type: "button", class: "btn-secondary", onclick: () => controls.requestClose() }, "Cancel"),
              h("div", { class: "sure-sheet__footer-end" }, createButton),
            ),
          );
          replaceChildren(controls.body, form);
          refreshSummary();
        };
        renderBuilder();
      },
    });
  };

  let selectBatchSeq = 0;
  const selectBatch = async (id: string): Promise<Rec | null> => {
    selectedBatchId = id;
    const seq = ++selectBatchSeq;
    let next: Rec | null = null;
    try {
      const data = await api<{ batch: Rec }>(`/api/payment-batches/${encodeURIComponent(id)}`);
      next = data.batch ?? null;
    } catch {
      next = batches.find((batch) => String(batch.id) === id) ?? null;
    }
    if (disposed || seq !== selectBatchSeq || selectedBatchId !== id) return null;
    selectedBatch = next;
    renderDetail();
    return next;
  };

  const renderList = (): void => {
    const rowsForTable = batches.map((batch) => ({
      id: batch.id,
      batchDate: batch.batchDate,
      status: statusBadge(batch.status),
      total: numCell(formatRational(batch.total, currencyDecimals(batchCurrencyFor(batch)))),
      createdBy: batch.createdBy ?? "",
      approvedBy: batch.approvedBy ?? "",
      memo: batch.memo ?? "",
      version: `v${batch.version}`,
    }));
    replaceChildren(
      listHost,
      renderTable({
        columns: [
          { name: "batchDate", label: "Batch date" },
          { name: "status", label: "Status" },
          { name: "total", label: "Total", numeric: true },
          { name: "createdBy", label: "Created by" },
          { name: "approvedBy", label: "Approved by" },
          { name: "memo", label: "Memo" },
          { name: "version", label: "Version" },
        ],
        rows: rowsForTable,
        idKey: "id",
        selectedId: selectedBatchId,
        emptyText: "No payment batches yet.",
        onRowClick: (row: Rec) => {
          const id = String(row.id);
          renderList();
          void selectBatch(id).then((batch) => {
            if (!batch || disposed || String(batch.id) !== id) return;
            void openDetailDrawer({
              id: "sa-batch-drawer",
              title: `Payment batch ${String(batch.id).slice(0, 8)} · ${String(batch.status)}`,
              subtitle: "Batch items and approval/post actions",
              status: String(batch.status),
              content: detailHost,
            });
          });
        },
      }) as HTMLElement,
    );
    summaryHost.textContent = `${batches.length} payment batches loaded${nextCursor ? " · more pages available" : ""}`;
    replaceChildren(pagerHost);
    if (nextCursor || cursorHistory.length > 0) {
      appendPager(pagerHost, {
        nextCursor,
        cursorHistory,
        onLoad: async (cursor) => {
          await loadBatches(cursor);
        },
      });
    }
  };

  const renderDetail = (): void => {
    if (!selectedBatch) {
      replaceChildren(detailHost, muted("Select a payment batch to inspect items, approve or post."));
      return;
    }
    const batch = selectedBatch;
    const sameCreator = Boolean(
      ctx.session.authActive &&
        batch.createdBy &&
        batch.createdBy === (ctx.session.user?.id ?? ""),
    );
    const actions: Array<Rec> = [];
    if (batch.status === "draft") {
      const enabled = approver && manager && !sameCreator;
      actions.push({
        id: "approve",
        label: enabled
          ? "Approve batch"
          : !approver || !manager
            ? "Approve batch — requires controller/company_owner"
            : "Approve batch — separation of duties (creator cannot approve)",
        kind: "approve",
        disabled: !enabled,
      });
    }
    if (batch.status === "approved") {
      const enabled = poster && manager && !sameCreator;
      actions.push({
        id: "post",
        label: enabled
          ? "Post batch"
          : !poster || !manager
            ? "Post batch — requires controller/company_owner"
            : "Post batch — separation of duties (creator cannot post)",
        kind: "approve",
        disabled: !enabled,
      });
    }
    actions.push({ id: "print", label: "Print batch detail", kind: "neutral" });
    actions.push({ id: "clear", label: "Clear selection", kind: "neutral" });
    const firstInvoice = Array.isArray(batch.payments) && batch.payments[0]
      ? docById.get(String(batch.payments[0].invoiceId))
      : null;
    const batchContactLabel = String(firstInvoice?.docType ?? "") === "bill" ? "Vendor" : "Customer";
    const paymentRows = Array.isArray(batch.payments)
      ? batch.payments.map((payment: Rec, index: number) => {
          const invoice = docById.get(String(payment.invoiceId));
          return {
            id: payment.id ?? `batch-payment-${index}`,
            invoice: invoice?.number ?? String(payment.invoiceId),
            contact: invoice ? contactName(invoice.contactId) : "",
            amount: numCell(formatRational(payment.amount, currencyDecimals(invoice?.currencyId))),
            date: payment.paymentDate,
            method: payment.method ?? "batch",
            glTx: payment.glTxId ? "posted" : "pending",
          };
        })
      : [];
    replaceChildren(
      detailHost,
      renderApprovalBanner({
        title: `Payment batch ${String(batch.id).slice(0, 8)} · ${batch.status}`,
        message: `${batch.batchDate} · total ${formatRational(batch.total, currencyDecimals(batchCurrencyFor(batch)))} · ${batch.memo ?? "(no memo)"} · version ${batch.version}`,
        status: batch.status === "posted" ? "approved" : batch.status === "voided" ? "rejected" : "pending",
        requester: `Created by ${batch.createdBy ?? "local"}${batch.approvedBy ? ` · approved by ${batch.approvedBy}` : ""}${batch.glTxId ? ` · GL ${batch.glTxId}` : ""}`,
        actions,
        onAction: async (actionId: string) => {
          if (actionId === "clear") {
            closeActiveDetailDrawer();
            selectedBatchId = null;
            selectedBatch = null;
            renderList();
            renderDetail();
            return;
          }
          if (actionId === "print") {
            window.print();
            return;
          }
          if (actionId === "approve" || actionId === "post") {
            try {
              await api(`/api/payment-batches/${encodeURIComponent(String(batch.id))}/${actionId}`, {
                method: "POST",
                body: { expectedVersion: batch.version },
              });
              clearConflictBanner();
              notify("success", `Payment batch ${actionId === "approve" ? "approved" : "posted"}.`);
              await loadAll();
              if (selectedBatchId) await selectBatch(selectedBatchId);
            } catch (error) {
              await handleActionError(ctx, error, async () => {
                await loadAll();
                if (selectedBatchId) await selectBatch(selectedBatchId);
              });
            }
          }
        },
      }),
      h(
        "div",
        { class: "sa-table-wrap" },
        renderTable({
          columns: [
            { name: "invoice", label: "Document" },
            { name: "contact", label: batchContactLabel },
            { name: "date", label: "Payment date" },
            { name: "amount", label: "Amount", numeric: true },
            { name: "method", label: "Method" },
            { name: "glTx", label: "GL" },
          ],
          rows: paymentRows,
          idKey: "id",
          emptyText: "No items in this batch.",
        }) as HTMLElement,
      ),
    );
    updateDetailDrawer({
      title: `Payment batch ${String(batch.id).slice(0, 8)} · ${String(batch.status)}`,
      subtitle: "Batch items and approval/post actions",
      status: String(batch.status),
    });
  };

  const loadBatches = async (cursor?: string): Promise<void> => {
    const seq = ++loadSeq;
    try {
      const params = new URLSearchParams({ limit: "100" });
      if (filterValues.status && filterValues.status !== "All statuses") params.set("status", filterValues.status);
      if (filterValues.q) params.set("q", filterValues.q);
      if (filterValues.fromDate) params.set("from", filterValues.fromDate);
      if (filterValues.toDate) params.set("to", filterValues.toDate);
      if (cursor) params.set("cursor", cursor);
      const data = await api<{ batches: Rec[]; nextCursor?: string }>(`/api/payment-batches?${params.toString()}`);
      if (disposed || seq !== loadSeq) return;
      batches = data.batches ?? [];
      nextCursor = data.nextCursor ?? null;
      renderList();
      if (selectedBatchId) {
        const found = batches.find((batch) => String(batch.id) === selectedBatchId);
        if (found) {
          const preservedPayments = selectedBatch && String(selectedBatch.id) === String(found.id) && Array.isArray(selectedBatch.payments)
            ? selectedBatch.payments
            : found.payments;
          selectedBatch = { ...selectedBatch, ...found, ...(Array.isArray(preservedPayments) ? { payments: preservedPayments } : {}) };
        }
      }
      renderDetail();
    } catch (error) {
      if (disposed || seq !== loadSeq) return;
      notify("error", errorWithCode(error));
    }
  };

  const loadAll = async (): Promise<void> => {
    const seq = ++loadSeq;
    try {
      const [currencyData, contactData, billData, invoiceData, paymentData] = await Promise.all([
        loadCurrencies(ctx),
        api<{ customers: Rec[]; vendors?: Rec[] }>("/api/customers?includeArchived=true&limit=1000"),
        api<{ invoices: Rec[] }>("/api/bills?docType=bill&limit=500"),
        api<{ invoices: Rec[] }>("/api/invoices?docType=invoice&limit=500"),
        api<{ payments: Rec[] }>("/api/payments?limit=500"),
      ]);
      let vendors: Rec[] = [];
      try {
        vendors = (await api<{ vendors: Rec[] }>("/api/vendors?includeArchived=true&limit=1000")).vendors ?? [];
      } catch {
        vendors = [];
      }
      if (disposed || seq !== loadSeq) return;
      currencies = currencyData.currencies;
      currencyById = new Map(currencies.map((currency) => [String(currency.id), currency]));
      contacts = [...(contactData.customers ?? []), ...vendors];
      contactById = new Map(contacts.map((contact) => [String(contact.id), contact]));
      docs = [...(billData.invoices ?? []), ...(invoiceData.invoices ?? [])];
      docById = new Map(docs.map((doc) => [String(doc.id), doc]));
      payments = paymentData.payments ?? [];
      await loadBatches();
    } catch (error) {
      if (disposed || seq !== loadSeq) return;
      notify("error", errorWithCode(error));
    }
  };

  const subscribe = ctx.subscribePush
    ? ctx.subscribePush("subledger", () => {
        cursorHistory.length = 0;
        void loadAll();
      })
    : () => undefined;
  ctx.onCleanup(subscribe);
  ctx.onCleanup(() => {
    disposed = true;
  });

  const newButton = actionButton("sa-batch-new", "+ New Payment Batch", openBatchDialog, {
    primary: true,
    disabled: true,
    title: manager ? "Create a payment batch" : "Creating payment batches requires payment:manage",
  });
  replaceChildren(
    root,
    screenHeader("Payables", "Payment Batches", newButton),
    section(
      null,
      muted("List-first payment batches with duplicate/overpayment guards, separation-of-duties approval and GL posting; creation opens in a dialog on demand."),
      filterHost,
      summaryHost,
      listHost,
      pagerHost,
    ),
  );
  mountForm(filterHost, renderForm, formSpec("batch-filters", "Payment batch filters", [
    field("status", "Status", { control: "select", options: ["All statuses", "draft", "approved", "posted", "voided"] }),
    field("q", "Search memo", { type: "text" }),
    field("fromDate", "From date", { inputType: "date", type: "date-iso" }),
    field("toDate", "To date", { inputType: "date", type: "date-iso" }),
  ]), {
    initial: filterValues,
    layout: "inline",
    hideTitle: true,
    submitLabel: "Filter batches",
    onChange: (name, value) => {
      filterValues[name] = value;
    },
    onSubmit: async (values) => {
      filterValues = { ...filterValues, ...values };
      cursorHistory.length = 0;
      await loadBatches();
    },
  });
  void loadAll().finally(() => {
    if (!disposed) newButton.disabled = !manager;
    if (!disposed && consumeFormOpen("payment-batch") && manager) openBatchDialog();
  });
  return { element: root };
}

// ------------------------------------------------------------------- aging
export function agingScreen(ctx: ScreenContext, side: "ar" | "ap"): ScreenHandle {
  const root = h("div", { class: "sa-screen" });
  const reportType = side === "ar" ? "ar-aging" : "ap-aging";
  const title = side === "ar" ? "AR Aging" : "AP Aging";
  if (!canSubledgers(ctx.session) || !canReportRead(ctx.session)) {
    replaceChildren(root, muted("This role or module cannot read aging reports."));
    return { element: root };
  }
  const formHost = h("div", { class: "sure-query-bar" });
  const summaryHost = h("h3");
  const bucketHost = h("div", { class: "sa-table-wrap" });
  const rowsHost = h("div", { class: "sa-table-wrap" });
  const actionsHost = h("div");
  const rowDetailHost = h("div");
  let currencies: Rec[] = [];
  let currencySet = makeOptions([], (item) => String(item.mnemonic), (item) => String(item.id));
  let defaultCurrency = ctx.session.baseCurrency ?? "USD";
  let currentParams = new URLSearchParams();
  let currentReport: Rec | null = null;
  let selectedRow: Rec | null = null;
  let loadSeq = 0;
  let disposed = false;
  ctx.onCleanup(() => {
    disposed = true;
  });

  const bucketRows = (report: Rec): Rec[] => {
    const totals = report.totals && typeof report.totals === "object" ? report.totals : {};
    return [
      { id: "current", bucket: "Current", outstanding: numCell(String(totals.current ?? "0.00")) },
      { id: "1_30", bucket: "1–30 days", outstanding: numCell(String(totals.days1to30 ?? "0.00")) },
      { id: "31_60", bucket: "31–60 days", outstanding: numCell(String(totals.days31to60 ?? "0.00")) },
      { id: "61_90", bucket: "61–90 days", outstanding: numCell(String(totals.days61to90 ?? "0.00")) },
      { id: "90_plus", bucket: "90+ days", outstanding: numCell(String(totals.days90plus ?? "0.00")) },
      { id: "outstanding", bucket: "Total outstanding", outstanding: numCell(String(totals.outstanding ?? "0.00")) },
    ];
  };

  const renderReport = (): void => {
    if (!currentReport) {
      replaceChildren(bucketHost);
      replaceChildren(rowsHost);
      replaceChildren(actionsHost);
      replaceChildren(rowDetailHost);
      return;
    }
    const report = currentReport;
    const decimals = Number(report.currency?.decimals ?? 2);
    const bucketLabel: Record<string, string> = {
      current: "Current",
      "1_30": "1–30 days",
      "31_60": "31–60 days",
      "61_90": "61–90 days",
      "90_plus": "90+ days",
    };
    const rows = (Array.isArray(report.rows) ? report.rows : []).map((row: Rec, index: number) => {
      const exact = row.outstanding ?? row.exact?.outstanding;
      const outstanding = exact ? formatRatFixed({ n: BigInt(exact.num), d: BigInt(exact.denom) }, decimals) : String(row.outstanding ?? "");
      return {
        id: `${String(row.invoiceId ?? index)}-${index}`,
        invoiceId: row.invoiceId,
        number: row.number,
        contactName: row.contactName,
        issueDate: row.issueDate,
        dueDate: row.dueDate,
        bucket: bucketLabel[String(row.bucket)] ?? String(row.bucket),
        ageDays: String(row.ageDays ?? ""),
        outstandingText: outstanding,
        outstanding
      };
    });
    replaceChildren(
      bucketHost,
      renderTable({
        columns: [
          { name: "bucket", label: "Aging bucket" },
          { name: "outstanding", label: "Outstanding", numeric: true },
        ],
        rows: bucketRows(report),
        idKey: "id",
      }) as HTMLElement,
    );
    replaceChildren(
      rowsHost,
      renderTable({
        columns: [
          { name: "number", label: "Document" },
          { name: "contactName", label: side === "ar" ? "Customer" : "Vendor" },
          { name: "issueDate", label: "Issue date" },
          { name: "dueDate", label: "Due date" },
          { name: "bucket", label: "Bucket" },
          { name: "ageDays", label: "Days past due", numeric: true },
          { name: "outstanding", label: "Outstanding", numeric: true },
        ],
        rows: rows.map((row) => ({ ...row, outstanding: numCell(row.outstandingText) })),
        idKey: "id",
        emptyText: "No open items in this aging scope.",
        onRowClick: (row: Rec) => {
          selectedRow = row;
          renderReport();
          void openDetailDrawer({
            id: "sa-aging-drawer",
            title: `${title} — ${String(row.number)}`,
            subtitle: `${String(row.contactName)} · ${String(row.bucket)} · ${String(row.issueDate)} → ${String(row.dueDate)}`,
            content: rowDetailHost,
          });
        },
      }) as HTMLElement,
    );
    replaceChildren(
      rowDetailHost,
      muted(
        selectedRow
          ? `Selected ${String(selectedRow.number)} — ${String(selectedRow.contactName)} · ${String(selectedRow.bucket)} · outstanding ${String(selectedRow.outstandingText ?? "")}. Click the action to drill down.`
          : "Select an open item row to drill down to the invoice/bill workbench.",
      ),
      renderApprovalBanner({
        title: `${title} selected item`,
        message: `As of ${String(report.asOf ?? "")} · currency ${String(report.currency?.mnemonic ?? "")}`,
        status: "approved",
        actions: [{ id: "drill", label: side === "ar" ? "Open selected invoice" : "Open selected bill", kind: "neutral", disabled: !selectedRow }],
        onAction: async (actionId: string) => {
          try {
            if (actionId === "drill" && selectedRow) {
              const { requestInvoiceOpen } = await import("./workbench.ts");
              requestInvoiceOpen(String(selectedRow.invoiceId), side);
              ctx.navigate(side === "ar" ? "invoices" : "bills");
            }
          } catch (error) {
            notify("error", errorWithCode(error));
          }
        },
      }),
    );
    replaceChildren(
      actionsHost,
      renderApprovalBanner({
        title: `${title} actions`,
        message: `As of ${String(report.asOf ?? "")} · currency ${String(report.currency?.mnemonic ?? "")} · guards ${Array.isArray(report.guards) ? report.guards.length : 0} passed`,
        status: "approved",
        actions: [
          { id: "download:html", label: "Download HTML", kind: "neutral" },
          { id: "download:csv", label: "Download CSV", kind: "neutral" },
          { id: "download:json", label: "Download JSON", kind: "neutral" },
          { id: "print", label: "Open print view", kind: "approve" },
          { id: "reports", label: "Open in Reports", kind: "neutral" },
        ],
        onAction: async (actionId: string) => {
          try {
            if (actionId === "reports") {
              ctx.navigate("reports");
              return;
            }
            if (actionId === "print") {
              const params = new URLSearchParams(currentParams);
              params.set("format", "html");
              openScopedPrint(ctx, `/api/reports/${reportType}`, params);
              return;
            }
            if (actionId.startsWith("download:")) {
              const format = actionId.split(":")[1] ?? "html";
              const params = new URLSearchParams(currentParams);
              params.set("format", format);
              params.set("download", "1");
              await downloadFromUrl(`/api/reports/${reportType}?${params.toString()}`, `${reportType}-${String(report.asOf ?? todayIso())}.${format}`);
              notify("success", `${format.toUpperCase()} ${title} report downloaded.`);
            }
          } catch (error) {
            notify("error", errorWithCode(error));
          }
        },
      }),
    );
  };

  const runQuery = async (values: Record<string, string>): Promise<void> => {
    const seq = ++loadSeq;
    try {
      const params = new URLSearchParams();
      if (val(values, "asOf")) params.set("asOf", val(values, "asOf"));
      const currencyLabel = val(values, "currency");
      if (currencyLabel && currencyLabel !== "(all)") {
        const mnemonic = currencies.find((currency) => String(currency.id) === currencySet.resolve(currencyLabel))?.mnemonic ?? currencyLabel;
        if (mnemonic) params.set("currency", String(mnemonic));
      }
      const query = new URLSearchParams(params);
      query.set("format", "json");
      const report = await api<Rec>(`/api/reports/${reportType}?${query.toString()}`);
      if (disposed || seq !== loadSeq) return;
      currentParams = params;
      currentReport = report;
      selectedRow = null;
      clearConflictBanner();
      summaryHost.textContent = `${title} · as of ${String(report.asOf ?? "")} · ${String(report.currency?.mnemonic ?? "")} · ${Array.isArray(report.rows) ? report.rows.length : 0} open items · guards ${Array.isArray(report.guards) ? report.guards.length : 0} passed`;
      renderReport();
    } catch (error) {
      if (disposed || seq !== loadSeq) return;
      notify("error", errorWithCode(error));
    }
  };

  replaceChildren(
    root,
    screenHeader(side === "ar" ? "Receivables" : "Payables", title),
    section(
      null,
      muted("Server-scoped aging report with exact rational buckets, customer/vendor drill-down and deterministic sure-document export."),
      formHost,
      summaryHost,
      bucketHost,
      rowsHost,
      actionsHost,
    ),
  );
  void (async () => {
    try {
      const loaded = await loadCurrencies(ctx);
      currencies = loaded.currencies;
      currencySet = currencyOptions(currencies);
      defaultCurrency = loaded.defaultCurrency || ctx.session.baseCurrency || "USD";
    } catch {
      currencies = [{ id: ctx.session.baseCurrencyId ?? "USD", mnemonic: ctx.session.baseCurrency ?? "USD", fraction: "100" }];
      currencySet = currencyOptions(currencies);
    }
    mountForm(formHost, renderForm, formSpec(`${reportType}-filters`, `${title} filters`, [
      field("asOf", "As of date", { inputType: "date", type: "date-iso" }),
      field("currency", "Currency", { control: "select", options: ["(all)", ...currencySet.options] }),
    ]), {
      layout: "inline",
      hideTitle: true,
      initial: { asOf: todayIso(), currency: currencySet.labelFor(String(currencies.find((currency) => String(currency.mnemonic).toUpperCase() === defaultCurrency.toUpperCase())?.id ?? currencies[0]?.id ?? "")) || "(all)" },
      submitLabel: `Run ${title}`,
      onSubmit: async (values) => {
        await runQuery(values);
      },
    });
    await runQuery({ asOf: todayIso(), currency: currencySet.labelFor(String(currencies.find((currency) => String(currency.mnemonic).toUpperCase() === defaultCurrency.toUpperCase())?.id ?? currencies[0]?.id ?? "")) });
  })();
  return { element: root };
}

// -------------------------------------------------------------- vendor tax
export function vendorTaxScreen(ctx: ScreenContext): ScreenHandle {
  const root = h("div", { class: "sa-screen" });
  if (!canSubledgers(ctx.session) || !canReportRead(ctx.session)) {
    replaceChildren(root, muted("This role or module cannot read vendor 1099/tax reports."));
    return { element: root };
  }
  const formHost = h("div", { class: "sure-query-bar" });
  const summaryHost = h("h3");
  const tableHost = h("div", { class: "sa-table-wrap" });
  const detailHost = h("div");
  const actionsHost = h("div");
  let currencies: Rec[] = [];
  let currencySet = makeOptions([], (item) => String(item.mnemonic), (item) => String(item.id));
  let defaultCurrency = ctx.session.baseCurrency ?? "USD";
  let currentParams = new URLSearchParams();
  let currentReport: Rec | null = null;
  let loadSeq = 0;
  let disposed = false;
  ctx.onCleanup(() => {
    disposed = true;
  });

  const renderReport = (): void => {
    if (!currentReport) {
      replaceChildren(tableHost);
      replaceChildren(detailHost);
      replaceChildren(actionsHost);
      return;
    }
    const report = currentReport;
    const decimals = Number(report.currency?.decimals ?? 2);
    const rows = (Array.isArray(report.rows) ? report.rows : []).map((row: Rec, index: number) => {
      const totalBilled = row.totalBilled ? formatRatFixed({ n: BigInt(row.totalBilled.num), d: BigInt(row.totalBilled.denom) }, decimals) : "";
      const totalPaid = row.totalPaid ? formatRatFixed({ n: BigInt(row.totalPaid.num), d: BigInt(row.totalPaid.denom) }, decimals) : "";
      return {
        id: String(row.vendorId ?? index),
        vendorId: row.vendorId,
        name: row.name,
        taxIdLast4: row.taxIdLast4 ?? "",
        billCount: String(row.billCount ?? 0),
        paymentCount: String(row.paymentCount ?? 0),
        totalBilledText: totalBilled,
        totalPaidText: totalPaid,
        totalBilled: totalBilled ? numCell(totalBilled) : "",
        totalPaid: totalPaid ? numCell(totalPaid) : "",
      };
    });
    replaceChildren(
      tableHost,
      renderTable({
        columns: [
          { name: "name", label: "Vendor" },
          { name: "taxIdLast4", label: "Tax ID last 4" },
          { name: "billCount", label: "Bills", numeric: true },
          { name: "paymentCount", label: "Payments", numeric: true },
          { name: "totalBilled", label: "Total billed", numeric: true },
          { name: "totalPaid", label: "Total paid", numeric: true },
        ],
        rows,
        idKey: "id",
        emptyText: "No 1099 vendor activity for this year and currency.",
        onRowClick: (row: Rec) => {
          replaceChildren(
            detailHost,
            renderApprovalBanner({
              title: `Vendor ${String(row.name)}`,
              message: `Tax ID last 4: ${String(row.taxIdLast4 || "—")} · bills ${String(row.billCount)} · payments ${String(row.paymentCount)}`,
              status: "approved",
              requester: `Billed ${String(row.totalBilledText)} · paid ${String(row.totalPaidText)} ${String(report.currency?.mnemonic ?? "")}`,
              actions: [{ id: "vendors", label: "Open Vendors", kind: "neutral" }],
              onAction: (actionId: string) => {
                if (actionId === "vendors") ctx.navigate("vendors");
              },
            }),
          );
        },
      }) as HTMLElement,
    );
    const totals = report.totals && typeof report.totals === "object" ? report.totals : {};
    summaryHost.textContent = `Vendor 1099 / Tax Summary · tax year ${String(report.year ?? "")} · ${String(report.currency?.mnemonic ?? "")} · billed ${String(totals.totalBilled ?? "")} · paid ${String(totals.totalPaid ?? "")} · guards ${Array.isArray(report.guards) ? report.guards.length : 0} passed`;
    replaceChildren(
      actionsHost,
      renderApprovalBanner({
        title: "Vendor 1099 / Tax actions",
        message: "Deterministic sure-document export for the selected tax year and currency.",
        status: "approved",
        actions: [
          { id: "download:html", label: "Download HTML", kind: "neutral" },
          { id: "download:csv", label: "Download CSV", kind: "neutral" },
          { id: "download:json", label: "Download JSON", kind: "neutral" },
          { id: "print", label: "Open print view", kind: "approve" },
          { id: "reports", label: "Open in Reports", kind: "neutral" },
        ],
        onAction: async (actionId: string) => {
          try {
            if (actionId === "reports") {
              ctx.navigate("reports");
              return;
            }
            if (actionId === "print") {
              const params = new URLSearchParams(currentParams);
              params.set("format", "html");
              openScopedPrint(ctx, "/api/reports/vendor-tax", params);
              return;
            }
            if (actionId.startsWith("download:")) {
              const format = actionId.split(":")[1] ?? "html";
              const params = new URLSearchParams(currentParams);
              params.set("format", format);
              params.set("download", "1");
              await downloadFromUrl(`/api/reports/vendor-tax?${params.toString()}`, `vendor-tax-${String(report.year ?? "")}.${format}`);
              notify("success", `${format.toUpperCase()} Vendor 1099/Tax report downloaded.`);
            }
          } catch (error) {
            notify("error", errorWithCode(error));
          }
        },
      }),
    );
  };

  const runQuery = async (values: Record<string, string>): Promise<void> => {
    const seq = ++loadSeq;
    try {
      const params = new URLSearchParams();
      if (val(values, "year")) params.set("year", val(values, "year"));
      const currencyLabel = val(values, "currency");
      if (currencyLabel && currencyLabel !== "(all)") {
        const mnemonic = currencies.find((currency) => String(currency.id) === currencySet.resolve(currencyLabel))?.mnemonic ?? currencyLabel;
        if (mnemonic) params.set("currency", String(mnemonic));
      }
      const query = new URLSearchParams(params);
      query.set("format", "json");
      const report = await api<Rec>(`/api/reports/vendor-tax?${query.toString()}`);
      if (disposed || seq !== loadSeq) return;
      currentParams = params;
      currentReport = report;
      renderReport();
    } catch (error) {
      if (disposed || seq !== loadSeq) return;
      notify("error", errorWithCode(error));
    }
  };

  replaceChildren(
    root,
    screenHeader("Payables", "Vendor 1099/Tax"),
    section(
      null,
      muted("Calendar-year 1099 vendor summary of billed and paid amounts with exact rational totals, drill-down and sure-document export."),
      formHost,
      summaryHost,
      tableHost,
      detailHost,
      actionsHost,
    ),
  );
  void (async () => {
    try {
      const loaded = await loadCurrencies(ctx);
      currencies = loaded.currencies;
      currencySet = currencyOptions(currencies);
      defaultCurrency = loaded.defaultCurrency || ctx.session.baseCurrency || "USD";
    } catch {
      currencies = [{ id: ctx.session.baseCurrencyId ?? "USD", mnemonic: ctx.session.baseCurrency ?? "USD", fraction: "100" }];
      currencySet = currencyOptions(currencies);
    }
    const defaultCurrencyLabel = currencySet.labelFor(String(currencies.find((currency) => String(currency.mnemonic).toUpperCase() === defaultCurrency.toUpperCase())?.id ?? currencies[0]?.id ?? ""));
    mountForm(formHost, renderForm, formSpec("vendor-tax-filters", "Vendor 1099 filters", [
      field("year", "Tax year", { required: true, type: "integer", placeholder: String(new Date().getUTCFullYear()) }),
      field("currency", "Currency", { control: "select", options: ["(all)", ...currencySet.options] }),
    ]), {
      layout: "inline",
      hideTitle: true,
      initial: { year: String(new Date().getUTCFullYear()), currency: defaultCurrencyLabel || "(all)" },
      submitLabel: "Run vendor 1099 report",
      onSubmit: async (values) => {
        await runQuery(values);
      },
    });
    await runQuery({ year: String(new Date().getUTCFullYear()), currency: defaultCurrencyLabel });
  })();
  return { element: root };
}
