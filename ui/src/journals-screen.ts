// SPDX-License-Identifier: MIT
// General Ledger Journals workbench: filtered/paginated journal list → detail
// with approval banner, attachment metadata, voucher export → composer with
// real account pickers and exact balanced split lines. Supports draft edit
// (PATCH + expectedVersion), approve, post, void, reverse and copy.

import { h, replaceChildren } from "@shing.wong/sure-ui";
import renderForm from "./generated/form.ts";
import renderTable from "./generated/data-table.ts";
import renderApprovalBanner from "./generated/approval-banner.ts";
import { api } from "./api.ts";
import {
  canJournalApprove,
  canJournalDraft,
  canJournalPost,
  canReportRead,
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
  accountOptions,
  appendPager,
  currencyOptions,
  downloadFromUrl,
  formSpec,
  handleActionError,
  loadCurrencies,
  makeOptions,
  openScopedPrint,
  todayIso,
  type Rec,
} from "./workbench.ts";
import { renderJournalLines, type JournalLineDraft, type JournalLinesController } from "./journal-lines.ts";
import { decimalsForFraction, formatRatFixed } from "./rational.ts";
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

function transactionDebitTotal(tx: Rec): { num: string; denom: string } {
  let num = 0n;
  let den = 1n;
  for (const split of Array.isArray(tx.splits) ? tx.splits : []) {
    const value = split.value;
    if (!value || BigInt(value.num) <= 0n) continue;
    const n = BigInt(value.num);
    const d = BigInt(value.denom);
    num = num * d + n * den;
    den = den * d;
  }
  return { num: num.toString(), denom: den.toString() };
}

function rationalInputText(rawNum: unknown, rawDenom: unknown): string {
  const num = BigInt(String(rawNum ?? "0"));
  const denom = BigInt(String(rawDenom ?? "1"));
  if (denom === 0n) return "0";
  let reduced = denom < 0n ? -denom : denom;
  const signed = denom < 0n ? -num : num;
  const abs = signed < 0n ? -signed : signed;
  while (reduced % 2n === 0n) reduced /= 2n;
  while (reduced % 5n === 0n) reduced /= 5n;
  if (reduced !== 1n) return `${abs}/${denom < 0n ? -denom : denom}`;
  return formatRatFixed({ n: abs, d: denom < 0n ? -denom : denom }, 8).replace(/\.?0+$/, "") || "0";
}

function draftLinesFromSplits(splits: Rec[], accounts: Rec[]): JournalLineDraft[] {
  const accountIds = makeOptions(accounts, (item) => `${item.code ? `${item.code} ` : ""}${item.name}`, (item) => String(item.id));
  void accountIds;
  const lines = (Array.isArray(splits) ? splits : []).map((split) => {
    const num = BigInt(split.value?.num ?? "0");
    const den = BigInt(split.value?.denom ?? "1");
    const amount = rationalInputText(num < 0n ? -num : num, den);
    return {
      accountId: String(split.accountId ?? ""),
      memo: String(split.memo ?? ""),
      debit: num > 0n ? amount : "",
      credit: num < 0n ? amount : "",
    };
  });
  if (lines.length === 0) {
    return [
      { accountId: "", memo: "", debit: "", credit: "" },
      { accountId: "", memo: "", debit: "", credit: "" },
    ];
  }
  return lines;
}

