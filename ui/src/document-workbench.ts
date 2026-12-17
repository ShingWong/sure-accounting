// SPDX-License-Identifier: MIT
// Dedicated AR Invoices / AP Bills workbench: filters and paginated master
// list → selected detail with state/RBAC/SoD action bar → draft editor with
// real contact/currency/account/dimension pickers and the reusable exact
// rational line-item editor. Draft PATCH uses expectedVersion and 409 resync;
// credit notes/bill credits prefill from the source document; branded
// invoice/bill documents open in scope-query print views or download HTML/JSON.

import { h, replaceChildren } from "@shing.wong/sure-ui";
import renderForm from "./generated/form.ts";
import renderTable from "./generated/data-table.ts";
import renderApprovalBanner from "./generated/approval-banner.ts";
import { api } from "./api.ts";
import {
  canBillManage,
  canInvoiceManage,
  canJournalApprove,
  canJournalPost,
  canPaymentManage,
  canReportRead,
  canSubledgers,
  clearConflictBanner,
  errorMessage,
  field,
  formatRational,
  isConflictError,
  mountForm,
  muted,
  notify,
  section,
  statusBadge,
  val,
} from "./helpers.ts";
import {
  accountLabel,
  appendPager,
  consumeInvoiceOpen,
  currencyOptions,
  defaultDueDate,
  downloadFromUrl,
  formSpec,
  handleActionError,
  loadCurrencies,
  makeOptions,
  openScopedPrint,
  requestPaymentInvoice,
  todayIso,
  type Rec,
} from "./workbench.ts";
import {
  decimalsForFraction,
  formatRatFixed,
  addRat,
  parseDecimal,
  RAT_ZERO,
  ratFromWire,
  type Rat,
} from "./rational.ts";
import {
  linePayload,
  parseDocumentLines,
  renderDocumentLines,
  type DocumentLinesController,
} from "./document-lines.ts";
import type { ScreenContext, ScreenHandle } from "./screens.ts";
import { openConfirmDialog } from "./dialogs.ts";

type FormCtrl = ReturnType<typeof mountForm>;

function errorWithCode(error: unknown): string {
  if (error && typeof error === "object" && "code" in error) {
    const code = String((error as { code?: unknown }).code ?? "");
    const message = errorMessage(error);
    return code ? `${code}: ${message}` : message;
  }
  return errorMessage(error);
}

