// SPDX-License-Identifier: MIT
// Storage-agnostic ledger repository. Every query is composed with the
// driver's declared placeholder style; no engine-conditional SQL lives here.
// All balance aggregation runs through core.wasm's checked i64 rationals.

import type { StoreDriver } from "@shing.wong/sure-store";
import {
  asBigInt,
  type RationalAmount,
} from "@shing.wong/sure-accounting-model";
import type { LoadedCore } from "@shing.wong/sure-accounting-core";
import { AccountingError } from "./errors.js";
import { placeholderFor } from "./driver.js";
import { boolParam, newId, readBool } from "./schema.js";

export interface SplitRecordInput {
  accountId: string;
  valueNum: bigint | number | string;
  valueDenom: bigint | number | string;
  quantityNum?: bigint | number | string;
  quantityDenom?: bigint | number | string;
  memo?: string | null;
  action?: string | null;
  lotId?: string | null;
  lineOrder?: number;
}

export interface CreateTransactionInput {
  id?: string;
  companyId?: string;
  bookId: string;
  currencyId: string;
  postDate: string;
  enterDate?: string;
  description?: string | null;
  num?: string | null;
  status?: string;
  idempotencyKey?: string | null;
  createdBy?: string | null;
  reversesTxId?: string | null;
  splits: readonly SplitRecordInput[];
  now?: () => Date;
}

export interface CreateAccountInput {
  id?: string;
  companyId?: string;
  bookId: string;
  code?: string | null;
  name: string;
  accountType: string;
  commodityId: string;
  commodityScu?: bigint | number | string;
  nonStdScu?: boolean;
  parentId?: string | null;
  description?: string | null;
  hidden?: boolean;
  placeholder?: boolean;
  normalBalance?: string;
  archived?: boolean;
  now?: () => Date;
}

export interface AccountRecord {
  id: string;
  companyId: string;
  bookId: string;
  code: string | null;
  name: string;
  accountType: string;
  commodityId: string;
  commodityScu: bigint;
  nonStdScu: boolean;
  parentId: string | null;
  description: string | null;
  hidden: boolean;
  placeholder: boolean;
  normalBalance: string;
  archived: boolean;
  version: number;
}

export interface SplitRecord {
  id: string;
  txId: string;
  accountId: string;
  memo: string | null;
  action: string | null;
  reconcileState: string;
  valueNum: bigint;
  valueDenom: bigint;
  quantityNum: bigint;
  quantityDenom: bigint;
  lineOrder: number;
}

export interface TransactionRecord {
  id: string;
  companyId: string;
  bookId: string;
  currencyId: string;
  postDate: string;
  status: string;
  description: string | null;
  idempotencyKey: string | null;
  version: number;
  splits: SplitRecord[];
}

export interface AccountBalance {
  accountId: string;
  value: RationalAmount;
}

const CREDIT_NORMAL = new Set(["LIABILITY", "CREDIT", "PAYABLE", "EQUITY", "INCOME"]);

function defaultNormalBalance(accountType: string): string {
  return CREDIT_NORMAL.has(accountType) ? "CREDIT" : "DEBIT";
}

export class AccountingStore {
  readonly driver: StoreDriver;
  private corePromise: Promise<LoadedCore> | undefined;

  constructor(driver: StoreDriver) {
    this.driver = driver;
  }

  private async core(): Promise<LoadedCore> {
    if (!this.corePromise) {
      this.corePromise = import("@shing.wong/sure-accounting-core").then((mod) => mod.loadCore());
    }
    return this.corePromise;
  }

  private ph(index: number): string {
    return placeholderFor(this.driver, index);
  }

  async getBook(bookId?: string): Promise<{ id: string; companyId: string; name: string } | null> {
    const rows = bookId
      ? await this.driver.query(
          `SELECT id, company_id, name FROM books WHERE id = ${this.ph(1)}`,
          [bookId],
        )
      : await this.driver.query("SELECT id, company_id, name FROM books ORDER BY created_at LIMIT 1");
    const row = rows[0];
    if (!row) return null;
    return {
      id: String(row.id),
      companyId: String(row.company_id),
      name: String(row.name),
    };
  }