export function journalsScreen(ctx: ScreenContext): ScreenHandle {
  const root = h("div", { class: "sa-screen" });
  if (!canReportRead(ctx.session) && !canJournalDraft(ctx.session)) {
    replaceChildren(root, muted("This role cannot read journal entries."));
    return { element: root };
  }
  const draftAllowed = canJournalDraft(ctx.session);
  const approver = canJournalApprove(ctx.session);
  const poster = canJournalPost(ctx.session);
  const authActive = Boolean(ctx.session.authActive);

  const filterHost = h("div");
  const summaryHost = h("h3");
  const listHost = h("div", { class: "sa-table-wrap" });
  const pagerHost = h("div");
  const detailHost = h("div");
  const composerLinesHost = h("div", { class: "sa-table-wrap" });
  const composerHint = h("p", { class: "sa-muted", role: "status" });

  let transactions: Rec[] = [];
  let nextCursor: string | null = null;
  const cursorHistory: string[] = [];
  let selectedId: string | null = null;
  let accounts: Rec[] = [];
  let accountSet = makeOptions([], (item) => `${item.code ? `${item.code} ` : ""}${item.name}`, (item) => String(item.id));
  let currencies: Rec[] = [];
  let currencySet = makeOptions([], (item) => String(item.mnemonic), (item) => String(item.id));
  let filterValues: Record<string, string> = {
    status: "All statuses",
    account: "All accounts",
    fromDate: "",
    toDate: "",
    q: "",
  };
  let headerCtrl: FormCtrl | null = null;
  let linesCtrl: JournalLinesController | null = null;
  let composerLines: JournalLineDraft[] = [
    { accountId: "", memo: "", debit: "", credit: "" },
    { accountId: "", memo: "", debit: "", credit: "" },
  ];
  let editingId: string | null = null;
  let editingVersion: number | null = null;
  let composerDirty = false;
  let loadSeq = 0;
  let disposed = false;

  const accountLabel = (id: unknown): string => {
    const account = accounts.find((entry) => String(entry.id) === String(id));
    return account ? `${account.code ? `${account.code} ` : ""}${account.name}` : String(id);
  };
  const currencyMnemonic = (ref: unknown): string => {
    const value = String(ref ?? "");
    const found = currencies.find((currency) => String(currency.id) === value || String(currency.mnemonic).toUpperCase() === value.toUpperCase());
    return String(found?.mnemonic ?? value);
  };
  const currencyIdForMnemonic = (mnemonic: string): string => currencySet.resolve(mnemonic) || mnemonic;
  const currencyDecimals = (ref: unknown): number => {
    const value = String(ref ?? "");
    const found = currencies.find((currency) => String(currency.id) === value || String(currency.mnemonic).toUpperCase() === value.toUpperCase());
    return decimalsForFraction(found?.fraction);
  };

  const periodWarning = (postDate: string): string => {
    const periods = (ctx.stores.periods.items as Rec[]) ?? [];
    const matching = periods.find((period) => period.startDate <= postDate && postDate <= period.endDate);
    if (matching && matching.status !== "open") {
      return `Warning: post date falls in ${String(matching.name)} (${String(matching.status)}). Drafts may be prepared, but posting may fail with E_PERIOD_CLOSED.`;
    }
    return "Drafts may be prepared in closed periods, but posting enforces E_PERIOD_CLOSED for hard/soft-closed periods.";
  };

  const loadList = async (cursor?: string): Promise<void> => {
    const seq = ++loadSeq;
    try {
      const params = new URLSearchParams({ limit: "100" });
      const status = filterValues.status ?? "All statuses";
      if (status !== "All statuses") params.set("status", status);
      const accountFilter = filterValues.account ?? "All accounts";
      if (!accountFilter.startsWith("All ")) {
        const accountId = accountSet.resolve(accountFilter);
        if (accountId) params.set("account", accountId);
      }
      if (filterValues.fromDate) params.set("fromDate", filterValues.fromDate);
      if (filterValues.toDate) params.set("toDate", filterValues.toDate);
      if (filterValues.q) params.set("q", filterValues.q);
      if (cursor) params.set("cursor", cursor);
      const data = await api<{ transactions: Rec[]; nextCursor?: string }>(`/api/transactions?${params.toString()}`);
      if (disposed || seq !== loadSeq) return;
      transactions = data.transactions ?? [];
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
    const rows = transactions.map((tx) => ({
      id: tx.id,
      postDate: tx.postDate,
      num: tx.num ?? "",
      description: tx.description ?? "",
      status: statusBadge(tx.status),
      amount: formatRatFixed(
        (() => {
          const total = transactionDebitTotal(tx);
          return { n: BigInt(total.num), d: BigInt(total.denom) };
        })(),
        currencyDecimals(tx.currencyId),
      ),
      currency: currencyMnemonic(tx.currencyId),
      version: `v${tx.version}`,
    }));
    replaceChildren(
      listHost,
      renderTable({
        columns: [
          { name: "postDate", label: "Date" },
          { name: "num", label: "Ref" },
          { name: "description", label: "Description" },
          { name: "status", label: "Status" },
          { name: "amount", label: "Amount" },
          { name: "currency", label: "Currency" },
          { name: "version", label: "Version" },
        ],
        rows,
        idKey: "id",
        selectedId,
        emptyText: "No journal entries match the current filters.",
        onRowClick: (row: Rec) => {
          selectTransaction(String(row.id));
        },
      }) as HTMLElement,
    );
    const draftCount = transactions.filter((tx) => tx.status === "draft").length;
    const postedCount = transactions.filter((tx) => tx.status === "posted").length;
    summaryHost.textContent = `${transactions.length} journal entries loaded · ${draftCount} draft · ${postedCount} posted${nextCursor ? " · more pages available" : ""}`;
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

  const selectedTx = (): Rec | null => transactions.find((tx) => String(tx.id) === selectedId) ?? null;

  const renderDetail = (): void => {
    const tx = selectedTx();
    if (!tx) {
      replaceChildren(detailHost, muted("Select a journal row to inspect splits, lifecycle actions and attachments."));
      return;
    }
    const sameCreator = Boolean(
      authActive &&
        ((tx.createdBy && tx.createdBy === (ctx.session.user?.id ?? "")) ||
          (tx.lastEditedBy && tx.lastEditedBy === (ctx.session.user?.id ?? ""))),
    );
    const actions: Array<Rec> = [];
    if (tx.status === "draft") {
      const enabled = approver && !sameCreator;
      actions.push({
        id: "approve",
        label: enabled ? "Approve" : !approver ? "Approve — requires controller/company_owner" : "Approve — separation of duties (creator cannot approve)",
        kind: "approve",
        disabled: !enabled,
      });
      actions.push({
        id: "void",
        label: draftAllowed ? "Void" : "Void — requires journal draft permission",
        kind: "reject",
        disabled: !draftAllowed,
      });
    } else if (tx.status === "pending_approval") {
      const enabled = poster && !sameCreator;
      actions.push({
        id: "post",
        label: enabled ? "Post" : !poster ? "Post — requires controller/company_owner" : "Post — separation of duties (creator cannot post)",
        kind: "approve",
        disabled: !enabled,
      });
      actions.push({
        id: "void",
        label: draftAllowed ? "Void" : "Void — requires journal draft permission",
        kind: "reject",
        disabled: !draftAllowed,
      });
    } else if (tx.status === "posted") {
      const enabled = poster && !sameCreator;
      actions.push({
        id: "reverse",
        label: enabled ? "Reverse" : !poster ? "Reverse — requires controller/company_owner" : "Reverse — separation of duties (creator cannot reverse)",
        kind: "neutral",
        disabled: !enabled,
      });
    }
    actions.push({ id: "copy", label: "Copy to new draft", kind: "neutral", disabled: !draftAllowed });
    actions.push({ id: "print", label: "Print voucher (journal register)", kind: "neutral" });
    actions.push({ id: "download", label: "Download voucher HTML", kind: "neutral" });
    actions.push({ id: "clear", label: "Clear selection", kind: "neutral" });

    const splitRows = (Array.isArray(tx.splits) ? tx.splits : []).map((split: Rec, index: number) => {
      const num = BigInt(split.value?.num ?? "0");
      const denom = BigInt(split.value?.denom ?? "1");
      const abs = num < 0n ? -num : num;
      return {
        id: split.id ?? `split-${index}`,
        account: accountLabel(split.accountId),
        memo: split.memo ?? "",
        debit: num > 0n ? formatRatFixed({ n: abs, d: denom }, currencyDecimals(tx.currencyId)) : "",
        credit: num < 0n ? formatRatFixed({ n: abs, d: denom }, currencyDecimals(tx.currencyId)) : "",
        reconcile: split.reconcileState ?? "",
      };
    });
    const attachments = Array.isArray(tx.attachments) ? tx.attachments : [];
    replaceChildren(
      detailHost,
      renderApprovalBanner({
        title: `Journal ${String(tx.id).slice(0, 8)} · ${String(tx.status)}`,
        message: `${String(tx.postDate)} — ${String(tx.description ?? "(no description)")} · version ${String(tx.version)} · currency ${currencyMnemonic(tx.currencyId)}`,
        status: tx.status === "posted" ? "approved" : tx.status === "voided" ? "rejected" : "pending",
        requester: `Created by ${String(tx.createdBy ?? "local")}${tx.approvedBy ? ` · approved by ${String(tx.approvedBy)}` : ""}${tx.postedBy ? ` · posted by ${String(tx.postedBy)}` : ""}${tx.reversesTxId ? ` · reverses ${String(tx.reversesTxId).slice(0, 8)}` : ""}`,
        actions,
        onAction: async (actionId: string) => {
          if (actionId === "clear") {
            selectedId = null;
            renderList();
            renderDetail();
            return;
          }
          if (actionId === "copy") {
            openCopy(tx);
            return;
          }
          if (actionId === "print") {
            try {
              const params = new URLSearchParams({
                fromDate: String(tx.postDate),
                toDate: String(tx.postDate),
                currency: currencyMnemonic(tx.currencyId),
                format: "html",
              });
              openScopedPrint(ctx, "/api/reports/journal-register", params);
            } catch (error) {
              notify("error", errorWithCode(error));
            }
            return;
          }
          if (actionId === "download") {
            try {
              const params = new URLSearchParams({
                fromDate: String(tx.postDate),
                toDate: String(tx.postDate),
                currency: currencyMnemonic(tx.currencyId),
                format: "html",
                download: "1",
              });
              const bytes = await downloadFromUrl(
                `/api/reports/journal-register?${params.toString()}`,
                `journal-${String(tx.id).slice(0, 8)}.html`,
              );
              notify("success", `Voucher journal register downloaded (${bytes} bytes).`);
            } catch (error) {
              notify("error", errorWithCode(error));
            }
            return;
          }
          if (actionId === "reverse" || actionId === "approve" || actionId === "post" || actionId === "void") {
            if (actionId === "reverse") {
              const confirmed = await openConfirmDialog({
                title: "Reverse posted journal?",
                detail: `Reverse posted journal ${String(tx.id).slice(0, 8)}? A new linked reversal entry will be posted.`,
                confirmLabel: "Reverse journal",
                danger: true,
              });
              if (!confirmed) return;
            }
            try {
              await api(`/api/transactions/${encodeURIComponent(String(tx.id))}/${actionId}`, {
                method: "POST",
                body: { expectedVersion: tx.version },
              });
              clearConflictBanner();
              notify("success", `Journal ${actionId === "approve" ? "approved" : actionId === "post" ? "posted" : actionId === "reverse" ? "reversed" : "voided"}.`);
              if (editingId === String(tx.id)) {
                composerDirty = false;
              }
              await loadList();
              if (actionId === "post" || actionId === "reverse" || actionId === "void") {
                void ctx.stores.transactions.fetch().catch(() => undefined);
              }
            } catch (error) {
              if (isConflictError(error)) {
                await ctx.resync(error, async () => {
                  await loadList();
                  renderDetail();
                });
              } else {
                notify("error", errorWithCode(error));
              }
            }
          }
        },
      }),
      h(
        "div",
        { class: "sa-table-wrap" },
        renderTable({
          columns: [
            { name: "account", label: "Account" },
            { name: "memo", label: "Memo" },
            { name: "debit", label: "Debit" },
            { name: "credit", label: "Credit" },
            { name: "reconcile", label: "Rec" },
          ],
          rows: splitRows,
          idKey: "id",
          emptyText: "No splits.",
        }) as HTMLElement,
      ),
      muted(
        `Attachments: ${attachments.length}${attachments.length ? ` — ${attachments.join(", ")}` : " (none)"} · ` +
          `Closed-period policy: drafts allowed; posting blocked in hard-closed periods and by role in soft-closed periods.`,
      ),
    );
  };

  const validateLinesAndPayload = (headerValues: Record<string, string>): {
    postDate: string;
    description: string | null;
    num: string | null;
    currency: string;
    splits: Array<Rec>;
  } => {
    if (!linesCtrl) throw new Error("Journal line editor is unavailable.");
    const lines = linesCtrl.getLines();
    const splits = lines
      .filter((line) => line.accountId && (String(line.debit).trim() !== "" || String(line.credit).trim() !== ""))
      .map((line) => ({
        accountId: line.accountId,
        memo: line.memo ?? "",
        debit: line.debit || "",
        credit: line.credit || "",
      }));
    if (splits.length < 2) throw new Error("Add at least two balanced split lines with accounts.");
    return {
      postDate: val(headerValues, "postDate") || todayIso(),
      description: val(headerValues, "description") || null,
      num: val(headerValues, "num") || null,
      currency: val(headerValues, "currency") || ctx.session.baseCurrency || "USD",
      splits,
    };
  };

  const saveDraft = async (values: Record<string, string>): Promise<void> => {
    const payload = validateLinesAndPayload(values);
    try {
      if (editingId) {
        const result = await api<{ transaction: Rec }>(`/api/transactions/${encodeURIComponent(editingId)}`, {
          method: "PATCH",
          body: { ...payload, expectedVersion: editingVersion },
        });
        clearConflictBanner();
        notify("success", `Draft ${String(result.transaction?.id ?? editingId).slice(0, 8)} updated.`);
        composerDirty = false;
        selectedId = editingId;
        editingVersion = Number(result.transaction?.version ?? editingVersion);
        await loadList();
        const refreshed = selectedTx();
        if (refreshed && String(refreshed.status) === "draft") openEdit(refreshed);
      } else {
        const result = await api<{ transaction: Rec }>("/api/transactions/draft", { method: "POST", body: payload });
        clearConflictBanner();
        notify("success", `Draft ${String(result.transaction?.id ?? "").slice(0, 8)} saved.`);
        composerDirty = false;
        selectedId = null;
        await loadList();
        resetComposerNew();
      }
    } catch (error) {
      if (isConflictError(error)) {
        composerDirty = false;
        await ctx.resync(error, async () => {
          await loadList();
          if (editingId) {
            const refreshed = transactions.find((tx) => String(tx.id) === editingId);
            if (refreshed && String(refreshed.status) === "draft") openEdit(refreshed);
            else resetComposerNew();
          } else {
            resetComposerNew();
          }
        });
        return;
      }
      throw new Error(errorWithCode(error));
    }
  };

  const renderComposerLines = (): void => {
    const headerValues = headerCtrl?.getValues() ?? {};
    const currency = val(headerValues, "currency") || ctx.session.baseCurrency || "USD";
    linesCtrl = renderJournalLines({
      lines: composerLines,
      accounts,
      currency,
      submitLabel: editingId ? "Update draft" : "Save draft",
      onChange: (next) => {
        composerLines = next;
        composerDirty = true;
      },
      onSubmit: async (next) => {
        composerLines = next;
        await saveDraft(headerCtrl?.getValues() ?? {});
      },
    });
    replaceChildren(composerLinesHost, linesCtrl.element);
  };

  // We build a fixed composer wrapper once so mountForm targets a stable child
  // host and does not replace the wrapper itself.
  const composerFormHost = h("div");
  const composerHeaderRow = h(
    "div",
    { class: "sa-form__actions" },
    h(
      "button",
      {
        id: "sa-journal-new",
        type: "button",
        class: "btn-secondary",
        disabled: !draftAllowed,
        title: draftAllowed ? "Start a new journal draft" : "Requires journal:draft permission",
        onclick: () => resetComposerNew(),
      },
      draftAllowed ? "New journal draft" : "New journal draft — requires journal:draft",
    ),
  );

  function createComposerOnChange(): (name: string, value: string) => void {
    return (name, value) => {
      composerDirty = true;
      if (name === "currency") {
        linesCtrl?.setCurrency(value);
      } else if (name === "postDate") {
        composerHint.textContent = periodWarning(value || todayIso());
      }
    };
  }

  function mountComposerForm(initial: Record<string, string>, submitLabel: string): void {
    if (!draftAllowed) {
      replaceChildren(composerFormHost, muted("Drafting journals requires journal:draft (ap_ar_clerk, bookkeeper, controller, company_owner or agent_scoped)."));
      replaceChildren(composerLinesHost);
      headerCtrl = null;
      linesCtrl = null;
      return;
    }
    headerCtrl = mountForm(composerFormHost, renderForm, formSpec("journal-entry", "Journal entry", [
      field("postDate", "Post date", { required: true, inputType: "date", type: "date-iso" }),
      field("description", "Description", { control: "textarea", type: "text" }),
      field("num", "Reference", { type: "text", placeholder: "JE-2026-0001" }),
      field("currency", "Currency", { required: true, control: "select", options: currencySet.options.length > 0 ? currencySet.options : [ctx.session.baseCurrency ?? "USD"] }),
    ]), {
      initial,
      submitLabel,
      onChange: createComposerOnChange(),
      onSubmit: async (values) => {
        await saveDraft(values);
      },
    });
    composerHint.textContent = periodWarning(initial.postDate ?? todayIso());
    renderComposerLines();
  }

  function resetComposerNew(): void {
    editingId = null;
    editingVersion = null;
    composerDirty = false;
    composerLines = [
      { accountId: "", memo: "", debit: "", credit: "" },
      { accountId: "", memo: "", debit: "", credit: "" },
    ];
    const currency = ctx.session.baseCurrency ?? currencies[0]?.mnemonic ?? "USD";
    mountComposerForm({ postDate: todayIso(), description: "", num: "", currency }, "Save draft");
  }

  function openEdit(tx: Rec): void {
    editingId = String(tx.id);
    editingVersion = Number(tx.version);
    composerDirty = false;
    composerLines = draftLinesFromSplits(Array.isArray(tx.splits) ? tx.splits : [], accounts);
    mountComposerForm(
      {
        postDate: String(tx.postDate ?? todayIso()),
        description: String(tx.description ?? ""),
        num: String(tx.num ?? ""),
        currency: currencyMnemonic(tx.currencyId),
      },
      "Update draft",
    );
  }

  function openCopy(tx: Rec): void {
    editingId = null;
    editingVersion = null;
    composerDirty = false;
    composerLines = draftLinesFromSplits(Array.isArray(tx.splits) ? tx.splits : [], accounts);
    mountComposerForm(
      {
        postDate: todayIso(),
        description: `Copy of ${String(tx.description ?? "journal")}`,
        num: tx.num ? `${String(tx.num)}-COPY` : "",
        currency: currencyMnemonic(tx.currencyId),
      },
      "Save draft",
    );
    notify("info", `Journal copied into a new draft (${String(tx.id).slice(0, 8)}).`);
  }

  function selectTransaction(id: string): void {
    selectedId = id;
    composerDirty = false;
    renderList();
    renderDetail();
    const tx = selectedTx();
    if (tx && draftAllowed && String(tx.status) === "draft") {
      openEdit(tx);
    }
  }

  const subscribe = ctx.subscribePush
    ? ctx.subscribePush("transaction", () => {
        cursorHistory.length = 0;
        void loadList();
      })
    : () => undefined;
  ctx.onCleanup(subscribe);
  ctx.onCleanup(() => {
    disposed = true;
  });
  const unsubscribeAccounts = ctx.stores.accounts.subscribe(() => {
    accounts = ((ctx.stores.accounts.items as Rec[]) ?? []).filter((account) => !account.archived && !account.placeholder && account.accountType !== "ROOT");
    accountSet = makeOptions(accounts, (item) => `${item.code ? `${item.code} ` : ""}${item.name}`, (item) => String(item.id));
    if (!composerDirty && draftAllowed) renderComposerLines();
    renderList();
    renderDetail();
  });
  ctx.onCleanup(unsubscribeAccounts);

  replaceChildren(
    root,
    section("Journals", muted("Filtered journal workbench with real account pickers, balanced exact split lines, draft editing, approvals, reversals and voucher export."), summaryHost, filterHost, listHost, pagerHost),
    section("Selected journal", detailHost),
    section("Journal composer", composerHeaderRow, composerFormHost, composerLinesHost, composerHint),
  );

  void (async () => {
    try {
      accounts = ((ctx.stores.accounts.items as Rec[]) ?? []).filter((account) => !account.archived && !account.placeholder && account.accountType !== "ROOT");
      accountSet = makeOptions(accounts, (item) => `${item.code ? `${item.code} ` : ""}${item.name}`, (item) => String(item.id));
      const currencyData = await loadCurrencies(ctx);
      currencies = currencyData.currencies;
      currencySet = currencyOptions(currencies);
      const defaultMnemonic = currencyData.defaultCurrency || ctx.session.baseCurrency || "USD";
      const initialCurrency = currencies.find((currency) => String(currency.mnemonic).toUpperCase() === defaultMnemonic.toUpperCase())?.mnemonic ?? ctx.session.baseCurrency ?? "USD";
      const filterAccount = makeOptions(accounts, (item) => `${item.code ? `${item.code} ` : ""}${item.name}`, (item) => String(item.id));
      mountForm(filterHost, renderForm, formSpec("journal-filters", "Journal filters", [
        field("status", "Status", { control: "select", options: ["All statuses", "draft", "pending_approval", "posting_pending_worm", "posted", "reversed", "voided"] }),
        field("account", "Account", { control: "select", options: ["All accounts", ...filterAccount.options] }),
        field("fromDate", "From date", { inputType: "date", type: "date-iso" }),
        field("toDate", "To date", { inputType: "date", type: "date-iso" }),
        field("q", "Search description or reference", { type: "text" }),
      ]), {
        initial: filterValues,
        submitLabel: "Filter journals",
        onChange: (name, value) => {
          filterValues[name] = value;
        },
        onSubmit: async (values) => {
          filterValues = { ...filterValues, ...values };
          cursorHistory.length = 0;
          await loadList();
        },
      });
      mountComposerForm({ postDate: todayIso(), description: "", num: "", currency: String(initialCurrency) }, "Save draft");
      await loadList();
    } catch (error) {
      notify("error", errorWithCode(error));
      replaceChildren(listHost, muted(errorWithCode(error)));
    }
  })();
  return { element: root };
}
