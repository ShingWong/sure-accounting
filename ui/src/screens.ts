// SPDX-License-Identifier: MIT
// Product screens composed from sure-factor generated components and sure-ui
// layout classes. No screen builds HTML strings; every control is generated or
// rendered through the shared safe DOM factory.

import { h, replaceChildren } from "@shing.wong/sure-ui";
import renderForm from "./generated/form.ts";
import renderTable from "./generated/data-table.ts";
import renderTreeTable from "./generated/tree-table.ts";
import renderSplitLineEditor from "./generated/split-line-editor.ts";
import renderApprovalBanner from "./generated/approval-banner.ts";
import { api, rawDownload } from "./api.ts";
import {
  accountSpec,
  coaApplySpec,
  companySwitchSpec,
  journalMetaSpec,
  mfaCodeSpec,
  periodOpenSpec,
  registerQuerySpec,
  reportSpec,
  roleSpec,
  statusSpec,
  trialBalanceSpec,
  userCreateSpec,
  wormBackupSpec,
  wormProofSpec,
  wormRestoreSpec,
  wormVerifySpec,
} from "./forms.ts";
import { renderGnucashPanel } from "./gnucash-panel.ts";
import { renderTryDemoCard } from "./demo-panel.ts";
import { openConfirmDialog } from "./dialogs.ts";
import {
  clearConflictBanner,
  errorMessage,
  field,
  formatRational,
  isConflictError,
  mountForm,
  canAccountManage,
  canPeriodManage,
  canReportRead,
  canWormVerify,
  canWormConfigure,
  canBackupRun,
  muted,
  notify,
  section,
  toBool,
  val,
  type RationalWire,
} from "./helpers.ts";
import type { AppStores, AccountItem, TransactionItem, PeriodItem } from "./stores.ts";
import { decimalsForFraction, formatRatFixed } from "./rational.ts";
import { consumeReportPreset, loadCurrencies } from "./workbench.ts";

export interface SessionData {
  authActive: boolean;
  authenticated: boolean;
  mfaRequired?: boolean;
  registrationOpen: boolean;
  csrfToken: string;
  user: { id: string; email: string; displayName: string; roles: string[]; mfaVerified: boolean } | null;
  companies: Array<{
    id: string;
    name: string;
    slug?: string;
    baseCurrency: string;
    fiscalYearStartMonth?: number;
    isDemo?: boolean;
    roles: string[];
  }>;
  activeCompanyId: string | null;
  activeCompanyName: string | null;
  activeBookId: string | null;
  baseCurrency: string | null;
  baseCurrencyId: string | null;
  modules: Record<string, boolean>;
  version: string;
}

export interface ScreenContext {
  session: SessionData;
  stores: AppStores;
  onCleanup: (fn: () => void) => void;
  navigate: (screen: string) => void;
  logout: () => Promise<void>;
  refreshSession: () => Promise<void>;
  refreshWorkspace: () => Promise<void>;
  setActiveCompany: (companyId: string) => Promise<void>;
  resync: (error: unknown, refresh: () => Promise<void>) => Promise<boolean>;
  subscribePush?: (entityType: string, handler: () => void) => () => void;
}

export interface ScreenHandle {
  element: HTMLElement;
}

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

function gcdBig(left: bigint, right: bigint): bigint {
  let a = left < 0n ? -left : left;
  let b = right < 0n ? -right : right;
  while (b !== 0n) {
    const next = a % b;
    a = b;
    b = next;
  }
  return a === 0n ? 1n : a;
}

function addRational(left: RationalWire, right: RationalWire): RationalWire {
  const ln = BigInt(left.num);
  const ld = BigInt(left.denom);
  const rn = BigInt(right.num);
  const rd = BigInt(right.denom);
  if (ln === 0n) return { num: rn.toString(), denom: rd.toString() };
  if (rn === 0n) return { num: ln.toString(), denom: ld.toString() };
  const num = ln * rd + rn * ld;
  const den = ld * rd;
  const divisor = gcdBig(num, den);
  return { num: (num / divisor).toString(), denom: (den / divisor).toString() };
}

function transactionDebitTotal(tx: TransactionItem): RationalWire {
  return tx.splits.reduce<RationalWire>((total, split) => {
    if (BigInt(split.value.num) <= 0n) return total;
    return addRational(total, split.value);
  }, { num: "0", denom: "1" });
}

function handleActionError(ctx: ScreenContext, error: unknown, refresh: () => Promise<void>): void {
  if (isConflictError(error)) {
    void ctx.resync(error, refresh);
    return;
  }
  notify("error", errorMessage(error));
}