  async createAccount(input: CreateAccountInput): Promise<AccountRecord> {
    const now = input.now ?? (() => new Date());
    const timestamp = now().toISOString();
    const id = input.id ?? newId();
    const companyId = input.companyId ?? "default";
    const normalBalance = input.normalBalance ?? defaultNormalBalance(input.accountType);
    const placeholder = Boolean(input.placeholder);
    const values = [
      id,
      companyId,
      input.bookId,
      input.code ?? null,
      input.name,
      input.accountType,
      input.commodityId,
      asBigInt(input.commodityScu ?? 100),
      boolParam(this.driver, Boolean(input.nonStdScu)),
      input.parentId ?? null,
      input.description ?? null,
      boolParam(this.driver, Boolean(input.hidden)),
      boolParam(this.driver, placeholder),
      normalBalance,
      boolParam(this.driver, Boolean(input.archived)),
      1,
      timestamp,
      timestamp,
    ];
    const ph = values.map((_, index) => this.ph(index + 1)).join(", ");
    await this.driver.execute(
      `INSERT INTO accounts (id, company_id, book_id, code, name, account_type, commodity_id, commodity_scu, non_std_scu, parent_id, description, hidden, placeholder, normal_balance, archived, version, created_at, updated_at) VALUES (${ph})`,
      values,
    );
    return {
      id,
      companyId,
      bookId: input.bookId,
      code: input.code ?? null,
      name: input.name,
      accountType: input.accountType,
      commodityId: input.commodityId,
      commodityScu: asBigInt(input.commodityScu ?? 100),
      nonStdScu: Boolean(input.nonStdScu),
      parentId: input.parentId ?? null,
      description: input.description ?? null,
      hidden: Boolean(input.hidden),
      placeholder,
      normalBalance,
      archived: Boolean(input.archived),
      version: 1,
    };
  }

  async getAccount(accountId: string): Promise<AccountRecord | null> {
    const rows = await this.driver.query(
      `SELECT * FROM accounts WHERE id = ${this.ph(1)}`,
      [accountId],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      id: String(row.id),
      companyId: String(row.company_id),
      bookId: String(row.book_id),
      code: row.code == null ? null : String(row.code),
      name: String(row.name),
      accountType: String(row.account_type),
      commodityId: String(row.commodity_id),
      commodityScu: BigInt(row.commodity_scu as bigint | number | string),
      nonStdScu: readBool(row.non_std_scu),
      parentId: row.parent_id == null ? null : String(row.parent_id),
      description: row.description == null ? null : String(row.description),
      hidden: readBool(row.hidden),
      placeholder: readBool(row.placeholder),
      normalBalance: String(row.normal_balance),
      archived: readBool(row.archived),
      version: Number(row.version),
    };
  }

