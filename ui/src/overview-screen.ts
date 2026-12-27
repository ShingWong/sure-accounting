// SPDX-License-Identifier: MIT
// Overview — the default landing screen. Four live exact-rational KPI cards
// (Cash, Open AR, Open AP, Net Income YTD), Pending Actions, Quick Actions and
// a first-run onboarding card on an empty book. Every figure is computed from
// existing APIs and guarded by RBAC/module flags with graceful fallbacks.

import { h, replaceChildren } from "@shing.wong/sure-ui";
import renderTable from "./generated/data-table.ts";
import { api } from "./api.ts";
import {
  canAccountManage,
  canAiRead,
  canBillManage,
  canCustomerManage,
  canInvoiceManage,
  canJournalDraft,
  canReportRead,
  canSubledgers,
  canVendorManage,
  formatRational,
  muted,
  notify,
  screenHeader,
  section,
} from "./helpers.ts";
import { renderTryDemoCard } from "./demo-panel.ts";
import { optionalRenderTryDemoCard } from "./generated/optional-ui.ts";
import { loadCurrencies, requestFormOpen } from "./workbench.ts";
import { addRat, decimalsForFraction, formatRatFixed, ratFromWire, sumRats, type Rat } from "./rational.ts";
import type { ScreenContext, ScreenHandle } from "./screens.ts";
import { errorMessage } from "./helpers.ts";

type Rec = Record<string, any>;

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

