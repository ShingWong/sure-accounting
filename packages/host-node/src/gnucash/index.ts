// SPDX-License-Identifier: MIT
// Clean-room GnuCash XML/SQLite import/export bridge entrypoint. Loaded only
// via lazy dynamic import from the CLI or explicit library callers so the
// default Core GL boot path never pays its import cost.

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname } from "node:path";
import type { StoreDriver } from "@shing.wong/sure-store";
import {
  addRational,
  normalizeRational,
  rational,
  type RationalAmount,
} from "@shing.wong/sure-accounting-model";
import { AccountingError } from "../errors.js";
import { placeholderFor } from "../driver.js";
import { newId } from "../schema.js";
import type { AccountingStore, SplitRecordInput } from "../store.js";
import { parseGnuCashXml, serializeGnuCashXml } from "./xml.js";
import { readGnuCashSqlite, writeGnuCashSqlite } from "./sqlite.js";
import type {
  GncAccount,
  GncBookData,
  GncCommodity,
  GncPrice,
  GncTransaction,
  GnuCashExportOptions,
  GnuCashExportResult,
  GnuCashFormat,
  GnuCashImportOptions,
  GnuCashImportResult,
} from "./types.js";
import {
  exportSafeId,
  normalizeAccountType,
} from "./util.js";

export * from "./types.js";
export { parseGnuCashXml, serializeGnuCashXml } from "./xml.js";
export { readGnuCashSqlite, writeGnuCashSqlite } from "./sqlite.js";

async function tableExists(driver: StoreDriver, table: string): Promise<boolean> {
  try {
    await driver.query(`SELECT 1 AS ok FROM ${table} LIMIT 0`);
    return true;
  } catch {
    return false;
  }
}

function resolvePath(options: { file?: string; path?: string }): string {
  const file = options.file ?? options.path;
  if (!file) {
    throw new AccountingError("E_CLI_ARGS", "GnuCash command requires a file path (--file)");
  }
  return file;
}

function resolveExportFormat(format: GnuCashFormat | "auto" | undefined, path: string): GnuCashFormat {
  if (format === "xml" || format === "sqlite") return format;
  const ext = extname(path).toLowerCase();
  if (ext === ".sqlite" || ext === ".sqlite3" || ext === ".db") return "sqlite";
  return "xml";
}

function detectImportFormat(path: string, format: GnuCashFormat | "auto" | undefined): GnuCashFormat {
  if (format === "xml" || format === "sqlite") return format;
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(32);
    const bytes = readSync(fd, buffer, 0, buffer.length, 0);
    if (buffer.toString("utf8", 0, bytes).startsWith("SQLite format 3")) return "sqlite";
    return "xml";
  } finally {
    closeSync(fd);
  }
}

