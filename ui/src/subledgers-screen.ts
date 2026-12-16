// SPDX-License-Identifier: MIT
// Extended accounting screens (AR/AP invoices & bills, bank reconciliation,
// FX, dimensions/budgets, scheduled journals and optional AI review) composed
// strictly from generated sure-factor controls and sure-ui's shared h() DOM
// factory. No HTML sinks or local DOM factories live here. Every section,
// fetch and mutation form is gated on active-company RBAC predicates and the
// session module flags (subledgers / advanced-gl / ai).

import { h, replaceChildren } from "@shing.wong/sure-ui";
import renderForm from "./generated/form.ts";
import renderDataTable from "./generated/data-table.ts";
import { api } from "./api.ts";
import {
  activeRoles,
  clearConflictBanner,
  errorMessage,
  field,
  formatRational,
  isConflictError,
  mountForm,
  notify,
  section,
  toBool,
  val,
} from "./helpers.ts";
import type { ScreenContext, ScreenHandle } from "./screens.ts";

type Rec = Record<string, any>;
type FormCtrl = ReturnType<typeof mountForm>;

function formSpec(id: string, title: string, fields: Array<Record<string, unknown>>): Record<string, unknown> {
  return { id, title, fields };
}

export function subledgersScreen(ctx: ScreenContext): ScreenHandle {
  const root = h("div", { class: "sa-screen" });
  const session = ctx.session as any;
  const modules = session.modules ?? {};
  const subledgersEnabled = Boolean(modules.subledgers);
  const advancedGlEnabled = Boolean(modules["advanced-gl"] ?? modules.advancedGl);
  const aiEnabled = Boolean(modules.ai);
  const roles = activeRoles(session);
  const authActive = Boolean(session.authActive);
  const hasRole = (...allowed: string[]): boolean => {
    if (!authActive) return true;
    if (roles.includes("system_admin")) return true;
    return roles.some((role) => allowed.includes(role));
  };
  const canReportRead = hasRole("company_owner", "controller", "bookkeeper", "ap_ar_clerk", "auditor", "agent_scoped");
  const canManageArAp = hasRole("ap_ar_clerk", "bookkeeper", "controller", "company_owner");
  const canJournalPost = hasRole("controller", "company_owner");
  const canBank = hasRole("bookkeeper", "controller", "company_owner");
  const canFx = hasRole("bookkeeper", "controller", "company_owner");
  const canBudget = hasRole("bookkeeper", "controller", "company_owner");
  const canAiRead = hasRole("company_owner", "controller", "bookkeeper", "ap_ar_clerk", "auditor", "agent_scoped");
  const canAiManage = hasRole("ap_ar_clerk", "bookkeeper", "controller", "company_owner");
  const canAiApprove = hasRole("controller", "company_owner");

  const customersHost = h("div", { class: "sa-table-wrap" });
  const vendorsHost = h("div", { class: "sa-table-wrap" });
  const invoicesHost = h("div", { class: "sa-table-wrap" });
  const statementsHost = h("div", { class: "sa-table-wrap" });
  const proposalsHost = h("div", { class: "sa-table-wrap" });
  const budgetsHost = h("div", { class: "sa-table-wrap" });
  const scheduledHost = h("div", { class: "sa-table-wrap" });
  const checklistHost = h("div", { class: "sa-table-wrap" });

  const accountOptions = (): string[] => {
    const accounts = ctx.stores.accounts.items as Array<Rec>;
    const options = accounts.filter((account) => !account.archived).map((account) => String(account.code || account.id));
    return options.length > 0 ? options : ["1010", "1100", "2010", "2200", "4020", "5100"];
  };

  const mount = (
    host: HTMLElement,
    spec: Record<string, unknown>,
    initial: Record<string, string>,
    submitLabel: string,
    onSubmit: (values: Record<string, string>) => Promise<void>,
  ): FormCtrl => mountForm(host, renderForm, spec, { initial, submitLabel, onSubmit });

  const withConflict = (
    refresh: () => Promise<void>,
    action: (values: Record<string, string>) => Promise<void>,
  ): ((values: Record<string, string>) => Promise<void>) => async (values) => {
    try {
      await action(values);
    } catch (error) {
      if (isConflictError(error)) {
        await ctx.resync(error, refresh);
        return;
      }
      notify("error", errorMessage(error));
    }
  };

  const sectionHost = (title: string, ...children: Array<Node | null>): HTMLElement =>
    section(title, ...children.filter(Boolean) as Node[]);

  const loadContacts = async (): Promise<void> => {
    if (!subledgersEnabled || !canReportRead) return;
    try {
      const [customers, vendors] = await Promise.all([
        api<{ customers: Rec[] }>("/api/customers"),
        api<{ vendors: Rec[] }>("/api/vendors"),
      ]);
      renderTableHost(customersHost, [
        { name: "name", label: "Customer" },
        { name: "email", label: "Email" },
        { name: "status", label: "Status" },
      ], customers.customers.map((item, index) => ({ ...item, id: item.id ?? `c-${index}` })), "No customers yet.");
      renderTableHost(vendorsHost, [
        { name: "name", label: "Vendor" },
        { name: "taxId", label: "Tax ID" },
        { name: "status", label: "Status" },
      ], vendors.vendors.map((item, index) => ({ ...item, id: item.id ?? `v-${index}` })), "No vendors yet.");
    } catch (error) {
      notify("error", errorMessage(error));
    }
  };

  const renderTableHost = (
    host: HTMLElement,
    columns: Array<{ name: string; label: string }>,
    rows: Array<Rec>,
    emptyText: string,
  ): void => {
    replaceChildren(host, renderDataTable({ columns, rows, emptyText, idKey: "id" }));
  };

  const loadDocuments = async (): Promise<void> => {
    if (!subledgersEnabled || !canReportRead) return;
    try {
      const [invoices, bills] = await Promise.all([
        api<{ invoices: Rec[] }>("/api/invoices?docType=invoice"),
        api<{ invoices: Rec[] }>("/api/bills?docType=bill"),
      ]);
      const rows = [...invoices.invoices, ...bills.invoices].map((item, index) => ({
        id: item.id ?? `doc-${index}`,
        kind: item.docType,
        number: item.number,
        contactId: item.contactId,
        total: `${formatRational(item.total, 2)} ${item.currencyId ? "" : ""}`.trim(),
        status: item.status,
        issueDate: item.issueDate,
        glTxId: item.glTxId ?? "",
      }));
      renderTableHost(invoicesHost, [
        { name: "kind", label: "Type" },
        { name: "number", label: "Number" },
        { name: "contactId", label: "Contact" },
        { name: "total", label: "Total" },
        { name: "status", label: "Status" },
        { name: "issueDate", label: "Issue date" },
      ], rows, "No invoices or bills yet.");
    } catch (error) {
      notify("error", errorMessage(error));
    }
  };

  const loadBank = async (): Promise<void> => {
    if (!subledgersEnabled || !canReportRead) return;
    try {
      const statements = await api<{ statements: Rec[] }>("/api/bank/statements");
      const rows = statements.statements.map((item) => ({
        id: item.id,
        filename: item.filename,
        format: item.sourceFormat,
        status: item.status,
        lineCount: Array.isArray(item.lines) ? item.lines.length : 0,
        endingBalance: formatRational(item.endingBalance, 2),
      }));
      renderTableHost(statementsHost, [
        { name: "filename", label: "Statement" },
        { name: "format", label: "Format" },
        { name: "status", label: "Status" },
        { name: "lineCount", label: "Lines" },
        { name: "endingBalance", label: "Ending balance" },
      ], rows, "No bank statements imported.");
    } catch (error) {
      notify("error", errorMessage(error));
    }
  };

  const loadAi = async (): Promise<void> => {
    if (!aiEnabled || !subledgersEnabled || !canAiRead) return;
    try {
      const proposals = await api<{ proposals: Rec[] }>("/api/ai/proposals");
      renderTableHost(proposalsHost, [
        { name: "skillName", label: "Skill" },
        { name: "status", label: "Status" },
        { name: "summary", label: "Summary" },
        { name: "createdAt", label: "Created" },
      ], proposals.proposals.map((item) => ({
        id: item.id,
        skillName: item.skillName,
        status: item.status,
        summary: item.proposedPayload?.contactName ?? item.proposedPayload?.description ?? item.proposedPayload?.kind ?? "",
        createdAt: item.createdAt,
      })), "No AI proposals yet.");
    } catch {
      // AI module may be disabled; keep the rest of the screen usable.
    }
  };

  const loadBudgets = async (): Promise<void> => {
    if (!subledgersEnabled || !canReportRead) return;
    try {
      const data = await api<{ budgets: Rec[] }>("/api/budgets");
      renderTableHost(budgetsHost, [
        { name: "name", label: "Budget" },
        { name: "fiscalYear", label: "Fiscal year" },
        { name: "status", label: "Status" },
        { name: "amountCount", label: "Amounts" },
      ], data.budgets.map((item) => ({
        id: item.id,
        name: item.name,
        fiscalYear: item.fiscalYear,
        status: item.status,
        amountCount: Array.isArray(item.amounts) ? item.amounts.length : 0,
      })), "No budgets yet.");
      if (!advancedGlEnabled) return;
      const scheduled = await api<{ scheduled: Rec[] }>("/api/scheduled");
      renderTableHost(scheduledHost, [
        { name: "name", label: "Schedule" },
        { name: "frequency", label: "Frequency" },
        { name: "nextDate", label: "Next run" },
        { name: "status", label: "Status" },
      ], scheduled.scheduled.map((item) => ({
        id: item.id,
        name: item.name,
        frequency: item.recurrence?.frequency ?? "",
        nextDate: item.nextDate,
        status: item.status,
      })), "No scheduled journals yet.");
    } catch (error) {
      notify("error", errorMessage(error));
    }
  };

  const refreshAll = async (): Promise<void> => {
    await Promise.all([loadContacts(), loadDocuments(), loadBank(), loadAi(), loadBudgets()]);
  };

  // ----------------------------------------------------------------- contacts
  const customerFormHost = h("div");
  const vendorFormHost = h("div");
  const mountCustomerForm = subledgersEnabled && canManageArAp;
  const mountVendorForm = subledgersEnabled && canManageArAp;
  if (mountCustomerForm) {
    mount(customerFormHost, formSpec("customer-create", "New customer", [
      field("customerName", "Customer name", { required: true, type: "text" }),
      field("customerEmail", "Email", { type: "text" }),
    ]), { customerName: "", customerEmail: "" }, "Add customer", withConflict(loadContacts, async (values) => {
      await api("/api/customers", {
        method: "POST",
        body: { name: val(values, "customerName"), email: val(values, "customerEmail") || null },
      });
      clearConflictBanner();
      notify("success", "Customer created.");
      await loadContacts();
    }));
  }
  if (mountVendorForm) {
    mount(vendorFormHost, formSpec("vendor-create", "New vendor", [
      field("vendorName", "Vendor name", { required: true, type: "text" }),
      field("vendorTaxId", "Tax ID", { type: "text" }),
      field("vendorIs1099", "1099 vendor", { control: "select", options: ["false", "true"] }),
    ]), { vendorName: "", vendorTaxId: "", vendorIs1099: "false" }, "Add vendor", withConflict(loadContacts, async (values) => {
      await api("/api/vendors", {
        method: "POST",
        body: {
          name: val(values, "vendorName"),
          taxId: val(values, "vendorTaxId") || null,
          is1099: toBool(val(values, "vendorIs1099")),
        },
      });
      clearConflictBanner();
      notify("success", "Vendor created.");
      await loadContacts();
    }));
  }

  // ---------------------------------------------------------- invoices/bills
  const invoiceFormHost = h("div");
  const invoiceActionHost = h("div");
  const paymentFormHost = h("div");
  const mountInvoiceForm = subledgersEnabled && canManageArAp;
  if (mountInvoiceForm) {
    mount(invoiceFormHost, formSpec("invoice-create", "New invoice or bill", [
      field("invoiceDocType", "Document type", { required: true, control: "select", options: ["invoice", "bill", "credit_note", "bill_credit"] }),
      field("invoiceNumber", "Number", { required: true, type: "text" }),
      field("invoiceContactId", "Contact id", { required: true, type: "text" }),
      field("invoiceIssueDate", "Issue date", { required: true, inputType: "date", type: "date-iso" }),
      field("invoiceDueDate", "Due date", { inputType: "date", type: "date-iso" }),
      field("invoiceCurrency", "Currency id or code", { required: true, type: "text" }),
      field("invoiceLines", "Lines JSON", { required: true, control: "textarea", type: "text" }),
    ]), {
      invoiceDocType: "invoice",
      invoiceNumber: "INV-UI-1",
      invoiceContactId: "",
      invoiceIssueDate: new Date().toISOString().slice(0, 10),
      invoiceDueDate: new Date().toISOString().slice(0, 10),
      invoiceCurrency: ctx.session.baseCurrencyId ?? ctx.session.baseCurrency ?? "USD",
      invoiceLines: '[{"account":"4020","description":"Services","quantity":"1","unitPrice":"100.00"}]',
    }, "Create draft", withConflict(loadDocuments, async (values) => {
      const docType = val(values, "invoiceDocType");
      const lines = JSON.parse(val(values, "invoiceLines") || "[]");
      const path = docType === "bill" || docType === "bill_credit" ? "/api/bills" : "/api/invoices";
      await api(path, {
        method: "POST",
        body: {
          docType,
          number: val(values, "invoiceNumber"),
          contactId: val(values, "invoiceContactId"),
          issueDate: val(values, "invoiceIssueDate"),
          dueDate: val(values, "invoiceDueDate") || undefined,
          currencyId: val(values, "invoiceCurrency"),
          lines,
        },
      });
      clearConflictBanner();
      notify("success", "Draft document created.");
      await loadDocuments();
    }));
  }
  const mountInvoiceAction = subledgersEnabled && canManageArAp;
  if (mountInvoiceAction) {
    mount(invoiceActionHost, formSpec("invoice-action", "Invoice/bill workflow", [
      field("workflowInvoiceId", "Invoice/bill id", { required: true, type: "text" }),
      field("workflowKind", "Kind", { required: true, control: "select", options: ["invoice", "bill"] }),
      field("workflowAction", "Action", { required: true, control: "select", options: ["approve", "post", "void"] }),
    ]), { workflowInvoiceId: "", workflowKind: "invoice", workflowAction: "approve" }, "Run workflow action", withConflict(loadDocuments, async (values) => {
      const kind = val(values, "workflowKind");
      const action = val(values, "workflowAction");
      const base = kind === "bill" ? "/api/bills" : "/api/invoices";
      await api(`${base}/${encodeURIComponent(val(values, "workflowInvoiceId"))}/${action}`, { method: "POST", body: {} });
      clearConflictBanner();
      notify("success", `Invoice ${action} completed.`);
      await loadDocuments();
    }));
  }
  const mountPaymentForm = subledgersEnabled && canManageArAp && canJournalPost;
  if (mountPaymentForm) {
    mount(paymentFormHost, formSpec("payment-apply", "Apply invoice or bill payment", [
      field("paymentInvoiceId", "Invoice/bill id", { required: true, type: "text" }),
      field("paymentDate", "Payment date", { required: true, inputType: "date", type: "date-iso" }),
      field("paymentAmount", "Amount (blank applies full outstanding)", { type: "text" }),
      field("paymentMethod", "Method", { type: "text" }),
      field("paymentReference", "Reference", { type: "text" }),
    ]), {
      paymentInvoiceId: "",
      paymentDate: new Date().toISOString().slice(0, 10),
      paymentAmount: "",
      paymentMethod: "bank",
      paymentReference: "",
    }, "Apply payment", withConflict(loadDocuments, async (values) => {
      const amount = val(values, "paymentAmount");
      const method = val(values, "paymentMethod");
      const reference = val(values, "paymentReference");
      await api("/api/payments", {
        method: "POST",
        body: {
          invoiceId: val(values, "paymentInvoiceId"),
          paymentDate: val(values, "paymentDate"),
          ...(amount ? { amount } : {}),
          ...(method ? { method } : {}),
          ...(reference ? { reference } : {}),
        },
      });
      clearConflictBanner();
      notify("success", "Payment applied.");
      await loadDocuments();
    }));
  }

  // -------------------------------------------------------------------- bank
  const bankImportHost = h("div");
  const bankReconcileHost = h("div");
  const mountBankImport = subledgersEnabled && canBank;
  if (mountBankImport) {
    mount(bankImportHost, formSpec("bank-import", "Import bank statement", [
      field("bankAccount", "Bank account", { required: true, control: "select", options: accountOptions() }),
      field("bankFilename", "Filename", { required: true, type: "text" }),
      field("bankFormat", "Format", { required: true, control: "select", options: ["csv", "ofx", "qfx", "qif", "mt940"] }),
      field("bankContent", "Statement content", { required: true, control: "textarea", type: "text" }),
    ]), { bankAccount: accountOptions()[0] ?? "1010", bankFilename: "statement.csv", bankFormat: "csv", bankContent: "Date,Description,Amount,Reference\n2026-01-15,Deposit,100.00,REF1" }, "Import statement", withConflict(loadBank, async (values) => {
      await api("/api/bank/import", {
        method: "POST",
        body: {
          accountId: val(values, "bankAccount"),
          filename: val(values, "bankFilename"),
          format: val(values, "bankFormat"),
          content: val(values, "bankContent"),
        },
      });
      clearConflictBanner();
      notify("success", "Bank statement imported.");
      await loadBank();
    }));
  }
  const mountBankReconcile = subledgersEnabled && canBank;
  if (mountBankReconcile) {
    mount(bankReconcileHost, formSpec("bank-reconcile", "Match and reconcile", [
      field("matchStatementId", "Statement id", { required: true, type: "text" }),
      field("matchAction", "Action", { required: true, control: "select", options: ["match", "start-session", "complete-session"] }),
      field("matchAccount", "Account for session", { control: "select", options: accountOptions() }),
      field("completeSessionId", "Session id to complete", { type: "text" }),
    ]), { matchStatementId: "", matchAction: "match", matchAccount: accountOptions()[0] ?? "1010", completeSessionId: "" }, "Run reconciliation action", withConflict(loadBank, async (values) => {
      const action = val(values, "matchAction");
      if (action === "match") {
        await api(`/api/bank/statements/${encodeURIComponent(val(values, "matchStatementId"))}/match`, { method: "POST", body: {} });
      } else if (action === "start-session") {
        await api("/api/bank/sessions", {
          method: "POST",
          body: { accountId: val(values, "matchAccount"), statementId: val(values, "matchStatementId") || undefined },
        });
      } else {
        const sessionId = val(values, "completeSessionId");
        if (!sessionId) throw new Error("Enter a reconciliation session id to complete.");
        await api(`/api/bank/sessions/${encodeURIComponent(sessionId)}/complete`, { method: "POST", body: {} });
      }
      clearConflictBanner();
      notify("success", "Reconciliation action completed.");
      await loadBank();
    }));
  }

  // ---------------------------------------------------------------------- FX
  const fxHost = h("div");
  const fxResultHost = h("p", { class: "sa-muted", role: "status" });
  const mountFxForm = subledgersEnabled && advancedGlEnabled && canFx;
  if (mountFxForm) {
    mount(fxHost, formSpec("fx-rate", "Exchange rate / FX actions", [
      field("fxFrom", "From currency", { required: true, type: "iso-currency", maxLength: 3 }),
      field("fxTo", "To currency", { required: true, type: "iso-currency", maxLength: 3 }),
      field("fxRate", "Rate (exact decimal or rational)", { required: true, type: "text" }),
      field("fxDate", "Date", { required: true, inputType: "date", type: "date-iso" }),
      field("fxAction", "Action", { required: true, control: "select", options: ["set-rate", "revalue", "consolidate"] }),
    ]), { fxFrom: "EUR", fxTo: "USD", fxRate: "1.10", fxDate: new Date().toISOString().slice(0, 10), fxAction: "set-rate" }, "Run FX action", withConflict(async () => { await refreshAll(); }, async (values) => {
      const action = val(values, "fxAction");
      if (action === "set-rate") {
        await api("/api/fx/rates", {
          method: "POST",
          body: {
            fromCurrency: val(values, "fxFrom"),
            toCurrency: val(values, "fxTo"),
            rate: val(values, "fxRate"),
            date: val(values, "fxDate"),
          },
        });
        fxResultHost.textContent = `Rate ${val(values, "fxFrom")}/${val(values, "fxTo")} stored for ${val(values, "fxDate")}.`;
      } else if (action === "revalue") {
        const result = await api<Rec>("/api/fx/revalue", {
          method: "POST",
          body: { asOf: val(values, "fxDate"), baseCurrency: val(values, "fxTo") },
        });
        fxResultHost.textContent = `Revaluation ${String(result.asOf)} ${String(result.baseCurrency)}: ${String(result.transactions?.length ?? 0)} transaction(s).`;
      } else {
        const result = await api<Rec>(`/api/fx/consolidation?baseCurrency=${encodeURIComponent(val(values, "fxTo"))}&asOf=${encodeURIComponent(val(values, "fxDate"))}`);
        fxResultHost.textContent = `Consolidation ${String(result.baseCurrency)}: ${String(result.accountCount)} account(s).`;
      }
      clearConflictBanner();
      notify("success", "FX action completed.");
    }));
  }

  // ----------------------------------------------------- budgets & schedules
  const budgetCreateHost = h("div");
  const budgetVarianceHost = h("div", { class: "sa-table-wrap" });
  const mountBudgetForm = subledgersEnabled && canBudget;
  if (mountBudgetForm) {
    mount(budgetCreateHost, formSpec("budget-create", "Budget setup", [
      field("budgetName", "Budget name", { required: true, type: "text" }),
      field("budgetYear", "Fiscal year", { required: true, type: "integer" }),
      field("budgetAccount", "Account", { required: true, control: "select", options: accountOptions() }),
      field("budgetPeriod", "Period", { required: true, type: "fiscal-period" }),
      field("budgetAmount", "Amount", { required: true, type: "text" }),
      field("budgetAction", "Action", { required: true, control: "select", options: ["create", "set-amount", "variance"] }),
      field("budgetId", "Existing budget id", { type: "text" }),
    ]), { budgetName: "FY2026 Budget", budgetYear: "2026", budgetAccount: accountOptions()[0] ?? "1010", budgetPeriod: "2026-01", budgetAmount: "100.00", budgetAction: "create", budgetId: "" }, "Save budget", withConflict(async () => { await loadBudgets(); }, async (values) => {
      const action = val(values, "budgetAction");
      if (action === "create") {
        const result = await api<{ budget: Rec }>("/api/budgets", {
          method: "POST",
          body: { name: val(values, "budgetName"), fiscalYear: Number(val(values, "budgetYear")) },
        });
        notify("success", `Budget ${result.budget.name} created.`);
      } else if (action === "set-amount") {
        const id = val(values, "budgetId");
        if (!id) throw new Error("Enter an existing budget id to set an amount.");
        await api(`/api/budgets/${encodeURIComponent(id)}/amounts`, {
          method: "POST",
          body: {
            accountId: val(values, "budgetAccount"),
            period: val(values, "budgetPeriod"),
            amount: val(values, "budgetAmount"),
          },
        });
        notify("success", "Budget amount saved.");
      } else {
        const id = val(values, "budgetId");
        if (!id) throw new Error("Enter an existing budget id to view variance.");
        const result = await api<Rec>(`/api/budgets/${encodeURIComponent(id)}/variance`);
        renderTableHost(budgetVarianceHost, [
          { name: "account", label: "Account" },
          { name: "period", label: "Period" },
          { name: "budget", label: "Budget" },
          { name: "actual", label: "Actual" },
          { name: "variance", label: "Variance" },
        ], (result.rows ?? []).map((row: Rec, index: number) => ({
          id: `${row.accountId}-${row.period}-${index}`,
          account: `${row.code ?? ""} ${row.name}`.trim(),
          period: row.period,
          budget: formatRational(row.budget, 2),
          actual: formatRational(row.actual, 2),
          variance: formatRational(row.variance, 2),
        })), "No variance rows.");
        notify("success", "Budget vs actual loaded.");
      }
      clearConflictBanner();
      await loadBudgets();
    }));
  }
  const scheduledCreateHost = h("div");
  const mountScheduledForm = subledgersEnabled && advancedGlEnabled && canBudget;
  if (mountScheduledForm) {
    mount(scheduledCreateHost, formSpec("scheduled-create", "Recurring journal", [
      field("scheduleName", "Name", { required: true, type: "text" }),
      field("scheduleFrequency", "Frequency", { required: true, control: "select", options: ["monthly", "weekly", "daily", "yearly"] }),
      field("scheduleStart", "Start date", { required: true, inputType: "date", type: "date-iso" }),
      field("scheduleTemplate", "Template JSON", { required: true, control: "textarea", type: "text" }),
      field("scheduleRunAsOf", "Run due through date", { inputType: "date", type: "date-iso" }),
      field("scheduleAction", "Action", { required: true, control: "select", options: ["create", "run"] }),
    ]), {
      scheduleName: "Monthly rent",
      scheduleFrequency: "monthly",
      scheduleStart: new Date().toISOString().slice(0, 10),
      scheduleTemplate: JSON.stringify({
        currencyId: ctx.session.baseCurrencyId ?? "",
        description: "Monthly rent",
        splits: [
          { account: "5100", value: "50.00" },
          { account: "1010", value: "-50.00" },
        ],
      }),
      scheduleRunAsOf: new Date().toISOString().slice(0, 10),
      scheduleAction: "create",
    }, "Run schedule action", withConflict(async () => { await loadBudgets(); }, async (values) => {
      if (val(values, "scheduleAction") === "create") {
        await api("/api/scheduled", {
          method: "POST",
          body: {
            name: val(values, "scheduleName"),
            frequency: val(values, "scheduleFrequency"),
            startDate: val(values, "scheduleStart"),
            template: JSON.parse(val(values, "scheduleTemplate") || "{}"),
          },
        });
        notify("success", "Recurring journal created.");
      } else {
        const result = await api<{ runs: Rec[] }>("/api/scheduled/run", {
          method: "POST",
          body: { asOf: val(values, "scheduleRunAsOf") },
        });
        notify("success", `Executed ${result.runs.length} scheduled occurrence(s).`);
      }
      clearConflictBanner();
      await loadBudgets();
    }));
  }

  // ----------------------------------------------------------------------- AI
  const aiIngestHost = h("div");
  const aiReviewHost = h("div");
  const aiQaHost = h("div");
  const aiQaResult = h("p", { class: "sa-muted", role: "status" });
  const aiBlockEnabled = subledgersEnabled && aiEnabled;
  const mountAiIngest = aiBlockEnabled && canAiManage;
  if (mountAiIngest) {
    mount(aiIngestHost, formSpec("ai-ingest", "AI document ingestion", [
      field("aiFilename", "Filename", { required: true, type: "text" }),
      field("aiMimeType", "MIME type", { type: "text" }),
      field("aiContent", "Document text", { required: true, control: "textarea", type: "text" }),
    ]), {
      aiFilename: "receipt.txt",
      aiMimeType: "text/plain",
      aiContent: "Vendor: Acme Supplies\nDate: 2026-03-05\nTotal: 25.00\nAccount: 5100",
    }, "Create AI proposal", withConflict(async () => { await loadAi(); }, async (values) => {
      await api("/api/ai/ingest", {
        method: "POST",
        body: {
          filename: val(values, "aiFilename"),
          mimeType: val(values, "aiMimeType") || "text/plain",
          content: val(values, "aiContent"),
        },
      });
      clearConflictBanner();
      notify("success", "AI proposal queued for human review.");
      await loadAi();
    }));
  }
  const mountAiReview = aiBlockEnabled && canAiApprove;
  if (mountAiReview) {
    mount(aiReviewHost, formSpec("ai-review", "Review AI proposal", [
      field("aiProposalId", "Proposal id", { required: true, type: "text" }),
      field("aiDecision", "Decision", { required: true, control: "select", options: ["approve", "reject"] }),
      field("aiPost", "Post approved proposal to GL", { control: "select", options: ["false", "true"] }),
    ]), { aiProposalId: "", aiDecision: "approve", aiPost: "false" }, "Submit review", withConflict(async () => { await loadAi(); }, async (values) => {
      const id = val(values, "aiProposalId");
      const decision = val(values, "aiDecision");
      if (decision === "approve") {
        await api(`/api/ai/proposals/${encodeURIComponent(id)}/approve`, {
          method: "POST",
          body: { post: toBool(val(values, "aiPost")) },
        });
      } else {
        await api(`/api/ai/proposals/${encodeURIComponent(id)}/reject`, { method: "POST", body: {} });
      }
      clearConflictBanner();
      notify("success", `AI proposal ${decision}d.`);
      await refreshAll();
    }));
  }
  const mountAiQa = aiBlockEnabled && canAiRead;
  if (mountAiQa) {
    mount(aiQaHost, formSpec("ai-qa", "Financial Q&A / month-end checklist", [
      field("aiQuestion", "Question", { required: true, control: "textarea", type: "text" }),
      field("aiAsOf", "Checklist as of", { inputType: "date", type: "date-iso" }),
      field("aiQaAction", "Action", { required: true, control: "select", options: ["ask", "checklist"] }),
    ]), { aiQuestion: "What is cash balance?", aiAsOf: new Date().toISOString().slice(0, 10), aiQaAction: "ask" }, "Ask / run checklist", async (values) => {
      try {
        if (val(values, "aiQaAction") === "ask") {
          const result = await api<Rec>("/api/ai/qa", { method: "POST", body: { question: val(values, "aiQuestion") } });
          aiQaResult.textContent = String(result.answer);
        } else {
          const result = await api<Rec>(`/api/ai/checklist?asOf=${encodeURIComponent(val(values, "aiAsOf"))}`);
          renderTableHost(checklistHost, [
            { name: "label", label: "Check" },
            { name: "status", label: "Status" },
            { name: "count", label: "Count" },
            { name: "detail", label: "Detail" },
          ], (result.items ?? []).map((item: Rec, index: number) => ({ ...item, id: item.id ?? `item-${index}` })), "Checklist empty.");
        }
      } catch (error) {
        if (isConflictError(error)) {
          await ctx.resync(error, async () => {});
          return;
        }
        notify("error", errorMessage(error));
      }
    });
  }

  const subscriptions = (subledgersEnabled ? ["subledger"] : [])
    .concat(aiBlockEnabled ? ["ai"] : [])
    .map((entityType) =>
      ctx.subscribePush ? ctx.subscribePush(entityType, () => { void refreshAll(); }) : () => undefined,
    );
  ctx.onCleanup(() => {
    for (const unsubscribe of subscriptions) unsubscribe();
  });

  const sections: HTMLElement[] = [];
  if (subledgersEnabled && canReportRead) {
    sections.push(
      sectionHost(
        "Customers and vendors",
        mountCustomerForm ? customerFormHost : null,
        customersHost,
        mountVendorForm ? vendorFormHost : null,
        vendorsHost,
      ),
      sectionHost(
        "Invoices and bills",
        mountInvoiceForm ? invoiceFormHost : null,
        mountInvoiceAction ? invoiceActionHost : null,
        mountPaymentForm ? paymentFormHost : null,
        invoicesHost,
      ),
      sectionHost("Bank reconciliation", mountBankImport ? bankImportHost : null, mountBankReconcile ? bankReconcileHost : null, statementsHost),
      sectionHost(
        "Budgets, dimensions and scheduled journals",
        mountBudgetForm ? budgetCreateHost : null,
        budgetsHost,
        mountBudgetForm ? budgetVarianceHost : null,
        mountScheduledForm ? scheduledCreateHost : null,
        advancedGlEnabled ? scheduledHost : null,
      ),
    );
  }
  if (subledgersEnabled && advancedGlEnabled && canFx) {
    sections.push(sectionHost("Multi-currency FX", fxHost, fxResultHost));
  }
  if (aiBlockEnabled && canAiRead) {
    sections.push(
      sectionHost(
        "AI proposals, Q&A and month-end checklist",
        mountAiIngest ? aiIngestHost : null,
        mountAiReview ? aiReviewHost : null,
        proposalsHost,
        mountAiQa ? aiQaHost : null,
        mountAiQa ? aiQaResult : null,
        mountAiQa ? checklistHost : null,
      ),
    );
  }
  replaceChildren(root, ...sections);
  void refreshAll();
  return { element: root };
}
