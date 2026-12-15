// SPDX-License-Identifier: MIT
// Clean-room GnuCash SQLite import/export bridge. This module is only loaded
// lazily by gnucash CLI verbs or direct library callers. The SQLite DDL below
// is authored clean-room for interoperability with the documented GnuCash
// table/column names; no GnuCash SQL DDL or source code is copied.

import { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import { mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { I64_MAX, I64_MIN } from "@shing.wong/sure-accounting-model";
import { AccountingError } from "../errors.js";
import type {
  GncAccount,
  GncBookData,
  GncCommodity,
  GncPrice,
  GncSplit,
  GncTransaction,
} from "./types.js";
import {
  defaultNormalBalance,
  exportSafeId,
  isoDateToSqliteTimestamp,
  normalizeAccountType,
  slotBool,
  sqliteTimestampToIsoDate,
  sqliteTimestampToIsoTimestamp,
  toGncGuid,
} from "./util.js";

const SCHEMA_SQL = `
CREATE TABLE books (
  guid TEXT PRIMARY KEY,
  root_account_guid TEXT,
  root_template_guid TEXT
);
CREATE TABLE commodities (
  guid TEXT PRIMARY KEY,
  namespace TEXT NOT NULL,
  mnemonic TEXT NOT NULL,
  fullname TEXT,
  cusip TEXT,
  fraction INTEGER NOT NULL DEFAULT 100,
  quote_flag INTEGER NOT NULL DEFAULT 0,
  quote_source TEXT,
  quote_tz TEXT
);
CREATE TABLE accounts (
  guid TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  account_type TEXT NOT NULL,
  commodity_guid TEXT,
  commodity_scu INTEGER,
  non_std_scu INTEGER NOT NULL DEFAULT 0,
  parent_guid TEXT,
  code TEXT,
  description TEXT,
  hidden INTEGER NOT NULL DEFAULT 0,
  placeholder INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE transactions (
  guid TEXT PRIMARY KEY,
  currency_guid TEXT,
  num TEXT,
  post_date TEXT,
  enter_date TEXT,
  description TEXT
);
CREATE TABLE splits (
  guid TEXT PRIMARY KEY,
  tx_guid TEXT NOT NULL,
  account_guid TEXT NOT NULL,
  memo TEXT,
  action TEXT,
  reconcile_state TEXT,
  reconcile_date TEXT,
  value_num INTEGER,
  value_denom INTEGER,
  quantity_num INTEGER,
  quantity_denom INTEGER,
  lot_guid TEXT
);
CREATE TABLE prices (
  guid TEXT PRIMARY KEY,
  commodity_guid TEXT,
  currency_guid TEXT,
  date TEXT,
  source TEXT,
  type TEXT,
  value_num INTEGER,
  value_denom INTEGER
);
CREATE TABLE slots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  obj_guid TEXT,
  name TEXT,
  slot_type TEXT,
  int64_val INTEGER,
  string_val TEXT,
  double_val REAL,
  timespec_val TEXT,
  guid_val TEXT,
  numeric_val_num INTEGER,
  numeric_val_denom INTEGER
);
CREATE TABLE versions (
  table_name TEXT PRIMARY KEY,
  table_version INTEGER NOT NULL
);
`;

function asBigInt(value: unknown, fallback = 0n): bigint {
  if (value === null || value === undefined) return fallback;
  let parsed: bigint;
  if (typeof value === "bigint") {
    parsed = value;
  } else if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new AccountingError(
        "E_IMPORT_INVALID",
        `GnuCash SQLite value ${String(value)} is not a safe integer`,
      );
    }
    parsed = BigInt(value);
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^-?\d+$/.test(trimmed)) {
      throw new AccountingError(
        "E_IMPORT_INVALID",
        `GnuCash SQLite value "${value}" is not an exact integer`,
      );
    }
    parsed = BigInt(trimmed);
  } else {
    throw new AccountingError("E_IMPORT_INVALID", "GnuCash SQLite value is not an integer");
  }
  if (parsed < I64_MIN || parsed > I64_MAX) {
    throw new AccountingError(
      "E_IMPORT_INVALID",
      "GnuCash SQLite integer value is outside the signed 64-bit range",
    );
  }
  return parsed;
}

function asOptionalString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value);
  return text.length === 0 ? null : text;
}