export function accountsScreen(ctx: ScreenContext): ScreenHandle {
  const root = h("div", { class: "sa-screen" });
  const demoHost = h("div");
  const filterHost = h("div");
  const coaHost = h("div");
  const treeHost = h("div", { class: "sa-table-wrap" });
  const detailHost = h("div");
  const formHost = h("div");
  const statusHost = h("p", { class: "sa-muted", role: "status" });
  const registerButton = h(
    "button",
    {
      id: "sa-open-register",
      type: "button",
      class: "btn-secondary",
      onclick: () => ctx.navigate("register"),
    },
    "Open account register",
  );
  let selectedId: string | null = null;
  let templates: Array<{ id: string; name: string; accountCount: number }> = [];
  let coaForm: ReturnType<typeof mountForm> | null = null;
  let accountForm: ReturnType<typeof mountForm> | null = null;
  let accountFormKey: string | null = null;
  let accountFormDirty = false;
  const accountManage = canAccountManage(ctx.session);
  let filterValues: Record<string, string> = { q: "", status: "All statuses", filterAccountType: "All types" };

  const accounts = () => ctx.stores.accounts.items as AccountItem[];

  const parentRef = (account: AccountItem): string => {
    if (!account.parentId) return "";
    const parent = accounts().find((entry) => entry.id === account.parentId);
    return parent ? parent.code || parent.id : "";
  };

  const updatePromoCard = (): void => {
    const noLedgerData = accounts().length === 0 && (ctx.stores.transactions.items as unknown[]).length === 0;
    if (noLedgerData) {
      replaceChildren(demoHost, renderTryDemoCard(ctx));
    } else {
      replaceChildren(demoHost);
    }
  };

  const renderCoaForm = (): void => {
    if (!accountManage) {
      replaceChildren(coaHost, muted("Applying a chart of accounts requires controller or company_owner."));
      coaForm = null;
      return;
    }
    coaForm = mountForm(coaHost, renderForm, coaApplySpec(templates), {
      initial: { templateId: templates[0]?.id ?? "" },
      submitLabel: "Apply COA",
      onSubmit: async (values) => {
        const result = await api<Record<string, unknown>>("/api/coa/apply", {
          method: "POST",
          body: { templateId: val(values, "templateId") },
        });
        statusHost.textContent = `Applied ${String(result.templateId)}: ${String(result.applied)} created, ${String(result.skipped)} already present.`;
        notify("success", "Chart of accounts applied.");
        clearConflictBanner();
        await ctx.stores.accounts.fetch();
        updatePromoCard();
      },
    });
  };

  const filteredAccounts = (): AccountItem[] => {
    const q = String(filterValues.q ?? "").trim().toLowerCase();
    const status = filterValues.status ?? "All statuses";
    const type = filterValues.filterAccountType ?? "All types";
    return accounts().filter((account) => {
      if (q && !`${account.code ?? ""} ${account.name}`.toLowerCase().includes(q)) return false;
      if (status === "active" && (account.archived || account.placeholder)) return false;
      if (status === "archived" && !account.archived) return false;
      if (status === "placeholder" && !account.placeholder) return false;
      if (type !== "All types" && account.accountType !== type) return false;
      return true;
    });
  };

  const renderTree = (): void => {
    const rows = filteredAccounts().map((account) => ({
      id: account.id,
      parentId: account.parentId,
      label: `${account.code ? `${account.code} ` : ""}${account.name}`,
      code: account.code ?? "",
      accountType: account.accountType,
      normalBalance: account.normalBalance,
      status: account.archived ? "archived" : account.placeholder ? "placeholder" : "active",
      version: `v${account.version}`,
    }));
    replaceChildren(
      treeHost,
      renderTreeTable({
        rows,
        idKey: "id",
        parentKey: "parentId",
        labelKey: "label",
        columns: [
          { name: "label", label: "Account" },
          { name: "code", label: "Code" },
          { name: "accountType", label: "Type" },
          { name: "normalBalance", label: "Normal" },
          { name: "status", label: "Status" },
          { name: "version", label: "Version" },
        ],
        emptyText: accounts().length === 0
          ? "No accounts yet — apply a COA template or add an account."
          : "No accounts match the current filters.",
        onRowClick: (row: any) => {
          selectedId = String(row.id);
          renderDetailAndForm();
        },
      }),
    );
  };

  const renderDetailAndForm = (): void => {
    const selected = accounts().find((entry) => entry.id === selectedId) ?? null;
    if (!selected) selectedId = null;
    replaceChildren(detailHost);
    if (selected) {
      const banner = renderApprovalBanner({
        title: `Selected account: ${selected.code ? `${selected.code} ` : ""}${selected.name}`,
        message: `Type ${selected.accountType} · normal ${selected.normalBalance} · version ${selected.version}${selected.archived ? " · archived" : ""}`,
        status: selected.archived ? "rejected" : "pending",
        requester: `Account ${selected.id}`,
        actions: selected.archived || !accountManage
          ? [
              { id: "register", label: "Open register", kind: "neutral" },
              { id: "clear", label: "Clear selection", kind: "neutral" },
            ]
          : [
              { id: "register", label: "Open register", kind: "neutral" },
              { id: "archive", label: "Archive account", kind: "reject" },
              { id: "clear", label: "Clear selection", kind: "neutral" },
            ],
        onAction: async (id: string) => {
          if (id === "clear") {
            selectedId = null;
            renderDetailAndForm();
            return;
          }
          if (id === "register") {
            ctx.navigate("register");
            return;
          }
          if (id === "archive") {
            const confirmed = await openConfirmDialog({
              title: "Archive account?",
              detail: `Archive account ${selected.code ? `${selected.code} ` : ""}${selected.name}? Existing posted entries remain intact.`,
              confirmLabel: "Archive account",
              danger: true,
            });
            if (!confirmed) return;
            try {
              await api(`/api/accounts/${encodeURIComponent(selected.id)}/archive`, {
                method: "POST",
                body: { expectedVersion: selected.version },
              });
              clearConflictBanner();
              notify("success", "Account archived.");
              selectedId = null;
              await ctx.stores.accounts.fetch();
            } catch (error) {
              handleActionError(ctx, error, async () => {
                await ctx.stores.accounts.fetch();
              });
            }
          }
        },
      });
      replaceChildren(detailHost, banner);
    }
    const initial = selected
      ? {
          code: selected.code ?? "",
          name: selected.name,
          accountType: selected.accountType,
          parent: parentRef(selected),
          normalBalance: selected.normalBalance,
          placeholder: selected.placeholder ? "true" : "false",
          hidden: selected.hidden ? "true" : "false",
          description: selected.description ?? "",
        }
      : {
          code: "",
          name: "",
          accountType: "ASSET",
          parent: "",
          normalBalance: "DEBIT",
          placeholder: "false",
          hidden: "false",
          description: "",
        };
    if (!accountManage || selected?.archived) {
      replaceChildren(
        formHost,
        muted(
          selected?.archived
            ? "Archived accounts are read-only and cannot be edited."
            : "Read-only chart of accounts. Adding, editing and archiving accounts requires controller or company_owner.",
        ),
      );
      accountForm = null;
      return;
    }
    const nextFormKey = selected ? selected.id : "__new__";
    if (accountForm && accountFormKey === nextFormKey && accountFormDirty) {
      return;
    }
    accountFormKey = nextFormKey;
    accountFormDirty = false;
    accountForm = mountForm(formHost, renderForm, accountSpec(accounts()), {
      initial,
      submitLabel: selected ? "Update account" : "Add account",
      onChange: () => {
        accountFormDirty = true;
      },
      onSubmit: async (values) => {
        const payload: Record<string, unknown> = {
          code: val(values, "code") || null,
          name: val(values, "name"),
          accountType: val(values, "accountType"),
          parent: val(values, "parent") || null,
          normalBalance: val(values, "normalBalance") || undefined,
          placeholder: toBool(val(values, "placeholder")),
          hidden: toBool(val(values, "hidden")),
          description: val(values, "description") || null,
        };
        try {
          if (selected) {
            await ctx.stores.accounts.update(selected.id, { ...payload, expectedVersion: selected.version });
            notify("success", "Account updated.");
          } else {
            await ctx.stores.accounts.create(payload);
            notify("success", "Account added.");
          }
          accountFormDirty = false;
          clearConflictBanner();
          selectedId = null;
          await ctx.stores.accounts.fetch();
          renderAll();
          updatePromoCard();
        } catch (error) {
          if (isConflictError(error)) {
            accountFormDirty = false;
            selectedId = null;
            await ctx.resync(error, async () => {
              await ctx.stores.accounts.fetch();
              renderAll();
            });
            return;
          }
          throw error;
        }
      },
    });
  };

  const renderAll = (): void => {
    renderTree();
    renderDetailAndForm();
  };

  const load = async (): Promise<void> => {
    mountForm(filterHost, renderForm, {
      id: "account-filters",
      title: "Account filters",
      fields: [
        field("q", "Search code or name", { type: "text" }),
        field("status", "Status", { control: "select", options: ["All statuses", "active", "archived", "placeholder"] }),
        field("filterAccountType", "Account type", {
          control: "select",
          options: ["All types", "ASSET", "BANK", "CASH", "RECEIVABLE", "LIABILITY", "CREDIT", "PAYABLE", "EQUITY", "INCOME", "EXPENSE", "TRADING", "ROOT"],
        }),
      ],
    }, {
      initial: filterValues,
      submitLabel: "Filter accounts",
      onChange: (name, value) => {
        filterValues[name] = value;
      },
      onSubmit: async (values) => {
        filterValues = { ...filterValues, ...values };
        renderTree();
      },
    });
    try {
      const coa = await api<{ templates: Array<{ id: string; name: string; accountCount: number }> }>("/api/coa");
      templates = coa.templates;
      renderCoaForm();
    } catch (error) {
      notify("error", errorMessage(error));
    }
    renderAll();
    updatePromoCard();
    if (accounts().length === 0) statusHost.textContent = "No accounts yet.";
    else statusHost.textContent = `${accounts().length} accounts loaded.`;
  };

  const unsubscribe = ctx.stores.accounts.subscribe(() => {
    renderTree();
    renderDetailAndForm();
    updatePromoCard();
  });
  const unsubscribeTx = ctx.stores.transactions.subscribe(() => updatePromoCard());
  ctx.onCleanup(unsubscribe);
  ctx.onCleanup(unsubscribeTx);

  replaceChildren(
    root,
    demoHost,
    section("Chart of accounts", h("div", { class: "sa-form__actions" }, registerButton), filterHost, treeHost, statusHost),
    section("Account editor", detailHost, formHost),
    section("Sample chart of accounts", coaHost),
  );
  void load();
  return { element: root };
}