export function overviewScreen(ctx: ScreenContext): ScreenHandle {
  const root = h("div", { class: "sa-screen sa-overview" });
  const onboardingHost = h("div", { class: "sa-onboarding-host" });
  const kpiHost = h("div", { class: "sa-kpi-grid" });
  const pendingHost = h("div", { class: "sa-overview__pending" });
  const quickHost = h("div", { class: "sa-quick-actions" });
  const statusHost = h("p", { class: "sa-muted", role: "status" });
  let disposed = false;
  let loadedOnce = false;
  let pendingSeq = 0;

  const accounts = () => (ctx.stores.accounts.items as Rec[]) ?? [];
  const transactions = () => (ctx.stores.transactions.items as Rec[]) ?? [];

  const renderOnboarding = (): void => {
    const empty = accounts().length === 0 && transactions().length === 0;
    if (!empty) {
      replaceChildren(onboardingHost);
      return;
    }
    const actionRow = h(
      "div",
      { class: "sa-form__actions" },
      h(
        "button",
        {
          id: "sa-overview-setup-coa",
          type: "button",
          class: "btn-primary",
          onclick: () => ctx.navigate("accounts"),
        },
        "Set up chart of accounts",
      ),
      h(
        "button",
        {
          type: "button",
          class: "btn-secondary",
          onclick: () => ctx.navigate("accounts"),
        },
        "Open Chart of Accounts",
      ),
    );
    replaceChildren(
      onboardingHost,
      h(
        "section",
        { class: "sa-section sa-onboarding", "aria-label": "First-run onboarding" },
        h("h2", null, "Welcome to sure-accounting"),
        muted(
          "This book is empty. Apply a sample chart of accounts from Chart of Accounts, or try the optional synthetic Example Company below.",
        ),
        actionRow,
        optionalRenderTryDemoCard(ctx) ?? renderTryDemoCard(ctx),
      ),
    );
  };

  const currencyMeta = async (): Promise<{ code: string; decimals: number }> => {
    const baseCode = typeof ctx.session.baseCurrency === "string" && ctx.session.baseCurrency
      ? ctx.session.baseCurrency
      : "";
    if (!canReportRead(ctx.session)) {
      return { code: baseCode || "USD", decimals: 2 };
    }
    try {
      const loaded = await loadCurrencies(ctx);
      const code = baseCode || loaded.defaultCurrency || "USD";
      const match = loaded.currencies.find(
        (currency) => String(currency.mnemonic).toUpperCase() === code.toUpperCase(),
      );
      return { code, decimals: decimalsForFraction(match?.fraction ?? "100") };
    } catch {
      return { code: baseCode || "USD", decimals: 2 };
    }
  };

  const fmt = (value: Rat | undefined, decimals: number): string => {
    if (!value) return "—";
    try {
      return formatRatFixed(value, decimals);
    } catch {
      return formatRational({ num: value.n.toString(), denom: value.d.toString() }, decimals);
    }
  };

  const kpiCard = (id: string, label: string, value: string, detail: string): HTMLElement =>
    h(
      "section",
      { id, class: "sa-section sa-kpi-card", "data-kpi": id },
      h("span", { class: "sa-kpi-card__label" }, label),
      h("strong", { class: "sa-kpi-card__value sa-money sure-num" }, value),
      h("span", { class: "sa-kpi-card__detail sa-muted" }, detail),
    );

  const renderQuickActions = (): void => {
    const actions: HTMLElement[] = [];
    const add = (label: string, screen: string, kind: string, allowed: boolean, id?: string): void => {
      if (!allowed) return;
      actions.push(
        h(
          "button",
          {
            ...(id ? { id } : {}),
            type: "button",
            class: "btn-secondary",
            onclick: () => {
              if (kind) requestFormOpen(kind);
              ctx.navigate(screen);
            },
          },
          label,
        ),
      );
    };
    add("New Journal Draft", "journals", "journal", canJournalDraft(ctx.session), "sa-overview-new-journal");
    add("New Invoice", "invoices", "invoice", canSubledgers(ctx.session) && canReportRead(ctx.session) && canInvoiceManage(ctx.session), "sa-overview-new-invoice");
    add("New Bill", "bills", "bill", canSubledgers(ctx.session) && canReportRead(ctx.session) && canBillManage(ctx.session), "sa-overview-new-bill");
    add("New Account", "accounts", "account", canAccountManage(ctx.session), "sa-overview-new-account");
    add("New Customer", "customers", "customer", canCustomerManage(ctx.session) && canReportRead(ctx.session), "sa-overview-new-customer");
    add("New Vendor", "vendors", "vendor", canVendorManage(ctx.session) && canReportRead(ctx.session), "sa-overview-new-vendor");
    add("Trial Balance", "trial-balance", "", canReportRead(ctx.session), "sa-overview-trial-balance");
    add("Reports", "reports", "", canReportRead(ctx.session), "sa-overview-reports");
    replaceChildren(
      quickHost,
      actions.length > 0
        ? h("div", { class: "sa-form__actions sa-quick-actions__row" }, ...actions)
        : muted("No quick actions are available for this role."),
    );
  };

  const loadKpis = async (): Promise<void> => {
    const meta = await currencyMeta();
    const asOf = todayIso();
    let cash: Rat | undefined;
    let openAr: Rat | undefined;
    let openAp: Rat | undefined;
    let netIncome: Rat | undefined;

    if (canReportRead(ctx.session)) {
      try {
        const params = new URLSearchParams({
          asOf,
          currency: meta.code,
          includeZero: "false",
        });
        const tb = await api<{ accounts?: Rec[] }>(`/api/trial-balance?${params.toString()}`);
        const values = (tb.accounts ?? [])
          .filter((account) => ["CASH", "BANK"].includes(String(account.accountType)))
          .map((account) => ratFromWire(account.balance));
        cash = sumRats(values);
      } catch {
        cash = undefined;
      }
      try {
        const report = await api<Rec>(
          `/api/reports/income-statement?format=json&currency=${encodeURIComponent(meta.code)}`,
        );
        const ytdNet = report.totals?.ytdNetIncome;
        if (ytdNet) netIncome = ratFromWire(ytdNet);
      } catch {
        netIncome = undefined;
      }
    }
    if (canSubledgers(ctx.session) && canReportRead(ctx.session)) {
      try {
        const ar = await api<Rec>(
          `/api/reports/ar-aging?format=json&asOf=${asOf}&currency=${encodeURIComponent(meta.code)}`,
        );
        const outstanding = ar.totals?.outstanding;
        if (outstanding) openAr = ratFromWire(outstanding);
      } catch {
        openAr = undefined;
      }
      try {
        const ap = await api<Rec>(
          `/api/reports/ap-aging?format=json&asOf=${asOf}&currency=${encodeURIComponent(meta.code)}`,
        );
        const outstanding = ap.totals?.outstanding;
        if (outstanding) openAp = ratFromWire(outstanding);
      } catch {
        openAp = undefined;
      }
    }

    if (disposed) return;
    replaceChildren(
      kpiHost,
      kpiCard("sa-kpi-cash", "Cash", fmt(cash, meta.decimals), `Cash & bank accounts · ${meta.code}`),
      kpiCard("sa-kpi-ar", "Open AR", fmt(openAr, meta.decimals), `Open invoices · ${meta.code}`),
      kpiCard("sa-kpi-ap", "Open AP", fmt(openAp, meta.decimals), `Open bills · ${meta.code}`),
      kpiCard("sa-kpi-net-income", "Net Income YTD", fmt(netIncome, meta.decimals), `Year-to-date · ${meta.code}`),
    );
    statusHost.textContent = loadedOnce ? statusHost.textContent : "Live figures refresh from the server-scoped APIs.";
    loadedOnce = true;
  };

  const loadPending = async (): Promise<void> => {
    const seq = ++pendingSeq;
    const drafts = transactions().filter((tx) => tx.status === "draft" || tx.status === "pending_approval").length;
    let unmatchedBank = 0;
    let bankKnown = false;
    if (canSubledgers(ctx.session) && canReportRead(ctx.session)) {
      try {
        const data = await api<{ statements?: Rec[] }>("/api/bank/statements?limit=200");
        if (disposed || seq !== pendingSeq) return;
        unmatchedBank = (data.statements ?? []).reduce((count, statement) => {
          const lines = Array.isArray(statement.lines) ? statement.lines : [];
          return count + lines.filter((line: Rec) => line.reconcileState === "unmatched").length;
        }, 0);
        bankKnown = true;
      } catch {
        if (disposed || seq !== pendingSeq) return;
        bankKnown = false;
      }
    }
    let aiPending: number | null = null;
    if (canSubledgers(ctx.session) && canAiRead(ctx.session)) {
      try {
        const data = await api<{ proposals?: Rec[] }>("/api/ai/proposals");
        if (disposed || seq !== pendingSeq) return;
        aiPending = (data.proposals ?? []).filter((proposal) => proposal.status === "pending").length;
      } catch {
        if (disposed || seq !== pendingSeq) return;
        aiPending = null;
      }
    }
    if (disposed || seq !== pendingSeq) return;
    const rows: Rec[] = [
      { id: "drafts", action: "Drafts awaiting approval", count: String(drafts), note: "Journal drafts & pending approvals" },
    ];
    if (canSubledgers(ctx.session) && canReportRead(ctx.session)) {
      rows.push({
        id: "bank",
        action: "Unmatched bank lines",
        count: bankKnown ? String(unmatchedBank) : "—",
        note: "Imported statements awaiting match/reconcile",
      });
    }
    if (canSubledgers(ctx.session) && canAiRead(ctx.session)) {
      rows.push({
        id: "ai",
        action: "Pending AI proposals",
        count: aiPending === null ? "—" : String(aiPending),
        note: "AI proposals awaiting human review",
      });
    }
    replaceChildren(
      pendingHost,
      renderTable({
        columns: [
          { name: "action", label: "Pending action" },
          { name: "count", label: "Count" },
          { name: "note", label: "Details" },
        ],
        rows,
        idKey: "id",
        emptyText: "No pending actions.",
      }) as HTMLElement,
    );
  };

  const refresh = async (): Promise<void> => {
    try {
      await Promise.all([loadKpis(), loadPending()]);
    } catch (error) {
      notify("error", errorMessage(error));
    }
  };

  const renderAll = (): void => {
    renderOnboarding();
    renderQuickActions();
  };

  const unsubscribeAccounts = ctx.stores.accounts.subscribe(renderAll);
  const unsubscribeTransactions = ctx.stores.transactions.subscribe(() => {
    renderAll();
    void loadPending().catch(() => undefined);
  });
  ctx.onCleanup(unsubscribeAccounts);
  ctx.onCleanup(unsubscribeTransactions);
  ctx.onCleanup(() => {
    disposed = true;
  });

  replaceChildren(
    root,
    screenHeader("General", "Overview"),
    onboardingHost,
    kpiHost,
    section("Pending Actions", pendingHost),
    section("Quick Actions", quickHost),
    statusHost,
  );
  renderAll();
  void refresh();
  return { element: root };
}