function readSlots(db: DatabaseSync): Map<string, Map<string, string>> {
  const result = new Map<string, Map<string, string>>();
  const tableExists = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'slots'")
    .get() as { name?: string } | undefined;
  if (!tableExists) return result;
  const stmt = db.prepare("SELECT * FROM slots");
  stmt.setReadBigInts(true);
  for (const raw of stmt.all() as Record<string, unknown>[]) {
    const objGuid = asOptionalString(raw.obj_guid);
    const name = asOptionalString(raw.name);
    if (!objGuid || !name) continue;
    let value: string | null = asOptionalString(raw.string_val);
    if (value === null && raw.int64_val !== null && raw.int64_val !== undefined) {
      value = asBigInt(raw.int64_val).toString();
    }
    if (value === null && asOptionalString(raw.guid_val) !== null) {
      value = asOptionalString(raw.guid_val);
    }
    if (value === null && raw.double_val !== null && raw.double_val !== undefined) {
      value = String(raw.double_val);
    }
    if (value === null) value = "";
    const map = result.get(objGuid) ?? new Map<string, string>();
    map.set(name, value);
    result.set(objGuid, map);
  }
  return result;
}

function slotsFor(
  slots: Map<string, Map<string, string>>,
  guid: string | null,
): Map<string, string> {
  if (!guid) return new Map();
  return slots.get(guid) ?? slots.get(guid.toLowerCase()) ?? new Map();
}

function requireTable(tables: Set<string>, name: string): void {
  if (!tables.has(name)) {
    throw new AccountingError("E_IMPORT_INVALID", `GnuCash SQLite file is missing table "${name}"`);
  }
}