export function registerScreen(ctx: ScreenContext): ScreenHandle {
  const root = h("div", { class: "sa-screen" });
  const formHost = h("div");
  const resultHost = h("div");
  const summaryHost = h("p", { class: "sa-muted", role: "status" });
  const accounts = () => ctx.stores.accounts.items as AccountItem[];
  const accountsReady = () => accounts().filter((account) => !account.archived && !account.placeholder);
  let queryForm: ReturnType<typeof mountForm> | null = null;
  let currencyById = new Map<string, Record<string, any>>();
  let lastRegisterReport: Record<string, any> | null = null;

  const renderResult = (report: Record<string, any> | null): void => {
    lastRegisterReport = report;
    if (!report) {
      replaceChildren(resultHost);
      return;
    }
    const decimals = decimalsForFraction(currencyById.get(String(report.account?.commodityId ?? ""))?.fraction);
    const fmt = (value: any): string => {
      if (!value) return "";
      try {
        return formatRatFixed({ n: BigInt(value.num), d: BigInt(value.denom) }, decimals);
      } catch {
        return formatRational(value, decimals);
      }
    };
    const rows = (report.entries ?? []).map((entry: any, index: number) => ({
      id: `${entry.splitId}-${index}`,
      postDate: entry.postDate,
      description: entry.description ?? "",
      memo: entry.memo ?? "",
      reconcile: entry.reconcileState,
      amount: fmt(entry.value),
      running: fmt(entry.runningBalance),
      txId: entry.txId.slice(0, 8),
    }));
    const table = renderTable({
      columns: [
        { name: "postDate", label: "Date" },
        { name: "txId", label: "Journal" },
        { name: "description", label: "Description" },
        { name: "memo", label: "Memo" },
        { name: "reconcile", label: "Rec" },
        { name: "amount", label: "Amount" },
        { name: "running", label: "Running" },
      ],
      rows,
      idKey: "id",
      emptyText: "No register entries.",
    });
    summaryHost.textContent =
      `${report.account?.code ?? ""} ${report.account?.name ?? ""} · opening ${fmt(report.openingBalance)} · ` +
      `closing ${fmt(report.closingBalance)} · ${report.count} entries`;
    replaceChildren(resultHost, h("div", { class: "sa-table-wrap" }, table));
  };

  const labelOf = (account: AccountItem): string => `${account.code ? `${account.code} ` : ""}${account.name ?? ""}`.trim() || account.id;
  const renderQueryForm = (): void => {
    const ready = accountsReady();
    const current = queryForm?.getValues();
    queryForm = mountForm(formHost, renderForm, registerQuerySpec(ready), {
      initial: {
        account: current?.account || labelOf(ready[0] ?? { code: null, id: "", name: "" }),
        from: current?.from ?? "",
        to: current?.to ?? "",
        statuses: current?.statuses || "All posted",
      },
      submitLabel: "Load register",
      onSubmit: async (values) => {
        const accountLabel = val(values, "account");
        const matched = ready.find((account) => labelOf(account) === accountLabel);
        const params = new URLSearchParams();
        params.set("account", matched ? matched.code || matched.id : accountLabel);
        if (val(values, "from")) params.set("from", val(values, "from"));
        if (val(values, "to")) params.set("to", val(values, "to"));
        const statusChoice = val(values, "statuses");
        if (statusChoice === "Including pending") params.set("statuses", "posted,posting_pending_worm");
        else if (statusChoice === "Drafts and posted") params.set("statuses", "draft,posted");
        const report = await api<Record<string, any>>(`/api/register?${params.toString()}`);
        renderResult(report);
      },
    });
  };
  renderQueryForm();
  const unsubscribeAccounts = ctx.stores.accounts.subscribe(renderQueryForm);
  ctx.onCleanup(unsubscribeAccounts);
  void loadCurrencies(ctx)
    .then((loaded) => {
      currencyById = new Map(loaded.currencies.map((currency) => [String(currency.id), currency]));
      if (lastRegisterReport) renderResult(lastRegisterReport);
    })
    .catch(() => undefined);

  replaceChildren(root, section("Account register", formHost, summaryHost, resultHost));
  return { element: root };
}

