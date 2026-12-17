// SPDX-License-Identifier: MIT
// Focused Planning & Treasury workbenches: Bank Reconciliation, Budgets &
// Dimensions, Scheduled Journals, Multi-Currency FX, plus the optional AI
// review screen. Uses generated sure-factor forms/tables/approval banners and
// sure-ui h() with real record pickers (no raw JSON/ID inputs in normal flows).

import { h, replaceChildren } from "@shing.wong/sure-ui";
import renderForm from "./generated/form.ts";
import renderTable from "./generated/data-table.ts";
import renderApprovalBanner from "./generated/approval-banner.ts";
import { api } from "./api.ts";
import {
  canAiApprove,
  canAiManage,
  canAiRead,
  canBankManage,
  canBudgetManage,
  canDimensionManage,
  canFxManage,
  canReportRead,
  canScheduledManage,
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
  toBool,
  val,
} from "./helpers.ts";
import {
  accountOptions,
  contactOptions,
  currencyOptions,
  formSpec,
  handleActionError,
  loadCurrencies,
  makeOptions,
  todayIso,
  type OptionSet,
  type Rec,
} from "./workbench.ts";
import { subRat, wireOf, parseDecimal, RAT_ZERO, decimalsForFraction, formatRatFixed } from "./rational.ts";
import { renderJournalLines, type JournalLineDraft, type JournalLinesController } from "./journal-lines.ts";
import type { ScreenContext, ScreenHandle } from "./screens.ts";

type FormCtrl = ReturnType<typeof mountForm>;

function errorWithCode(error: unknown): string {
  if (error && typeof error === "object" && "code" in error) {
    const code = String((error as { code?: unknown }).code ?? "");
    const message = errorMessage(error);
    return code ? `${code}: ${message}` : message;
  }
  return errorMessage(error);
}

function activeAccounts(ctx: ScreenContext): Rec[] {
  return ((ctx.stores.accounts.items as Rec[]) ?? []).filter((account) => !account.archived);
}