export function readGnuCashSqlite(path: string): GncBookData {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path, { readOnly: true });
  } catch (error) {
    throw new AccountingError(
      "E_IMPORT_INVALID",
      `cannot open SQLite import file: ${error instanceof Error ? error.message : String(error)}`,
      undefined,
      { cause: error },
    );
  }
  try {
    let tableRows: Record<string, unknown>[];
    try {
      tableRows = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as Record<string, unknown>[];
    } catch (error) {
      throw new AccountingError(
        "E_IMPORT_INVALID",
        `file is not a readable GnuCash SQLite database: ${error instanceof Error ? error.message : String(error)}`,
        undefined,
        { cause: error },
      );
    }
    const tables = new Set(tableRows.map((row) => String(row.name)));
    for (const required of ["commodities", "accounts", "transactions", "splits"]) {
      requireTable(tables, required);
    }
    const slots = readSlots(db);

    const readAll = (sql: string): Record<string, unknown>[] => {
      const stmt = db.prepare(sql);
      stmt.setReadBigInts(true);
      return stmt.all() as Record<string, unknown>[];
    };

    let bookId = "imported-book";
    let rootAccountId: string | null = null;
    let rootTemplateId: string | null = null;
    if (tables.has("books")) {
      const bookRows = readAll("SELECT * FROM books LIMIT 1");
      const bookRow = bookRows[0];
      if (bookRow) {
        const guid = asOptionalString(bookRow.guid);
        const bookSlots = slotsFor(slots, guid);
        bookId =
          exportSafeId(bookSlots.get("sure-accounting-id")) ??
          exportSafeId(guid) ??
          bookId;
        const rootGuid = asOptionalString(bookRow.root_account_guid);
        if (rootGuid) {
          rootAccountId = exportSafeId(slotsFor(slots, rootGuid).get("sure-accounting-id")) ?? rootGuid;
        }
        rootAccountId = exportSafeId(bookSlots.get("sure-root-account-id")) ?? rootAccountId;
        rootTemplateId = exportSafeId(bookSlots.get("sure-root-template-id"));
      }
    }

    const commodityRows = readAll("SELECT * FROM commodities");
    const commodityByGuid = new Map<string, { namespace: string; mnemonic: string }>();
    const commodities: GncCommodity[] = [];
    for (const row of commodityRows) {
      const guid = asOptionalString(row.guid);
      if (!guid) continue;
      const namespace = asOptionalString(row.namespace) ?? "CURRENCY";
      const mnemonic = asOptionalString(row.mnemonic);
      if (!mnemonic) {
        throw new AccountingError("E_IMPORT_INVALID", `commodity "${guid}" is missing mnemonic`);
      }
      commodityByGuid.set(guid.toLowerCase(), { namespace, mnemonic });
      const rowSlots = slotsFor(slots, guid);
      const fraction = asBigInt(row.fraction, 100n);
      commodities.push({
        id: exportSafeId(rowSlots.get("sure-accounting-id")) ?? guid,
        namespace,
        mnemonic,
        fullname: asOptionalString(row.fullname),
        cusip: asOptionalString(row.cusip),
        fraction: fraction > 0n ? fraction : 100n,
        quoteFlag: slotBool(String(row.quote_flag ?? "0").toLowerCase()),
        quoteSource: asOptionalString(row.quote_source),
      });
    }

    const accountRows = readAll("SELECT * FROM accounts");
    const rawAccounts: Array<{
      guid: string;
      id: string;
      parentGuid: string | null;
      account: Omit<GncAccount, "parentId">;
    }> = [];
    const accountGuidToId = new Map<string, string>();
    for (const row of accountRows) {
      const guid = asOptionalString(row.guid);
      if (!guid) continue;
      const rowSlots = slotsFor(slots, guid);
      const id = exportSafeId(rowSlots.get("sure-accounting-id")) ?? exportSafeId(guid);
      if (!id) throw new AccountingError("E_IMPORT_INVALID", "SQLite account has empty guid");
      const name = asOptionalString(row.name);
      if (!name) throw new AccountingError("E_IMPORT_INVALID", `account "${id}" is missing name`);
      const accountType = normalizeAccountType(asOptionalString(row.account_type) ?? "ASSET");
      const commodityGuid = asOptionalString(row.commodity_guid);
      const commodity = commodityGuid
        ? commodityByGuid.get(commodityGuid.toLowerCase())
        : undefined;
      if (!commodity) {
        throw new AccountingError(
          "E_IMPORT_INVALID",
          `account "${name}" references unknown commodity "${commodityGuid ?? "null"}"`,
        );
      }
      const placeholder =
        slotBool(String(row.placeholder ?? "0")) || slotBool(rowSlots.get("sure-placeholder"));
      const hidden = slotBool(String(row.hidden ?? "0")) || slotBool(rowSlots.get("sure-hidden"));
      const archived = slotBool(rowSlots.get("sure-archived"));
      const nonStdScu = slotBool(String(row.non_std_scu ?? "0")) || slotBool(rowSlots.get("sure-non-std-scu"));
      const normalRaw = rowSlots.get("sure-normal-balance");
      const normalBalance =
        normalRaw === "DEBIT" || normalRaw === "CREDIT"
          ? normalRaw
          : defaultNormalBalance(accountType);
      rawAccounts.push({
        guid,
        id,
        parentGuid: asOptionalString(row.parent_guid),
        account: {
          id,
          code: asOptionalString(row.code),
          name,
          accountType,
          commodityNamespace: commodity.namespace,
          commodityMnemonic: commodity.mnemonic,
          commodityScu: asBigInt(row.commodity_scu, 100n) || 100n,
          nonStdScu,
          description: asOptionalString(row.description),
          hidden,
          placeholder,
          normalBalance,
          archived,
        },
      });
      accountGuidToId.set(guid.toLowerCase(), id);
    }
    const accounts: GncAccount[] = rawAccounts.map((entry) => ({
      ...entry.account,
      parentId:
        entry.parentGuid !== null
          ? accountGuidToId.get(entry.parentGuid.toLowerCase()) ?? null
          : null,
    }));
    const accountIds = new Set(accounts.map((account) => account.id));
    const accountById = new Map(accounts.map((account) => [account.id, account]));
    for (const account of accounts) {
      let cursor = account.parentId;
      let guard = 0;
      const seen = new Set<string>([account.id]);
      while (cursor && guard < 1024) {
        if (seen.has(cursor)) {
          account.parentId = null;
          break;
        }
        seen.add(cursor);
        cursor = accountById.get(cursor)?.parentId ?? null;
        guard += 1;
      }
    }

    const splitRows = readAll("SELECT rowid AS _rowid, * FROM splits ORDER BY rowid");
    const splitsByTx = new Map<string, Record<string, unknown>[]>();
    for (const row of splitRows) {
      const txGuid = asOptionalString(row.tx_guid);
      if (!txGuid) continue;
      const list = splitsByTx.get(txGuid) ?? [];
      list.push(row);
      splitsByTx.set(txGuid, list);
    }
    const transactionRows = readAll("SELECT rowid AS _rowid, * FROM transactions ORDER BY rowid");
    const transactions: GncTransaction[] = [];
    for (const row of transactionRows) {
      const guid = asOptionalString(row.guid);
      if (!guid) continue;
      const rowSlots = slotsFor(slots, guid);
      const id = exportSafeId(rowSlots.get("sure-accounting-id")) ?? exportSafeId(guid);
      if (!id) throw new AccountingError("E_IMPORT_INVALID", "transaction has empty guid");
      const currencyGuid = asOptionalString(row.currency_guid);
      const currency = currencyGuid
        ? commodityByGuid.get(currencyGuid.toLowerCase())
        : undefined;
      if (!currency) {
        throw new AccountingError(
          "E_IMPORT_INVALID",
          `transaction "${id}" references unknown currency "${currencyGuid ?? "null"}"`,
        );
      }
      const postRaw = asOptionalString(row.post_date);
      if (!postRaw) {
        throw new AccountingError("E_IMPORT_INVALID", `transaction "${id}" is missing post_date`);
      }
      const postDate = sqliteTimestampToIsoDate(postRaw);
      const enterRaw = asOptionalString(row.enter_date);
      const enterDate = enterRaw
        ? sqliteTimestampToIsoTimestamp(enterRaw)
        : sqliteTimestampToIsoTimestamp(postRaw);
      const statusRaw = rowSlots.get("sure-status") ?? "posted";
      const status = ["draft", "pending_approval", "posting_pending_worm", "posted", "reversed", "voided"].includes(
        statusRaw,
      )
        ? statusRaw
        : "posted";
      const splits: GncSplit[] = [];
      let splitIndex = 0;
      for (const splitRow of splitsByTx.get(guid) ?? []) {
        const splitGuid = asOptionalString(splitRow.guid);
        if (!splitGuid) continue;
        const splitSlots = slotsFor(slots, splitGuid);
        const splitId =
          exportSafeId(splitSlots.get("sure-accounting-id")) ??
          exportSafeId(splitGuid) ??
          `${id}-split-${splitIndex}`;
        const accountGuid = asOptionalString(splitRow.account_guid);
        const accountId = accountGuid
          ? accountGuidToId.get(accountGuid.toLowerCase())
          : undefined;
        if (!accountId || !accountIds.has(accountId)) {
          throw new AccountingError(
            "E_IMPORT_INVALID",
            `split "${splitId}" references unknown account "${accountGuid ?? "null"}"`,
          );
        }
        const reconcileRaw = asOptionalString(splitRow.reconcile_state) ?? "n";
        const reconcileDateRaw = asOptionalString(splitRow.reconcile_date);
        splits.push({
          id: splitId,
          accountId,
          memo: asOptionalString(splitRow.memo),
          action: asOptionalString(splitRow.action),
          reconcileState: reconcileRaw === "c" || reconcileRaw === "y" ? reconcileRaw : "n",
          reconcileDate: reconcileDateRaw
            ? sqliteTimestampToIsoDate(reconcileDateRaw)
            : null,
          valueNum: asBigInt(splitRow.value_num),
          valueDenom: asBigInt(splitRow.value_denom, 1n),
          quantityNum: asBigInt(splitRow.quantity_num),
          quantityDenom: asBigInt(splitRow.quantity_denom, 1n),
        });
        splitIndex += 1;
      }
      transactions.push({
        id,
        currencyNamespace: currency.namespace,
        currencyMnemonic: currency.mnemonic,
        num: asOptionalString(row.num),
        postDate,
        enterDate,
        description: asOptionalString(row.description),
        status,
        reversesTxId: exportSafeId(rowSlots.get("sure-reverses-tx-id")),
        splits,
      });
    }

    const prices: GncPrice[] = [];
    if (tables.has("prices")) {
      const priceRows = readAll("SELECT * FROM prices");
      const allowedTypes = new Set(["bid", "ask", "last", "nav", "transaction"]);
      for (const row of priceRows) {
        const guid = asOptionalString(row.guid);
        if (!guid) continue;
        const rowSlots = slotsFor(slots, guid);
        const commodityGuid = asOptionalString(row.commodity_guid);
        const currencyGuid = asOptionalString(row.currency_guid);
        const commodity = commodityGuid
          ? commodityByGuid.get(commodityGuid.toLowerCase())
          : undefined;
        const currency = currencyGuid
          ? commodityByGuid.get(currencyGuid.toLowerCase())
          : undefined;
        if (!commodity || !currency) {
          throw new AccountingError(
            "E_IMPORT_INVALID",
            `price "${guid}" references an unknown commodity or currency`,
          );
        }
        const dateRaw = asOptionalString(row.date);
        if (!dateRaw) throw new AccountingError("E_IMPORT_INVALID", `price "${guid}" is missing date`);
        const typeRaw = asOptionalString(row.type) ?? "last";
        prices.push({
          id: exportSafeId(rowSlots.get("sure-accounting-id")) ?? exportSafeId(guid) ?? `price-${guid}`,
          commodityNamespace: commodity.namespace,
          commodityMnemonic: commodity.mnemonic,
          currencyNamespace: currency.namespace,
          currencyMnemonic: currency.mnemonic,
          priceDate: sqliteTimestampToIsoDate(dateRaw),
          source: asOptionalString(row.source),
          type: allowedTypes.has(typeRaw) ? typeRaw : "last",
          valueNum: asBigInt(row.value_num),
          valueDenom: asBigInt(row.value_denom, 1n),
        });
      }
    }

    return {
      bookId,
      rootAccountId,
      rootTemplateId,
      commodities,
      accounts,
      transactions,
      prices,
    };
  } catch (error) {
    if (error instanceof AccountingError) throw error;
    throw new AccountingError(
      "E_IMPORT_INVALID",
      `failed to read GnuCash SQLite file: ${error instanceof Error ? error.message : String(error)}`,
      undefined,
      { cause: error },
    );
  } finally {
    db.close();
  }
}