export function trialBalanceScreen(ctx: ScreenContext): ScreenHandle {
  const root = h("div", { class: "sa-screen" });
  const formHost = h("div");
  const resultHost = h("div");
  const exportHost = h("div");
  const summaryHost = h("p", { class: "sa-muted", role: "status" });
  let lastParams = new URLSearchParams();
  let lastReport: Record<string, any> | null = null;
  let currencyById = new Map<string, Record<string, any>>();

  const downloadTrial = async (format: string, report: Record<string, any>): Promise<void> => {
    const params = new URLSearchParams(lastParams);
    params.set("format", format);
    params.set("download", "1");
    const response = await rawDownload(`/api/reports/trial-balance?${params.toString()}`);
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const anchor = h("a", { href: url, download: `trial-balance-${String(report.asOf ?? todayIso())}.${format}` });
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    notify("success", `${format.toUpperCase()} trial balance downloaded (${blob.size} bytes).`);
  };

  const renderExport = (report: Record<string, any>): void => {
    replaceChildren(
      exportHost,
      renderApprovalBanner({
        title: "Trial balance export & drill-down",
        message: "Download deterministic sure-document HTML/CSV/JSON or open the scoped print view; use Reports for basis and comparative options.",
        status: "approved",
        actions: [
          { id: "download:html", label: "Download HTML", kind: "neutral" },
          { id: "download:csv", label: "Download CSV", kind: "neutral" },
          { id: "download:json", label: "Download JSON", kind: "neutral" },
          { id: "print", label: "Open print view", kind: "approve" },
          { id: "reports", label: "Open Reports", kind: "neutral" },
        ],
        onAction: async (actionId: string) => {
          try {
            if (actionId === "reports") {
              ctx.navigate("reports");
              return;
            }
            if (actionId === "print") {
              const params = new URLSearchParams(lastParams);
              params.set("format", "html");
              const companyId = ctx.session.activeCompanyId ?? "";
              const bookId = ctx.session.activeBookId ?? "";
              if (companyId) params.set("companyId", companyId);
              if (bookId) params.set("bookId", bookId);
              window.open(`/api/reports/trial-balance?${params.toString()}`, "_blank", "noopener");
              return;
            }
            if (actionId.startsWith("download:")) {
              await downloadTrial(actionId.split(":")[1] ?? "html", report);
            }
          } catch (error) {
            notify("error", errorMessage(error));
          }
        },
      }),
    );
  };

  const renderResult = (report: Record<string, any> | null): void => {
    if (!report) {
      replaceChildren(resultHost);
      replaceChildren(exportHost);
      return;
    }
    const fmtFor = (value: any, currencyId: unknown): string => {
      if (!value) return "";
      const decimals = decimalsForFraction(currencyById.get(String(currencyId ?? ""))?.fraction);
      try {
        return formatRatFixed({ n: BigInt(value.num), d: BigInt(value.denom) }, decimals);
      } catch {
        return formatRational(value, decimals);
      }
    };
    const queriedCurrencyRef = String(lastParams.get("currency") ?? lastParams.get("commodity") ?? "").trim();
    const queriedCurrency = queriedCurrencyRef
      ? [...currencyById.values()].find(
          (currency) =>
            String(currency.id) === queriedCurrencyRef ||
            String(currency.mnemonic).toUpperCase() === queriedCurrencyRef.toUpperCase(),
        )
      : undefined;
    const fallbackCurrencyId = String(
      queriedCurrency?.id ??
        (report.accounts ?? []).find((account: any) => account.currencyId)?.currencyId ??
        ctx.session.baseCurrencyId ??
        "",
    );
    const fallbackDecimals = decimalsForFraction(currencyById.get(fallbackCurrencyId)?.fraction);
    const displayCurrencyId = String(queriedCurrency?.id ?? fallbackCurrencyId);
    const rows = (report.accounts ?? []).map((account: any) => ({
      id: account.accountId,
      code: account.code ?? "",
      name: account.name,
      type: account.accountType,
      normal: account.normalBalance,
      debit: fmtFor(account.debit, displayCurrencyId),
      credit: fmtFor(account.credit, displayCurrencyId),
      balance: fmtFor(account.balance, displayCurrencyId),
    }));
    const table = renderTable({
      columns: [
        { name: "code", label: "Code" },
        { name: "name", label: "Account" },
        { name: "type", label: "Type" },
        { name: "normal", label: "Normal" },
        { name: "debit", label: "Debit" },
        { name: "credit", label: "Credit" },
        { name: "balance", label: "Balance" },
      ],
      rows,
      idKey: "id",
      emptyText: "No balances for the selected period.",
    });
    const fmtTotal = (value: any): string => {
      try {
        return value ? formatRatFixed({ n: BigInt(value.num), d: BigInt(value.denom) }, fallbackDecimals) : "";
      } catch {
        return formatRational(value, fallbackDecimals);
      }
    };
    summaryHost.textContent =
      `Trial balance${report.asOf ? ` as of ${report.asOf}` : ""} · ${report.balanced ? "BALANCED" : "UNBALANCED"} · ` +
      `debit ${fmtTotal(report.totalDebit)} · credit ${fmtTotal(report.totalCredit)} · difference ${fmtTotal(report.difference)}`;
    replaceChildren(
      resultHost,
      h("div", { class: "sa-table-wrap" }, table),
      muted(`Total: ${fmtTotal(report.total)} across ${report.count} accounts.`),
    );
    renderExport(report);
  };

  mountForm(formHost, renderForm, trialBalanceSpec(), {
    initial: { asOf: "", currency: ctx.session.baseCurrency ?? "USD", includeZero: "false", includePending: "false" },
    submitLabel: "Run trial balance",
    onSubmit: async (values) => {
      const params = new URLSearchParams();
      if (val(values, "asOf")) params.set("asOf", val(values, "asOf"));
      if (val(values, "currency")) params.set("currency", val(values, "currency"));
      if (toBool(val(values, "includeZero"))) params.set("includeZero", "true");
      if (toBool(val(values, "includePending"))) params.set("includePending", "true");
      const report = await api<Record<string, any>>(`/api/trial-balance?${params.toString()}`);
      lastParams = new URLSearchParams();
      if (val(values, "asOf")) lastParams.set("asOf", val(values, "asOf"));
      if (val(values, "currency")) lastParams.set("currency", val(values, "currency"));
      lastReport = report;
      renderResult(report);
    },
  });

  replaceChildren(root, section("Trial balance", formHost, summaryHost, resultHost, exportHost));
  void loadCurrencies(ctx)
    .then((loaded) => {
      currencyById = new Map(loaded.currencies.map((currency) => [String(currency.id), currency]));
      if (lastReport) renderResult(lastReport);
    })
    .catch(() => undefined);
  return { element: root };
}

