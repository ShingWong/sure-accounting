// SPDX-License-Identifier: MIT
// Server-first entity stores from @shing.wong/sure-state/core. Every write is
// re-fetched from the server; WebSocket push updates are applied through
// sure-state's applyPushEvent, with version fencing enabled.

import { createEntityStore } from "@shing.wong/sure-state/core";
import { api } from "./api.ts";
import type { PushBus, PushEventMessage } from "./ws.ts";

export interface AccountItem {
  id: string;
  companyId: string;
  bookId: string;
  code: string | null;
  name: string;
  accountType: string;
  commodityId: string;
  parentId: string | null;
  description: string | null;
  hidden: boolean;
  placeholder: boolean;
  normalBalance: string;
  archived: boolean;
  version: number;
  [key: string]: unknown;
}

export interface TransactionItem {
  id: string;
  companyId: string;
  bookId: string;
  currencyId: string;
  num: string | null;
  postDate: string;
  description: string | null;
  status: string;
  reversesTxId: string | null;
  createdBy: string | null;
  approvedBy: string | null;
  postedBy: string | null;
  version: number;
  attachments: string[];
  splits: Array<{
    id: string;
    accountId: string;
    memo: string | null;
    reconcileState: string;
    value: { num: string; denom: string };
    quantity: { num: string; denom: string };
    lineOrder: number;
  }>;
  [key: string]: unknown;
}

export interface PeriodItem {
  id: string;
  companyId: string;
  bookId: string;
  name: string;
  startDate: string;
  endDate: string;
  status: string;
  closedBy: string | null;
  closedAt: string | null;
  version: number;
  [key: string]: unknown;
}

function withReload<T>(
  pushBus: PushBus,
  entityType: string,
  fetchReload: () => Promise<void>,
  handler: (event: any) => void,
): () => void {
  return pushBus.subscribe(entityType, (event: PushEventMessage) => {
    if (event.type === "reload" || event.type === "invalidate") {
      void fetchReload().catch(() => undefined);
      return;
    }
    if (event.entity && typeof event.entity.id === "string") {
      handler({ type: event.type, entity: event.entity });
    }
  });
}

export function createStores(pushBus: PushBus) {
  let accounts: ReturnType<typeof buildAccountStore> | undefined;
  let transactions: ReturnType<typeof buildTransactionStore> | undefined;
  let periods: ReturnType<typeof buildPeriodStore> | undefined;
  let worm: ReturnType<typeof buildWormStore> | undefined;
  accounts = buildAccountStore(pushBus, () => accounts!.fetch());
  transactions = buildTransactionStore(pushBus, () => transactions!.fetch());
  periods = buildPeriodStore(pushBus, () => periods!.fetch());
  worm = buildWormStore(pushBus, () => worm!.fetch());
  return { accounts, transactions, periods, worm };
}

function buildAccountStore(pushBus: PushBus, reload: () => Promise<void>) {
  let store: any;
  store = createEntityStore<AccountItem>({
    name: "account",
    sync: "server-first",
    versioning: true,
    api: {
      list: async () => (await api<{ accounts: AccountItem[] }>("/api/accounts?includeArchived=true")).accounts,
      getById: async (id) => (await api<{ account: AccountItem }>(`/api/accounts/${encodeURIComponent(id)}`)).account,
      create: async (data) => (await api<{ account: AccountItem }>("/api/accounts", { method: "POST", body: data })).account,
      update: async (id, data) =>
        (await api<{ account: AccountItem }>(`/api/accounts/${encodeURIComponent(id)}`, { method: "PATCH", body: data })).account,
      remove: async (id) => {
        await api(`/api/accounts/${encodeURIComponent(id)}/archive`, { method: "POST", body: {} });
      },
    },
    onSubscribe: (handler) => withReload(pushBus, "account", reload, handler),
  });
  return store;
}

function buildTransactionStore(pushBus: PushBus, reload: () => Promise<void>) {
  let store: any;
  store = createEntityStore<TransactionItem>({
    name: "transaction",
    sync: "server-first",
    versioning: true,
    api: {
      list: async () => (await api<{ transactions: TransactionItem[] }>("/api/transactions?limit=200")).transactions,
      getById: async (id) =>
        (await api<{ transaction: TransactionItem }>(`/api/transactions/${encodeURIComponent(id)}`)).transaction,
      create: async (data) =>
        (await api<{ transaction: TransactionItem }>("/api/transactions/draft", { method: "POST", body: data })).transaction,
      update: async (id, data) =>
        (await api<{ transaction: TransactionItem }>(`/api/transactions/${encodeURIComponent(id)}`, { method: "PATCH", body: data })).transaction,
      remove: async () => {
        throw new Error("delete is not supported for transactions; void or reverse instead");
      },
    },
    onSubscribe: (handler) => withReload(pushBus, "transaction", reload, handler),
  });
  return store;
}

function buildPeriodStore(pushBus: PushBus, reload: () => Promise<void>) {
  let store: any;
  store = createEntityStore<PeriodItem>({
    name: "period",
    sync: "server-first",
    versioning: true,
    api: {
      list: async () => (await api<{ periods: PeriodItem[] }>("/api/periods")).periods,
      getById: async (id) => {
        const items = (await api<{ periods: PeriodItem[] }>("/api/periods")).periods;
        const found = items.find((item) => item.id === id);
        if (!found) throw new Error("period not found");
        return found;
      },
      create: async (data) =>
        (await api<{ period: PeriodItem }>("/api/periods", { method: "POST", body: data })).period,
      update: async (id, data) =>
        (await api<{ period: PeriodItem }>(`/api/periods/${encodeURIComponent(id)}/reopen`, { method: "POST", body: data })).period,
      remove: async () => {
        throw new Error("periods cannot be deleted");
      },
    },
    onSubscribe: (handler) => withReload(pushBus, "period", reload, handler),
  });
  return store;
}

export type AppStores = ReturnType<typeof createStores>;

function buildWormStore(pushBus: PushBus, reload: () => Promise<void>) {
  let store: any;
  store = createEntityStore<Record<string, any>>({
    name: "worm",
    sync: "server-first",
    versioning: false,
    api: {
      list: async () => {
        const status = await api<Record<string, unknown>>("/api/worm/status");
        return [{ id: "worm-status", ...status }];
      },
      getById: async (id) => {
        const items = (await api<Record<string, unknown>>("/api/worm/status")) as Record<string, any>;
        return { id, ...items };
      },
      create: async () => {
        throw new Error("worm status is read-only");
      },
      update: async () => {
        throw new Error("worm status is read-only");
      },
      remove: async () => {
        throw new Error("worm status is read-only");
      },
    },
    onSubscribe: (handler) => withReload(pushBus, "worm", reload, handler),
  });
  return store;
}