export function writeGnuCashSqlite(data: GncBookData, path: string): { bytes: number } {
  const targetPath = resolve(path);
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  let db: DatabaseSync | undefined;
  let committed = false;
  try {
    db = new DatabaseSync(tmpPath);
    db.exec("BEGIN");
    db.exec(SCHEMA_SQL);

    const bookGuid = toGncGuid(data.bookId);
    const insertSlot = db.prepare(
      "INSERT INTO slots (obj_guid, name, slot_type, string_val) VALUES (?, ?, 'string', ?)",
    );
    const slot = (objGuid: string, name: string, value: string | null | undefined): void => {
      if (value === null || value === undefined) return;
      insertSlot.run(objGuid, name, value);
    };

    db.prepare("INSERT INTO books (guid, root_account_guid, root_template_guid) VALUES (?, ?, ?)").run(
      bookGuid,
      data.rootAccountId ? toGncGuid(data.rootAccountId) : null,
      data.rootTemplateId ?? null,
    );
    slot(bookGuid, "sure-accounting-id", data.bookId);
    slot(bookGuid, "sure-root-account-id", data.rootAccountId);
    slot(bookGuid, "sure-root-template-id", data.rootTemplateId);

    const insertCommodity = db.prepare(
      "INSERT INTO commodities (guid, namespace, mnemonic, fullname, cusip, fraction, quote_flag, quote_source, quote_tz) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const commodity of data.commodities) {
      const guid = toGncGuid(commodity.id ?? `${commodity.namespace}:${commodity.mnemonic}`);
      insertCommodity.run(
        guid,
        commodity.namespace,
        commodity.mnemonic,
        commodity.fullname,
        commodity.cusip,
        commodity.fraction,
        commodity.quoteFlag ? 1 : 0,
        commodity.quoteSource,
        null,
      );
      slot(guid, "sure-accounting-id", commodity.id);
    }

    const insertAccount = db.prepare(
      "INSERT INTO accounts (guid, name, account_type, commodity_guid, commodity_scu, non_std_scu, parent_guid, code, description, hidden, placeholder) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const account of data.accounts) {
      const guid = toGncGuid(account.id);
      const commodityGuid = toGncGuid(
        `${account.commodityNamespace}:${account.commodityMnemonic}`,
      );
      // Match the commodity guid written above deterministically.
      const matchingCommodity = data.commodities.find(
        (item) => item.namespace === account.commodityNamespace && item.mnemonic === account.commodityMnemonic,
      );
      const resolvedCommodityGuid = matchingCommodity
        ? toGncGuid(matchingCommodity.id ?? `${matchingCommodity.namespace}:${matchingCommodity.mnemonic}`)
        : commodityGuid;
      insertAccount.run(
        guid,
        account.name,
        account.accountType,
        resolvedCommodityGuid,
        account.commodityScu,
        account.nonStdScu ? 1 : 0,
        account.parentId ? toGncGuid(account.parentId) : null,
        account.code,
        account.description,
        account.hidden ? 1 : 0,
        account.placeholder ? 1 : 0,
      );
      slot(guid, "sure-accounting-id", account.id);
      slot(guid, "sure-normal-balance", account.normalBalance);
      slot(guid, "sure-hidden", account.hidden ? "true" : null);
      slot(guid, "sure-placeholder", account.placeholder ? "true" : null);
      slot(guid, "sure-archived", account.archived ? "true" : null);
      slot(guid, "sure-non-std-scu", account.nonStdScu ? "true" : null);
    }

    const insertTransaction = db.prepare(
      "INSERT INTO transactions (guid, currency_guid, num, post_date, enter_date, description) VALUES (?, ?, ?, ?, ?, ?)",
    );
    const insertSplit = db.prepare(
      "INSERT INTO splits (guid, tx_guid, account_guid, memo, action, reconcile_state, reconcile_date, value_num, value_denom, quantity_num, quantity_denom, lot_guid) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const tx of data.transactions) {
      const txGuid = toGncGuid(tx.id);
      const matchingCurrency = data.commodities.find(
        (item) => item.namespace === tx.currencyNamespace && item.mnemonic === tx.currencyMnemonic,
      );
      const currencyGuid = toGncGuid(
        matchingCurrency?.id ?? `${tx.currencyNamespace}:${tx.currencyMnemonic}`,
      );
      insertTransaction.run(
        txGuid,
        currencyGuid,
        tx.num,
        isoDateToSqliteTimestamp(tx.postDate),
        isoDateToSqliteTimestamp(tx.enterDate),
        tx.description,
      );
      slot(txGuid, "sure-accounting-id", tx.id);
      slot(txGuid, "sure-status", tx.status !== "posted" ? tx.status : null);
      slot(txGuid, "sure-reverses-tx-id", tx.reversesTxId);
      for (const split of tx.splits) {
        const splitGuid = toGncGuid(split.id);
        insertSplit.run(
          splitGuid,
          txGuid,
          toGncGuid(split.accountId),
          split.memo,
          split.action,
          split.reconcileState,
          split.reconcileDate ? isoDateToSqliteTimestamp(split.reconcileDate) : null,
          split.valueNum,
          split.valueDenom,
          split.quantityNum,
          split.quantityDenom,
          null,
        );
        slot(splitGuid, "sure-accounting-id", split.id);
      }
    }

    const insertPrice = db.prepare(
      "INSERT INTO prices (guid, commodity_guid, currency_guid, date, source, type, value_num, value_denom) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const price of data.prices) {
      const priceGuid = toGncGuid(price.id);
      const matchingCommodity = data.commodities.find(
        (item) =>
          item.namespace === price.commodityNamespace && item.mnemonic === price.commodityMnemonic,
      );
      const matchingCurrency = data.commodities.find(
        (item) =>
          item.namespace === price.currencyNamespace && item.mnemonic === price.currencyMnemonic,
      );
      insertPrice.run(
        priceGuid,
        toGncGuid(matchingCommodity?.id ?? `${price.commodityNamespace}:${price.commodityMnemonic}`),
        toGncGuid(matchingCurrency?.id ?? `${price.currencyNamespace}:${price.currencyMnemonic}`),
        isoDateToSqliteTimestamp(price.priceDate),
        price.source,
        price.type,
        price.valueNum,
        price.valueDenom,
      );
      slot(priceGuid, "sure-accounting-id", price.id);
    }

    const insertVersion = db.prepare(
      "INSERT INTO versions (table_name, table_version) VALUES (?, ?)",
    );
    for (const table of ["books", "commodities", "accounts", "transactions", "splits", "prices", "slots"]) {
      insertVersion.run(table, 1);
    }
    db.exec("COMMIT");
    committed = true;
    db.close();
    db = undefined;
    renameSync(tmpPath, targetPath);
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      rmSync(`${targetPath}${suffix}`, { force: true });
    }
    return { bytes: statSync(targetPath).size };
  } catch (error) {
    if (db) {
      if (!committed) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // preserve original error
        }
      }
      try {
        db.close();
      } catch {
        // preserve original error
      }
    }
    for (const suffix of ["", "-journal", "-wal", "-shm"]) {
      rmSync(`${tmpPath}${suffix}`, { force: true });
    }
    if (error instanceof AccountingError) throw error;
    throw new AccountingError(
      "E_IMPORT_INVALID",
      `failed to write GnuCash SQLite file: ${error instanceof Error ? error.message : String(error)}`,
      undefined,
      { cause: error },
    );
  }
}

export type { GncBookData };