export function reportsScreen(ctx: ScreenContext): ScreenHandle {
  const root = h("div", { class: "sa-screen" });
  const formHost = h("div");
  const summaryHost = h("p", { class: "sa-muted", role: "status" });
  const resultHost = h("div", { class: "sa-table-wrap" });
  const exportHost = h("div");
  let types: Array<{ type: string; title: string; description: string; requiresWorm: boolean }> = [];
  let currencies: Array<{ id: string; mnemonic: string }> = [];
  let defaultCurrency = ctx.session.baseCurrency ?? "USD";
  let reportForm: ReturnType<typeof mountForm> | null = null;
  let currentQuery = new URLSearchParams();
  let currentResult: Record<string, any> | null = null;
  const presetReport = consumeReportPreset();
  let currentValues: Record<string, string> = {
    reportType: presetReport ?? "",
    currency: defaultCurrency,
    fromDate: "",
    toDate: "",
    asOf: "",
    basis: "adjusted",
    comparative: "false",
  };

  const buildParams = (values: Record<string, string>): URLSearchParams => {
    const params = new URLSearchParams();
    if (val(values, "currency")) params.set("currency", val(values, "currency"));
    if (val(values, "fromDate")) params.set("fromDate", val(values, "fromDate"));
    if (val(values, "toDate")) params.set("toDate", val(values, "toDate"));
    if (val(values, "asOf")) params.set("asOf", val(values, "asOf"));
    if (val(values, "basis")) params.set("basis", val(values, "basis"));
    if (toBool(val(values, "comparative"))) params.set("comparative", "true");
    return params;
  };

  const download = async (reportType: string, format: string): Promise<void> => {
    const params = new URLSearchParams(currentQuery);
    params.set("format", format);
    params.set("download", "1");
    const response = await rawDownload(`/api/reports/${encodeURIComponent(reportType)}?${params.toString()}`);
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const stamp = new Date().toISOString().slice(0, 10);
    const anchor = h("a", {
      href: url,
      download: `${reportType}-${stamp}.${format}`,
    });
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    notify("success", `${format.toUpperCase()} report downloaded (${blob.size} bytes).`);
  };

  const renderResult = (): void => {
    if (!currentResult) {
      replaceChildren(resultHost);
      replaceChildren(exportHost);
      return;
    }
    const report = currentResult;
    const reportType = String(report.reportType ?? "");
    const columns = Array.isArray(report.columns) ? report.columns : [];
    const rows = (Array.isArray(report.rows) ? report.rows : []).map((row: any, index: number) => ({
      ...row,
      __id: `report-row-${index}`,
    }));
    const totals = report.totals && typeof report.totals === "object" ? report.totals : {};
    summaryHost.textContent =
      `${String(report.title ?? reportType)} · generated ${String(report.generatedAt ?? "")} · ` +
      `guards ${Array.isArray(report.guards) ? report.guards.length : 0} passed · ` +
      Object.entries(totals)
        .slice(0, 6)
        .map(([key, value]) => `${key} ${String(value)}`)
        .join(" · ");
    const table = renderTable({
      columns: columns.map((column: any) => ({ name: String(column.key), label: String(column.label) })),
      rows,
      idKey: "__id",
      emptyText: "No report rows for the selected scope.",
    });
    const banner = renderApprovalBanner({
      title: `Export ${String(report.title ?? reportType)}`,
      message: "Download deterministic sure-document HTML (print-ready @page), exact JSON, or CSV for the current report.",
      status: "approved",
      requester: `${String(report.scope?.companyId ?? ctx.session.activeCompanyId ?? "")} / ${String(report.scope?.bookId ?? ctx.session.activeBookId ?? "")}`,
      actions: [
        { id: "download:html", label: "Download HTML", kind: "neutral" },
        { id: "download:json", label: "Download JSON", kind: "neutral" },
        { id: "download:csv", label: "Download CSV", kind: "neutral" },
        { id: "print:html", label: "Open print view", kind: "approve" },
      ],
      onAction: async (actionId: string) => {
        try {
          const [action, format] = actionId.split(":");
          if (action === "print") {
            const params = new URLSearchParams(currentQuery);
            params.set("format", "html");
            const companyId = String(report.scope?.companyId ?? ctx.session.activeCompanyId ?? "");
            const bookId = String(report.scope?.bookId ?? ctx.session.activeBookId ?? "");
            if (companyId) params.set("companyId", companyId);
            if (bookId) params.set("bookId", bookId);
            window.open(`/api/reports/${encodeURIComponent(reportType)}?${params.toString()}`, "_blank", "noopener");
            return;
          }
          if (action === "download" && format) await download(reportType, format);
        } catch (error) {
          notify("error", errorMessage(error));
        }
      },
    });
    replaceChildren(resultHost, table);
    replaceChildren(exportHost, banner);
  };

  const renderReportForm = (): void => {
    reportForm = mountForm(formHost, renderForm, reportSpec(types, currencies, defaultCurrency), {
      initial: currentValues,
      submitLabel: "Run report",
      onChange: (name, value) => {
        currentValues[name] = value;
      },
      onSubmit: async (values) => {
        currentValues = { ...currentValues, ...values };
        const reportType = val(values, "reportType") || types[0]?.type || "";
        if (!reportType) {
          notify("error", "No report types are available for this role or book.");
          return;
        }
        const query = buildParams(values);
        const report = await api<Record<string, any>>(
          `/api/reports/${encodeURIComponent(reportType)}?${query.toString()}&format=json`,
        );
        currentQuery = query;
        currentResult = report;
        clearConflictBanner();
        renderResult();
      },
    });
  };

  const load = async (): Promise<void> => {
    try {
      const data = await api<{
        reports: Array<{ type: string; title: string; description: string; requiresWorm: boolean }>;
        currencies: Array<{ id: string; mnemonic: string }>;
        defaultCurrency: string;
      }>("/api/reports");
      types = data.reports;
      currencies = data.currencies.length > 0 ? data.currencies : [{ id: "", mnemonic: data.defaultCurrency }];
      defaultCurrency = data.defaultCurrency || ctx.session.baseCurrency || "USD";
      if (!currentValues.reportType || !types.some((item) => item.type === currentValues.reportType)) {
        currentValues.reportType = types[0]?.type ?? "";
      }
      if (!currentValues.currency) currentValues.currency = defaultCurrency;
      renderReportForm();
      if (types.length === 0) {
        summaryHost.textContent = "No reports are visible for this role or book.";
      }
    } catch (error) {
      replaceChildren(formHost, muted(errorMessage(error)));
    }
  };

  replaceChildren(
    root,
    section(
      "Reports & exports",
      muted("Deterministic sure-document reports with closed-grammar E_GUARD checks, server-scoped to the active company and book."),
      formHost,
      summaryHost,
    ),
    section("Preview", resultHost),
    section("Export", exportHost),
  );
  if (!canReportRead(ctx.session)) {
    replaceChildren(formHost, muted("This role cannot read reports."));
    return { element: root };
  }
  void load();
  void reportForm;
  return { element: root };
}