  async createTransaction(input: CreateTransactionInput): Promise<TransactionRecord> {
    if (!Array.isArray(input.splits) || input.splits.length < 2) {
      throw new AccountingError(
        "E_UNBALANCED_TX",
        "transaction requires at least two splits",
      );
    }
    const core = await this.core();
    const validation = core.validateSplits(
      input.splits.map((split) => ({
        valueNum: asBigInt(split.valueNum),
        valueDenom: asBigInt(split.valueDenom),
        currency: 0,
      })),
    );
    if (!validation.ok) {
      const code = validation.code === "E_NUMERIC_OVERFLOW" ? "E_NUMERIC_OVERFLOW" : "E_UNBALANCED_TX";
      throw new AccountingError(code, validation.error ?? "invalid transaction splits");
    }

    const now = input.now ?? (() => new Date());
    const timestamp = now().toISOString();
    const id = input.id ?? newId();
    const companyId = input.companyId ?? "default";
    const status = input.status ?? "draft";
    const enterDate = input.enterDate ?? timestamp;

    // Validate book/commodity ownership and split accounts inside the transaction.
    const createdSplits = await this.driver.withTransaction(async (tx) => {
      const bookRows = await tx.query(
        `SELECT id, company_id FROM books WHERE id = ${this.ph(1)} AND company_id = ${this.ph(2)}`,
        [input.bookId, companyId],
      );
      if (!bookRows[0]) {
        throw new AccountingError(
          "E_COMPANY_NOT_FOUND",
          `book "${input.bookId}" does not exist in company "${companyId}"`,
        );
      }
      const currencyRows = await tx.query(
        `SELECT id, company_id FROM commodities WHERE id = ${this.ph(1)} AND company_id = ${this.ph(2)}`,
        [input.currencyId, companyId],
      );
      if (!currencyRows[0]) {
        throw new AccountingError(
          "E_COMPANY_NOT_FOUND",
          `commodity "${input.currencyId}" does not exist in company "${companyId}"`,
        );
      }
      const seen = new Map<string, boolean>();
      for (const split of input.splits) {
        if (!seen.has(split.accountId)) {
          const rows = await tx.query(
            `SELECT id, placeholder, archived FROM accounts WHERE id = ${this.ph(1)} AND book_id = ${this.ph(2)} AND company_id = ${this.ph(3)}`,
            [split.accountId, input.bookId, companyId],
          );
          const row = rows[0];
          if (!row) {
            throw new AccountingError(
              "E_ACCOUNT_NOT_FOUND",
              `account "${split.accountId}" does not exist in the active book`,
            );
          }
          if (readBool(row.archived)) {
            throw new AccountingError(
              "E_ACCOUNT_ARCHIVED",
              `account "${split.accountId}" is archived and cannot accept splits`,
            );
          }
          const isPlaceholder = readBool(row.placeholder);
          if (isPlaceholder) {
            throw new AccountingError(
              "E_PLACEHOLDER_ACCOUNT",
              `account "${split.accountId}" is a placeholder and cannot accept direct splits`,
            );
          }
          seen.set(split.accountId, isPlaceholder);
        }
      }

      const txValues: Array<string | number | bigint | boolean | null> = [
        id,
        companyId,
        input.bookId,
        input.currencyId,
        input.num ?? null,
        input.postDate,
        enterDate,
        input.description ?? null,
        status,
        input.idempotencyKey ?? null,
        input.reversesTxId ?? null,
        input.createdBy ?? null,
        null,
        null,
        null,
        null,
        1,
        timestamp,
        timestamp,
      ];
      const txPh = txValues.map((_, index) => this.ph(index + 1)).join(", ");
      await tx.execute(
        `INSERT INTO transactions (id, company_id, book_id, currency_id, num, post_date, enter_date, description, status, idempotency_key, reverses_tx_id, created_by, approved_by, posted_by, posted_at, period_id, version, created_at, updated_at) VALUES (${txPh})`,
        txValues,
      );

      const splits: SplitRecord[] = [];
      let lineOrder = 0;
      for (const split of input.splits) {
        const splitId = newId();
        const valueNum = asBigInt(split.valueNum);
        const valueDenom = asBigInt(split.valueDenom);
        const quantityNum = asBigInt(split.quantityNum ?? valueNum);
        const quantityDenom = asBigInt(split.quantityDenom ?? valueDenom);
        const order = split.lineOrder ?? lineOrder;
        lineOrder += 1;
        const splitValues: Array<string | number | bigint | null> = [
          splitId,
          companyId,
          id,
          split.accountId,
          split.memo ?? null,
          split.action ?? null,
          "n",
          null,
          valueNum,
          valueDenom,
          quantityNum,
          quantityDenom,
          split.lotId ?? null,
          order,
        ];
        const splitPh = splitValues.map((_, index) => this.ph(index + 1)).join(", ");
        await tx.execute(
          `INSERT INTO splits (id, company_id, tx_id, account_id, memo, action, reconcile_state, reconcile_date, value_num, value_denom, quantity_num, quantity_denom, lot_id, line_order) VALUES (${splitPh})`,
          splitValues,
        );
        splits.push({
          id: splitId,
          txId: id,
          accountId: split.accountId,
          memo: split.memo ?? null,
          action: split.action ?? null,
          reconcileState: "n",
          valueNum,
          valueDenom,
          quantityNum,
          quantityDenom,
          lineOrder: order,
        });
      }
      return splits;
    });

    return {
      id,
      companyId,
      bookId: input.bookId,
      currencyId: input.currencyId,
      postDate: input.postDate,
      status,
      description: input.description ?? null,
      idempotencyKey: input.idempotencyKey ?? null,
      version: 1,
      splits: createdSplits,
    };
  }