export async function collectGnuCashData(
  store: AccountingStore,
  options: { bookId?: string; companyId?: string; includeNonPosted?: boolean } = {},
): Promise<GncBookData> {
  const book = await store.getBook(options.bookId);
  if (!book) throw new AccountingError("E_COMPANY_NOT_FOUND", "no active book found");
  const companyId = options.companyId ?? book.companyId;
  if (companyId !== book.companyId) {
    throw new AccountingError(
      "E_COMPANY_NOT_FOUND",
      `book "${book.id}" does not belong to company "${companyId}"`,
    );
  }
  const commodityRecords = await store.listCommodities(companyId);
  const commodityById = new Map(commodityRecords.map((record) => [record.id, record]));
  const commodities: GncCommodity[] = commodityRecords.map((record) => ({
    id: record.id,
    namespace: record.namespace,
    mnemonic: record.mnemonic,
    fullname: record.fullname,
    cusip: record.cusip,
    fraction: record.fraction,
    quoteFlag: record.quoteFlag,
    quoteSource: record.quoteSource,
  }));
  const commodityRef = async (commodityId: string): Promise<{ namespace: string; mnemonic: string }> => {
    let record = commodityById.get(commodityId);
    if (!record) {
      const fetched = await store.getCommodity(commodityId, companyId);
      if (!fetched) {
        throw new AccountingError(
          "E_IMPORT_INVALID",
          `commodity "${commodityId}" is missing while exporting GnuCash data`,
        );
      }
      commodityById.set(fetched.id, fetched);
      record = fetched;
    }
    return { namespace: record.namespace, mnemonic: record.mnemonic };
  };

  const accountRecords = await store.listAccounts(book.id, {
    companyId,
    includeArchived: true,
  });
  const accounts: GncAccount[] = [];
  for (const account of accountRecords) {
    const ref = await commodityRef(account.commodityId);
    accounts.push({
      id: account.id,
      code: account.code,
      name: account.name,
      accountType: account.accountType,
      commodityNamespace: ref.namespace,
      commodityMnemonic: ref.mnemonic,
      commodityScu: account.commodityScu,
      nonStdScu: account.nonStdScu,
      parentId: account.parentId,
      description: account.description,
      hidden: account.hidden,
      placeholder: account.placeholder,
      normalBalance: account.normalBalance,
      archived: account.archived,
    });
  }

  const txOptions = options.includeNonPosted ? {} : { statuses: ["posted"] };
  const txRecords = await store.listTransactions(book.id, txOptions);
  const transactions: GncTransaction[] = [];
  for (const tx of txRecords) {
    const ref = await commodityRef(tx.currencyId);
    transactions.push({
      id: tx.id,
      currencyNamespace: ref.namespace,
      currencyMnemonic: ref.mnemonic,
      num: tx.num,
      postDate: tx.postDate,
      enterDate: tx.enterDate,
      description: tx.description,
      status: tx.status,
      reversesTxId: tx.reversesTxId,
      splits: tx.splits.map((split) => ({
        id: split.id,
        accountId: split.accountId,
        memo: split.memo,
        action: split.action,
        reconcileState: split.reconcileState,
        reconcileDate: split.reconcileDate,
        valueNum: split.valueNum,
        valueDenom: split.valueDenom,
        quantityNum: split.quantityNum,
        quantityDenom: split.quantityDenom,
      })),
    });
  }

  const prices: GncPrice[] = [];
  if (await tableExists(store.driver, "prices")) {
    const ph = (index: number) => placeholderFor(store.driver, index);
    const priceRows = await store.driver.query(
      `SELECT * FROM prices WHERE company_id = ${ph(1)} ORDER BY price_date, id`,
      [companyId],
    );
    const allowedTypes = new Set(["bid", "ask", "last", "nav", "transaction"]);
    for (const row of priceRows) {
      const commodity = await commodityRef(String(row.commodity_id));
      const currency = await commodityRef(String(row.currency_id));
      const type = String(row.type ?? "last");
      prices.push({
        id: String(row.id),
        commodityNamespace: commodity.namespace,
        commodityMnemonic: commodity.mnemonic,
        currencyNamespace: currency.namespace,
        currencyMnemonic: currency.mnemonic,
        priceDate: String(row.price_date),
        source: row.source == null ? null : String(row.source),
        type: allowedTypes.has(type) ? type : "last",
        valueNum: BigInt(row.value_num as bigint | number | string),
        valueDenom: BigInt(row.value_denom as bigint | number | string),
      });
    }
  }

  return {
    bookId: book.id,
    rootAccountId: book.rootAccountId,
    rootTemplateId: book.rootTemplateId,
    commodities,
    accounts,
    transactions,
    prices,
  };
}

function sortAccountsParentFirst(accounts: readonly GncAccount[]): GncAccount[] {
  const byId = new Map(accounts.map((account) => [account.id, account]));
  const depth = new Map<string, number>();
  const visiting = new Set<string>();
  const compute = (account: GncAccount): number => {
    const cached = depth.get(account.id);
    if (cached !== undefined) return cached;
    if (visiting.has(account.id)) {
      throw new AccountingError("E_IMPORT_INVALID", `GnuCash account parent cycle at "${account.id}"`);
    }
    visiting.add(account.id);
    const parent = account.parentId ? byId.get(account.parentId) : undefined;
    const value = parent ? compute(parent) + 1 : 0;
    visiting.delete(account.id);
    depth.set(account.id, value);
    return value;
  };
  return [...accounts].sort((left, right) => {
    const diff = compute(left) - compute(right);
    if (diff !== 0) return diff;
    return left.id.localeCompare(right.id);
  });
}