export function periodsScreen(ctx: ScreenContext): ScreenHandle {
  const root = h("div", { class: "sa-screen" });
  const managePeriods = canPeriodManage(ctx.session);
  const openHost = h("div");
  const listHost = h("div", { class: "sa-table-wrap" });
  const detailHost = h("div");
  const locksHost = h("div", { class: "sa-table-wrap" });
  let selectedId: string | null = null;
  const periods = () => ctx.stores.periods.items as PeriodItem[];

  const renderListAndDetail = (): void => {
    const rows = periods().map((period) => ({
      id: period.id,
      name: period.name,
      startDate: period.startDate,
      endDate: period.endDate,
      status: period.status,
      version: `v${period.version}`,
    }));
    replaceChildren(
      listHost,
      renderTable({
        columns: [
          { name: "name", label: "Period" },
          { name: "startDate", label: "Start" },
          { name: "endDate", label: "End" },
          { name: "status", label: "Status" },
          { name: "version", label: "Version" },
        ],
        rows,
        idKey: "id",
        selectedId,
        emptyText: "No accounting periods yet.",
        onRowClick: (row: any) => {
          selectedId = String(row.id);
          renderListAndDetail();
        },
      }) as HTMLElement,
    );
    const selected = periods().find((period) => period.id === selectedId) ?? null;
    if (!selected) {
      replaceChildren(detailHost);
      return;
    }
    const actions = !managePeriods
      ? []
      : selected.status === "open"
        ? [
            { id: "soft_closed", label: "Soft close", kind: "approve" },
            { id: "hard_closed", label: "Hard close", kind: "approve" },
            { id: "year_end_close", label: "Year-end close", kind: "approve" },
          ]
        : selected.status === "soft_closed"
          ? [
              { id: "hard_closed", label: "Hard close", kind: "approve" },
              { id: "year_end_close", label: "Year-end close", kind: "approve" },
              { id: "reopen", label: "Reopen", kind: "neutral" },
            ]
          : [{ id: "reopen", label: "Reopen", kind: "neutral" }];
    const banner = renderApprovalBanner({
      title: `Period ${selected.name} · ${selected.status}`,
      message: `${selected.startDate} → ${selected.endDate} · version ${selected.version}`,
      status: selected.status === "open" ? "pending" : "approved",
      actions,
      onAction: async (actionId: string) => {
        if (!managePeriods) {
          notify("error", "Period changes require controller or company_owner.");
          return;
        }
        try {
          if (actionId === "reopen") {
            await api(`/api/periods/${encodeURIComponent(selected.id)}/reopen`, {
              method: "POST",
              body: { expectedVersion: selected.version },
            });
          } else if (actionId === "year_end_close") {
            await api(`/api/periods/${encodeURIComponent(selected.id)}/year-end-close`, {
              method: "POST",
              body: { expectedVersion: selected.version },
            });
          } else {
            await api(`/api/periods/${encodeURIComponent(selected.id)}/close`, {
              method: "POST",
              body: { status: actionId, expectedVersion: selected.version },
            });
          }
          clearConflictBanner();
          notify("success", `Period ${actionId.replace(/_/g, " ")}.`);
          await ctx.stores.periods.fetch();
          await ctx.stores.transactions.fetch();
          await refreshLocks();
          renderListAndDetail();
        } catch (error) {
          handleActionError(ctx, error, async () => {
            await ctx.stores.periods.fetch();
            await refreshLocks();
            renderListAndDetail();
          });
        }
      },
    });
    replaceChildren(detailHost, banner);
  };

  const refreshLocks = async (): Promise<void> => {
    try {
      const data = await api<{ locks: Array<Record<string, any>> }>("/api/locks");
      const rows = data.locks.map((lock) => ({
        id: lock.key,
        key: lock.key,
        owner: lock.owner,
        fence: lock.fenceToken,
        expiresAt: new Date(lock.expiresAt).toISOString(),
      }));
      replaceChildren(
        locksHost,
        renderTable({
          columns: [
            { name: "key", label: "Lock key" },
            { name: "owner", label: "Owner" },
            { name: "fence", label: "Fence token" },
            { name: "expiresAt", label: "Expires" },
          ],
          rows,
          idKey: "id",
          emptyText: "No active lease locks.",
        }),
      );
    } catch (error) {
      replaceChildren(locksHost, muted(errorMessage(error)));
    }
  };

  if (!managePeriods) {
    replaceChildren(openHost, muted("Opening, closing and reopening periods requires controller or company_owner."));
  } else {
  mountForm(openHost, renderForm, periodOpenSpec(), {
    initial: { name: "", startDate: "", endDate: "" },
    submitLabel: "Open period",
    onSubmit: async (values) => {
      try {
        await api("/api/periods", {
          method: "POST",
          body: {
            name: val(values, "name"),
            startDate: val(values, "startDate"),
            endDate: val(values, "endDate"),
          },
        });
        clearConflictBanner();
        notify("success", "Accounting period opened.");
        await ctx.stores.periods.fetch();
        renderListAndDetail();
      } catch (error) {
        if (isConflictError(error)) {
          await ctx.resync(error, async () => {
            await ctx.stores.periods.fetch();
            renderListAndDetail();
          });
          return;
        }
        throw error;
      }
    },
  });
  }

  const unsubscribe = ctx.stores.periods.subscribe(() => renderListAndDetail());
  ctx.onCleanup(unsubscribe);

  replaceChildren(
    root,
    section("Open a period", openHost),
    section("Accounting periods", listHost),
    section("Selected period", detailHost),
    section("Active locks", locksHost),
  );
  renderListAndDetail();
  void refreshLocks();
  return { element: root };
}