function daysBetween(from: string, to: string): number {
  const start = Date.parse(`${from}T00:00:00.000Z`);
  const end = Date.parse(`${to}T00:00:00.000Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 0;
  return Math.round((end - start) / 86_400_000);
}

function agingBucket(dueDate: string, asOf: string): string {
  const age = Math.max(0, daysBetween(dueDate, asOf));
  if (age <= 0) return "current";
  if (age <= 30) return "1_30";
  if (age <= 60) return "31_60";
  if (age <= 90) return "61_90";
  return "90_plus";
}

export function documentWorkbenchScreen(ctx: ScreenContext, side: "ar" | "ap"): ScreenHandle {
  const root = h("div", { class: "sa-screen" });
  const isAr = side === "ar";
  const endpoint = isAr ? "/api/invoices" : "/api/bills";
  const contactEndpoint = isAr ? "/api/customers" : "/api/vendors";
  const baseDocType = isAr ? "invoice" : "bill";
  const creditDocType = isAr ? "credit_note" : "bill_credit";
  const docTypes = [baseDocType, creditDocType];
  const title = isAr ? "Invoices" : "Bills";
  const singular = isAr ? "Invoice" : "Bill";
  const contactPlural = isAr ? "Customers" : "Vendors";
  const contactSingular = isAr ? "Customer" : "Vendor";
  const headerTitle = isAr ? "Invoice details" : "Bill details";
  const linesTitle = isAr ? "Invoice lines" : "Bill lines";
  const readAllowed = canSubledgers(ctx.session) && canReportRead(ctx.session);
  if (!readAllowed) {
    replaceChildren(root, muted("This role or module cannot read AR/AP documents."));
    return { element: root };
  }
  const manage = isAr ? canInvoiceManage(ctx.session) : canBillManage(ctx.session);
  const approver = canJournalApprove(ctx.session);
  const poster = canJournalPost(ctx.session);
  const paymentRole = canPaymentManage(ctx.session) && canJournalPost(ctx.session);
  const mailEnabled = Boolean(ctx.session.modules.mail);
  const authActive = Boolean(ctx.session.authActive);

  const filterHost = h("div");
  const summaryHost = h("h3");
  const listHost = h("div", { class: "sa-table-wrap" });
  const pagerHost = h("div");
  const detailHost = h("div");
  const editorHost = h("div");

  let docs: Rec[] = [];
  let contacts: Rec[] = [];
  let currencies: Rec[] = [];
  let defaultCurrencyId = ctx.session.baseCurrencyId ?? "";
  let branding: Rec | null = null;
  let costCenters: Rec[] = [];
  let jobs: Rec[] = [];
  let contactSet = makeOptions([], (item) => String(item.name), (item) => String(item.id));
  let currencySet = makeOptions([], (item) => String(item.mnemonic), (item) => String(item.id));
  let contactById = new Map<string, Rec>();
  let currencyById = new Map<string, Rec>();
  let nextCursor: string | null = null;
  const cursorHistory: string[] = [];
  let selectedId: string | null = consumeInvoiceOpen(side);
  let filterValues: Record<string, string> = {
    filterDocType: isAr ? "Invoices" : "Bills",
    filterStatus: "All statuses",
    filterContact: `All ${contactPlural.toLowerCase()}`,
    filterFromDate: "",
    filterToDate: "",
    filterQ: "",
    filterAging: "Any aging",
  };
  let loadSeq = 0;
  let disposed = false;

  let editorMode: "new" | "edit" | "readonly" = "new";
  let editorKey = "";
  let editorDirty = false;
  let headerCtrl: FormCtrl | null = null;
  let lineCtrl: DocumentLinesController | null = null;
  let editorDocId: string | null = null;
  let editorDocVersion: number | null = null;
  let editorDocType: string = baseDocType;
  let editorCurrencyId = "";
  let editorContactId = "";
  let editorIssueDate = todayIso();
  let editorDueDate = defaultDueDate(30);
  let editorNumber = "";
  let editorMemo = "";
  let editorLines: ReturnType<typeof parseDocumentLines> = parseDocumentLines([]);
  let newNonce = 0;
  let editorErrorHost: HTMLElement | null = null;

  const docTypeLabel = (docType: string): string => (docType === creditDocType ? (isAr ? "Credit notes" : "Bill credits") : (isAr ? "Invoices" : "Bills"));
  const allowedDocTypeLabel = (docType: string): string => (docType === creditDocType ? (isAr ? "Credit note" : "Bill credit") : (isAr ? "Invoice" : "Bill"));
  const docTypeFromLabel = (label: string): string =>
    label === creditDocType || label === docTypeLabel(creditDocType) || label === allowedDocTypeLabel(creditDocType)
      ? creditDocType
      : baseDocType;

  const currencyDecimals = (id: unknown): number => decimalsForFraction(currencyById.get(String(id))?.fraction);
  const currencyMnemonic = (id: unknown): string => String(currencyById.get(String(id))?.mnemonic ?? "");
  const contactName = (id: unknown): string => String(contactById.get(String(id))?.name ?? "");
  const accountName = (id: unknown): string => {
    const accounts = (ctx.stores.accounts.items as Rec[]) ?? [];
    const found = accounts.find((account) => String(account.id) === String(id));
    return found ? accountLabel(found) : String(id);
  };
  const formatAmount = (value: unknown, currencyId: unknown): string => {
    const decimals = currencyDecimals(currencyId);
    if (value && typeof value === "object" && "num" in (value as Rec)) {
      return formatRational(value as never, decimals);
    }
    return "";
  };
  const contactTerms = (contactId: unknown): number => Number(contactById.get(String(contactId))?.termsDays ?? 30);

  const suggestNumber = (docType: string): string => {
    const count = docs.filter((doc) => String(doc.docType) === docType).length + 1;
    const year = new Date().getUTCFullYear();
    const basePrefix = String(branding?.invoicePrefix ?? "INV-");
    let prefix = basePrefix;
    if (!isAr) prefix = docType === "bill_credit" ? "BILL-CN-" : "BILL-";
    else if (docType === "credit_note") prefix = `${basePrefix}CN-`;
    const pattern = String(branding?.invoiceNumberPattern ?? "{prefix}{year}-{seq}");
    const resolved = pattern
      .replaceAll("{prefix}", prefix)
      .replaceAll("{year}", String(year))
      .replaceAll("{seq}", String(count).padStart(4, "0"));
    return resolved || `${prefix}${year}-${String(count).padStart(4, "0")}`;
  };

  const filterContactOptions = (): { options: string[]; resolve: (label: string) => string } => ({
    options: [`All ${contactPlural.toLowerCase()}`, ...contactSet.options],
    resolve: (label: string) => (label.startsWith("All ") ? "" : contactSet.resolve(label)),
  });

  const loadContacts = async (): Promise<void> => {
    const data = await api<Rec>(`${contactEndpoint}?includeArchived=true&limit=1000`);
    contacts = ((isAr ? data.customers : data.vendors) as Rec[]) ?? [];
    contactSet = makeOptions(
      contacts,
      (contact) => `${contact.name}${contact.email ? ` — ${contact.email}` : ""}`,
      (contact) => String(contact.id),
    );
    contactById = new Map(contacts.map((contact) => [String(contact.id), contact]));
  };

  const loadDimensions = async (): Promise<void> => {
    try {
      const [cc, jb] = await Promise.all([
        api<{ costCenters?: Rec[] }>("/api/dimensions/cost-centers"),
        api<{ jobs?: Rec[] }>("/api/dimensions/jobs"),
      ]);
      costCenters = cc.costCenters ?? [];
      jobs = jb.jobs ?? [];
    } catch {
      costCenters = [];
      jobs = [];
    }
  };

  const loadBranding = async (): Promise<void> => {
    try {
      const data = await api<{ branding?: Rec }>("/api/branding");
      branding = data.branding ?? null;
    } catch {
      branding = null;
    }
  };

  const loadList = async (cursor?: string): Promise<void> => {
    const seq = ++loadSeq;
    try {
      const params = new URLSearchParams();
      params.set("docType", docTypeFromLabel(filterValues.filterDocType ?? docTypeLabel(baseDocType)));
      const status = filterValues.filterStatus ?? "All statuses";
      if (status !== "All statuses") params.set("status", status);
      const contactLabel = filterValues.filterContact ?? `All ${contactPlural.toLowerCase()}`;
      if (!contactLabel.startsWith("All ")) {
        const contactId = contactSet.resolve(contactLabel);
        if (contactId) params.set("contactId", contactId);
      }
      if (filterValues.filterFromDate) params.set("fromDate", filterValues.filterFromDate);
      if (filterValues.filterToDate) params.set("toDate", filterValues.filterToDate);
      if (filterValues.filterQ) params.set("q", filterValues.filterQ);
      params.set("limit", "100");
      if (cursor) params.set("cursor", cursor);
      const data = await api<{ invoices?: Rec[]; nextCursor?: string }>(`${endpoint}?${params.toString()}`);
      if (disposed || seq !== loadSeq) return;
      docs = data.invoices ?? [];
      nextCursor = data.nextCursor ?? null;
      if (selectedId && !docs.some((doc) => String(doc.id) === selectedId)) {
        // A drill-down may target a credit note while the list filter is on
        // invoices; fetch the selected document directly before clearing it.
        try {
          const fetched = await api<{ invoice?: Rec }>(`${endpoint}/${encodeURIComponent(selectedId)}`);
          if (disposed || seq !== loadSeq) return;
          if (fetched.invoice) {
            docs = [fetched.invoice, ...docs];
            const selectedType = String(fetched.invoice.docType ?? baseDocType);
            filterValues.filterDocType = docTypeLabel(selectedType);
            mountFilters();
          } else {
            selectedId = null;
          }
        } catch {
          selectedId = null;
        }
      }
      renderList();
      renderDetail();
      if (editorMode === "edit" && editorDocId && headerCtrl) {
        const current = docs.find((doc) => String(doc.id) === editorDocId);
        if (current && String(current.status) !== "draft") {
          editorMode = "readonly";
          editorDirty = false;
          renderEditor(true);
        } else if (current && !editorDirty && Number(current.version) !== Number(editorDocVersion)) {
          openEdit(current);
        }
      } else if (editorMode === "readonly" && manage) {
        renderEditor(true);
      }
    } catch (error) {
      if (disposed || seq !== loadSeq) return;
      notify("error", errorWithCode(error));
      replaceChildren(listHost, muted(errorWithCode(error)));
    }
  };

  const visibleDocs = (): Rec[] => {
    const aging = filterValues.filterAging ?? "Any aging";
    if (aging === "Any aging") return docs;
    const asOf = todayIso();
    return docs.filter((doc) => {
      if (String(doc.status) !== "posted") return false;
      return agingBucket(String(doc.dueDate ?? doc.issueDate ?? asOf), asOf) === aging;
    });
  };

  const renderList = (): void => {
    const visible = visibleDocs();
    const rows = visible.map((doc) => ({
      id: doc.id,
      docType: String(doc.docType),
      number: doc.number,
      contact: contactName(doc.contactId),
      issueDate: doc.issueDate,
      dueDate: doc.dueDate,
      currency: currencyMnemonic(doc.currencyId) || String(doc.currencyId ?? ""),
      total: formatAmount(doc.total, doc.currencyId),
      status: statusBadge(doc.status),
      version: `v${doc.version}`,
    }));
    replaceChildren(
      listHost,
      renderTable({
        columns: [
          { name: "docType", label: "Type" },
          { name: "number", label: "Number" },
          { name: "contact", label: contactSingular },
          { name: "issueDate", label: "Issue date" },
          { name: "dueDate", label: "Due date" },
          { name: "currency", label: "Currency" },
          { name: "total", label: "Total" },
          { name: "status", label: "Status" },
          { name: "version", label: "Version" },
        ],
        rows,
        idKey: "id",
        selectedId,
        emptyText: `No ${title.toLowerCase()} match the current filters.`,
        onRowClick: (row: Rec) => {
          selectDoc(String(row.id));
        },
      }) as HTMLElement,
    );
    const totalsByCurrency = new Map<string, Rat>();
    for (const doc of visible) {
      const key = String(doc.currencyId ?? "");
      const total = ratFromWire(doc.total);
      totalsByCurrency.set(key, addRat(totalsByCurrency.get(key) ?? RAT_ZERO, total));
    }
    const totalText = [...totalsByCurrency.entries()]
      .map(([currencyId, total]) => `${formatRatFixed(total, currencyDecimals(currencyId))} ${currencyMnemonic(currencyId)}`.trim())
      .join(" · ");
    summaryHost.textContent =
      `${visible.length} ${title.toLowerCase()} loaded${totalText ? ` · total ${totalText}` : ""}` +
      `${nextCursor ? " · more pages available" : ""}` +
      `${filterValues.filterAging && filterValues.filterAging !== "Any aging" ? ` · aging filter ${filterValues.filterAging}` : ""}`;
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

  const selectedDoc = (): Rec | null => docs.find((doc) => String(doc.id) === selectedId) ?? null;

  const renderEntries = (doc: Rec): HTMLElement => {
    const decimals = currencyDecimals(doc.currencyId);
    const rows = (Array.isArray(doc.entries) ? doc.entries : []).map((entry: Rec, index: number) => ({
      id: entry.id ?? `line-${index}`,
      lineNo: String(entry.lineNo ?? index + 1),
      description: entry.description ?? "",
      account: accountName(entry.accountId),
      quantity: formatRational(entry.quantity, Math.max(2, decimals)),
      unitPrice: formatRational(entry.unitPrice, decimals),
      taxCode: entry.taxCode ?? "",
      taxAmount: formatRational(entry.taxAmount, decimals),
      amount: formatRational(entry.amount, decimals),
    }));
    return renderTable({
      columns: [
        { name: "lineNo", label: "#" },
        { name: "description", label: "Description" },
        { name: "account", label: "Account" },
        { name: "quantity", label: "Qty" },
        { name: "unitPrice", label: "Unit price" },
        { name: "taxCode", label: "Tax code" },
        { name: "taxAmount", label: "Tax" },
        { name: "amount", label: "Amount" },
      ],
      rows,
      idKey: "id",
      emptyText: "No line items.",
    }) as HTMLElement;
  };

  const renderEmailPanel = (doc: Rec): HTMLElement => {
    const customer = contactById.get(String(doc.contactId));
    const fromInput = h("input", {
      id: "sa-email-from",
      class: "sure-form__input",
      type: "email",
      "aria-label": "Email from",
      placeholder: "Billing sender address",
    }) as HTMLInputElement;
    const toInput = h("input", {
      id: "sa-email-to",
      class: "sure-form__input",
      type: "text",
      "aria-label": "Email recipients",
      value: String(customer?.email ?? ""),
    }) as HTMLInputElement;
    const subjectInput = h("input", {
      id: "sa-email-subject",
      class: "sure-form__input",
      type: "text",
      "aria-label": "Email subject",
      value: `Invoice ${String(doc.number)}`,
    }) as HTMLInputElement;
    const emailError = h("p", { class: "sure-form__error", role: "alert" });
    emailError.hidden = true;
    const form = h(
      "form",
      {
        class: "sure-form",
        "aria-label": "Email invoice",
        onsubmit: async (event: Event) => {
          event.preventDefault();
          emailError.hidden = true;
          try {
            const result = await api<Rec>(`/api/invoices/${encodeURIComponent(String(doc.id))}/email`, {
              method: "POST",
              body: { from: fromInput.value.trim(), to: toInput.value.trim(), subject: subjectInput.value.trim() || undefined },
            });
            notify("success", `Invoice emailed (${String(result.messageId ?? "accepted")}).`);
          } catch (error) {
            emailError.textContent = errorWithCode(error);
            emailError.hidden = false;
            notify("error", errorWithCode(error));
          }
        },
      },
      h("h3", null, "Email invoice (lazy MailPort)"),
      h("label", { class: "sa-field", for: "sa-email-from" }, h("span", null, "From"), fromInput),
      h("label", { class: "sa-field", for: "sa-email-to" }, h("span", null, "To"), toInput),
      h("label", { class: "sa-field", for: "sa-email-subject" }, h("span", null, "Subject"), subjectInput),
      emailError,
      h("div", { class: "sa-form__actions" }, h("button", { type: "submit", class: "btn-primary" }, "Send invoice email")),
    );
    return form;
  };

  const renderDetail = (): void => {
    const doc = selectedDoc();
    if (!doc) {
      replaceChildren(detailHost, muted("Select a document row to inspect totals, line items and lifecycle actions."));
      return;
    }
    const decimals = currencyDecimals(doc.currencyId);
    const sameCreator = Boolean(authActive && doc.createdBy && doc.createdBy === (ctx.session.user?.id ?? ""));
    const isCredit = doc.docType === creditDocType;
    const isBase = doc.docType === baseDocType;
    const actions: Array<Rec> = [];
    if (doc.status === "draft") {
      const enabled = approver && !sameCreator;
      actions.push({
        id: "approve",
        label: enabled
          ? "Approve"
          : !approver
            ? "Approve — requires controller/company_owner"
            : "Approve — separation of duties (creator cannot approve)",
        kind: "approve",
        disabled: !enabled,
      });
      actions.push({
        id: "void",
        label: manage ? "Void" : "Void — requires document manage permission",
        kind: "reject",
        disabled: !manage,
      });
    } else if (doc.status === "approved") {
      const enabled = poster && !sameCreator;
      actions.push({
        id: "post",
        label: enabled
          ? "Post"
          : !poster
            ? "Post — requires controller/company_owner"
            : "Post — separation of duties (creator cannot post)",
        kind: "approve",
        disabled: !enabled,
      });
      actions.push({
        id: "void",
        label: manage ? "Void" : "Void — requires document manage permission",
        kind: "reject",
        disabled: !manage,
      });
    } else if (doc.status === "posted" || doc.status === "paid") {
      if (isBase) {
        actions.push({
          id: "credit",
          label: isAr ? "Create credit note" : "Create bill credit",
          kind: "neutral",
          disabled: !manage,
        });
      }
      if (isAr && doc.docType === "invoice") {
        actions.push({
          id: "apply-payment",
          label: paymentRole ? "Apply payment" : "Apply payment — requires controller/company_owner",
          kind: "neutral",
          disabled: !paymentRole,
        });
      }
      if (!isAr && doc.docType === "bill") {
        actions.push({ id: "payment-batch", label: "Open payment batches", kind: "neutral" });
      }
    }
    if (!isCredit) {
      actions.push({ id: "copy", label: "Copy to new draft", kind: "neutral", disabled: !manage });
    }
    actions.push({ id: "print", label: "Preview / print view", kind: "neutral" });
    actions.push({ id: "download:html", label: "Download HTML", kind: "neutral" });
    actions.push({ id: "download:json", label: "Download JSON", kind: "neutral" });
    actions.push({ id: "clear", label: "Clear selection", kind: "neutral" });

    const totalLine =
      `Subtotal ${formatAmount(doc.subtotal, doc.currencyId)} · tax ${formatAmount(doc.tax, doc.currencyId)} · ` +
      `total ${formatAmount(doc.total, doc.currencyId)} ${currencyMnemonic(doc.currencyId)} · ` +
      (String(doc.status) === "paid" ? "paid in full" : "unpaid gross total (payments tracked under Payments)");
    const metaLine =
      `${contactSingular} ${contactName(doc.contactId)} · ${doc.issueDate} → ${doc.dueDate} · memo ${doc.memo ?? "—"} · ` +
      `version ${doc.version} · created ${doc.createdBy ?? "local"}${doc.approvedBy ? ` · approved ${doc.approvedBy}` : ""}` +
      `${doc.postedBy ? ` · posted ${doc.postedBy}` : ""}${doc.glTxId ? ` · GL ${doc.glTxId}` : ""}`;
    const hintHost = h("div");
    if (isAr && doc.docType === "invoice") {
      if (!mailEnabled) {
        hintHost.append(
          h(
            "p",
            { id: "sa-email-hint", class: "sa-muted", role: "note" },
            "Email disabled: no MailPort configured. Enable SURE_ACCOUNTING_MAIL_ENABLED=1 with an outbox directory to email invoices.",
          ),
        );
      } else if (manage && ["approved", "posted", "paid"].includes(String(doc.status))) {
        hintHost.append(renderEmailPanel(doc));
      } else {
        hintHost.append(
          h(
            "p",
            { id: "sa-email-hint", class: "sa-muted", role: "note" },
            "Email invoice is available for approved/posted invoices to roles with invoice:manage.",
          ),
        );
      }
    }
    replaceChildren(
      detailHost,
      renderApprovalBanner({
        title: `${singular} ${String(doc.number)} · ${String(doc.status)}`,
        message: totalLine,
        status: doc.status === "posted" || doc.status === "paid" ? "approved" : doc.status === "voided" ? "rejected" : "pending",
        requester: metaLine,
        actions,
        onAction: async (actionId: string) => {
          if (actionId === "clear") {
            selectedId = null;
            editorDirty = false;
            renderList();
            renderDetail();
            return;
          }
          if (actionId === "print") {
            try {
              const params = new URLSearchParams({ format: "html" });
              openScopedPrint(ctx, `${endpoint}/${encodeURIComponent(String(doc.id))}/document`, params);
            } catch (error) {
              notify("error", errorWithCode(error));
            }
            return;
          }
          if (actionId.startsWith("download:")) {
            const format = actionId.split(":")[1] ?? "html";
            try {
              const params = new URLSearchParams({ format, download: "1" });
              const companyId = ctx.session.activeCompanyId ?? "";
              const bookId = ctx.session.activeBookId ?? "";
              if (companyId) params.set("companyId", companyId);
              if (bookId) params.set("bookId", bookId);
              const bytes = await downloadFromUrl(
                `${endpoint}/${encodeURIComponent(String(doc.id))}/document?${params.toString()}`,
                `${String(doc.docType)}-${String(doc.number)}.${format}`,
              );
              notify("success", `${format.toUpperCase()} document downloaded (${bytes} bytes).`);
            } catch (error) {
              notify("error", errorWithCode(error));
            }
            return;
          }
          if (actionId === "apply-payment") {
            requestPaymentInvoice(String(doc.id));
            ctx.navigate("ar-payments");
            return;
          }
          if (actionId === "payment-batch") {
            ctx.navigate("payment-batches");
            return;
          }
          if (actionId === "credit") {
            openCreditNote(doc);
            return;
          }
          if (actionId === "copy") {
            openCopy(doc);
            return;
          }
          if (actionId === "approve" || actionId === "post" || actionId === "void") {
            if (actionId === "void") {
              const confirmed = await openConfirmDialog({
                title: `Void ${singular.toLowerCase()}?`,
                detail: `Void ${singular.toLowerCase()} ${String(doc.number)}? This cannot be undone for posted documents.`,
                confirmLabel: `Void ${singular.toLowerCase()}`,
                danger: true,
              });
              if (!confirmed) return;
            }
            try {
              await api(`${endpoint}/${encodeURIComponent(String(doc.id))}/${actionId}`, {
                method: "POST",
                body: { expectedVersion: doc.version },
              });
              clearConflictBanner();
              notify("success", `${singular} ${actionId === "approve" ? "approved" : actionId === "post" ? "posted" : "voided"}.`);
              editorDirty = false;
              await loadList();
              const refreshed = docs.find((entry) => String(entry.id) === String(doc.id));
              if (refreshed && String(refreshed.status) === "draft" && manage) {
                openEdit(refreshed);
              } else {
                editorMode = "readonly";
                renderEditor(true);
              }
              if (actionId === "post") {
                void ctx.stores.accounts.fetch().catch(() => undefined);
                void ctx.stores.transactions.fetch().catch(() => undefined);
              }
            } catch (error) {
              await handleActionError(ctx, error, async () => {
                await loadList();
                renderDetail();
              });
            }
          }
        },
      }),
      h("div", { class: "sa-table-wrap" }, renderEntries(doc)),
      hintHost,
    );
  };

  const renderEditor = (force = false): void => {
    if (!manage) {
      replaceChildren(editorHost, muted(`${singular} creation/editing requires ap_ar_clerk, bookkeeper, controller or company_owner.`));
      headerCtrl = null;
      lineCtrl = null;
      return;
    }
    if (editorMode === "readonly") {
      const doc = selectedDoc();
      replaceChildren(
        editorHost,
        muted(
          doc
            ? `${singular} ${String(doc.number)} is ${String(doc.status)} and immutable. Use Create ${isAr ? "credit note" : "bill credit"} or Copy to new draft instead.`
            : "Posted documents are immutable; create a new draft or credit.",
        ),
        h("div", { class: "sa-form__actions" }, h("button", { id: "sa-doc-new", type: "button", class: "btn-primary", onclick: () => openNew() }, `New ${singular.toLowerCase()}`)),
      );
      headerCtrl = null;
      lineCtrl = null;
      return;
    }
    const key = editorMode === "new" ? `new:${newNonce}` : `edit:${editorDocId}:${editorDocVersion}`;
    if (!force && editorMode === "edit" && editorDirty && headerCtrl && editorDocId === selectedId) return;
    if (!force && editorDirty && editorKey === key && headerCtrl) return;
    editorKey = key;
    editorDirty = false;
    const initial: Record<string, string> = {
      ...(editorMode === "new" ? { docType: allowedDocTypeLabel(editorDocType) } : {}),
      number: editorNumber,
      contact: contactSet.labelFor(editorContactId) || `Select ${contactSingular.toLowerCase()}`,
      issueDate: editorIssueDate,
      dueDate: editorDueDate,
      currency: currencySet.labelFor(editorCurrencyId) || currencySet.options[0] || "",
      memo: editorMemo,
    };
    const headerHost = h("div");
    const linesHost = h("div", { class: "sa-table-wrap" });
    const statusHost = h("p", { class: "sa-muted", role: "status" });
    const errorHost = h("p", { class: "sure-form__error", role: "alert" });
    errorHost.hidden = true;
    editorErrorHost = errorHost;
    const updateStatus = (contactId: string, currencyId: string): void => {
      statusHost.textContent =
        `Currency ${currencyMnemonic(currencyId) || "—"} · ${contactSingular} terms Net ${contactTerms(contactId)} days · ` +
        "totals are computed with exact BigInt rationals and revalidated by the server on save.";
    };
    updateStatus(editorContactId, editorCurrencyId);

    const fields: Array<Record<string, unknown>> = [];
    if (editorMode === "new") {
      fields.push(field("docType", "Document type", { required: true, control: "select", options: [allowedDocTypeLabel(baseDocType), allowedDocTypeLabel(creditDocType)] }));
    }
    fields.push(
      field("number", "Number", { required: true, type: "text", maxLength: 120 }),
      field("contact", contactSingular, {
        required: true,
        control: "select",
        options: [`Select ${contactSingular.toLowerCase()}`, ...contactSet.options],
      }),
      field("issueDate", "Issue date", { required: true, inputType: "date", type: "date-iso" }),
      field("dueDate", "Due date", { inputType: "date", type: "date-iso" }),
      field("currency", "Currency", { required: true, control: "select", options: currencySet.options }),
      field("terms", "Payment terms", { readOnly: true, type: "text" }),
      field("memo", "Memo", { control: "textarea", type: "text" }),
    );
    initial.terms = `Net ${contactTerms(editorContactId)} days`;

    headerCtrl = mountForm(headerHost, renderForm, formSpec(`${side}-document`, headerTitle, fields), {
      initial,
      submitLabel: editorMode === "edit" ? "Update draft" : "Create draft",
      onChange: (name, value) => {
        editorDirty = true;
        if (name === "currency") {
          const resolved = currencySet.resolve(value);
          if (resolved) {
            editorCurrencyId = resolved;
            updateStatus(editorContactId, editorCurrencyId);
            lineCtrl?.update({
              currencyId: editorCurrencyId,
              currencyMnemonic: currencyMnemonic(editorCurrencyId),
              decimals: currencyDecimals(editorCurrencyId),
              accounts: (ctx.stores.accounts.items as Rec[]) ?? [],
              costCenters,
              jobs,
            });
          }
        } else if (name === "contact") {
          const resolved = contactSet.resolve(value);
          if (resolved) {
            editorContactId = resolved;
            updateStatus(editorContactId, editorCurrencyId);
            const termsField = document.getElementById("field-terms") as HTMLInputElement | null;
            if (termsField) termsField.value = `Net ${contactTerms(editorContactId)} days`;
          }
        } else if (name === "docType") {
          editorDocType = docTypeFromLabel(value);
        }
      },
      onSubmit: async (values) => {
        await saveDraft(values, errorHost);
      },
    });
    lineCtrl = renderDocumentLines({
      title: linesTitle,
      lines: editorLines,
      accounts: (ctx.stores.accounts.items as Rec[]) ?? [],
      currencyId: editorCurrencyId,
      currencyMnemonic: currencyMnemonic(editorCurrencyId),
      decimals: currencyDecimals(editorCurrencyId),
      costCenters,
      jobs,
      readOnly: false,
      onChange: (next) => {
        editorDirty = true;
        editorLines = next;
      },
    });
    replaceChildren(linesHost, lineCtrl.element);
    replaceChildren(
      editorHost,
      h("div", { class: "sa-form__actions" }, h("button", { id: "sa-doc-new", type: "button", class: "btn-secondary", onclick: () => openNew() }, `New ${singular.toLowerCase()}`)),
      headerHost,
      linesHost,
      statusHost,
      errorHost,
    );
  };

  const saveDraft = async (values: Record<string, string>, errorHost: HTMLElement): Promise<void> => {
    errorHost.textContent = "";
    errorHost.hidden = true;
    const docType = editorMode === "new" ? docTypeFromLabel(val(values, "docType") || allowedDocTypeLabel(editorDocType)) : editorDocType;
    const contactId = contactSet.resolve(val(values, "contact"));
    if (!contactId) {
      const message = `Choose a ${contactSingular.toLowerCase()} before saving.`;
      errorHost.textContent = message;
      errorHost.hidden = false;
      throw new Error(message);
    }
    const currencyId = currencySet.resolve(val(values, "currency"));
    if (!currencyId) {
      const message = "Choose a currency before saving.";
      errorHost.textContent = message;
      errorHost.hidden = false;
      throw new Error(message);
    }
    const number = val(values, "number");
    if (!number) {
      const message = `${singular} number is required.`;
      errorHost.textContent = message;
      errorHost.hidden = false;
      throw new Error(message);
    }
    const lines = lineCtrl?.getLines() ?? [];
    const totals = lineCtrl?.getTotals();
    if (!lineCtrl || !totals || !totals.valid) {
      const message = totals?.errors[0] ?? "Add at least one valid line item.";
      errorHost.textContent = message;
      errorHost.hidden = false;
      throw new Error(message);
    }
    const payload: Rec = {
      number,
      contactId,
      issueDate: val(values, "issueDate"),
      ...(val(values, "dueDate") ? { dueDate: val(values, "dueDate") } : {}),
      currencyId,
      memo: val(values, "memo") || null,
      lines: lines.map(linePayload),
    };
    try {
      const result = editorMode === "edit"
        ? await api<{ invoice: Rec }>(`${endpoint}/${encodeURIComponent(String(editorDocId))}`, {
            method: "PATCH",
            body: { ...payload, expectedVersion: editorDocVersion },
          })
        : await api<{ invoice: Rec }>(endpoint, {
            method: "POST",
            body: { ...payload, docType },
          });
      const saved = result.invoice;
      editorDirty = false;
      clearConflictBanner();
      notify("success", `${singular} draft ${String(saved?.number ?? number)} ${editorMode === "edit" ? "updated" : "created"}.`);
      if (saved?.id) selectedId = String(saved.id);
      const savedDocType = String(saved?.docType ?? docType);
      if (docTypeFromLabel(filterValues.filterDocType ?? docTypeLabel(baseDocType)) !== savedDocType) {
        filterValues.filterDocType = docTypeLabel(savedDocType);
        mountFilters();
      }
      await loadList();
      const selected = docs.find((doc) => String(doc.id) === selectedId);
      if (selected && String(selected.status) === "draft") openEdit(selected);
      else {
        editorMode = "readonly";
        renderEditor(true);
      }
    } catch (error) {
      if (isConflictError(error)) {
        editorDirty = false;
        await ctx.resync(error, async () => {
          await loadList();
          const refreshed = selectedDoc();
          if (refreshed && String(refreshed.status) === "draft") openEdit(refreshed);
        });
        return;
      }
      const message = errorWithCode(error);
      errorHost.textContent = message;
      errorHost.hidden = false;
      throw new Error(message);
    }
  };

  function openNew(prefill?: Partial<{ docType: string; contactId: string; currencyId: string; issueDate: string; dueDate: string; memo: string; lines: ReturnType<typeof parseDocumentLines> }>): void {
    editorMode = "new";
    editorDirty = false;
    editorDocId = null;
    editorDocVersion = null;
    editorDocType = prefill?.docType ?? baseDocType;
    editorCurrencyId = prefill?.currencyId ?? defaultCurrencyId;
    editorContactId = prefill?.contactId ?? "";
    editorIssueDate = prefill?.issueDate ?? todayIso();
    editorDueDate = prefill?.dueDate ?? defaultDueDate(30);
    editorMemo = prefill?.memo ?? "";
    editorNumber = suggestNumber(editorDocType);
    editorLines = prefill?.lines ?? parseDocumentLines([]);
    newNonce += 1;
    renderEditor(true);
  }

  function openEdit(doc: Rec): void {
    editorMode = "edit";
    editorDirty = false;
    editorDocId = String(doc.id);
    editorDocVersion = Number(doc.version);
    editorDocType = String(doc.docType);
    editorCurrencyId = String(doc.currencyId ?? defaultCurrencyId);
    editorContactId = String(doc.contactId ?? "");
    editorIssueDate = String(doc.issueDate ?? todayIso());
    editorDueDate = String(doc.dueDate ?? "");
    editorMemo = String(doc.memo ?? "");
    editorNumber = String(doc.number ?? "");
    editorLines = parseDocumentLines(Array.isArray(doc.entries) ? doc.entries : []);
    renderEditor(true);
  }

  function openCreditNote(source: Rec): void {
    openNew({
      docType: creditDocType,
      contactId: String(source.contactId ?? ""),
      currencyId: String(source.currencyId ?? defaultCurrencyId),
      issueDate: todayIso(),
      dueDate: todayIso(),
      memo: `Credit for ${String(source.number ?? "")}`,
      lines: parseDocumentLines(Array.isArray(source.entries) ? source.entries : []),
    });
    notify("info", `${isAr ? "Credit note" : "Bill credit"} draft pre-filled from ${String(source.number ?? "source document")}.`);
  }

  function openCopy(source: Rec): void {
    openNew({
      docType: String(source.docType ?? baseDocType),
      contactId: String(source.contactId ?? ""),
      currencyId: String(source.currencyId ?? defaultCurrencyId),
      issueDate: todayIso(),
      dueDate: defaultDueDate(contactTerms(source.contactId)),
      memo: `Copy of ${String(source.number ?? "")}`,
      lines: parseDocumentLines(Array.isArray(source.entries) ? source.entries : []),
    });
    notify("info", `New draft copied from ${String(source.number ?? "document")}.`);
  }

  function selectDoc(id: string): void {
    selectedId = id;
    editorDirty = false;
    renderList();
    renderDetail();
    const doc = selectedDoc();
    if (!doc) {
      editorMode = "new";
      renderEditor(true);
      return;
    }
    if (!manage) {
      replaceChildren(editorHost, muted("This role has read-only document access."));
      return;
    }
    if (String(doc.status) === "draft") {
      openEdit(doc);
    } else {
      editorMode = "readonly";
      renderEditor(true);
    }
  }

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
    if (editorDirty) return;
    lineCtrl?.update({
      accounts: (ctx.stores.accounts.items as Rec[]) ?? [],
      currencyId: editorCurrencyId,
      currencyMnemonic: currencyMnemonic(editorCurrencyId),
      decimals: currencyDecimals(editorCurrencyId),
      costCenters,
      jobs,
    });
    renderDetail();
  });
  ctx.onCleanup(unsubscribeAccounts);

  const filterFields: Array<Record<string, unknown>> = [
    field("filterDocType", "Type", { required: true, control: "select", options: [docTypeLabel(baseDocType), docTypeLabel(creditDocType)] }),
    field("filterStatus", "Status", { control: "select", options: ["All statuses", "draft", "approved", "posted", "paid", "voided"] }),
    field("filterContact", contactSingular, { control: "select", options: [] }),
    field("filterFromDate", "From date", { inputType: "date", type: "date-iso" }),
    field("filterToDate", "To date", { inputType: "date", type: "date-iso" }),
    field("filterQ", "Search number or memo", { type: "text" }),
    field("filterAging", "Aging", { control: "select", options: ["Any aging", "current", "1_30", "31_60", "61_90", "90_plus"] }),
  ];

  const mountFilters = (): void => {
    const contactFilter = filterContactOptions();
    const fields = filterFields.map((entry) =>
      entry.name === "filterContact" ? { ...entry, options: contactFilter.options } : entry,
    );
    mountForm(filterHost, renderForm, formSpec(`${side}-document-filters`, `${singular} filters`, fields), {
      initial: filterValues,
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

  replaceChildren(
    root,
    section(
      title,
      muted(
        isAr
          ? "Accounts receivable invoices and credit notes with draft edit/post workflows, line-item editor, payments and branded invoice documents."
          : "Accounts payable bills and bill credits with draft edit/post workflows, line-item editor and branded bill documents.",
      ),
      filterHost,
      summaryHost,
      listHost,
      pagerHost,
    ),
    section(`Selected ${singular.toLowerCase()}`, detailHost),
    section(`${singular} editor`, editorHost),
  );

  void (async () => {
    try {
      const [currencyData] = await Promise.all([loadCurrencies(ctx), loadContacts(), loadDimensions(), loadBranding()]);
      currencies = currencyData.currencies;
      currencySet = currencyOptions(currencies);
      currencyById = new Map(currencies.map((currency) => [String(currency.id), currency]));
      const defaultMnemonic = currencyData.defaultCurrency || ctx.session.baseCurrency || "USD";
      defaultCurrencyId =
        String(currencies.find((currency) => String(currency.mnemonic).toUpperCase() === String(defaultMnemonic).toUpperCase())?.id ??
          ctx.session.baseCurrencyId ??
          currencies[0]?.id ??
          "");
      editorCurrencyId = defaultCurrencyId;
      await loadList();
      mountFilters();
      if (selectedId) {
        const doc = selectedDoc();
        if (doc) selectDoc(String(doc.id));
        else {
          openNew();
          renderDetail();
        }
      } else {
        openNew();
        renderDetail();
      }
    } catch (error) {
      notify("error", errorWithCode(error));
      replaceChildren(listHost, muted(errorWithCode(error)));
    }
  })();
  return { element: root };
}

export function invoicesScreen(ctx: ScreenContext): ScreenHandle {
  return documentWorkbenchScreen(ctx, "ar");
}

export function billsScreen(ctx: ScreenContext): ScreenHandle {
  return documentWorkbenchScreen(ctx, "ap");
}
