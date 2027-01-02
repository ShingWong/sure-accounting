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
  contactOptions,
  consumeFormOpen,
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
import { openConfirmDialog, openFormDialog, openModalDialog, type ModalDialogControls } from "./dialogs.ts";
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
  const filterHost = h("div", { class: "sure-query-bar" });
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

  const openImportDialog = (): void => {
    if (!manage) {
      notify("error", "Bank statement import requires bookkeeper, controller or company_owner.");
      return;
    }
    const defaultAccount = accountSet.options.find((label) => label.includes("1010")) ?? accountSet.options[0] ?? "";
    void openFormDialog({
      title: "Import bank statement",
      spec: formSpec("bank-import", "Import bank statement", [
        field("bankAccount", "Bank account", { required: true, control: "select", options: accountSet.options }),
        field("bankFilename", "Filename", { required: true, type: "text", placeholder: "statement.csv or statement.qbo" }),
        field("bankFormat", "Format", { required: true, control: "select", options: ["csv", "ofx", "qfx", "qbo", "qif", "mt940"] }),
        field("bankContent", "Statement content (CSV/OFX/QFX/QBO/QIF/MT940)", { required: true, control: "textarea", type: "text" }),
      ]),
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

  const openReconcileDialog = (): void => {
    if (!manage) {
      notify("error", "Bank reconciliation requires bookkeeper, controller or company_owner.");
      return;
    }
    const statementsPick = statementOptions();
    const sessionsPick = sessionOptions();
    void openFormDialog({
      title: "Match and reconcile",
      spec: formSpec("bank-reconcile", "Match and reconcile", [
        field("matchStatement", "Bank statement", { required: true, control: "select", options: statementsPick.options }),
        field("matchAction", "Action", { required: true, control: "select", options: ["match", "start-session", "complete-session"] }),
        field("matchAccount", "Account for session", { required: true, control: "select", options: accountSet.options }),
        field("completeSession", "Reconciliation session to complete", { control: "select", options: sessionsPick.options }),
      ]),
      initial: {
        matchStatement: statementsPick.options[0]!,
        matchAction: "match",
        matchAccount: accountSet.options[0] || "",
        completeSession: sessionsPick.options[0]!,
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
        ending: numCell(fmtMoney(statement.endingBalance, statement.accountId)),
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
          { name: "lines", label: "Lines", numeric: true },
          { name: "ending", label: "Ending balance", numeric: true },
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
      amount: numCell(fmtMoney(line.amount, statement.accountId)),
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
            { name: "amount", label: "Amount", numeric: true },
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
          { name: "difference", label: "Difference", numeric: true },
        ],
        rows: sessions.map((session) => ({
          id: session.id,
          account: accountLabel(session.accountId),
          status: statusBadge(session.status),
          startedBy: session.startedBy ?? "",
          startedAt: session.startedAt ?? "",
          difference: numCell(fmtMoney(session.difference, session.accountId)),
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
          { name: "priority", label: "Priority", numeric: true },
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
    if (disposed) return;
    accounts = activeAccounts(ctx);
    accountSet = accountOptions(accounts);
    renderStatements();
    renderDetail();
    renderSessionsAndRules();
  });
  ctx.onCleanup(unsubscribeAccounts);

  const bankReconcileButton = actionButton("sa-bank-reconcile-open", "Match & Reconcile", openReconcileDialog, { disabled: true });
  const headerActions: Array<Node | null> = manage
    ? [
        actionButton("sa-bank-import-new", "+ Import Bank Statement", openImportDialog, { primary: true }),
        bankReconcileButton,
      ]
    : [];
  replaceChildren(
    root,
    screenHeader("Treasury", "Bank Reconciliation", ...headerActions),
    section(
      null,
      manage
        ? muted("Import CSV/OFX/QFX/QIF/MT940 statements, match candidates and manage reconciliation sessions from on-demand dialogs; statement/session/rule tables stay list-first.")
        : muted("Bank import and reconciliation require bookkeeper, controller or company_owner."),
      summaryHost,
      filterHost,
      statementsHost,
      detailHost,
    ),
    section("Reconciliation sessions", sessionsHost),
    section("Bank rules", rulesHost),
  );
  void (async () => {
    accounts = activeAccounts(ctx);
    accountSet = accountOptions(accounts);
    try {
      const loaded = await loadCurrencies(ctx);
      if (disposed) return;
      currenciesById = new Map(loaded.currencies.map((currency) => [String(currency.id), currency]));
    } catch {
      if (disposed) return;
      currenciesById = new Map();
    }
    if (disposed) return;
    mountForm(filterHost, renderForm, formSpec("bank-filters", "Bank statement filters", [
      field("account", "Account", { control: "select", options: ["All accounts", ...accountSet.options] }),
      field("status", "Status", { control: "select", options: ["All statuses", "imported", "reconciled", "locked"] }),
      field("q", "Search filename", { type: "text" }),
    ]), {
      initial: filterValues,
      layout: "inline",
      hideTitle: true,
      submitLabel: "Filter statements",
      onChange: (name, value) => {
        filterValues[name] = value;
      },
      onSubmit: async (values) => {
        filterValues = { ...filterValues, ...values };
        await loadAll();
      },
    });
    await loadAll();
    if (disposed) return;
    bankReconcileButton.disabled = !manage;
    if (consumeFormOpen("bank-import") && manage) openImportDialog();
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
  const readonlyHost = h("div");
  const varianceHost = h("div", { class: "sa-table-wrap" });
  const budgetsHost = h("div", { class: "sa-table-wrap" });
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
  let selectedBudgetId: string | null = null;
  let readonlyValues: Record<string, string> = {};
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
      if (!budgetManage) renderReadOnlyVariance();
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
          { name: "amountCount", label: "Amounts", numeric: true },
          { name: "memo", label: "Accounts" },
        ],
        rows: budgets.map((budget) => {
          const amountsText = Array.isArray(budget.amounts) && budget.amounts.length > 0
            ? budget.amounts
                .slice(0, 4)
                .map((amount: Rec) => `${String(amount.period)} ${formatRational(amount.amount, budgetAmountDecimals(amount, budget))}`)
                .join(", ") + (budget.amounts.length > 4 ? "…" : "")
            : "";
          return {
            id: budget.id,
            name: budget.name,
            fiscalYear: String(budget.fiscalYear),
            status: statusBadge(budget.status),
            amountCount: Array.isArray(budget.amounts) ? budget.amounts.length : 0,
            memo: amountsText ? h("span", { class: "sure-num" }, amountsText) : "No amounts yet",
          };
        }),
        idKey: "id",
        selectedId: selectedBudgetId,
        emptyText: "No budgets yet.",
        onRowClick: (row: Rec) => {
          selectedBudgetId = String(row.id);
          renderBudgets();
          if (budgetManage) openBudgetSetupDialog({ action: "set-amount", budgetId: String(row.id) });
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

  const renderVariance = (result: Rec): void => {
    const rows = (Array.isArray(result.rows) ? result.rows : []).map((row: Rec, index: number) => ({
      id: `${String(row.accountId ?? index)}-${String(row.period ?? "")}-${index}`,
      account: `${row.code ? `${row.code} ` : ""}${row.name ?? ""}`.trim(),
      period: row.period ?? "",
      budget: numCell(formatRatFixed({ n: BigInt(row.budget?.num ?? "0"), d: BigInt(row.budget?.denom ?? "1") }, decimalsForFraction(currencyById.get(String(row.currencyId ?? ""))?.fraction))),
      actual: numCell(formatRatFixed({ n: BigInt(row.actual?.num ?? "0"), d: BigInt(row.actual?.denom ?? "1") }, decimalsForFraction(currencyById.get(String(row.currencyId ?? ""))?.fraction))),
      variance: numCell(formatRatFixed({ n: BigInt(row.variance?.num ?? "0"), d: BigInt(row.variance?.denom ?? "1") }, decimalsForFraction(currencyById.get(String(row.currencyId ?? ""))?.fraction))),
    }));
    replaceChildren(
      varianceHost,
      renderTable({
        columns: [
          { name: "account", label: "Account" },
          { name: "period", label: "Period" },
          { name: "budget", label: "Budget", numeric: true },
          { name: "actual", label: "Actual", numeric: true },
          { name: "variance", label: "Variance", numeric: true },
        ],
        rows,
        idKey: "id",
        emptyText: "No variance rows.",
      }) as HTMLElement,
    );
  };

  const budgetFields = (): Array<Record<string, unknown>> => [
    field("budgetAction", "Action", { required: true, control: "select", options: ["create", "set-amount", "variance"] }),
    field("budgetName", "Budget name", { type: "text" }),
    field("budgetYear", "Fiscal year", { inputType: "number", type: "integer" }),
    field("budgetId", "Existing budget", { control: "select", options: ["Select budget", ...budgetSet.options] }),
    field("budgetAccount", "Account", { control: "select", options: accountSet.options }),
    field("budgetPeriod", "Period", { type: "fiscal-period", placeholder: "2026-01" }),
    field("budgetAmount", "Amount", { type: "text", inputMode: "decimal" }),
  ];

  const openBudgetSetupDialog = (prefill: { action?: string; budgetId?: string } = {}): void => {
    if (!budgetManage) {
      notify("error", "Budget setup requires bookkeeper, controller or company_owner.");
      return;
    }
    const chosenLabel = prefill.budgetId ? budgetSet.labelFor(prefill.budgetId) : "";
    const initial: Record<string, string> = {
      budgetAction: prefill.action || "create",
      budgetName: "FY Budget",
      budgetYear: String(new Date().getUTCFullYear()),
      budgetId: chosenLabel && budgetSet.options.includes(chosenLabel) ? chosenLabel : "Select budget",
      budgetAccount: accountSet.options[0] || "",
      budgetPeriod: `${new Date().getUTCFullYear()}-01`,
      budgetAmount: "100.00",
    };
    void openFormDialog({
      title: "Budget setup",
      spec: formSpec("budget-setup", "Budget setup", budgetFields()),
      initial,
      submitLabel: "Save budget",
      onSubmit: async (values) => {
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

  const renderReadOnlyVariance = (): void => {
    const options = budgetSet.options.length > 0 ? budgetSet.options : [];
    const current = readonlyValues;
    mountForm(readonlyHost, renderForm, formSpec("budget-variance-ro", "Budget variance (read-only)", [
      field("budgetAction", "Action", { required: true, control: "select", options: ["variance"] }),
      field("budgetId", "Existing budget", { control: "select", options: ["Select budget", ...options] }),
    ]), {
      initial: {
        budgetAction: "variance",
        budgetId: current.budgetId && options.some((label) => label === current.budgetId)
          ? current.budgetId
          : options[0] ?? "Select budget",
      },
      submitLabel: "View variance",
      onChange: (name, value) => {
        readonlyValues[name] = value;
      },
      onSubmit: async (values) => {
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
  };

  const openCostCenterDialog = (): void => {
    if (!dimensionManage) {
      notify("error", "Creating cost centers and jobs requires bookkeeper, controller or company_owner.");
      return;
    }
    void openFormDialog({
      title: "Cost center",
      spec: formSpec("cost-center", "Cost center", [
        field("ccCode", "Code", { required: true, type: "text", maxLength: 64 }),
        field("ccName", "Name", { required: true, type: "text", maxLength: 200 }),
      ]),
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
  };

  const openJobDialog = (): void => {
    if (!dimensionManage) {
      notify("error", "Creating cost centers and jobs requires bookkeeper, controller or company_owner.");
      return;
    }
    void openFormDialog({
      title: "Job",
      spec: formSpec("job", "Job", [
        field("jobCode", "Code", { required: true, type: "text", maxLength: 64 }),
        field("jobName", "Name", { required: true, type: "text", maxLength: 200 }),
        field("jobCustomer", "Customer", { control: "select", options: ["(none)", ...customerSet.options] }),
      ]),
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
  });
  ctx.onCleanup(unsubscribeAccounts);

  const budgetButton = actionButton("sa-budget-new", "+ Add Budget", () => openBudgetSetupDialog(), { primary: true, disabled: true });
  const costCenterButton = actionButton("sa-cost-center-new", "+ New Cost Center", openCostCenterDialog, { disabled: true });
  const jobButton = actionButton("sa-job-new", "+ New Job", openJobDialog, { disabled: true });
  const headerActions: Array<Node | null> = budgetManage ? [budgetButton, costCenterButton, jobButton] : [];
  replaceChildren(
    root,
    screenHeader("Treasury", "Budgets & Dimensions", ...headerActions),
    section(
      null,
      budgetManage
        ? muted("List-first budgets, exact variance projections and dimensions; Budget setup and dimension forms open in dialogs via the header actions.")
        : muted("Budget setup requires bookkeeper, controller or company_owner; read-only variance remains available below."),
      budgetsHost,
      varianceHost,
      budgetManage ? null : readonlyHost,
    ),
    section("Dimensions", dimensionsHost),
  );
  void (async () => {
    accounts = activeAccounts(ctx);
    accountSet = accountOptions(accounts);
    if (!budgetManage) renderReadOnlyVariance();
    await loadAll();
    if (disposed) return;
    budgetButton.disabled = !budgetManage;
    costCenterButton.disabled = !dimensionManage;
    jobButton.disabled = !dimensionManage;
    if (consumeFormOpen("budget") && budgetManage) openBudgetSetupDialog();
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
  const summaryHost = h("h3");
  const listHost = h("div", { class: "sa-table-wrap" });
  const detailHost = h("div");
  const runsHost = h("div", { class: "sa-table-wrap" });
  let scheduled: Rec[] = [];
  let runs: Rec[] = [];
  let accounts: Rec[] = [];
  let currencies: Rec[] = [];
  let currencySet = makeOptions([], (item) => String(item.mnemonic), (item) => String(item.id));
  let selectedId: string | null = null;
  let loadSeq = 0;
  let disposed = false;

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

  interface ScheduledState {
    lines: JournalLineDraft[];
    headerCtrl: FormCtrl | null;
    lineCtrl: JournalLinesController | null;
    controls: ModalDialogControls;
    submitting: boolean;
  }

  const saveSchedule = async (state: ScheduledState, values: Record<string, string>): Promise<void> => {
    if (state.submitting) return;
    state.submitting = true;
    state.controls.setBusy(true);
    state.controls.setError("");
    try {
      const action = val(values, "scheduleAction") || "create";
      try {
        if (action === "create") {
          const name = val(values, "scheduleName");
          if (!name) throw new Error("Schedule name is required.");
          const currencyId = currencySet.resolve(val(values, "scheduleCurrency"));
          if (!currencyId) throw new Error("Choose a currency for the scheduled journal template.");
          const currentLines = state.lineCtrl?.getLines() ?? state.lines;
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
        state.controls.setDirty(false);
        state.controls.close();
        await loadAll();
      } catch (error) {
        if (isConflictError(error)) {
          state.controls.setDirty(false);
          await ctx.resync(error, async () => {
            await loadAll();
          });
          state.controls.close();
          return;
        }
        const message = errorWithCode(error);
        state.controls.setError(message);
        throw new Error(message);
      }
    } finally {
      state.submitting = false;
      state.controls.setBusy(false);
    }
  };

  const openScheduleDialog = (): void => {
    if (!manage) {
      notify("error", "Scheduled journals require scheduled:manage.");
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
    void openModalDialog({
      title: "Recurring journal",
      subtitle: "Recurring journal composer with real account pickers and balanced exact split lines; run or pause from the selected schedule.",
      className: "sa-composer-dialog sa-dialog--wide",
      onBuild: (controls) => {
        const headerHost = h("div");
        const linesHost = h("div", { class: "sa-table-wrap" });
        replaceChildren(controls.body, headerHost, linesHost);
        const local: ScheduledState = {
          lines: [
            { accountId: "", memo: "Template line", debit: "", credit: "" },
            { accountId: "", memo: "Template line", debit: "", credit: "" },
          ],
          headerCtrl: null,
          lineCtrl: null,
          controls,
          submitting: false,
        };
        let linesReady = false;
        local.headerCtrl = mountForm(headerHost, renderForm, formSpec("scheduled-composer", "Recurring journal", [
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
            controls.setDirty(true);
            if (name === "scheduleCurrency") local.lineCtrl?.setCurrency(value);
          },
          onSubmit: async (values) => {
            await saveSchedule(local, values);
          },
        });
        local.lineCtrl = renderJournalLines({
          lines: local.lines,
          accounts,
          currency: defaultCurrencyChoice || baseCurrency,
          submitLabel: "Save schedule lines",
          onChange: (next) => {
            local.lines = next;
            if (linesReady) controls.setDirty(true);
          },
          onSubmit: async (next) => {
            local.lines = next;
            await saveSchedule(local, local.headerCtrl?.getValues() ?? {});
          },
        });
        replaceChildren(linesHost, local.lineCtrl.element);
        linesReady = true;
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
  });
  ctx.onCleanup(unsubscribeAccounts);

  const newButton = actionButton("sa-scheduled-new", "+ New", openScheduleDialog, {
    primary: true,
    disabled: true,
    title: manage ? "New recurring journal" : "Requires scheduled:manage",
  });
  replaceChildren(
    root,
    screenHeader("Treasury", "Scheduled Journals", newButton),
    section(
      null,
      manage
        ? muted("List-first recurring journal templates with real account pickers and balanced exact split lines; the composer opens on demand via + New.")
        : muted("Recurring journal composer requires scheduled:manage. Read-only role: schedule list and runs remain visible."),
      summaryHost,
      listHost,
      detailHost,
      runsHost,
    ),
  );
  void (async () => {
    accounts = activeAccounts(ctx);
    await loadAll();
    newButton.disabled = !manage;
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
  const readonlyHost = h("div", { class: "sure-query-bar" });
  const statusHost = h("p", { class: "sa-muted", role: "status" });
  const resultHost = h("div", { class: "sa-table-wrap" });
  let currencies: Rec[] = [];
  let currencySet = makeOptions([], (item) => String(item.mnemonic), (item) => String(item.id));
  let fxFormValues: Record<string, string> | null = null;
  let loadSeq = 0;
  let disposed = false;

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
            { name: "amount", label: "Amount", numeric: true },
          ],
          rows: rows.slice(0, 50).map((row: Rec, index: number) => ({
            id: `${String(row.accountId ?? index)}-${index}`,
            account: String(row.name ?? row.account ?? row.accountId ?? ""),
            currency: String(row.currency ?? row.mnemonic ?? row.currencyMnemonic ?? ""),
            amount: numCell(row.amount ? (typeof row.amount === "object" ? formatRatFixed({ n: BigInt(row.amount.num), d: BigInt(row.amount.denom) }, decimalsFor(row)) : String(row.amount)) : ""),
          })),
          idKey: "id",
          emptyText: "No consolidated rows.",
        }) as HTMLElement,
      );
    } else {
      replaceChildren(resultHost);
    }
  };

  const currencyOptionsList = (): string[] => currencySet.options.length > 0 ? currencySet.options : [ctx.session.baseCurrency ?? "USD"];

  const renderReadOnlyForm = (): void => {
    if (manage) {
      replaceChildren(readonlyHost);
      return;
    }
    const options = currencyOptionsList();
    mountForm(readonlyHost, renderForm, formSpec("fx-readonly", "FX consolidation (read-only)", [
      field("fxTo", "Base currency", { required: true, control: "select", options }),
      field("fxDate", "Date", { required: true, inputType: "date", type: "date-iso" }),
      field("fxAction", "Action", { required: true, control: "select", options: ["consolidate"] }),
    ]), {
      initial: {
        fxTo: options.find((label) => label === (ctx.session.baseCurrency ?? "USD")) ?? options[options.length - 1] ?? "USD",
        fxDate: todayIso(),
        fxAction: "consolidate",
      },
      layout: "inline",
      hideTitle: true,
      submitLabel: "Run consolidation",
      onSubmit: async (values) => {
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
  };

  const openFxDialog = (): void => {
    if (!manage) {
      notify("error", "FX actions require bookkeeper, controller or company_owner.");
      return;
    }
    const options = currencyOptionsList();
    const defaults = {
      fxFrom: options.find((label) => label === "EUR") ?? options[0] ?? "EUR",
      fxTo: options.find((label) => label === (ctx.session.baseCurrency ?? "USD")) ?? options[options.length - 1] ?? "USD",
      fxRate: "1.10",
      fxDate: todayIso(),
      fxAction: "set-rate",
    };
    const initial = {
      fxFrom: fxFormValues?.fxFrom && options.includes(fxFormValues.fxFrom) ? fxFormValues.fxFrom : defaults.fxFrom,
      fxTo: fxFormValues?.fxTo && options.includes(fxFormValues.fxTo) ? fxFormValues.fxTo : defaults.fxTo,
      fxRate: fxFormValues?.fxRate || defaults.fxRate,
      fxDate: fxFormValues?.fxDate || defaults.fxDate,
      fxAction: fxFormValues?.fxAction || defaults.fxAction,
    };
    void openFormDialog({
      title: "Exchange rate / FX actions",
      spec: formSpec("fx-actions", "Exchange rate / FX actions", [
        field("fxFrom", "From currency", { required: true, control: "select", options }),
        field("fxTo", "To currency", { required: true, control: "select", options }),
        field("fxRate", "Rate (exact decimal or rational)", { required: true, type: "text", inputMode: "decimal" }),
        field("fxDate", "Date", { required: true, inputType: "date", type: "date-iso" }),
        field("fxAction", "Action", { required: true, control: "select", options: ["set-rate", "revalue", "consolidate"] }),
      ]),
      initial,
      submitLabel: "Run FX action",
      onSubmit: async (values) => {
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
          fxFormValues = { ...values };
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
    renderReadOnlyForm();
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

  const fxButton = manage ? actionButton("sa-fx-new", "+ Set FX Rate", openFxDialog, { primary: true, disabled: true }) : null;
  replaceChildren(
    root,
    screenHeader(
      "Treasury",
      "Multi-Currency FX",
      fxButton,
    ),
    section(
      null,
      muted("Exchange rate / FX actions open on demand via + Set FX Rate; unrealized/realized FX postings and exact consolidation use currency pickers."),
      readonlyHost,
      statusHost,
      resultHost,
    ),
  );
  if (!manage) renderReadOnlyForm();
  void loadCurrenciesForFx().then(() => {
    if (disposed) return;
    if (fxButton) fxButton.disabled = !manage;
    if (consumeFormOpen("fx") && manage) openFxDialog();
  });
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
  const summaryHost = h("h3");
  const pillsHost = h("div", { class: "sure-pills", role: "group", "aria-label": "AI proposal status filter" });
  const proposalsHost = h("div", { class: "sa-table-wrap" });
  let proposals: Rec[] = [];
  let activeFilter: "all" | "pending" | "approved" | "rejected" = "all";
  const busyIds = new Set<string>();
  let loadSeq = 0;
  let disposed = false;

  const proposalStatusGroup = (status: unknown): "pending" | "approved" | "rejected" | "other" => {
    const value = String(status ?? "");
    if (value === "pending") return "pending";
    if (value === "approved" || value === "applied") return "approved";
    if (value === "rejected") return "rejected";
    return "other";
  };

  const loadAll = async (): Promise<void> => {
    const seq = ++loadSeq;
    try {
      const data = await api<{ proposals: Rec[] }>("/api/ai/proposals");
      if (disposed || seq !== loadSeq) return;
      proposals = data.proposals ?? [];
      renderProposals();
    } catch (error) {
      if (disposed || seq !== loadSeq) return;
      notify("error", errorWithCode(error));
    }
  };

  const approveProposal = async (proposal: Rec): Promise<void> => {
    const id = String(proposal.id);
    if (busyIds.has(id)) return;
    busyIds.add(id);
    renderProposals();
    let post = false;
    try {
      const payload = proposal.proposedPayload ?? {};
      const summary = payload.contactName ?? payload.description ?? payload.kind ?? "proposal";
      const confirmed = await openConfirmDialog({
        title: "Approve AI proposal?",
        detail: `Approve ${String(proposal.skillName ?? "AI proposal")} — ${String(summary)}? Human approval is recorded with MFA/RBAC checks.`,
        confirmLabel: "Approve proposal",
        checkbox: {
          id: "sa-ai-approve-post",
          label: "Post approved proposal to GL",
          checked: false,
          onValue: (checked) => {
            post = checked;
          },
        },
      });
      if (!confirmed || disposed) return;
      await api(`/api/ai/proposals/${encodeURIComponent(id)}/approve`, {
        method: "POST",
        body: { post },
      });
      if (disposed) return;
      clearConflictBanner();
      notify("success", post ? "AI proposal approved and posted to GL." : "AI proposal approved.");
      await loadAll();
      void ctx.stores.accounts.fetch().catch(() => undefined);
      void ctx.stores.transactions.fetch().catch(() => undefined);
    } catch (error) {
      if (disposed) return;
      if (isConflictError(error)) {
        await ctx.resync(error, async () => {
          await loadAll();
        });
        return;
      }
      notify("error", errorWithCode(error));
    } finally {
      busyIds.delete(id);
      if (!disposed) renderProposals();
    }
  };

  const rejectProposal = async (proposal: Rec): Promise<void> => {
    const id = String(proposal.id);
    if (busyIds.has(id)) return;
    busyIds.add(id);
    renderProposals();
    try {
      const confirmed = await openConfirmDialog({
        title: "Reject AI proposal?",
        detail: `Reject ${String(proposal.skillName ?? "AI proposal")}? No accounting records will be created.`,
        confirmLabel: "Reject proposal",
        danger: true,
      });
      if (!confirmed || disposed) return;
      await api(`/api/ai/proposals/${encodeURIComponent(id)}/reject`, {
        method: "POST",
        body: {},
      });
      if (disposed) return;
      clearConflictBanner();
      notify("success", "AI proposal rejected.");
      await loadAll();
    } catch (error) {
      if (disposed) return;
      if (isConflictError(error)) {
        await ctx.resync(error, async () => {
          await loadAll();
        });
        return;
      }
      notify("error", errorWithCode(error));
    } finally {
      busyIds.delete(id);
      if (!disposed) renderProposals();
    }
  };

  const renderPills = (): void => {
    const defs: Array<[string, "all" | "pending" | "approved" | "rejected"]> = [
      ["All", "all"],
      ["Pending", "pending"],
      ["Approved", "approved"],
      ["Rejected", "rejected"],
    ];
    replaceChildren(
      pillsHost,
      ...defs.map(([label, key]) => {
        const count = proposals.filter((item) => key === "all" || proposalStatusGroup(item.status) === key).length;
        return h(
          "button",
          {
            type: "button",
            class: "sure-pill",
            "data-ai-pill": key,
            "aria-pressed": activeFilter === key ? "true" : "false",
            onclick: () => {
              activeFilter = key;
              renderProposals();
            },
          },
          label,
          h("span", { class: "sure-pill__count" }, String(count)),
        );
      }),
    );
  };

  const renderProposals = (): void => {
    renderPills();
    const visible = proposals.filter((item) => activeFilter === "all" || proposalStatusGroup(item.status) === activeFilter);
    replaceChildren(
      proposalsHost,
      renderTable({
        columns: [
          { name: "skillName", label: "Skill" },
          { name: "status", label: "Status" },
          { name: "summary", label: "Summary" },
          { name: "confidence", label: "Confidence", numeric: true },
          { name: "createdAt", label: "Created" },
          { name: "actions", label: "Actions" },
        ],
        rows: visible.map((item) => {
          const payload = item.proposedPayload ?? {};
          const canAct = canApprove && String(item.status) === "pending";
          const actions = canAct
            ? h(
                "div",
                { class: "sa-form__actions" },
                h(
                  "button",
                  {
                    id: `sa-ai-approve-${String(item.id)}`,
                    type: "button",
                    class: "btn-primary",
                    disabled: busyIds.has(String(item.id)),
                    onclick: () => void approveProposal(item),
                  },
                  "Approve",
                ),
                h(
                  "button",
                  {
                    id: `sa-ai-reject-${String(item.id)}`,
                    type: "button",
                    class: "btn-secondary",
                    disabled: busyIds.has(String(item.id)),
                    onclick: () => void rejectProposal(item),
                  },
                  "Reject",
                ),
              )
            : "";
          return {
            id: item.id,
            skillName: item.skillName,
            status: statusBadge(item.status),
            summary: payload.contactName ?? payload.description ?? payload.kind ?? "",
            confidence: item.confidence ? numCell(formatRational(item.confidence, 2)) : "",
            createdAt: item.createdAt ?? "",
            actions,
          };
        }),
        idKey: "id",
        emptyText: "No AI proposals match this filter.",
      }) as HTMLElement,
    );
    const pendingCount = proposals.filter((item) => proposalStatusGroup(item.status) === "pending").length;
    summaryHost.textContent = `${proposals.length} AI proposal(s) · ${pendingCount} pending human review.${canApprove ? "" : " Approval/rejection requires ai:approve (controller or company_owner) and verified MFA."}`;
  };

  const openIngestModal = (): void => {
    if (!canManage) {
      notify("error", "AI ingestion/categorization requires ai:manage.");
      return;
    }
    void openModalDialog({
      title: "Ingest document",
      subtitle: "Queue a document for AI proposal generation and human review.",
      className: "sa-composer-dialog",
      onBuild: (controls) => {
        const host = h("div");
        replaceChildren(controls.body, host);
        mountForm(host, renderForm, formSpec("ai-ingest", "AI document ingestion", [
          field("aiFilename", "Filename", { required: true, type: "text" }),
          field("aiMimeType", "MIME type", { type: "text" }),
          field("aiContent", "Document text", { required: true, control: "textarea", type: "text", span: "full" }),
        ]), {
          initial: {
            aiFilename: "receipt.txt",
            aiMimeType: "text/plain",
            aiContent: "Vendor: Acme Supplies\nDate: 2026-03-05\nTotal: 25.00\nAccount: 5100",
          },
          layout: "grid",
          hideTitle: true,
          submitLabel: "Create AI proposal",
          onChange: () => controls.setDirty(true),
          onSubmit: async (values) => {
            controls.setBusy(true);
            controls.setError("");
            try {
              await api("/api/ai/ingest", {
                method: "POST",
                body: {
                  filename: val(values, "aiFilename"),
                  mimeType: val(values, "aiMimeType") || "text/plain",
                  content: val(values, "aiContent"),
                },
              });
              if (disposed) return;
              clearConflictBanner();
              notify("success", "AI proposal queued for human review.");
              controls.setDirty(false);
              await loadAll();
              if (disposed) return;
              controls.close();
            } catch (error) {
              if (disposed) return;
              if (isConflictError(error)) {
                controls.setDirty(false);
                controls.close();
                await ctx.resync(error, async () => {
                  await loadAll();
                });
                return;
              }
              controls.setError(errorWithCode(error));
            } finally {
              if (!disposed) controls.setBusy(false);
            }
          },
        });
      },
    });
  };

  const openQaModal = (): void => {
    void openModalDialog({
      title: "Financial Q&A / month-end checklist",
      subtitle: "Ask read-only questions or run the month-end checklist against the active scope.",
      className: "sa-composer-dialog",
      onBuild: (controls) => {
        const formHost = h("div");
        const answerHost = h("p", { class: "sa-muted", role: "status" });
        const checklistHost = h("div", { class: "sa-table-wrap" });
        replaceChildren(controls.body, formHost, answerHost, checklistHost);
        mountForm(formHost, renderForm, formSpec("ai-qa", "Financial Q&A / month-end checklist", [
          field("aiQuestion", "Question", { required: true, control: "textarea", type: "text", span: "full" }),
          field("aiAsOf", "Checklist as of", { inputType: "date", type: "date-iso" }),
          field("aiQaAction", "Action", { required: true, control: "select", options: ["ask", "checklist"] }),
        ]), {
          initial: { aiQuestion: "What is the cash balance?", aiAsOf: todayIso(), aiQaAction: "ask" },
          layout: "grid",
          hideTitle: true,
          submitLabel: "Ask / run checklist",
          onChange: () => controls.setDirty(true),
          onSubmit: async (values) => {
            controls.setBusy(true);
            controls.setError("");
            try {
              if (val(values, "aiQaAction") === "ask") {
                const result = await api<Rec>("/api/ai/qa", { method: "POST", body: { question: val(values, "aiQuestion") } });
                if (disposed) return;
                answerHost.textContent = String(result.answer ?? "");
                replaceChildren(checklistHost);
              } else {
                const result = await api<Rec>(`/api/ai/checklist?asOf=${encodeURIComponent(val(values, "aiAsOf"))}`);
                if (disposed) return;
                answerHost.textContent = "";
                replaceChildren(
                  checklistHost,
                  renderTable({
                    columns: [
                      { name: "label", label: "Check" },
                      { name: "status", label: "Status" },
                      { name: "count", label: "Count", numeric: true },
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
              controls.setDirty(false);
            } catch (error) {
              if (disposed) return;
              if (isConflictError(error)) {
                await ctx.resync(error, async () => {});
                return;
              }
              controls.setError(errorWithCode(error));
            } finally {
              if (!disposed) controls.setBusy(false);
            }
          },
        });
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

  const ingestButton = canManage
    ? actionButton("sa-ai-ingest-open", "Ingest document", openIngestModal, { primary: true })
    : null;
  const qaButton = actionButton("sa-ai-qa-open", "Q&A / Checklist", openQaModal);
  replaceChildren(
    root,
    screenHeader("Reports", "AI Assistant", ingestButton, qaButton),
    section(
      "AI proposals",
      muted("Optional lazy AI workflows with human review, MFA/RBAC approval, policy-gated GL posting and read-only Q&A."),
      summaryHost,
      pillsHost,
      proposalsHost,
    ),
  );
  void loadAll().finally(() => {
    if (disposed) return;
    if (consumeFormOpen("ai-ingest") && canManage) openIngestModal();
  });
  return { element: root };
}