function sortTransactionsReversalsLast(transactions: readonly GncTransaction[]): GncTransaction[] {
  const byId = new Map(transactions.map((tx) => [tx.id, tx]));
  const depth = new Map<string, number>();
  const visiting = new Set<string>();
  const compute = (tx: GncTransaction): number => {
    const cached = depth.get(tx.id);
    if (cached !== undefined) return cached;
    if (visiting.has(tx.id)) {
      throw new AccountingError("E_IMPORT_INVALID", `GnuCash transaction reversal cycle at "${tx.id}"`);
    }
    visiting.add(tx.id);
    const original = tx.reversesTxId ? byId.get(tx.reversesTxId) : undefined;
    const value = original ? compute(original) + 1 : 0;
    visiting.delete(tx.id);
    depth.set(tx.id, value);
    return value;
  };
  return [...transactions].sort((left, right) => {
    const diff = compute(left) - compute(right);
    if (diff !== 0) return diff;
    return left.id.localeCompare(right.id);
  });
}

export type ImportCounts = Omit<GnuCashImportResult, "format" | "path">;

function prevalidateImportData(data: GncBookData): void {
  const accountCommodity = new Map<string, string>();
  for (const account of data.accounts) {
    if (accountCommodity.has(account.id)) {
      throw new AccountingError("E_IMPORT_INVALID", `duplicate GnuCash account id "${account.id}"`);
    }
    accountCommodity.set(
      account.id,
      `${account.commodityNamespace}:${account.commodityMnemonic}`,
    );
  }
  const seenTransactions = new Set<string>();
  for (const tx of data.transactions) {
    if (seenTransactions.has(tx.id)) {
      throw new AccountingError("E_IMPORT_INVALID", `duplicate GnuCash transaction id "${tx.id}"`);
    }
    seenTransactions.add(tx.id);
    if (!Array.isArray(tx.splits) || tx.splits.length < 2) {
      throw new AccountingError(
        "E_IMPORT_INVALID",
        `transaction "${tx.id}" requires at least two splits`,
      );
    }
    let valueSum: RationalAmount = rational(0n, 1n);
    const quantityByCommodity = new Map<string, RationalAmount>();
    for (const split of tx.splits) {
      const commodity = accountCommodity.get(split.accountId);
      if (!commodity) {
        throw new AccountingError(
          "E_IMPORT_INVALID",
          `transaction "${tx.id}" references unknown account "${split.accountId}"`,
        );
      }
      if (split.valueDenom <= 0n || split.quantityDenom <= 0n) {
        throw new AccountingError(
          "E_IMPORT_INVALID",
          `transaction "${tx.id}" has a zero or negative rational denominator`,
        );
      }
      try {
        valueSum = normalizeRational(
          addRational(valueSum, normalizeRational({ num: split.valueNum, denom: split.valueDenom })),
        );
        const current =
          quantityByCommodity.get(commodity) ?? rational(0n, 1n);
        quantityByCommodity.set(
          commodity,
          normalizeRational(
            addRational(
              current,
              normalizeRational({ num: split.quantityNum, denom: split.quantityDenom }),
            ),
          ),
        );
      } catch (error) {
        throw new AccountingError(
          "E_IMPORT_INVALID",
          `transaction "${tx.id}" rational overflow: ${error instanceof Error ? error.message : String(error)}`,
          undefined,
          { cause: error },
        );
      }
    }
    if (valueSum.num !== 0n) {
      throw new AccountingError(
        "E_IMPORT_INVALID",
        `transaction "${tx.id}" value splits do not sum to zero (${valueSum.num}/${valueSum.denom})`,
      );
    }
    for (const [commodity, sum] of quantityByCommodity.entries()) {
      if (sum.num !== 0n) {
        throw new AccountingError(
          "E_IMPORT_INVALID",
          `transaction "${tx.id}" quantity group ${commodity} does not sum to zero (${sum.num}/${sum.denom})`,
        );
      }
    }
  }
}