export function gnucashScreen(_ctx: ScreenContext): ScreenHandle {
  return { element: renderGnucashPanel(renderForm) };
}

export function wormScreen(ctx: ScreenContext): ScreenHandle {
  const root = h("div", { class: "sa-screen" });
  const summaryHost = h("div", { class: "sa-table-wrap" });
  const pendingHost = h("div", { class: "sa-table-wrap" });
  const syncHost = h("div");
  const verifyHost = h("div");
  const proofHost = h("div");
  const backupHost = h("div");
  const restoreHost = h("div");
  const resultHost = h("pre", { class: "sa-pre", role: "status" });

  const currentStatus = (): Record<string, any> | null => {
    const items = ctx.stores.worm.items as Array<Record<string, any>>;
    return items[0] ?? null;
  };

  const renderStatus = (): void => {
    const status = currentStatus();
    if (!status) {
      replaceChildren(summaryHost, muted("Loading WORM status…"));
      replaceChildren(pendingHost);
      return;
    }
    if (!status.installed) {
      replaceChildren(summaryHost, muted("WORM module is not enabled for this book (worm_enabled=false keeps the minimal Core GL profile untouched)."));
      replaceChildren(pendingHost);
      return;
    }
    const rows = [
      { id: "enabled", field: "Enabled", value: status.enabled ? "yes" : "no" },
      { id: "mode", field: "Mode", value: String(status.mode ?? "") },
      { id: "backend", field: "Backend", value: String(status.backend ?? "") },
      { id: "bucket", field: "Bucket / prefix", value: `${String(status.bucket ?? "(local)")} / ${String(status.prefix ?? "")}` },
      { id: "lock", field: "Object Lock", value: `${String(status.lockMode ?? "")} · ${String(status.retentionDays ?? 0)} days` },
      { id: "pending", field: "Pending outbox", value: String(status.pending ?? 0) },
      { id: "entries", field: "Archived entries", value: String(status.archived ?? 0) },
      { id: "head", field: "Chain head", value: `seq ${String(status.head?.seqNo ?? 0)} · ${String(status.head?.hash ?? "").slice(0, 16)}…` },
      { id: "key", field: "Signing key", value: String(status.signingKeyId ?? "") },
      { id: "backupKey", field: "Backup public key", value: String(status.backupKeyId ?? "(not generated yet)") },
      { id: "blocked", field: "Outbox gate", value: status.pendingBlocked ? "blocked until synced" : "ready" },
    ];
    replaceChildren(
      summaryHost,
      renderTable({
        columns: [
          { name: "field", label: "Property" },
          { name: "value", label: "Value" },
        ],
        rows,
        idKey: "id",
      }) as HTMLElement,
    );
    const pendingRows = Array.isArray(status.pendingItems)
      ? status.pendingItems.map((item: any) => ({
          id: item.id,
          seqNo: item.seqNo,
          eventType: item.eventType,
          objId: item.objId ?? "",
          status: item.status,
          lastError: item.lastError ?? "",
        }))
      : [];
    replaceChildren(
      pendingHost,
      renderTable({
        columns: [
          { name: "seqNo", label: "Seq" },
          { name: "eventType", label: "Event" },
          { name: "objId", label: "Object" },
          { name: "status", label: "Status" },
          { name: "lastError", label: "Last error" },
        ],
        rows: pendingRows,
        idKey: "id",
        emptyText: "No pending WORM outbox items.",
      }) as HTMLElement,
    );
  };

  const refreshStatus = async (): Promise<void> => {
    try {
      await ctx.stores.worm.fetch();
    } catch (error) {
      notify("error", errorMessage(error));
    }
    renderStatus();
  };

  const canConfigure = canWormConfigure(ctx.session);
  const canBackup = canBackupRun(ctx.session);
  if (canConfigure) {
    const syncBanner = renderApprovalBanner({
      title: "Outbox flush",
      message: "Flush pending WORM outbox entries in seqNo order to Object Lock storage and recover strict pending postings.",
      status: "pending",
      actions: [{ id: "sync", label: "Sync pending", kind: "approve" }],
      onAction: async (actionId: string) => {
        if (actionId !== "sync") return;
        try {
          const result = await api<Record<string, unknown>>("/api/worm/sync", { method: "POST", body: {} });
          resultHost.textContent = JSON.stringify(result, null, 2);
          notify("success", `WORM sync: ${String(result.synced ?? 0)} archived.`);
          await refreshStatus();
        } catch (error) {
          notify("error", errorMessage(error));
        }
      },
    });
    replaceChildren(syncHost, syncBanner);
  } else {
    replaceChildren(syncHost, muted("Sync requires company_owner or system_admin; this role has read-only WORM access."));
  }

  mountForm(verifyHost, renderForm, wormVerifySpec(), {
    initial: { wormVerifyMode: "db-vs-s3", wormVerifyRetention: "true" },
    submitLabel: "Verify WORM",
    onSubmit: async (values) => {
      const result = await api<Record<string, unknown>>("/api/worm/verify", {
        method: "POST",
        body: {
          mode: val(values, "wormVerifyMode"),
          checkRetention: toBool(val(values, "wormVerifyRetention")),
        },
      });
      resultHost.textContent = JSON.stringify(result, null, 2);
      notify("success", "WORM chain verified.");
      await refreshStatus();
    },
  });

  mountForm(proofHost, renderForm, wormProofSpec(), {
    initial: { wormProofTx: "" },
    submitLabel: "Export proof",
    onSubmit: async (values) => {
      const txId = val(values, "wormProofTx");
      const proof = await api<Record<string, unknown>>(`/api/worm/proof/${encodeURIComponent(txId)}`);
      resultHost.textContent = JSON.stringify(proof, null, 2);
      notify("success", "WORM provenance proof exported.");
    },
  });

  if (canBackup) {
    mountForm(backupHost, renderForm, wormBackupSpec(), {
      initial: { wormBackupMode: "incremental", wormBackupGranularity: "monthly", wormBackupDate: "", wormBackupRetentionDays: "2555" },
      submitLabel: "Create backup",
      onSubmit: async (values) => {
        const retention = val(values, "wormBackupRetentionDays");
        const result = await api<Record<string, unknown>>("/api/worm/backup", {
          method: "POST",
          body: {
            mode: val(values, "wormBackupMode"),
            granularity: val(values, "wormBackupGranularity"),
            ...(val(values, "wormBackupDate") ? { date: val(values, "wormBackupDate") } : {}),
            ...(retention ? { retentionDays: Number(retention) } : {}),
          },
        });
        resultHost.textContent = JSON.stringify(result, null, 2);
        notify("success", `WORM backup ${String(result.manifestId ?? "")} created.`);
        await refreshStatus();
      },
    });
    mountForm(restoreHost, renderForm, wormRestoreSpec(), {
      initial: { wormRestoreManifest: "", wormRestoreReplay: "false" },
      submitLabel: "Restore backup",
      onSubmit: async (values) => {
        const secretRaw = val(values, "wormRestoreSecretKey").trim();
        let secretKey: unknown;
        if (secretRaw) {
          try {
            secretKey = JSON.parse(secretRaw);
          } catch {
            throw new Error("Offline backup secret key must be valid JSON");
          }
        }
        const result = await api<Record<string, unknown>>("/api/worm/restore", {
          method: "POST",
          body: {
            manifestId: val(values, "wormRestoreManifest"),
            replay: toBool(val(values, "wormRestoreReplay")),
            ...(secretKey ? { secretKey } : {}),
          },
        });
        resultHost.textContent = JSON.stringify(result, null, 2);
        notify("success", "WORM backup restored.");
        if (result.sessionsInvalidated) {
          notify("info", "All sessions were invalidated by restore; sign in again.");
          return;
        }
        await ctx.stores.accounts.fetch();
        await ctx.stores.transactions.fetch();
        await ctx.stores.periods.fetch();
        await refreshStatus();
      },
    });
  } else {
    replaceChildren(backupHost, muted("Backup creation requires company_owner or system_admin."));
    replaceChildren(restoreHost, muted("Restore requires offline CLI recovery or system_admin with HTTP restore explicitly enabled."));
  }

  const unsubscribe = ctx.stores.worm.subscribe(() => renderStatus());
  ctx.onCleanup(unsubscribe);

  const enabled = Boolean(ctx.session.modules.worm) && canWormVerify(ctx.session);
  const controls = enabled
    ? [
        section("WORM outbox", syncHost),
        section("Verify chain", verifyHost),
        section("Export transaction proof", proofHost),
        section("Create encrypted epoch backup", backupHost),
        section("Restore backup + replay", restoreHost),
      ]
    : [muted("WORM is not available for this book or role.")];

  replaceChildren(
    root,
    section("WORM archival", summaryHost, muted("S3 Object Lock + hybrid Ed25519/ML-DSA-65 hash chain (lazy-loaded sure-worm).")),
    section("Pending outbox", pendingHost),
    ...controls,
    section("Operation result", resultHost),
  );
  renderStatus();
  void refreshStatus();
  return { element: root };
}