  async getTransaction(txId: string): Promise<TransactionRecord | null> {
    const rows = await this.driver.query(
      `SELECT * FROM transactions WHERE id = ${this.ph(1)}`,
      [txId],
    );
    const row = rows[0];
    if (!row) return null;
    const splitRows = await this.driver.query(
      `SELECT * FROM splits WHERE tx_id = ${this.ph(1)} ORDER BY line_order`,
      [txId],
    );
    return {
      id: String(row.id),
      companyId: String(row.company_id),
      bookId: String(row.book_id),
      currencyId: String(row.currency_id),
      postDate: String(row.post_date),
      status: String(row.status),
      description: row.description == null ? null : String(row.description),
      idempotencyKey: row.idempotency_key == null ? null : String(row.idempotency_key),
      version: Number(row.version),
      splits: splitRows.map((split) => ({
        id: String(split.id),
        txId: String(split.tx_id),
        accountId: String(split.account_id),
        memo: split.memo == null ? null : String(split.memo),
        action: split.action == null ? null : String(split.action),
        reconcileState: String(split.reconcile_state),
        valueNum: BigInt(split.value_num as bigint | number | string),
        valueDenom: BigInt(split.value_denom as bigint | number | string),
        quantityNum: BigInt(split.quantity_num as bigint | number | string),
        quantityDenom: BigInt(split.quantity_denom as bigint | number | string),
        lineOrder: Number(split.line_order),
      })),
    };
  }

  async accountBalances(bookId?: string, statuses: readonly string[] = ["posted"]): Promise<AccountBalance[]> {
    if (statuses.length === 0) return [];
    const core = await this.core();
    const whereStatus = statuses.map((_, index) => this.ph(index + 1)).join(", ");
    const params: Array<string> = [...statuses];
    let bookClause = "";
    if (bookId) {
      params.push(bookId);
      bookClause = ` AND t.book_id = ${this.ph(params.length)}`;
    }
    const rows = await this.driver.query(
      `SELECT s.account_id, s.value_num, s.value_denom FROM splits s JOIN transactions t ON t.id = s.tx_id WHERE t.status IN (${whereStatus})${bookClause} ORDER BY s.account_id, s.line_order`,
      params,
    );
    const totals = new Map<string, RationalAmount>();
    for (const row of rows) {
      const accountId = String(row.account_id);
      const current = totals.get(accountId) ?? { num: 0n, denom: 1n };
      const next = core.add(current, {
        num: BigInt(row.value_num as bigint | number | string),
        denom: BigInt(row.value_denom as bigint | number | string),
      });
      totals.set(accountId, next);
    }
    return [...totals.entries()]
      .map(([accountId, value]) => ({ accountId, value }))
      .sort((left, right) => left.accountId.localeCompare(right.accountId));
  }

  async trialBalance(bookId?: string, statuses: readonly string[] = ["posted"]): Promise<{
    bookId: string | null;
    accounts: AccountBalance[];
    total: RationalAmount;
  }> {
    const core = await this.core();
    const accounts = await this.accountBalances(bookId, statuses);
    const total = core.sum(accounts.map((entry) => entry.value));
    return { bookId: bookId ?? null, accounts, total };
  }
}

export function createAccountingStore(driver: StoreDriver): AccountingStore {
  return new AccountingStore(driver);
}