export async function importGnuCashData(
  store: AccountingStore,
  data: GncBookData,
  options: { bookId?: string; companyId?: string; dryRun?: boolean; now?: () => Date } = {},
): Promise<ImportCounts> {
  const book = await store.getBook(options.bookId);
  if (!book) throw new AccountingError("E_COMPANY_NOT_FOUND", "no active book found");
  const companyId = options.companyId ?? book.companyId;
  if (companyId !== book.companyId) {
    throw new AccountingError(
      "E_COMPANY_NOT_FOUND",
      `book "${book.id}" does not belong to company "${companyId}"`,
    );
  }
  prevalidateImportData(data);
  if (options.dryRun) {
    const splits = data.transactions.reduce((total, tx) => total + tx.splits.length, 0);
    return {
      bookId: book.id,
      commoditiesCreated: data.commodities.length,
      accountsCreated: data.accounts.length,
      accountsReused: 0,
      transactionsCreated: data.transactions.length,
      transactionsSkipped: 0,
      splitsCreated: splits,
      pricesCreated: data.prices.length,
      pricesSkipped: 0,
      dryRun: true,
    };
  }
  const now = options.now ?? (() => new Date());
  const timestamp = now().toISOString();
  const commodityKey = (namespace: string, mnemonic: string): string => `${namespace}:${mnemonic}`;
  const commodityIds = new Map<string, string>();
  let commoditiesCreated = 0;

  const ensureCommodityKey = async (
    namespace: string,
    mnemonic: string,
    seed?: Partial<GncCommodity>,
  ): Promise<string> => {
    const key = commodityKey(namespace, mnemonic);
    const existing = commodityIds.get(key);
    if (existing) return existing;
    const id = exportSafeId(seed?.id);
    const created = await store.ensureCommodity({
      ...(id ? { id } : {}),
      companyId,
      namespace,
      mnemonic,
      fullname: seed?.fullname ?? mnemonic,
      cusip: seed?.cusip ?? null,
      fraction: seed?.fraction ?? 100n,
      quoteFlag: seed?.quoteFlag ?? false,
      quoteSource: seed?.quoteSource ?? null,
    });
    if (created.created) commoditiesCreated += 1;
    commodityIds.set(key, created.id);
    return created.id;
  };

  for (const commodity of data.commodities) {
    await ensureCommodityKey(commodity.namespace, commodity.mnemonic, commodity);
  }
  for (const account of data.accounts) {
    await ensureCommodityKey(account.commodityNamespace, account.commodityMnemonic);
  }
  for (const tx of data.transactions) {
    await ensureCommodityKey(tx.currencyNamespace, tx.currencyMnemonic);
  }
  for (const price of data.prices) {
    await ensureCommodityKey(price.commodityNamespace, price.commodityMnemonic);
    await ensureCommodityKey(price.currencyNamespace, price.currencyMnemonic);
  }

  const existingAccounts = await store.listAccounts(book.id, {
    companyId,
    includeArchived: true,
  });
  const existingAccountById = new Map(existingAccounts.map((account) => [account.id, account]));
  const existingAccountByCode = new Map(
    existingAccounts.filter((account) => account.code !== null).map((account) => [account.code!, account]),
  );
  const accountIdMap = new Map<string, string>();
  let accountsCreated = 0;
  let accountsReused = 0;

  for (const account of sortAccountsParentFirst(data.accounts)) {
    const existingById = existingAccountById.get(account.id);
    if (existingById) {
      accountIdMap.set(account.id, existingById.id);
      accountsReused += 1;
      continue;
    }
    if (account.code) {
      const existingByCode = existingAccountByCode.get(account.code);
      if (existingByCode) {
        accountIdMap.set(account.id, existingByCode.id);
        accountsReused += 1;
        continue;
      }
    }
    const commodityId = commodityIds.get(
      commodityKey(account.commodityNamespace, account.commodityMnemonic),
    );
    if (!commodityId) {
      throw new AccountingError(
        "E_IMPORT_INVALID",
        `account "${account.name}" references unknown commodity "${account.commodityMnemonic}"`,
      );
    }
    let parentId: string | null = null;
    if (account.parentId) {
      parentId = accountIdMap.get(account.parentId) ?? null;
      if (!parentId) {
        throw new AccountingError(
          "E_IMPORT_INVALID",
          `account "${account.name}" references unknown parent "${account.parentId}"`,
        );
      }
    }
    const candidateId = exportSafeId(account.id);
    const idTaken = candidateId ? await store.getAccount(candidateId) : null;
    try {
      const created = await store.createAccount({
        ...(candidateId && !idTaken ? { id: candidateId } : {}),
        companyId,
        bookId: book.id,
        code: account.code,
        name: account.name,
        accountType: normalizeAccountType(account.accountType),
        commodityId,
        commodityScu: account.commodityScu,
        nonStdScu: account.nonStdScu,
        parentId,
        description: account.description,
        hidden: account.hidden,
        placeholder: account.placeholder,
        normalBalance: account.normalBalance,
        archived: account.archived,
        now,
      });
      accountIdMap.set(account.id, created.id);
      existingAccountById.set(created.id, created);
      if (created.code) existingAccountByCode.set(created.code, created);
      accountsCreated += 1;
    } catch (error) {
      if (error instanceof AccountingError) {
        throw new AccountingError("E_IMPORT_INVALID", error.message, { account: account.id }, { cause: error });
      }
      throw error;
    }
  }

  let transactionsCreated = 0;
  let transactionsSkipped = 0;
  let splitsCreated = 0;
  const txIdMap = new Map<string, string>();

  for (const tx of sortTransactionsReversalsLast(data.transactions)) {
    const candidateId = exportSafeId(tx.id);
    if (candidateId) {
      const existingTx = await store.getTransaction(candidateId);
      if (existingTx && existingTx.bookId === book.id) {
        txIdMap.set(tx.id, existingTx.id);
        transactionsSkipped += 1;
        continue;
      }
    }
    const currencyId = commodityIds.get(
      commodityKey(tx.currencyNamespace, tx.currencyMnemonic),
    );
    if (!currencyId) {
      throw new AccountingError(
        "E_IMPORT_INVALID",
        `transaction "${tx.id}" references unknown currency "${tx.currencyMnemonic}"`,
      );
    }
    const splits: SplitRecordInput[] = tx.splits.map((split) => {
      const accountId = accountIdMap.get(split.accountId) ?? undefined;
      if (!accountId) {
        throw new AccountingError(
          "E_IMPORT_INVALID",
          `transaction "${tx.id}" split references unknown account "${split.accountId}"`,
        );
      }
      return {
        accountId,
        valueNum: split.valueNum,
        valueDenom: split.valueDenom,
        quantityNum: split.quantityNum,
        quantityDenom: split.quantityDenom,
        memo: split.memo,
        action: split.action,
      };
    });
    let reversesTxId: string | null = null;
    if (tx.reversesTxId) {
      reversesTxId = txIdMap.get(tx.reversesTxId) ?? null;
      if (!reversesTxId) {
        const existingOriginal = await store.getTransaction(tx.reversesTxId);
        if (existingOriginal && existingOriginal.bookId === book.id) {
          reversesTxId = existingOriginal.id;
        }
      }
      if (!reversesTxId) {
        throw new AccountingError(
          "E_IMPORT_INVALID",
          `transaction "${tx.id}" reverses unknown transaction "${tx.reversesTxId}"`,
        );
      }
    }
    const statusRaw = tx.status || "posted";
    const status = ["draft", "pending_approval", "posting_pending_worm", "posted", "reversed", "voided"].includes(
      statusRaw,
    )
      ? statusRaw
      : "posted";
    const idConflict = candidateId ? await store.getTransaction(candidateId) : null;
    try {
      const created = await store.createTransaction({
        ...(candidateId && !idConflict ? { id: candidateId } : {}),
        companyId,
        bookId: book.id,
        currencyId,
        postDate: tx.postDate,
        enterDate: tx.enterDate,
        description: tx.description,
        num: tx.num,
        status,
        reversesTxId,
        splits,
        now,
      });
      txIdMap.set(tx.id, created.id);
      transactionsCreated += 1;
      splitsCreated += created.splits.length;
    } catch (error) {
      if (error instanceof AccountingError) {
        if (error.code === "E_PERIOD_CLOSED") throw error;
        throw new AccountingError(
          "E_IMPORT_INVALID",
          `transaction "${tx.id}" failed validation: ${error.message}`,
          { transaction: tx.id },
          { cause: error },
        );
      }
      throw error;
    }
  }

  let pricesCreated = 0;
  let pricesSkipped = 0;
  if (data.prices.length > 0) {
    const hasPrices = await tableExists(store.driver, "prices");
    if (!hasPrices) {
      pricesSkipped = data.prices.length;
    } else {
      const ph = (index: number) => placeholderFor(store.driver, index);
      for (const price of data.prices) {
        const commodityId = commodityIds.get(
          commodityKey(price.commodityNamespace, price.commodityMnemonic),
        );
        const currencyId = commodityIds.get(
          commodityKey(price.currencyNamespace, price.currencyMnemonic),
        );
        if (!commodityId || !currencyId) {
          throw new AccountingError(
            "E_IMPORT_INVALID",
            `price "${price.id}" references an unknown commodity or currency`,
          );
        }
        const candidateId = exportSafeId(price.id);
        let id = candidateId ?? newId();
        if (candidateId) {
          const existing = await store.driver.query(
            `SELECT id, company_id FROM prices WHERE id = ${ph(1)}`,
            [candidateId],
          );
          if (existing[0]) {
            if (String(existing[0].company_id) === companyId) {
              pricesSkipped += 1;
              continue;
            }
            id = newId();
          }
        }
        const allowedTypes = new Set(["bid", "ask", "last", "nav", "transaction"]);
        const type = allowedTypes.has(price.type) ? price.type : "last";
        const values = [
          id,
          companyId,
          commodityId,
          currencyId,
          price.priceDate,
          price.source,
          type,
          price.valueNum,
          price.valueDenom,
          timestamp,
        ];
        const marks = values.map((_, index) => ph(index + 1)).join(", ");
        await store.driver.execute(
          `INSERT INTO prices (id, company_id, commodity_id, currency_id, price_date, source, type, value_num, value_denom, created_at) VALUES (${marks})`,
          values as never[],
        );
        pricesCreated += 1;
      }
    }
  }

  return {
    bookId: book.id,
    commoditiesCreated,
    accountsCreated,
    accountsReused,
    transactionsCreated,
    transactionsSkipped,
    splitsCreated,
    pricesCreated,
    pricesSkipped,
    dryRun: false,
  };
}