// -------------------------------------------------------------------- bank
export function bankScreen(ctx: ScreenContext): ScreenHandle {
  const root = h("div", { class: "sa-screen" });
  if (!canSubledgers(ctx.session) || !canReportRead(ctx.session)) {
    replaceChildren(root, muted("This role or module cannot read bank reconciliation."));
    return { element: root };
  }
  const manage = canBankManage(ctx.session);
  const filterHost = h("div");
  const importHost = h("div");
  const reconcileHost = h("div");
  const summaryHost = h("h3");
  const statementsHost = h("div", { class: "sa-table-wrap" });
  const detailHost = h("div");
  const sessionsHost = h("div", { class: "sa-table-wrap" });
  const rulesHost = h("div", { class: "sa-table-wrap" });
  let statements: Rec[] = [];
  let sessions: Rec[] = [];
  let rules: Rec[] = [];
  let accounts: Rec[] = [];
  let currenciesById = new Map<string, Rec>();
  let accountSet = makeOptions([], (item) => `${item.code ? `${item.code} ` : ""}${item.name}`, (item) => String(item.id));
  let selectedStatementId: string | null = null;
  let filterValues: Record<string, string> = { account: "All accounts", status: "All statuses", q: "" };
  let importCtrl: FormCtrl | null = null;
  let reconcileCtrl: FormCtrl | null = null;
  let loadSeq = 0;
  let disposed = false;

  const accountLabel = (id: unknown): string => {
    const account = accounts.find((item) => String(item.id) === String(id));
    return account ? `${account.code ? `${account.code} ` : ""}${account.name}` : String(id ?? "");
  };
  const accountDecimals = (accountId: unknown): number => {
    const account = accounts.find((item) => String(item.id) === String(accountId));
    return decimalsForFraction(currenciesById.get(String(account?.commodityId ?? ""))?.fraction);
  };
  const fmtMoney = (value: unknown, accountId: unknown): string => {
    if (!value) return "";
    try {
      const record = value as Rec;
      return formatRatFixed({ n: BigInt(record.num), d: BigInt(record.denom) }, accountDecimals(accountId));
    } catch {
      return formatRational(value as never, accountDecimals(accountId));
    }
  };
  const statementOptions = (): { options: string[]; resolve: (label: string) => string } => {
    const labels = new Map<string, string>();
    const used = new Set<string>();
    for (const statement of statements) {
      const base = `${String(statement.filename)} — ${String(statement.sourceFormat)} — ${String(statement.status)}`;
      let label = base;
      let suffix = 2;
      while (used.has(label)) {
        label = `${base} (${suffix})`;
        suffix += 1;
      }
      used.add(label);
      labels.set(label, String(statement.id));
    }
    return { options: ["Select statement", ...labels.keys()], resolve: (label) => (label === "Select statement" ? "" : labels.get(label) ?? "") };
  };
  const sessionOptions = (): { options: string[]; resolve: (label: string) => string } => {
    const labels = new Map<string, string>();
    const used = new Set<string>();
    for (const session of sessions) {
      const statement = statements.find((entry) => String(entry.id) === String(session.statementId));
      const base = `${accountLabel(session.accountId)}${statement ? ` · ${String(statement.filename)}` : ""} — ${String(session.status)}`;
      let label = base;
      let suffix = 2;
      while (used.has(label)) {
        label = `${base} (${suffix})`;
        suffix += 1;
      }
      used.add(label);
      labels.set(label, String(session.id));
    }
    return { options: ["Select session", ...labels.keys()], resolve: (label) => (label === "Select session" ? "" : labels.get(label) ?? "") };
  };

  const loadAll = async (): Promise<void> => {
    const seq = ++loadSeq;
    try {
      const params = new URLSearchParams({ limit: "200" });
      const accountLabelValue = filterValues.account ?? "All accounts";
      if (!accountLabelValue.startsWith("All ")) {
        const accountId = accountSet.resolve(accountLabelValue);
        if (accountId) params.set("accountId", accountId);
      }
      if (filterValues.status && filterValues.status !== "All statuses") params.set("status", filterValues.status);
      if (filterValues.q) params.set("q", filterValues.q);
      const [statementData, sessionData, ruleData] = await Promise.all([
        api<{ statements: Rec[] }>(`/api/bank/statements?${params.toString()}`),
        api<{ sessions: Rec[] }>("/api/bank/sessions"),
        api<{ rules: Rec[] }>("/api/bank/rules").catch(() => ({ rules: [] })),
      ]);
      if (disposed || seq !== loadSeq) return;
      statements = statementData.statements ?? [];
      sessions = sessionData.sessions ?? [];
      rules = ruleData.rules ?? [];
      renderStatements();
      renderDetail();
      renderSessionsAndRules();
      renderReconcileForm();
    } catch (error) {
      if (disposed || seq !== loadSeq) return;
      notify("error", errorWithCode(error));
    }
  };

  const renderStatements = (): void => {
    const rows = statements.map((statement) => {
      const lines = Array.isArray(statement.lines) ? statement.lines : [];
      const matched = lines.filter((line: Rec) => line.reconcileState === "matched").length;
      const unmatched = lines.filter((line: Rec) => line.reconcileState === "unmatched").length;
      return {
        id: statement.id,
        filename: statement.filename,
        account: accountLabel(statement.accountId),
        format: statement.sourceFormat,
        status: statusBadge(statement.status),
        period: `${statement.statementStart ?? "—"} → ${statement.statementEnd ?? "—"}`,
        lines: `${lines.length} (${matched} matched, ${unmatched} unmatched)`,
        ending: fmtMoney(statement.endingBalance, statement.accountId),
      };
    });
    replaceChildren(
      statementsHost,
      renderTable({
        columns: [
          { name: "filename", label: "Statement" },
          { name: "account", label: "Account" },
          { name: "format", label: "Format" },
          { name: "status", label: "Status" },
          { name: "period", label: "Statement period" },
          { name: "lines", label: "Lines" },
          { name: "ending", label: "Ending balance" },
        ],
        rows,
        idKey: "id",
        selectedId: selectedStatementId,
        emptyText: "No bank statements imported.",
        onRowClick: (row: Rec) => {
          selectedStatementId = String(row.id);
          renderStatements();
          renderDetail();
        },
      }) as HTMLElement,
    );
    summaryHost.textContent = `${statements.length} statement(s) · ${sessions.filter((session) => session.status === "open").length} open reconciliation session(s).`;
  };

  const renderDetail = (): void => {
    const statement = statements.find((entry) => String(entry.id) === selectedStatementId) ?? null;
    if (!statement) {
      replaceChildren(detailHost, muted("Select an imported statement to inspect lines and run matching/reconciliation."));
      return;
    }
    const lines = Array.isArray(statement.lines) ? statement.lines : [];
    const rows = lines.map((line: Rec) => ({
      id: line.id,
      lineNo: String(line.lineNo),
      postDate: line.postDate,
      description: line.description ?? "",
      reference: line.reference ?? "",
      fitid: line.fitid ?? "",
      amount: fmtMoney(line.amount, statement.accountId),
      state: statusBadge(line.reconcileState),
    }));
    const actions = manage
      ? [
          { id: "match", label: "Match candidates now", kind: "approve" },
          { id: "start-session", label: "Start reconciliation session", kind: "neutral" },
          { id: "clear", label: "Clear selection", kind: "neutral" },
        ]
      : [{ id: "clear", label: "Clear selection", kind: "neutral" }];
    replaceChildren(
      detailHost,
      renderApprovalBanner({
        title: `Statement ${String(statement.filename)}`,
        message: `${accountLabel(statement.accountId)} · ${String(statement.sourceFormat)} · ${String(statement.statementStart ?? "—")} → ${String(statement.statementEnd ?? "—")} · ${lines.length} lines`,
        status: statement.status === "reconciled" ? "approved" : "pending",
        requester: `Beginning ${fmtMoney(statement.beginningBalance, statement.accountId)} · ending ${fmtMoney(statement.endingBalance, statement.accountId)} · version ${statement.version}`,
        actions,
        onAction: async (actionId: string) => {
          if (actionId === "clear") {
            selectedStatementId = null;
            renderStatements();
            renderDetail();
            return;
          }
          if (!manage) return;
          try {
            if (actionId === "match") {
              await api(`/api/bank/statements/${encodeURIComponent(String(statement.id))}/match`, { method: "POST", body: {} });
              notify("success", "Bank statement matching completed.");
            } else if (actionId === "start-session") {
              await api("/api/bank/sessions", {
                method: "POST",
                body: { accountId: statement.accountId, statementId: statement.id },
              });
              notify("success", "Reconciliation session started.");
            }
            clearConflictBanner();
            await loadAll();
          } catch (error) {
            await handleActionError(ctx, error, async () => {
              await loadAll();
            });
          }
        },
      }),
      h(
        "div",
        { class: "sa-table-wrap" },
        renderTable({
          columns: [
            { name: "lineNo", label: "#" },
            { name: "postDate", label: "Date" },
            { name: "description", label: "Description" },
            { name: "reference", label: "Reference" },
            { name: "fitid", label: "FITID" },
            { name: "amount", label: "Amount" },
            { name: "state", label: "State" },
          ],
          rows,
          idKey: "id",
          emptyText: "No statement lines.",
        }) as HTMLElement,
      ),
    );
  };

  const renderSessionsAndRules = (): void => {
    replaceChildren(
      sessionsHost,
      renderTable({
        columns: [
          { name: "account", label: "Account" },
          { name: "status", label: "Status" },
          { name: "startedBy", label: "Started by" },
          { name: "startedAt", label: "Started" },
          { name: "difference", label: "Difference" },
        ],
        rows: sessions.map((session) => ({
          id: session.id,
          account: accountLabel(session.accountId),
          status: statusBadge(session.status),
          startedBy: session.startedBy ?? "",
          startedAt: session.startedAt ?? "",
          difference: fmtMoney(session.difference, session.accountId),
        })),
        idKey: "id",
        emptyText: "No reconciliation sessions.",
      }) as HTMLElement,
    );
    replaceChildren(
      rulesHost,
      renderTable({
        columns: [
          { name: "name", label: "Rule" },
          { name: "matchField", label: "Match field" },
          { name: "pattern", label: "Pattern" },
          { name: "account", label: "Account" },
          { name: "priority", label: "Priority" },
        ],
        rows: rules.map((rule) => ({
          id: rule.id,
          name: rule.name,
          matchField: rule.matchField ?? "description",
          pattern: rule.pattern,
          account: accountLabel(rule.accountId),
          priority: String(rule.priority ?? ""),
        })),
        idKey: "id",
        emptyText: "No bank rules defined.",
      }) as HTMLElement,
    );
  };

  const renderReconcileForm = (): void => {
    if (!manage) {
      replaceChildren(reconcileHost, muted("Bank import and reconciliation require bookkeeper, controller or company_owner."));
      reconcileCtrl = null;
      return;
    }
    const statementsPick = statementOptions();
    const sessionsPick = sessionOptions();
    const current = reconcileCtrl?.getValues();
    const previousStatement = current?.matchStatement ?? "Select statement";
    const previousSession = current?.completeSession ?? "Select session";
    const previousAccount = current?.matchAccount ?? accountSet.options[0] ?? "";
    // Preserve choices only while they still exist in the refreshed pickers.
    reconcileCtrl = mountForm(reconcileHost, renderForm, formSpec("bank-reconcile", "Match and reconcile", [
      field("matchStatement", "Bank statement", { required: true, control: "select", options: statementsPick.options }),
      field("matchAction", "Action", { required: true, control: "select", options: ["match", "start-session", "complete-session"] }),
      field("matchAccount", "Account for session", { required: true, control: "select", options: accountSet.options }),
      field("completeSession", "Reconciliation session to complete", { control: "select", options: sessionsPick.options }),
    ]), {
      initial: {
        matchStatement: statementsPick.options.includes(previousStatement) ? previousStatement : statementsPick.options[0]!,
        matchAction: current?.matchAction || "match",
        matchAccount: accountSet.options.includes(previousAccount) ? previousAccount : accountSet.options[0] || "",
        completeSession: sessionsPick.options.includes(previousSession) ? previousSession : sessionsPick.options[0]!,
      },
      submitLabel: "Run reconciliation action",
      onSubmit: async (values) => {
        const action = val(values, "matchAction");
        try {
          if (action === "match") {
            const statementId = statementsPick.resolve(val(values, "matchStatement"));
            if (!statementId) throw new Error("Choose a bank statement to match.");
            await api(`/api/bank/statements/${encodeURIComponent(statementId)}/match`, { method: "POST", body: {} });
          } else if (action === "start-session") {
            const statementId = statementsPick.resolve(val(values, "matchStatement"));
            const accountId = accountSet.resolve(val(values, "matchAccount"));
            if (!accountId) throw new Error("Choose an account for the reconciliation session.");
            await api("/api/bank/sessions", {
              method: "POST",
              body: { accountId, ...(statementId ? { statementId } : {}) },
            });
          } else {
            const sessionId = sessionsPick.resolve(val(values, "completeSession"));
            if (!sessionId) throw new Error("Choose a reconciliation session to complete.");
            await api(`/api/bank/sessions/${encodeURIComponent(sessionId)}/complete`, { method: "POST", body: {} });
          }
          clearConflictBanner();
          notify("success", "Reconciliation action completed.");
          await loadAll();
        } catch (error) {
          if (isConflictError(error)) {
            await ctx.resync(error, async () => {
              await loadAll();
            });
            return;
          }
          throw new Error(errorWithCode(error));
        }
      },
    });
  };

  const mountImport = (): void => {
    if (!manage) {
      replaceChildren(importHost, muted("Bank statement import requires bookkeeper, controller or company_owner."));
      importCtrl = null;
      return;
    }
    if (importCtrl) return;
    const defaultAccount = accountSet.options.find((label) => label.includes("1010")) ?? accountSet.options[0] ?? "";
    importCtrl = mountForm(importHost, renderForm, formSpec("bank-import", "Import bank statement", [
      field("bankAccount", "Bank account", { required: true, control: "select", options: accountSet.options }),
      field("bankFilename", "Filename", { required: true, type: "text", placeholder: "statement.csv" }),
      field("bankFormat", "Format", { required: true, control: "select", options: ["csv", "ofx", "qfx", "qif", "mt940"] }),
      field("bankContent", "Statement content (CSV/OFX/QIF/MT940)", { required: true, control: "textarea", type: "text" }),
    ]), {
      initial: {
        bankAccount: defaultAccount,
        bankFilename: "statement.csv",
        bankFormat: "csv",
        bankContent: "Date,Description,Amount,Reference\n2026-01-15,Deposit,100.00,REF1",
      },
      submitLabel: "Import statement",
      onSubmit: async (values) => {
        const accountId = accountSet.resolve(val(values, "bankAccount"));
        if (!accountId) throw new Error("Choose the bank account for this statement.");
        try {
          await api("/api/bank/import", {
            method: "POST",
            body: {
              accountId,
              filename: val(values, "bankFilename"),
              format: val(values, "bankFormat"),
              content: val(values, "bankContent"),
            },
          });
          clearConflictBanner();
          notify("success", "Bank statement imported.");
          await loadAll();
        } catch (error) {
          if (isConflictError(error)) {
            await ctx.resync(error, async () => {
              await loadAll();
            });
            return;
          }
          throw new Error(errorWithCode(error));
        }
      },
    });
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
  const unsubscribeAccounts = ctx.stores.accounts.subscribe(() => {
    accounts = activeAccounts(ctx);
    accountSet = accountOptions(accounts);
    renderReconcileForm();
  });
  ctx.onCleanup(unsubscribeAccounts);

  replaceChildren(
    root,
    section("Bank reconciliation", muted("Import CSV/OFX/QFX/QIF/MT940 statements, match candidates and manage reconciliation sessions with account/statement pickers."), summaryHost, filterHost, statementsHost, detailHost),
    section("Import statement", importHost),
    section("Match and reconcile", reconcileHost),
    section("Reconciliation sessions", sessionsHost),
    section("Bank rules", rulesHost),
  );
  void (async () => {
    accounts = activeAccounts(ctx);
    accountSet = accountOptions(accounts);
    try {
      const loaded = await loadCurrencies(ctx);
      currenciesById = new Map(loaded.currencies.map((currency) => [String(currency.id), currency]));
    } catch {
      currenciesById = new Map();
    }
    mountForm(filterHost, renderForm, formSpec("bank-filters", "Bank statement filters", [
      field("account", "Account", { control: "select", options: ["All accounts", ...accountSet.options] }),
      field("status", "Status", { control: "select", options: ["All statuses", "imported", "reconciled", "locked"] }),
      field("q", "Search filename", { type: "text" }),
    ]), {
      initial: filterValues,
      submitLabel: "Filter statements",
      onChange: (name, value) => {
        filterValues[name] = value;
      },
      onSubmit: async (values) => {
        filterValues = { ...filterValues, ...values };
        await loadAll();
      },
    });
    mountImport();
    await loadAll();
  })();
  return { element: root };
}

// -------------------------------------------------------- budgets/dimensions
export function budgetsScreen(ctx: ScreenContext): ScreenHandle {
  const root = h("div", { class: "sa-screen" });
  if (!canSubledgers(ctx.session) || !canReportRead(ctx.session)) {
    replaceChildren(root, muted("This role or module cannot read budgets and dimensions."));
    return { element: root };
  }
  const budgetManage = canBudgetManage(ctx.session);
  const dimensionManage = canDimensionManage(ctx.session);
  const budgetFormHost = h("div");
  const varianceHost = h("div", { class: "sa-table-wrap" });
  const budgetsHost = h("div", { class: "sa-table-wrap" });
  const dimensionFormHost = h("div");
  const dimensionsHost = h("div", { class: "sa-table-wrap" });
  let budgets: Rec[] = [];
  let currencyById = new Map<string, Rec>();
  let costCenters: Rec[] = [];
  let jobs: Rec[] = [];
  let customers: Rec[] = [];
  let accounts: Rec[] = [];
  let accountSet = makeOptions([], (item) => `${item.code ? `${item.code} ` : ""}${item.name}`, (item) => String(item.id));
  let budgetSet = makeOptions([], (item) => `${item.name} (${item.fiscalYear})`, (item) => String(item.id));
  let customerSet = makeOptions([], (item) => String(item.name), (item) => String(item.id));
  let budgetCtrl: FormCtrl | null = null;
  let ccCtrl: FormCtrl | null = null;
  let jobCtrl: FormCtrl | null = null;
  let selectedBudgetId: string | null = null;
  let budgetDirty = false;
  let loadSeq = 0;
  let disposed = false;

  const loadAll = async (): Promise<void> => {
    const seq = ++loadSeq;
    try {
      const [budgetData, ccData, jobData, customerData, currencyData] = await Promise.all([
        api<{ budgets: Rec[] }>("/api/budgets"),
        api<{ costCenters: Rec[] }>("/api/dimensions/cost-centers?includeArchived=true").catch(() => ({ costCenters: [] })),
        api<{ jobs: Rec[] }>("/api/dimensions/jobs").catch(() => ({ jobs: [] })),
        api<{ customers: Rec[] }>("/api/customers?limit=500").catch(() => ({ customers: [] })),
        loadCurrencies(ctx).catch(() => ({ currencies: [] as Rec[], defaultCurrency: "USD" })),
      ]);
      if (disposed || seq !== loadSeq) return;
      currencyById = new Map(currencyData.currencies.map((currency) => [String(currency.id), currency]));
      budgets = budgetData.budgets ?? [];
      costCenters = ccData.costCenters ?? [];
      jobs = jobData.jobs ?? [];
      customers = customerData.customers ?? [];
      budgetSet = makeOptions(budgets, (item) => `${item.name} (${item.fiscalYear})`, (item) => String(item.id));
      customerSet = contactOptions(customers);
      renderBudgets();
      renderDimensions();
      renderBudgetForm();
      renderDimensionForms();
    } catch (error) {
      if (disposed || seq !== loadSeq) return;
      notify("error", errorWithCode(error));
    }
  };

  const budgetAmountDecimals = (amount: Rec, budget: Rec): number => {
    const account = accounts.find((entry) => String(entry.id) === String(amount.accountId));
    const currencyId = String(
      amount.currencyId ?? budget.currencyId ?? account?.commodityId ?? ctx.session.baseCurrencyId ?? "",
    );
    return decimalsForFraction(currencyById.get(currencyId)?.fraction);
  };

  const renderBudgets = (): void => {
    replaceChildren(
      budgetsHost,
      renderTable({
        columns: [
          { name: "name", label: "Budget" },
          { name: "fiscalYear", label: "Fiscal year" },
          { name: "status", label: "Status" },
          { name: "amountCount", label: "Amounts" },
          { name: "memo", label: "Accounts" },
        ],
        rows: budgets.map((budget) => ({
          id: budget.id,
          name: budget.name,
          fiscalYear: String(budget.fiscalYear),
          status: statusBadge(budget.status),
          amountCount: Array.isArray(budget.amounts) ? budget.amounts.length : 0,
          memo: Array.isArray(budget.amounts) && budget.amounts.length > 0
            ? budget.amounts
                .slice(0, 4)
                .map((amount: Rec) => `${String(amount.period)} ${formatRational(amount.amount, budgetAmountDecimals(amount, budget))}`)
                .join(", ") + (budget.amounts.length > 4 ? "…" : "")
            : "No amounts yet",
        })),
        idKey: "id",
        selectedId: selectedBudgetId,
        emptyText: "No budgets yet.",
        onRowClick: (row: Rec) => {
          selectedBudgetId = String(row.id);
          renderBudgets();
        },
      }) as HTMLElement,
    );
  };

  const renderDimensions = (): void => {
    const rows = [
      ...costCenters.map((item) => ({
        id: `cc-${String(item.id)}`,
        kind: "Cost center",
        code: item.code,
        name: item.name,
        detail: item.archived ? "archived" : "active",
        customer: "",
      })),
      ...jobs.map((item) => ({
        id: `job-${String(item.id)}`,
        kind: "Job",
        code: item.code,
        name: item.name,
        detail: item.status ?? "active",
        customer: "",
      })),
    ];
    replaceChildren(
      dimensionsHost,
      renderTable({
        columns: [
          { name: "kind", label: "Dimension" },
          { name: "code", label: "Code" },
          { name: "name", label: "Name" },
          { name: "detail", label: "Status" },
        ],
        rows,
        idKey: "id",
        emptyText: "No cost centers or jobs yet.",
      }) as HTMLElement,
    );
  };

  const renderBudgetForm = (force = false): void => {
    if (budgetCtrl && budgetDirty && !force) return;
    if (!budgetManage) {
      const current = budgetCtrl?.getValues();
      const options = budgetSet.options.length > 0 ? budgetSet.options : [];
      budgetCtrl = mountForm(budgetFormHost, renderForm, formSpec("budget-variance-ro", "Budget variance (read-only)", [
        field("budgetAction", "Action", { required: true, control: "select", options: ["variance"] }),
        field("budgetId", "Existing budget", { control: "select", options: ["Select budget", ...options] }),
      ]), {
        initial: {
          budgetAction: "variance",
          budgetId: current?.budgetId && options.some((label) => label === current.budgetId)
            ? current.budgetId
            : options[0] ?? "Select budget",
        },
        submitLabel: "View variance",
        onChange: () => {
          budgetDirty = true;
        },
        onSubmit: async (values) => {
          budgetDirty = false;
          const budgetLabel = val(values, "budgetId");
          const budgetId = budgetLabel === "Select budget" ? "" : budgetSet.resolve(budgetLabel);
          if (!budgetId) throw new Error("Choose an existing budget to view variance.");
          try {
            const result = await api<Rec>(`/api/budgets/${encodeURIComponent(budgetId)}/variance`);
            renderVariance(result);
            notify("success", "Budget vs actual loaded.");
          } catch (error) {
            throw new Error(errorWithCode(error));
          }
        },
      });
      return;
    }
    const current = budgetCtrl?.getValues();
    budgetCtrl = mountForm(budgetFormHost, renderForm, formSpec("budget-setup", "Budget setup", [
      field("budgetAction", "Action", { required: true, control: "select", options: ["create", "set-amount", "variance"] }),
      field("budgetName", "Budget name", { type: "text" }),
      field("budgetYear", "Fiscal year", { inputType: "number", type: "integer" }),
      field("budgetId", "Existing budget", { control: "select", options: ["Select budget", ...budgetSet.options] }),
      field("budgetAccount", "Account", { control: "select", options: accountSet.options }),
      field("budgetPeriod", "Period", { type: "fiscal-period", placeholder: "2026-01" }),
      field("budgetAmount", "Amount", { type: "text", inputmode: "decimal" }),
    ]), {
      initial: {
        budgetAction: current?.budgetAction || "create",
        budgetName: current?.budgetName || "FY Budget",
        budgetYear: current?.budgetYear || String(new Date().getUTCFullYear()),
        budgetId: current?.budgetId && budgetSet.options.some((label) => label === current.budgetId)
          ? current.budgetId
          : "Select budget",
        budgetAccount: current?.budgetAccount && accountSet.options.includes(current.budgetAccount)
          ? current.budgetAccount
          : accountSet.options[0] || "",
        budgetPeriod: current?.budgetPeriod || `${new Date().getUTCFullYear()}-01`,
        budgetAmount: current?.budgetAmount || "100.00",
      },
      submitLabel: "Save budget",
      onChange: () => {
        budgetDirty = true;
      },
      onSubmit: async (values) => {
        budgetDirty = false;
        const action = val(values, "budgetAction");
        const budgetLabel = val(values, "budgetId");
        const budgetId = budgetLabel === "Select budget" ? "" : budgetSet.resolve(budgetLabel);
        try {
          if (action === "create") {
            const year = Number(val(values, "budgetYear") || new Date().getUTCFullYear());
            if (!Number.isInteger(year)) throw new Error("Fiscal year must be an integer.");
            const result = await api<{ budget: Rec }>("/api/budgets", {
              method: "POST",
              body: { name: val(values, "budgetName") || "Budget", fiscalYear: year },
            });
            selectedBudgetId = String(result.budget?.id ?? "") || selectedBudgetId;
            notify("success", `Budget ${String(result.budget?.name ?? "")} created.`);
          } else if (action === "set-amount") {
            if (!budgetId) throw new Error("Choose an existing budget.");
            const accountId = accountSet.resolve(val(values, "budgetAccount"));
            if (!accountId) throw new Error("Choose an account for the budget amount.");
            await api(`/api/budgets/${encodeURIComponent(budgetId)}/amounts`, {
              method: "POST",
              body: {
                accountId,
                period: val(values, "budgetPeriod"),
                amount: val(values, "budgetAmount"),
              },
            });
            notify("success", "Budget amount saved.");
          } else {
            if (!budgetId) throw new Error("Choose an existing budget to view variance.");
            const result = await api<Rec>(`/api/budgets/${encodeURIComponent(budgetId)}/variance`);
            renderVariance(result);
            notify("success", "Budget vs actual loaded.");
          }
          clearConflictBanner();
          await loadAll();
        } catch (error) {
          if (isConflictError(error)) {
            await ctx.resync(error, async () => {
              await loadAll();
            });
            return;
          }
          throw new Error(errorWithCode(error));
        }
      },
    });
  };

  const renderVariance = (result: Rec): void => {
    const rows = (Array.isArray(result.rows) ? result.rows : []).map((row: Rec, index: number) => ({
      id: `${String(row.accountId ?? index)}-${String(row.period ?? "")}-${index}`,
      account: `${row.code ? `${row.code} ` : ""}${row.name ?? ""}`.trim(),
      period: row.period ?? "",
      budget: formatRatFixed({ n: BigInt(row.budget?.num ?? "0"), d: BigInt(row.budget?.denom ?? "1") }, decimalsForFraction(currencyById.get(String(row.currencyId ?? ""))?.fraction)),
      actual: formatRatFixed({ n: BigInt(row.actual?.num ?? "0"), d: BigInt(row.actual?.denom ?? "1") }, decimalsForFraction(currencyById.get(String(row.currencyId ?? ""))?.fraction)),
      variance: formatRatFixed({ n: BigInt(row.variance?.num ?? "0"), d: BigInt(row.variance?.denom ?? "1") }, decimalsForFraction(currencyById.get(String(row.currencyId ?? ""))?.fraction)),
    }));
    replaceChildren(
      varianceHost,
      renderTable({
        columns: [
          { name: "account", label: "Account" },
          { name: "period", label: "Period" },
          { name: "budget", label: "Budget" },
          { name: "actual", label: "Actual" },
          { name: "variance", label: "Variance" },
        ],
        rows,
        idKey: "id",
        emptyText: "No variance rows.",
      }) as HTMLElement,
    );
  };

  const renderDimensionForms = (): void => {
    if (!dimensionManage) {
      replaceChildren(dimensionFormHost, muted("Creating cost centers and jobs requires bookkeeper, controller or company_owner."));
      ccCtrl = null;
      jobCtrl = null;
      return;
    }
    if (ccCtrl && jobCtrl) return;
    const ccHost = h("div");
    const jobHost = h("div");
    ccCtrl = mountForm(ccHost, renderForm, formSpec("cost-center", "Cost center", [
      field("ccCode", "Code", { required: true, type: "text", maxLength: 64 }),
      field("ccName", "Name", { required: true, type: "text", maxLength: 200 }),
    ]), {
      initial: { ccCode: "", ccName: "" },
      submitLabel: "Add cost center",
      onSubmit: async (values) => {
        try {
          await api("/api/dimensions/cost-centers", {
            method: "POST",
            body: { code: val(values, "ccCode"), name: val(values, "ccName") },
          });
          notify("success", "Cost center created.");
          clearConflictBanner();
          await loadAll();
        } catch (error) {
          if (isConflictError(error)) {
            await ctx.resync(error, async () => {
              await loadAll();
            });
            return;
          }
          throw new Error(errorWithCode(error));
        }
      },
    });
    jobCtrl = mountForm(jobHost, renderForm, formSpec("job", "Job", [
      field("jobCode", "Code", { required: true, type: "text", maxLength: 64 }),
      field("jobName", "Name", { required: true, type: "text", maxLength: 200 }),
      field("jobCustomer", "Customer", { control: "select", options: ["(none)", ...customerSet.options] }),
    ]), {
      initial: { jobCode: "", jobName: "", jobCustomer: "(none)" },
      submitLabel: "Add job",
      onSubmit: async (values) => {
        try {
          const customerLabel = val(values, "jobCustomer");
          const customerId = customerLabel && customerLabel !== "(none)" ? customerSet.resolve(customerLabel) || null : null;
          await api("/api/dimensions/jobs", {
            method: "POST",
            body: { code: val(values, "jobCode"), name: val(values, "jobName"), ...(customerId ? { customerId } : {}) },
          });
          notify("success", "Job created.");
          clearConflictBanner();
          await loadAll();
        } catch (error) {
          if (isConflictError(error)) {
            await ctx.resync(error, async () => {
              await loadAll();
            });
            return;
          }
          throw new Error(errorWithCode(error));
        }
      },
    });
    replaceChildren(dimensionFormHost, h("div", { class: "sa-split-layout" }, ccHost, jobHost));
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
  const unsubscribeAccounts = ctx.stores.accounts.subscribe(() => {
    accounts = activeAccounts(ctx);
    accountSet = accountOptions(accounts);
    renderBudgetForm();
  });
  ctx.onCleanup(unsubscribeAccounts);

  replaceChildren(
    root,
    section("Budgets & Dimensions", muted("Budget setup, exact variance projections, cost centers and jobs with real account/budget pickers."), budgetsHost, varianceHost),
    section("Budget setup", budgetFormHost),
    section("Dimensions", dimensionsHost, dimensionFormHost),
  );
  void (async () => {
    accounts = activeAccounts(ctx);
    accountSet = accountOptions(accounts);
    await loadAll();
  })();
  return { element: root };
}

// --------------------------------------------------------- scheduled journals
export function scheduledScreen(ctx: ScreenContext): ScreenHandle {
  const root = h("div", { class: "sa-screen" });
  const advancedGl = Boolean(ctx.session.modules["advanced-gl"] ?? (ctx.session.modules as Rec).advancedGl);
  if (!canSubledgers(ctx.session) || !canReportRead(ctx.session) || !advancedGl) {
    replaceChildren(root, muted("Scheduled journals require the subledgers and advanced-gl modules."));
    return { element: root };
  }
  const manage = canScheduledManage(ctx.session);
  const formHost = h("div");
  const linesHost = h("div", { class: "sa-table-wrap" });
  const summaryHost = h("h3");
  const listHost = h("div", { class: "sa-table-wrap" });
  const detailHost = h("div");
  const runsHost = h("div", { class: "sa-table-wrap" });
  let scheduled: Rec[] = [];
  let runs: Rec[] = [];
  let accounts: Rec[] = [];
  let currencies: Rec[] = [];
  let currencySet = makeOptions([], (item) => String(item.mnemonic), (item) => String(item.id));
  let headerCtrl: FormCtrl | null = null;
  let lineCtrl: JournalLinesController | null = null;
  let selectedId: string | null = null;
  let loadSeq = 0;
  let disposed = false;
  let lines: JournalLineDraft[] = [
    { accountId: "", memo: "Template line", debit: "", credit: "" },
    { accountId: "", memo: "Template line", debit: "", credit: "" },
  ];

  const loadAll = async (): Promise<void> => {
    const seq = ++loadSeq;
    try {
      const [scheduledData, runsData, currencyData] = await Promise.all([
        api<{ scheduled: Rec[] }>("/api/scheduled"),
        api<{ runs: Rec[] }>("/api/scheduled/runs").catch(() => ({ runs: [] })),
        loadCurrencies(ctx),
      ]);
      if (disposed || seq !== loadSeq) return;
      scheduled = scheduledData.scheduled ?? [];
      runs = runsData.runs ?? [];
      currencies = currencyData.currencies;
      currencySet = currencyOptions(currencies);
      renderList();
      renderDetail();
      renderRuns();
      if (!headerCtrl) renderComposer();
    } catch (error) {
      if (disposed || seq !== loadSeq) return;
      notify("error", errorWithCode(error));
    }
  };

  const renderList = (): void => {
    replaceChildren(
      listHost,
      renderTable({
        columns: [
          { name: "name", label: "Schedule" },
          { name: "frequency", label: "Frequency" },
          { name: "nextDate", label: "Next run" },
          { name: "status", label: "Status" },
          { name: "memo", label: "Description" },
        ],
        rows: scheduled.map((item) => ({
          id: item.id,
          name: item.name,
          frequency: item.recurrence?.frequency ?? "",
          nextDate: item.nextDate ?? "",
          status: statusBadge(item.status),
          memo: item.template?.description ?? "",
        })),
        idKey: "id",
        selectedId,
        emptyText: "No scheduled journals yet.",
        onRowClick: (row: Rec) => {
          selectedId = String(row.id);
          renderList();
          renderDetail();
        },
      }) as HTMLElement,
    );
    summaryHost.textContent = `${scheduled.length} scheduled journal(s) · ${runs.length} recorded run(s).`;
  };

  const renderRuns = (): void => {
    replaceChildren(
      runsHost,
      renderTable({
        columns: [
          { name: "schedule", label: "Schedule" },
          { name: "runDate", label: "Run date" },
          { name: "status", label: "Status" },
          { name: "tx", label: "Journal" },
        ],
        rows: runs.map((run, index) => {
          const schedule = scheduled.find((item) => String(item.id) === String(run.scheduledId));
          return {
            id: `${String(run.scheduledId ?? "run")}-${String(run.runDate ?? index)}-${index}`,
            schedule: schedule?.name ?? String(run.scheduledId ?? ""),
            runDate: run.runDate ?? "",
            status: statusBadge(run.status),
            tx: run.txId ? "posted" : "pending",
          };
        }),
        idKey: "id",
        emptyText: "No scheduled runs recorded.",
      }) as HTMLElement,
    );
  };

  const renderDetail = (): void => {
    const item = scheduled.find((entry) => String(entry.id) === selectedId) ?? null;
    if (!item) {
      replaceChildren(detailHost, muted("Select a schedule to pause/resume it."));
      return;
    }
    const paused = item.status === "paused";
    const enabled = manage;
    replaceChildren(
      detailHost,
      renderApprovalBanner({
        title: `Schedule ${String(item.name)} · ${String(item.status)}`,
        message: `${String(item.recurrence?.frequency ?? "")} · next ${String(item.nextDate ?? "")} · version ${String(item.version ?? 1)}`,
        status: paused ? "rejected" : "approved",
        requester: `Template: ${String(item.template?.description ?? "recurring journal")}`,
        actions: [
          {
            id: paused ? "resume" : "pause",
            label: (paused ? "Resume schedule" : "Pause schedule") + (enabled ? "" : " — requires scheduled:manage"),
            kind: "neutral",
            disabled: !enabled,
          },
          { id: "clear", label: "Clear selection", kind: "neutral" },
        ],
        onAction: async (actionId: string) => {
          if (actionId === "clear") {
            selectedId = null;
            renderList();
            renderDetail();
            return;
          }
          if (!enabled) return;
          try {
            await api(`/api/scheduled/${encodeURIComponent(String(item.id))}/${actionId}`, { method: "POST", body: {} });
            notify("success", `Schedule ${actionId === "pause" ? "paused" : "resumed"}.`);
            clearConflictBanner();
            await loadAll();
          } catch (error) {
            await handleActionError(ctx, error, async () => {
              await loadAll();
            });
          }
        },
      }),
    );
  };

  const renderLines = (): void => {
    const currencyLabel = headerCtrl?.getValues().scheduleCurrency ?? currencies[0]?.mnemonic ?? ctx.session.baseCurrency ?? "USD";
    lineCtrl = renderJournalLines({
      lines,
      accounts,
      currency: String(currencyLabel),
      submitLabel: "Save schedule lines",
      onChange: (next) => {
        lines = next;
      },
      onSubmit: async (next) => {
        lines = next;
        await submitSchedule(headerCtrl?.getValues() ?? {});
      },
    });
    replaceChildren(linesHost, lineCtrl.element);
  };

  const submitSchedule = async (values: Record<string, string>): Promise<void> => {
    const action = val(values, "scheduleAction") || "create";
    try {
      if (action === "create") {
        const name = val(values, "scheduleName");
        if (!name) throw new Error("Schedule name is required.");
        const currencyId = currencySet.resolve(val(values, "scheduleCurrency"));
        if (!currencyId) throw new Error("Choose a currency for the scheduled journal template.");
        const currentLines = lineCtrl?.getLines() ?? lines;
        const splits = currentLines
          .filter((line) => line.accountId && (String(line.debit).trim() !== "" || String(line.credit).trim() !== ""))
          .map((line) => {
            const debit = parseDecimal(line.debit) ?? RAT_ZERO;
            const credit = parseDecimal(line.credit) ?? RAT_ZERO;
            const value = subRat(debit, credit);
            return { accountId: line.accountId, value: wireOf(value), ...(line.memo ? { memo: line.memo } : {}) };
          });
        const template = {
          currencyId,
          description: val(values, "scheduleDescription") || name,
          splits,
        };
        await api("/api/scheduled", {
          method: "POST",
          body: {
            name,
            frequency: val(values, "scheduleFrequency"),
            startDate: val(values, "scheduleStart"),
            template,
          },
        });
        notify("success", "Recurring journal created.");
      } else {
        const result = await api<{ runs: Rec[] }>("/api/scheduled/run", {
          method: "POST",
          body: { asOf: val(values, "scheduleRunAsOf") || todayIso() },
        });
        notify("success", `Executed ${Array.isArray(result.runs) ? result.runs.length : 0} scheduled occurrence(s).`);
        void ctx.stores.transactions.fetch().catch(() => undefined);
      }
      clearConflictBanner();
      await loadAll();
    } catch (error) {
      if (isConflictError(error)) {
        await ctx.resync(error, async () => {
          await loadAll();
        });
        return;
      }
      throw new Error(errorWithCode(error));
    }
  };

  const renderComposer = (): void => {
    if (!manage) {
      replaceChildren(formHost, muted("Scheduled journals require scheduled:manage."));
      replaceChildren(linesHost, muted("Read-only role: schedule list and runs remain visible."));
      return;
    }
    const currencyLabels = currencySet.options.length > 0 ? currencySet.options : [ctx.session.baseCurrency ?? "USD"];
    const baseCurrency = ctx.session.baseCurrency ?? "USD";
    const defaultCurrencyChoice = currencyLabels.includes(baseCurrency)
      ? baseCurrency
      : (() => {
          const found = currencies.find((currency) => String(currency.mnemonic).toUpperCase() === baseCurrency.toUpperCase());
          return found ? currencySet.labelFor(String(found.id)) || currencyLabels[0]! : currencyLabels[0]!;
        })();
    headerCtrl = mountForm(formHost, renderForm, formSpec("scheduled-composer", "Recurring journal", [
      field("scheduleName", "Name", { required: true, type: "text" }),
      field("scheduleFrequency", "Frequency", { required: true, control: "select", options: ["monthly", "weekly", "daily", "yearly"] }),
      field("scheduleStart", "Start date", { required: true, inputType: "date", type: "date-iso" }),
      field("scheduleDescription", "Template description", { type: "text" }),
      field("scheduleCurrency", "Template currency", { required: true, control: "select", options: currencyLabels }),
      field("scheduleRunAsOf", "Run due through date", { inputType: "date", type: "date-iso" }),
      field("scheduleAction", "Action", { required: true, control: "select", options: ["create", "run"] }),
    ]), {
      initial: {
        scheduleName: "Monthly rent",
        scheduleFrequency: "monthly",
        scheduleStart: todayIso(),
        scheduleDescription: "Monthly rent",
        scheduleCurrency: defaultCurrencyChoice || baseCurrency,
        scheduleRunAsOf: todayIso(),
        scheduleAction: "create",
      },
      submitLabel: "Run schedule action",
      onChange: (name, value) => {
        if (name === "scheduleCurrency") lineCtrl?.setCurrency(value);
      },
      onSubmit: async (values) => {
        await submitSchedule(values);
      },
    });
    renderLines();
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
  const unsubscribeAccounts = ctx.stores.accounts.subscribe(() => {
    accounts = activeAccounts(ctx);
    if (manage && !selectedId) renderLines();
  });
  ctx.onCleanup(unsubscribeAccounts);

  replaceChildren(
    root,
    section("Scheduled journals", muted("Recurring journal templates with real account pickers and balanced exact split lines (no raw JSON template input), plus idempotent due runs."), summaryHost, listHost, detailHost, runsHost),
    section("Recurring journal composer", formHost, linesHost),
  );
  void (async () => {
    accounts = activeAccounts(ctx);
    await loadAll();
  })();
  return { element: root };
}

// ---------------------------------------------------------------------- FX
export function fxScreen(ctx: ScreenContext): ScreenHandle {
  const root = h("div", { class: "sa-screen" });
  const advancedGl = Boolean(ctx.session.modules["advanced-gl"] ?? (ctx.session.modules as Rec).advancedGl);
  if (!canSubledgers(ctx.session) || !advancedGl || !canReportRead(ctx.session)) {
    replaceChildren(root, muted("Multi-currency FX requires the subledgers and advanced-gl modules."));
    return { element: root };
  }
  const manage = canFxManage(ctx.session);
  const formHost = h("div");
  const statusHost = h("p", { class: "sa-muted", role: "status" });
  const resultHost = h("div", { class: "sa-table-wrap" });
  let currencies: Rec[] = [];
  let currencySet = makeOptions([], (item) => String(item.mnemonic), (item) => String(item.id));
  let formCtrl: FormCtrl | null = null;
  let formDirty = false;
  let loadSeq = 0;
  let disposed = false;

  const loadCurrenciesForFx = async (): Promise<void> => {
    const seq = ++loadSeq;
    try {
      const loaded = await loadCurrencies(ctx);
      if (disposed || seq !== loadSeq) return;
      currencies = loaded.currencies;
      currencySet = currencyOptions(currencies);
    } catch {
      if (disposed || seq !== loadSeq) return;
      currencies = [{ id: ctx.session.baseCurrencyId ?? "USD", mnemonic: ctx.session.baseCurrency ?? "USD" }];
      currencySet = currencyOptions(currencies);
    }
    renderFxForm();
  };

  const runConsolidation = async (baseCurrency: string, asOf: string): Promise<void> => {
    const result = await api<Rec>(
      `/api/fx/consolidation?baseCurrency=${encodeURIComponent(baseCurrency)}&asOf=${encodeURIComponent(asOf)}`,
    );
    statusHost.textContent = `Consolidation ${String(result.baseCurrency)}: ${String(result.accountCount ?? 0)} account(s).`;
    const rows = Array.isArray(result.rows) ? result.rows : Array.isArray(result.accounts) ? result.accounts : [];
    const decimalsFor = (row: Rec): number => {
      const currency = currencies.find((entry) =>
        String(entry.mnemonic).toUpperCase() === String(row.currency ?? row.mnemonic ?? row.currencyMnemonic ?? "").toUpperCase() ||
        String(entry.id) === String(row.currency ?? row.currencyId ?? ""),
      );
      return decimalsForFraction(currency?.fraction);
    };
    if (rows.length > 0) {
      replaceChildren(
        resultHost,
        renderTable({
          columns: [
            { name: "account", label: "Account" },
            { name: "currency", label: "Currency" },
            { name: "amount", label: "Amount" },
          ],
          rows: rows.slice(0, 50).map((row: Rec, index: number) => ({
            id: `${String(row.accountId ?? index)}-${index}`,
            account: String(row.name ?? row.account ?? row.accountId ?? ""),
            currency: String(row.currency ?? row.mnemonic ?? row.currencyMnemonic ?? ""),
            amount: row.amount ? (typeof row.amount === "object" ? formatRatFixed({ n: BigInt(row.amount.num), d: BigInt(row.amount.denom) }, decimalsFor(row)) : String(row.amount)) : "",
          })),
          idKey: "id",
          emptyText: "No consolidated rows.",
        }) as HTMLElement,
      );
    } else {
      replaceChildren(resultHost);
    }
  };

  const renderFxForm = (force = false): void => {
    if (formCtrl && formDirty && !force) return;
    if (!manage) {
      const options = currencySet.options.length > 0 ? currencySet.options : [ctx.session.baseCurrency ?? "USD"];
      const current = formCtrl?.getValues();
      formCtrl = mountForm(formHost, renderForm, formSpec("fx-readonly", "FX consolidation (read-only)", [
        field("fxTo", "Base currency", { required: true, control: "select", options }),
        field("fxDate", "Date", { required: true, inputType: "date", type: "date-iso" }),
        field("fxAction", "Action", { required: true, control: "select", options: ["consolidate"] }),
      ]), {
        initial: {
          fxTo: current?.fxTo && options.includes(current.fxTo) ? current.fxTo : options.find((label) => label === (ctx.session.baseCurrency ?? "USD")) ?? options[options.length - 1] ?? "USD",
          fxDate: current?.fxDate || todayIso(),
          fxAction: "consolidate",
        },
        submitLabel: "Run consolidation",
        onChange: () => {
          formDirty = true;
        },
        onSubmit: async (values) => {
          formDirty = false;
          const toMnemonic = currencies.find((currency) => String(currency.id) === currencySet.resolve(val(values, "fxTo")))?.mnemonic;
          const toCurrency = String(toMnemonic ?? val(values, "fxTo")).toUpperCase();
          try {
            await runConsolidation(toCurrency, val(values, "fxDate"));
            clearConflictBanner();
            notify("success", "Consolidation loaded.");
          } catch (error) {
            throw new Error(errorWithCode(error));
          }
        },
      });
      return;
    }
    const options = currencySet.options.length > 0 ? currencySet.options : [ctx.session.baseCurrency ?? "USD"];
    const current = formCtrl?.getValues();
    formCtrl = mountForm(formHost, renderForm, formSpec("fx-actions", "Exchange rate / FX actions", [
      field("fxFrom", "From currency", { required: true, control: "select", options }),
      field("fxTo", "To currency", { required: true, control: "select", options }),
      field("fxRate", "Rate (exact decimal or rational)", { required: true, type: "text", inputmode: "decimal" }),
      field("fxDate", "Date", { required: true, inputType: "date", type: "date-iso" }),
      field("fxAction", "Action", { required: true, control: "select", options: ["set-rate", "revalue", "consolidate"] }),
    ]), {
      initial: {
        fxFrom: current?.fxFrom && options.includes(current.fxFrom) ? current.fxFrom : options.find((label) => label === "EUR") ?? options[0] ?? "EUR",
        fxTo: current?.fxTo && options.includes(current.fxTo) ? current.fxTo : options.find((label) => label === (ctx.session.baseCurrency ?? "USD")) ?? options[options.length - 1] ?? "USD",
        fxRate: current?.fxRate || "1.10",
        fxDate: current?.fxDate || todayIso(),
        fxAction: current?.fxAction || "set-rate",
      },
      submitLabel: "Run FX action",
      onChange: () => {
        formDirty = true;
      },
      onSubmit: async (values) => {
        formDirty = false;
        const fromMnemonic = currencies.find((currency) => String(currency.id) === currencySet.resolve(val(values, "fxFrom")))?.mnemonic;
        const toMnemonic = currencies.find((currency) => String(currency.id) === currencySet.resolve(val(values, "fxTo")))?.mnemonic;
        const fromCurrency = String(fromMnemonic ?? val(values, "fxFrom")).toUpperCase();
        const toCurrency = String(toMnemonic ?? val(values, "fxTo")).toUpperCase();
        const action = val(values, "fxAction");
        try {
          if (action === "set-rate") {
            await api("/api/fx/rates", {
              method: "POST",
              body: {
                fromCurrency,
                toCurrency,
                rate: val(values, "fxRate"),
                date: val(values, "fxDate"),
              },
            });
            statusHost.textContent = `Rate ${fromCurrency}/${toCurrency} stored for ${val(values, "fxDate")}.`;
          } else if (action === "revalue") {
            const result = await api<Rec>("/api/fx/revalue", {
              method: "POST",
              body: { asOf: val(values, "fxDate"), baseCurrency: toCurrency },
            });
            statusHost.textContent = `Revaluation ${String(result.asOf)} ${String(result.baseCurrency)}: ${Array.isArray(result.transactions) ? result.transactions.length : 0} transaction(s).`;
          } else {
            await runConsolidation(toCurrency, val(values, "fxDate"));
          }
          clearConflictBanner();
          notify("success", "FX action completed.");
        } catch (error) {
          if (isConflictError(error)) {
            await ctx.resync(error, async () => {
              await loadCurrenciesForFx();
            });
            return;
          }
          throw new Error(errorWithCode(error));
        }
      },
    });
  };

  const subscribe = ctx.subscribePush
    ? ctx.subscribePush("subledger", () => {
        void loadCurrenciesForFx();
      })
    : () => undefined;
  ctx.onCleanup(subscribe);
  ctx.onCleanup(() => {
    disposed = true;
  });

  replaceChildren(
    root,
    section(
      "Multi-Currency FX",
      muted("Exchange rate feed, unrealized/realized FX postings and exact consolidation across advanced-gl prices, using currency pickers."),
      formHost,
      statusHost,
      resultHost,
    ),
  );
  void loadCurrenciesForFx();
  return { element: root };
}

// ---------------------------------------------------------------------- AI
export function aiScreen(ctx: ScreenContext): ScreenHandle {
  const root = h("div", { class: "sa-screen" });
  if (!canSubledgers(ctx.session) || !canAiRead(ctx.session)) {
    replaceChildren(root, muted("AI workflows require the subledgers + ai modules and ai:read."));
    return { element: root };
  }
  const canManage = canAiManage(ctx.session);
  const canApprove = canAiApprove(ctx.session);
  const ingestHost = h("div");
  const reviewHost = h("div");
  const qaHost = h("div");
  const summaryHost = h("h3");
  const proposalsHost = h("div", { class: "sa-table-wrap" });
  const checklistHost = h("div", { class: "sa-table-wrap" });
  const qaAnswer = h("p", { class: "sa-muted", role: "status" });
  let proposals: Rec[] = [];
  let proposalSet = makeOptions([], (item) => `${item.skillName} — ${item.status} — ${item.proposedPayload?.contactName ?? item.proposedPayload?.description ?? item.proposedPayload?.kind ?? "proposal"}`, (item) => String(item.id));
  let reviewCtrl: FormCtrl | null = null;
  let reviewDirty = false;
  let loadSeq = 0;
  let disposed = false;

  const loadAll = async (): Promise<void> => {
    const seq = ++loadSeq;
    try {
      const data = await api<{ proposals: Rec[] }>("/api/ai/proposals");
      if (disposed || seq !== loadSeq) return;
      proposals = data.proposals ?? [];
      proposalSet = makeOptions(
        proposals,
        (item) => `${item.skillName} — ${item.status} — ${item.proposedPayload?.contactName ?? item.proposedPayload?.description ?? item.proposedPayload?.kind ?? "proposal"}`,
        (item) => String(item.id),
      );
      renderProposals();
      renderReview();
    } catch (error) {
      if (disposed || seq !== loadSeq) return;
      notify("error", errorWithCode(error));
    }
  };

  const renderProposals = (): void => {
    replaceChildren(
      proposalsHost,
      renderTable({
        columns: [
          { name: "skillName", label: "Skill" },
          { name: "status", label: "Status" },
          { name: "summary", label: "Summary" },
          { name: "confidence", label: "Confidence" },
          { name: "createdAt", label: "Created" },
        ],
        rows: proposals.map((item) => ({
          id: item.id,
          skillName: item.skillName,
          status: statusBadge(item.status),
          summary: item.proposedPayload?.contactName ?? item.proposedPayload?.description ?? item.proposedPayload?.kind ?? "",
          confidence: item.confidence ? formatRational(item.confidence, 2) : "",
          createdAt: item.createdAt ?? "",
        })),
        idKey: "id",
        emptyText: "No AI proposals yet.",
      }) as HTMLElement,
    );
    summaryHost.textContent = `${proposals.length} AI proposal(s) · ${proposals.filter((item) => item.status === "pending").length} pending human review.`;
  };

  const renderIngest = (): void => {
    if (!canManage) {
      replaceChildren(ingestHost, muted("AI ingestion/categorization requires ai:manage."));
      return;
    }
    const ingestForm = h("div");
    mountForm(ingestForm, renderForm, formSpec("ai-ingest", "AI document ingestion", [
      field("aiFilename", "Filename", { required: true, type: "text" }),
      field("aiMimeType", "MIME type", { type: "text" }),
      field("aiContent", "Document text", { required: true, control: "textarea", type: "text" }),
    ]), {
      initial: {
        aiFilename: "receipt.txt",
        aiMimeType: "text/plain",
        aiContent: "Vendor: Acme Supplies\nDate: 2026-03-05\nTotal: 25.00\nAccount: 5100",
      },
      submitLabel: "Create AI proposal",
      onSubmit: async (values) => {
        try {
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
          await loadAll();
        } catch (error) {
          if (isConflictError(error)) {
            await ctx.resync(error, async () => {
              await loadAll();
            });
            return;
          }
          throw new Error(errorWithCode(error));
        }
      },
    });
    replaceChildren(ingestHost, ingestForm);
  };

  const renderReview = (): void => {
    if (!canApprove) {
      replaceChildren(reviewHost, muted("Approving/rejecting AI proposals requires ai:approve (controller or company_owner) and verified MFA."));
      reviewCtrl = null;
      return;
    }
    if (reviewCtrl && reviewDirty) return;
    const current = reviewCtrl?.getValues();
    const previous = current?.aiProposal ?? "Select proposal";
    reviewCtrl = mountForm(reviewHost, renderForm, formSpec("ai-review", "Review AI proposal", [
      field("aiProposal", "Proposal", { required: true, control: "select", options: ["Select proposal", ...proposalSet.options] }),
      field("aiDecision", "Decision", { required: true, control: "select", options: ["approve", "reject"] }),
      field("aiPost", "Post approved proposal to GL", { control: "select", options: ["false", "true"] }),
    ]), {
      initial: {
        aiProposal: proposalSet.options.includes(previous) ? previous : "Select proposal",
        aiDecision: current?.aiDecision || "approve",
        aiPost: current?.aiPost || "false",
      },
      submitLabel: "Submit review",
      onChange: () => {
        reviewDirty = true;
      },
      onSubmit: async (values) => {
        reviewDirty = false;
        const id = proposalSet.resolve(val(values, "aiProposal"));
        if (!id) throw new Error("Choose a proposal to review.");
        const decision = val(values, "aiDecision");
        try {
          if (decision === "approve") {
            await api(`/api/ai/proposals/${encodeURIComponent(id)}/approve`, {
              method: "POST",
              body: { post: toBool(val(values, "aiPost")) },
            });
          } else {
            await api(`/api/ai/proposals/${encodeURIComponent(id)}/reject`, { method: "POST", body: {} });
          }
          clearConflictBanner();
          notify("success", `AI proposal ${decision === "approve" ? "approved" : "rejected"}.`);
          await loadAll();
          void ctx.stores.accounts.fetch().catch(() => undefined);
          void ctx.stores.transactions.fetch().catch(() => undefined);
        } catch (error) {
          if (isConflictError(error)) {
            await ctx.resync(error, async () => {
              await loadAll();
            });
            return;
          }
          throw new Error(errorWithCode(error));
        }
      },
    });
  };

  const renderQa = (): void => {
    mountForm(qaHost, renderForm, formSpec("ai-qa", "Financial Q&A / month-end checklist", [
      field("aiQuestion", "Question", { required: true, control: "textarea", type: "text" }),
      field("aiAsOf", "Checklist as of", { inputType: "date", type: "date-iso" }),
      field("aiQaAction", "Action", { required: true, control: "select", options: ["ask", "checklist"] }),
    ]), {
      initial: { aiQuestion: "What is the cash balance?", aiAsOf: todayIso(), aiQaAction: "ask" },
      submitLabel: "Ask / run checklist",
      onSubmit: async (values) => {
        try {
          if (val(values, "aiQaAction") === "ask") {
            const result = await api<Rec>("/api/ai/qa", { method: "POST", body: { question: val(values, "aiQuestion") } });
            qaAnswer.textContent = String(result.answer ?? "");
            replaceChildren(checklistHost);
          } else {
            const result = await api<Rec>(`/api/ai/checklist?asOf=${encodeURIComponent(val(values, "aiAsOf"))}`);
            replaceChildren(
              checklistHost,
              renderTable({
                columns: [
                  { name: "label", label: "Check" },
                  { name: "status", label: "Status" },
                  { name: "count", label: "Count" },
                  { name: "detail", label: "Detail" },
                ],
                rows: (result.items ?? []).map((item: Rec, index: number) => ({
                  ...item,
                  id: item.id ?? `item-${index}`,
                  status: statusBadge(item.status),
                })),
                idKey: "id",
                emptyText: "Checklist empty.",
              }) as HTMLElement,
            );
          }
        } catch (error) {
          if (isConflictError(error)) {
            await ctx.resync(error, async () => {});
            return;
          }
          notify("error", errorWithCode(error));
        }
      },
    });
  };

  const subscribe = ctx.subscribePush
    ? ctx.subscribePush("ai", () => {
        void loadAll();
      })
    : () => undefined;
  ctx.onCleanup(subscribe);
  ctx.onCleanup(() => {
    disposed = true;
  });

  replaceChildren(
    root,
    section("AI proposals", muted("Optional lazy AI workflows with human review, MFA/RBAC approval, policy-gated GL posting and read-only Q&A."), summaryHost, proposalsHost),
    section("AI document ingestion", ingestHost),
    section("Review AI proposal", reviewHost),
    section("Financial Q&A / month-end checklist", qaHost, qaAnswer, checklistHost),
  );
  renderIngest();
  renderReview();
  renderQa();
  void loadAll();
  return { element: root };
}
