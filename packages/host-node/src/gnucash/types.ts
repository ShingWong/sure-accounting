// SPDX-License-Identifier: MIT
// Clean-room MIT GnuCash interoperability bridge data model and options.
// These types are authored from the public GnuCash interchange concepts
// (accounts, commodities, transactions/splits, prices) with zero copied code
// or DDL.

export interface GncCommodity {
  id: string | null;
  namespace: string;
  mnemonic: string;
  fullname: string | null;
  cusip: string | null;
  fraction: bigint;
  quoteFlag: boolean;
  quoteSource: string | null;
}

export interface GncAccount {
  id: string;
  code: string | null;
  name: string;
  accountType: string;
  commodityNamespace: string;
  commodityMnemonic: string;
  commodityScu: bigint;
  nonStdScu: boolean;
  parentId: string | null;
  description: string | null;
  hidden: boolean;
  placeholder: boolean;
  normalBalance: string;
  archived: boolean;
}

export interface GncPrice {
  id: string;
  commodityNamespace: string;
  commodityMnemonic: string;
  currencyNamespace: string;
  currencyMnemonic: string;
  priceDate: string;
  source: string | null;
  type: string;
  valueNum: bigint;
  valueDenom: bigint;
}

export interface GncSplit {
  id: string;
  accountId: string;
  memo: string | null;
  action: string | null;
  reconcileState: string;
  reconcileDate: string | null;
  valueNum: bigint;
  valueDenom: bigint;
  quantityNum: bigint;
  quantityDenom: bigint;
}

export interface GncTransaction {
  id: string;
  currencyNamespace: string;
  currencyMnemonic: string;
  num: string | null;
  postDate: string;
  enterDate: string;
  description: string | null;
  status: string;
  reversesTxId: string | null;
  splits: GncSplit[];
}

export interface GncBookData {
  bookId: string;
  rootAccountId: string | null;
  rootTemplateId: string | null;
  commodities: GncCommodity[];
  accounts: GncAccount[];
  transactions: GncTransaction[];
  prices: GncPrice[];
}

export type GnuCashFormat = "xml" | "sqlite";

export interface GnuCashExportOptions {
  format?: GnuCashFormat | "auto";
  file?: string;
  path?: string;
  bookId?: string;
  companyId?: string;
  includeNonPosted?: boolean;
  now?: () => Date;
}

export interface GnuCashExportResult {
  format: GnuCashFormat;
  path: string;
  commodities: number;
  accounts: number;
  transactions: number;
  splits: number;
  prices: number;
  bytes: number;
}

export interface GnuCashImportOptions {
  format?: GnuCashFormat | "auto";
  file?: string;
  path?: string;
  bookId?: string;
  companyId?: string;
  dryRun?: boolean;
  now?: () => Date;
  actorId?: string | null;
  actorRole?: string | null;
  actorRoles?: readonly string[] | null;
}

export interface GnuCashImportResult {
  format: GnuCashFormat;
  path: string;
  bookId: string;
  commoditiesCreated: number;
  accountsCreated: number;
  accountsReused: number;
  transactionsCreated: number;
  transactionsSkipped: number;
  splitsCreated: number;
  pricesCreated: number;
  pricesSkipped: number;
  dryRun: boolean;
}