export function readGnuCashFile(path: string, format?: GnuCashFormat | "auto"): {
  format: GnuCashFormat;
  data: GncBookData;
} {
  if (!existsSync(path)) {
    throw new AccountingError("E_IMPORT_INVALID", `import file "${path}" does not exist`);
  }
  const resolved = detectImportFormat(path, format);
  if (resolved === "sqlite") {
    return { format: resolved, data: readGnuCashSqlite(path) };
  }
  const source = readFileSync(path, "utf8");
  return { format: resolved, data: parseGnuCashXml(source) };
}

export function writeGnuCashFile(
  data: GncBookData,
  path: string,
  format: GnuCashFormat = "xml",
): { format: GnuCashFormat; bytes: number } {
  mkdirSync(dirname(path), { recursive: true });
  if (format === "sqlite") {
    const written = writeGnuCashSqlite(data, path);
    return { format, bytes: written.bytes };
  }
  const xml = serializeGnuCashXml(data);
  writeFileSync(path, xml, "utf8");
  return { format, bytes: statSync(path).size };
}

export async function exportGnuCashFile(
  store: AccountingStore,
  options: GnuCashExportOptions & { path?: string },
): Promise<GnuCashExportResult> {
  const path = resolvePath(options);
  const format = resolveExportFormat(options.format, path);
  const data = await collectGnuCashData(store, {
    ...(options.bookId ? { bookId: options.bookId } : {}),
    ...(options.companyId ? { companyId: options.companyId } : {}),
    ...(options.includeNonPosted ? { includeNonPosted: true } : {}),
  });
  const written = writeGnuCashFile(data, path, format);
  return {
    format,
    path,
    commodities: data.commodities.length,
    accounts: data.accounts.length,
    transactions: data.transactions.length,
    splits: data.transactions.reduce((total, tx) => total + tx.splits.length, 0),
    prices: data.prices.length,
    bytes: written.bytes,
  };
}

export async function importGnuCashFile(
  store: AccountingStore,
  options: GnuCashImportOptions & { path?: string },
): Promise<GnuCashImportResult> {
  const path = resolvePath(options);
  const read = readGnuCashFile(path, options.format);
  const counts = await importGnuCashData(store, read.data, {
    ...(options.bookId ? { bookId: options.bookId } : {}),
    ...(options.companyId ? { companyId: options.companyId } : {}),
    ...(options.dryRun ? { dryRun: true } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  return { format: read.format, path, ...counts };
}
