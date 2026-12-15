// SPDX-License-Identifier: MIT
// Storage-agnostic ledger repository. Every query is composed with the
// driver's declared placeholder style; no engine-conditional SQL lives here.
// All balance aggregation runs through core.wasm's checked i64 rationals.

import type { StoreDriver, StoreExecutor } from "@shing.wong/sure-store";
import {
  I64_MIN,
  asBigInt,
  assertI64,
  normalizeRational,
  type RationalAmount,
} from "@shing.wong/sure-accounting-model";
import type { LoadedCore } from "@shing.wong/sure-accounting-core";
import { AccountingError } from "./errors.js";
import { placeholderFor } from "./driver.js";
import { boolParam, newId, readBool } from "./schema.js";
import { createHash } from "node:crypto";
import type { ResolvedWormConfig, WormRuntime, WormStoreOptions } from "./worm.js";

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
  approvedBy?: string | null;
  postedBy?: string | null;
  postedAt?: string | null;
  reversesTxId?: string | null;
  attachments?: readonly string[];
  actorRole?: string | null;
  actorRoles?: readonly string[] | null;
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

export interface UpdateAccountInput {
  id: string;
  companyId?: string;
  bookId?: string;
  code?: string | null;
  name?: string;
  accountType?: string;
  commodityId?: string;
  commodityScu?: bigint | number | string;
  nonStdScu?: boolean;
  parentId?: string | null;
  description?: string | null;
  hidden?: boolean;
  placeholder?: boolean;
  normalBalance?: string;
  archived?: boolean;
  expectedVersion?: number;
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

export interface CommodityRecord {
  id: string;
  companyId: string;
  namespace: string;
  mnemonic: string;
  fullname: string | null;
  cusip: string | null;
  fraction: bigint;
  quoteFlag: boolean;
  quoteSource: string | null;
  version: number;
}

export interface SplitRecord {
  id: string;
  txId: string;
  accountId: string;
  memo: string | null;
  action: string | null;
  reconcileState: string;
  reconcileDate: string | null;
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
  num: string | null;
  postDate: string;
  enterDate: string;
  description: string | null;
  status: string;
  idempotencyKey: string | null;
  reversesTxId: string | null;
  createdBy: string | null;
  approvedBy: string | null;
  postedBy: string | null;
  postedAt: string | null;
  periodId: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  attachments: string[];
  splits: SplitRecord[];
}

export interface StoreScope {
  companyId?: string;
  bookId?: string;
}

export interface AccountingStoreOptions {
  /** Opt-in injected WORM backend/key overrides; env config is used by default. */
  worm?: WormStoreOptions;
}

export interface WormEventRecordInput {
  companyId?: string;
  bookId?: string;
  eventType: string;
  objId?: string | null;
  payload: unknown;
  provenance?: unknown;
  actor?: string | null;
  actorRole?: string | null;
  actorRoles?: readonly string[] | null;
  occurredAt?: string;
  now?: () => Date;
}

export interface SealAttachmentInput {
  companyId?: string;
  bookId: string;
  objType?: string;
  objId?: string | null;
  filename: string;
  mimeType?: string;
  bytes: Uint8Array;
  source?: "upload" | "mail" | "cli";
  createdBy?: string | null;
  now?: () => Date;
}

export interface UpdateWormPolicyInput {
  companyId?: string;
  bookId?: string;
  enabled?: boolean;
  mode?: "strict" | "outbox";
  bucket?: string | null;
  prefix?: string | null;
  lockMode?: "COMPLIANCE" | "GOVERNANCE" | null;
  retentionDays?: number | null;
  backupPolicy?: Record<string, unknown> | null;
  actor?: string | null;
  now?: () => Date;
}

export interface YearEndCloseInput {
  companyId?: string;
  bookId?: string;
  periodId?: string;
  name?: string;
  date?: string;
  closingAccountId?: string | null;
  actor?: string | null;
  actorRole?: string | null;
  actorRoles?: readonly string[] | null;
  expectedVersion?: number;
  now?: () => Date;
}

export interface UpdateDraftInput {
  description?: string | null;
  num?: string | null;
  postDate?: string;
  currencyId?: string;
  idempotencyKey?: string | null;
  attachments?: readonly string[];
  splits?: readonly SplitRecordInput[];
  expectedVersion?: number;
  now?: () => Date;
}

export interface ApproveTransactionOptions {
  approvedBy?: string | null;
  actorRole?: string | null;
  actorRoles?: readonly string[] | null;
  expectedVersion?: number;
  companyId?: string;
  bookId?: string;
  now?: () => Date;
}

export interface PostTransactionOptions {
  postedBy?: string | null;
  approvedBy?: string | null;
  actorRole?: string | null;
  actorRoles?: readonly string[] | null;
  expectedVersion?: number;
  companyId?: string;
  bookId?: string;
  now?: () => Date;
}

export interface ReverseTransactionOptions {
  postDate?: string;
  description?: string | null;
  num?: string | null;
  idempotencyKey?: string | null;
  createdBy?: string | null;
  postedBy?: string | null;
  actorRole?: string | null;
  actorRoles?: readonly string[] | null;
  companyId?: string;
  bookId?: string;
  now?: () => Date;
}

export interface VoidTransactionOptions {
  actor?: string | null;
  actorRole?: string | null;
  actorRoles?: readonly string[] | null;
  expectedVersion?: number;
  companyId?: string;
  bookId?: string;
  now?: () => Date;
}

export interface ListTransactionsOptions {
  statuses?: readonly string[];
  fromDate?: string | null;
  toDate?: string | null;
  limit?: number;
  companyId?: string;
}

export interface AccountBalance {
  accountId: string;
  value: RationalAmount;
}

export interface AccountBalanceDetail extends AccountBalance {
  code: string | null;
  name: string;
  accountType: string;
  normalBalance: string;
  currencyId: string;
  debit: RationalAmount;
  credit: RationalAmount;
}

export interface TrialBalanceReport {
  bookId: string | null;
  asOf: string | null;
  statuses: string[];
  accounts: AccountBalanceDetail[];
  total: RationalAmount;
  totalDebit: RationalAmount;
  totalCredit: RationalAmount;
  difference: RationalAmount;
  balanced: boolean;
}

export interface RegisterEntry {
  splitId: string;
  txId: string;
  accountId: string;
  postDate: string;
  description: string | null;
  num: string | null;
  txStatus: string;
  memo: string | null;
  action: string | null;
  reconcileState: string;
  value: RationalAmount;
  quantity: RationalAmount;
  runningBalance: RationalAmount;
}

export interface RegisterReport {
  account: AccountRecord;
  fromDate: string | null;
  toDate: string | null;
  reconcileState: string | null;
  openingBalance: RationalAmount;
  closingBalance: RationalAmount;
  entries: RegisterEntry[];
}

export interface PeriodRecord {
  id: string;
  companyId: string;
  bookId: string;
  name: string;
  startDate: string;
  endDate: string;
  status: string;
  closedBy: string | null;
  closedAt: string | null;
  closingTxId: string | null;
  version: number;
}

export interface OpenPeriodInput {
  id?: string;
  companyId?: string;
  bookId?: string;
  name: string;
  startDate: string;
  endDate: string;
  reopen?: boolean;
  actor?: string | null;
  actorRole?: string | null;
  actorRoles?: readonly string[] | null;
  expectedVersion?: number;
  now?: () => Date;
}

export interface ClosePeriodInput {
  companyId?: string;
  bookId?: string;
  periodId?: string;
  name?: string;
  date?: string;
  status: "soft_closed" | "hard_closed";
  actor?: string | null;
  actorRole?: string | null;
  actorRoles?: readonly string[] | null;
  expectedVersion?: number;
  now?: () => Date;
}

export interface EnsureCommodityInput {
  id?: string;
  companyId?: string;
  namespace?: string;
  mnemonic: string;
  fullname?: string | null;
  cusip?: string | null;
  fraction?: bigint | number | string;
  quoteFlag?: boolean;
  quoteSource?: string | null;
}

export interface TrialBalanceOptions {
  bookId?: string;
  companyId?: string;
  currencyId?: string;
  asOf?: string | null;
  statuses?: readonly string[];
  includeZero?: boolean;
}

const CREDIT_NORMAL = new Set(["LIABILITY", "CREDIT", "PAYABLE", "EQUITY", "INCOME"]);
const ACCOUNT_TYPES = new Set([
  "ROOT",
  "ASSET",
  "BANK",
  "CASH",
  "RECEIVABLE",
  "LIABILITY",
  "CREDIT",
  "PAYABLE",
  "EQUITY",
  "INCOME",
  "EXPENSE",
  "TRADING",
]);
const IMMUTABLE_STATUSES = new Set(["posted", "posting_pending_worm", "reversed", "voided"]);
const PRIVILEGED_SOFT_CLOSE_ROLES = new Set(["controller", "company_owner", "system_admin"]);
const ACCOUNTING_ROLES = new Set([
  "system_admin",
  "company_owner",
  "controller",
  "bookkeeper",
  "ap_ar_clerk",
  "auditor",
  "agent_scoped",
]);
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const ZERO: RationalAmount = { num: 0n, denom: 1n };

function parseJsonColumn(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
  return value;
}
const ALLOWED_CREATE_STATUSES = new Set([
  "draft",
  "pending_approval",
  "posting_pending_worm",
  "posted",
  "reversed",
  "voided",
]);

function normalizeAttachments(attachments: readonly string[] | undefined): string[] {
  if (attachments === undefined) return [];
  if (!Array.isArray(attachments)) {
    throw new AccountingError("E_CLI_ARGS", "attachments must be an array of SHA-256 hex strings");
  }
  const result = new Set<string>();
  for (const raw of attachments) {
    if (typeof raw !== "string") {
      throw new AccountingError("E_CLI_ARGS", "attachments must contain SHA-256 hex strings");
    }
    const value = raw.trim().toLowerCase();
    if (!SHA256_HEX.test(value)) {
      throw new AccountingError(
        "E_CLI_ARGS",
        `attachment "${raw}" must be a 64-character lowercase SHA-256 hex digest`,
      );
    }
    result.add(value);
  }
  return [...result];
}

function defaultNormalBalance(accountType: string): string {
  return CREDIT_NORMAL.has(accountType) ? "CREDIT" : "DEBIT";
}

function assertAccountType(accountType: string): string {
  if (!ACCOUNT_TYPES.has(accountType)) {
    throw new AccountingError("E_CLI_ARGS", `unknown account type "${accountType}"`, { accountType });
  }
  return accountType;
}

function assertIsoDate(value: string, label: string): string {
  const match = ISO_DATE.exec(value);
  if (!match) {
    throw new AccountingError("E_CLI_ARGS", `${label} must be an ISO date (YYYY-MM-DD)`, { value });
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    throw new AccountingError("E_CLI_ARGS", `${label} is not a valid Gregorian calendar date`, { value });
  }
  const date = new Date(0);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCFullYear(year, month - 1, day);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new AccountingError("E_CLI_ARGS", `${label} is not a valid Gregorian calendar date`, { value });
  }
  return value;
}

function exactBigInt(value: bigint | number | string): bigint {
  try {
    return assertI64(asBigInt(value));
  } catch (error) {
    throw new AccountingError(
      "E_NUMERIC_OVERFLOW",
      error instanceof Error ? error.message : String(error),
    );
  }
}

function positiveBigInt(value: bigint | number | string, label: string): bigint {
  const parsed = exactBigInt(value);
  if (parsed <= 0n) {
    throw new AccountingError("E_CLI_ARGS", `${label} must be a positive signed 64-bit integer`, {
      value: parsed.toString(),
    });
  }
  return parsed;
}

function negateExact(value: bigint): bigint {
  if (value === I64_MIN) {
    throw new AccountingError("E_NUMERIC_OVERFLOW", "signed 64-bit overflow while negating split value");
  }
  return -value;
}

function isUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { code?: unknown; errcode?: unknown; message?: unknown };
  const code = String(record.code ?? "");
  const errcode = Number(record.errcode ?? 0);
  if (code === "23505" || code === "SQLITE_CONSTRAINT_UNIQUE" || code === "SQLITE_CONSTRAINT_PRIMARYKEY") {
    return true;
  }
  if (errcode === 2067 || errcode === 1555) return true;
  const message = String(record.message ?? "");
  return /unique constraint|duplicate key|UNIQUE constraint failed/i.test(message);
}

function rolesOf(options: { actorRole?: string | null; actorRoles?: readonly string[] | null }): string[] {
  const roles: string[] = [];
  if (options.actorRole) roles.push(options.actorRole);
  if (options.actorRoles) roles.push(...options.actorRoles);
  for (const role of roles) {
    if (!ACCOUNTING_ROLES.has(role)) {
      throw new AccountingError("E_CLI_ARGS", `unknown accounting role "${role}"`, { role });
    }
  }
  return roles;
}

function requirePrivilegedRole(roles: readonly string[], action: string): void {
  if (roles.length === 0) return;
  if (!roles.some((role) => PRIVILEGED_SOFT_CLOSE_ROLES.has(role))) {
    throw new AccountingError(
      "E_AUTH_DENIED",
      `${action} requires controller, company_owner or system_admin role`,
      { action, roles },
    );
  }
}

function requireReopenRole(roles: readonly string[], action: string): void {
  if (!roles.some((role) => PRIVILEGED_SOFT_CLOSE_ROLES.has(role))) {
    throw new AccountingError(
      "E_AUTH_DENIED",
      `${action} requires controller, company_owner or system_admin role`,
      { action, roles },
    );
  }
}

function requireApprovalRole(roles: readonly string[], action: string): void {
  if (roles.length === 0) return;
  if (!roles.some((role) => PRIVILEGED_SOFT_CLOSE_ROLES.has(role))) {
    throw new AccountingError(
      "E_AUTH_DENIED",
      `${action} requires controller, company_owner or system_admin role`,
      { action, roles },
    );
  }
}

function rationalPartsEqual(
  leftNum: bigint,
  leftDenom: bigint,
  rightNum: bigint,
  rightDenom: bigint,
): boolean {
  try {
    const left = normalizeRational({ num: leftNum, denom: leftDenom });
    const right = normalizeRational({ num: rightNum, denom: rightDenom });
    return left.num === right.num && left.denom === right.denom;
  } catch {
    return leftNum === rightNum && leftDenom === rightDenom;
  }
}

interface PreparedSplit {
  accountId: string;
  valueNum: bigint;
  valueDenom: bigint;
  quantityNum: bigint;
  quantityDenom: bigint;
  memo: string | null;
  action: string | null;
  lotId: string | null;
  lineOrder: number;
}

export class AccountingStore {
  readonly driver: StoreDriver;
  private corePromise: Promise<LoadedCore> | undefined;
  private wormTablePromise: Promise<boolean> | undefined;
  private readonly wormOptions: WormStoreOptions | undefined;

  constructor(driver: StoreDriver, options: AccountingStoreOptions = {}) {
    this.driver = driver;
    this.wormOptions = options.worm;
  }

  private wormRuntime(): WormRuntime {
    return {
      driver: this.driver,
      ...(this.wormOptions !== undefined ? { options: this.wormOptions } : {}),
    };
  }

  private async hasWormTables(): Promise<boolean> {
    if (!this.wormTablePromise) {
      this.wormTablePromise = this.driver
        .query("SELECT 1 AS ok FROM worm_archives LIMIT 0")
        .then(() => true)
        .catch(() => false);
    }
    return this.wormTablePromise;
  }

  private async resolveWormConfig(
    companyId: string,
    bookId: string,
    executor?: StoreExecutor,
  ): Promise<{ worm: typeof import("./worm.js"); config: ResolvedWormConfig } | null> {
    if (!(await this.hasWormTables())) return null;
    const worm = await import("./worm.js");
    const config = executor
      ? await worm.resolveWormConfigWithExecutor(executor, this.wormRuntime(), companyId, bookId)
      : await worm.resolveWormConfig(this.wormRuntime(), companyId, bookId);
    return { worm, config };
  }

  private async flushStrictWorm(companyId: string, bookId: string): Promise<void> {
    const worm = await import("./worm.js");
    await worm.flushPendingWorm(this.wormRuntime(), { companyId, bookId });
  }

  txPostedPayload(tx: TransactionRecord): Record<string, unknown> {
    return {
      txId: tx.id,
      txGuid: tx.id,
      companyId: tx.companyId,
      bookId: tx.bookId,
      currencyId: tx.currencyId,
      num: tx.num,
      postDate: tx.postDate,
      enterDate: tx.enterDate,
      description: tx.description,
      status: "posted",
      idempotencyKey: tx.idempotencyKey,
      reversesTxId: tx.reversesTxId,
      createdBy: tx.createdBy,
      approvedBy: tx.approvedBy,
      postedBy: tx.postedBy,
      postedAt: tx.postedAt,
      periodId: tx.periodId,
      version: tx.version,
      createdAt: tx.createdAt,
      updatedAt: tx.updatedAt,
      attachments: [...tx.attachments],
      splits: tx.splits.map((split) => ({
        id: split.id,
        txId: split.txId,
        accountId: split.accountId,
        memo: split.memo,
        action: split.action,
        reconcileState: split.reconcileState,
        reconcileDate: split.reconcileDate,
        value: { num: split.valueNum.toString(), denom: split.valueDenom.toString() },
        quantity: { num: split.quantityNum.toString(), denom: split.quantityDenom.toString() },
        lineOrder: split.lineOrder,
      })),
    };
  }

  private txProvenance(tx: TransactionRecord, roles: readonly string[] = []): Record<string, unknown> {
    return {
      createdBy: tx.createdBy ? { userId: tx.createdBy, authMethod: roles.length > 0 ? "session" : "local" } : null,
      approvedBy: tx.approvedBy ? { userId: tx.approvedBy, authMethod: "session" } : null,
      postedBy: tx.postedBy ? { userId: tx.postedBy, role: roles[0] ?? null, authMethod: roles.length > 0 ? "session" : "local" } : null,
      sourceAttachments: tx.attachments.map((sha256) => ({
        sha256,
        s3Key: `blobs/sha256/${sha256.slice(0, 2)}/${sha256.slice(2, 4)}/${sha256}`,
      })),
      aiLineage: null,
    };
  }

  private accountSnapshot(account: AccountRecord): Record<string, unknown> {
    return {
      id: account.id,
      companyId: account.companyId,
      bookId: account.bookId,
      code: account.code,
      name: account.name,
      accountType: account.accountType,
      commodityId: account.commodityId,
      commodityScu: account.commodityScu.toString(),
      nonStdScu: account.nonStdScu,
      parentId: account.parentId,
      description: account.description,
      hidden: account.hidden,
      placeholder: account.placeholder,
      normalBalance: account.normalBalance,
      archived: account.archived,
      version: account.version,
    };
  }

  private periodSnapshot(period: PeriodRecord): Record<string, unknown> {
    return {
      id: period.id,
      companyId: period.companyId,
      bookId: period.bookId,
      name: period.name,
      startDate: period.startDate,
      endDate: period.endDate,
      status: period.status,
      closedBy: period.closedBy,
      closedAt: period.closedAt,
      closingTxId: period.closingTxId,
      version: period.version,
    };
  }

  private async appendWormEvent(
    input: WormEventRecordInput,
    options: { config?: ResolvedWormConfig; executor?: StoreExecutor } = {},
  ): Promise<{ id: string; seqNo: number; entryHash: string } | null> {
    const companyId = input.companyId ?? "default";
    let bookId = input.bookId;
    if (!bookId) {
      const book = await this.getBook(undefined, companyId);
      if (!book) return null;
      bookId = book.id;
    }
    let resolved = options.config ? { worm: await import("./worm.js"), config: options.config } : null;
    if (!resolved && !options.executor) resolved = await this.resolveWormConfig(companyId, bookId);
    if (!resolved) return null;
    const { worm, config } = resolved;
    if (!config.enabled) return null;
    if (options.executor) {
      const appended = await worm.appendWormEventWithExecutor(options.executor, this.wormRuntime(), config, {
        companyId,
        bookId,
        eventType: input.eventType,
        objId: input.objId ?? null,
        payload: input.payload,
        provenance: input.provenance ?? null,
        ...(input.occurredAt ? { occurredAt: input.occurredAt } : {}),
        ...(input.now ? { now: input.now } : {}),
      });
      if (!appended) return null;
      return { id: appended.id, seqNo: appended.seqNo, entryHash: appended.entry.entryHash };
    }
    let appended: import("./worm.js").AppendedWormEvent | null = null;
    await this.driver.withTransaction(async (tx) => {
      appended = await worm.appendWormEventWithExecutor(tx, this.wormRuntime(), config, {
        companyId,
        bookId: bookId!,
        eventType: input.eventType,
        objId: input.objId ?? null,
        payload: input.payload,
        provenance: input.provenance ?? null,
        ...(input.occurredAt ? { occurredAt: input.occurredAt } : {}),
        ...(input.now ? { now: input.now } : {}),
      });
    });
    const finalAppended = appended as import("./worm.js").AppendedWormEvent | null;
    if (finalAppended && config.mode === "strict") {
      await this.flushStrictWorm(companyId, bookId);
    }
    if (!finalAppended) return null;
    return { id: finalAppended.id, seqNo: finalAppended.seqNo, entryHash: finalAppended.entry.entryHash };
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

  private accountFromRow(row: Record<string, unknown>): AccountRecord {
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

  private commodityFromRow(row: Record<string, unknown>): CommodityRecord {
    return {
      id: String(row.id),
      companyId: String(row.company_id),
      namespace: String(row.namespace),
      mnemonic: String(row.mnemonic),
      fullname: row.fullname == null ? null : String(row.fullname),
      cusip: row.cusip == null ? null : String(row.cusip),
      fraction: BigInt(row.fraction as bigint | number | string),
      quoteFlag: readBool(row.quote_flag),
      quoteSource: row.quote_source == null ? null : String(row.quote_source),
      version: Number(row.version),
    };
  }

  private periodFromRow(row: Record<string, unknown>): PeriodRecord {
    return {
      id: String(row.id),
      companyId: String(row.company_id),
      bookId: String(row.book_id),
      name: String(row.name),
      startDate: String(row.start_date),
      endDate: String(row.end_date),
      status: String(row.status),
      closedBy: row.closed_by == null ? null : String(row.closed_by),
      closedAt: row.closed_at == null ? null : String(row.closed_at),
      closingTxId: row.closing_tx_id == null ? null : String(row.closing_tx_id),
      version: Number(row.version),
    };
  }

  private splitFromRow(row: Record<string, unknown>): SplitRecord {
    return {
      id: String(row.id),
      txId: String(row.tx_id),
      accountId: String(row.account_id),
      memo: row.memo == null ? null : String(row.memo),
      action: row.action == null ? null : String(row.action),
      reconcileState: String(row.reconcile_state ?? "n"),
      reconcileDate: row.reconcile_date == null ? null : String(row.reconcile_date),
      valueNum: BigInt(row.value_num as bigint | number | string),
      valueDenom: BigInt(row.value_denom as bigint | number | string),
      quantityNum: BigInt(row.quantity_num as bigint | number | string),
      quantityDenom: BigInt(row.quantity_denom as bigint | number | string),
      lineOrder: Number(row.line_order),
    };
  }

  private txFromRow(
    row: Record<string, unknown>,
    splits: SplitRecord[],
    attachments: string[] = [],
  ): TransactionRecord {
    return {
      id: String(row.id),
      companyId: String(row.company_id),
      bookId: String(row.book_id),
      currencyId: String(row.currency_id),
      num: row.num == null ? null : String(row.num),
      postDate: String(row.post_date),
      enterDate: String(row.enter_date),
      description: row.description == null ? null : String(row.description),
      status: String(row.status),
      idempotencyKey: row.idempotency_key == null ? null : String(row.idempotency_key),
      reversesTxId: row.reverses_tx_id == null ? null : String(row.reverses_tx_id),
      createdBy: row.created_by == null ? null : String(row.created_by),
      approvedBy: row.approved_by == null ? null : String(row.approved_by),
      postedBy: row.posted_by == null ? null : String(row.posted_by),
      postedAt: row.posted_at == null ? null : String(row.posted_at),
      periodId: row.period_id == null ? null : String(row.period_id),
      version: Number(row.version),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      attachments,
      splits,
    };
  }

  async getBook(bookId?: string, companyId?: string): Promise<{
    id: string;
    companyId: string;
    name: string;
    rootAccountId: string | null;
    rootTemplateId: string | null;
  } | null> {
    const clauses: string[] = [];
    const params: string[] = [];
    if (bookId) {
      params.push(bookId);
      clauses.push(`id = ${this.ph(params.length)}`);
    }
    if (companyId) {
      params.push(companyId);
      clauses.push(`company_id = ${this.ph(params.length)}`);
    }
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
    const rows = await this.driver.query(
      `SELECT id, company_id, name, root_account_id, root_template_id FROM books${where} ORDER BY created_at LIMIT 1`,
      params,
    );
    const row = rows[0];
    if (!row) return null;
    return {
      id: String(row.id),
      companyId: String(row.company_id),
      name: String(row.name),
      rootAccountId: row.root_account_id == null ? null : String(row.root_account_id),
      rootTemplateId: row.root_template_id == null ? null : String(row.root_template_id),
    };
  }

  async listBooks(companyId?: string): Promise<Array<{ id: string; companyId: string; name: string }>> {
    const rows = companyId
      ? await this.driver.query(
          `SELECT id, company_id, name FROM books WHERE company_id = ${this.ph(1)} ORDER BY created_at`,
          [companyId],
        )
      : await this.driver.query("SELECT id, company_id, name FROM books ORDER BY created_at");
    return rows.map((row) => ({
      id: String(row.id),
      companyId: String(row.company_id),
      name: String(row.name),
    }));
  }

  async ensureCommodity(input: EnsureCommodityInput): Promise<CommodityRecord & { created: boolean }> {
    const companyId = input.companyId ?? "default";
    const namespace = input.namespace ?? "CURRENCY";
    const mnemonic = input.mnemonic.toUpperCase();
    const existing = await this.driver.query(
      `SELECT * FROM commodities WHERE company_id = ${this.ph(1)} AND namespace = ${this.ph(2)} AND mnemonic = ${this.ph(3)}`,
      [companyId, namespace, mnemonic],
    );
    if (existing[0]) {
      return { ...this.commodityFromRow(existing[0]), created: false };
    }
    let id = input.id ?? newId();
    const idCollision = await this.driver.query(
      `SELECT id FROM commodities WHERE id = ${this.ph(1)}`,
      [id],
    );
    if (idCollision[0]) id = newId();
    const fraction = positiveBigInt(input.fraction ?? 100, "commodity fraction");
    const values = [
      id,
      companyId,
      namespace,
      mnemonic,
      input.fullname ?? mnemonic,
      input.cusip ?? null,
      fraction,
      boolParam(this.driver, Boolean(input.quoteFlag)),
      input.quoteSource ?? null,
      1,
    ];
    const ph = values.map((_, index) => this.ph(index + 1)).join(", ");
    await this.driver.execute(
      `INSERT INTO commodities (id, company_id, namespace, mnemonic, fullname, cusip, fraction, quote_flag, quote_source, version) VALUES (${ph})`,
      values as never[],
    );
    return {
      id,
      companyId,
      namespace,
      mnemonic,
      fullname: input.fullname ?? mnemonic,
      cusip: input.cusip ?? null,
      fraction,
      quoteFlag: Boolean(input.quoteFlag),
      quoteSource: input.quoteSource ?? null,
      version: 1,
      created: true,
    };
  }

  async getCommodity(identifier: string, companyId = "default"): Promise<CommodityRecord | null> {
    const byId = await this.driver.query(
      `SELECT * FROM commodities WHERE id = ${this.ph(1)} AND company_id = ${this.ph(2)}`,
      [identifier, companyId],
    );
    if (byId[0]) return this.commodityFromRow(byId[0]);
    const byMnemonic = await this.driver.query(
      `SELECT * FROM commodities WHERE mnemonic = ${this.ph(1)} AND company_id = ${this.ph(2)} ORDER BY namespace LIMIT 1`,
      [identifier.toUpperCase(), companyId],
    );
    return byMnemonic[0] ? this.commodityFromRow(byMnemonic[0]) : null;
  }

  async getDefaultCommodity(companyId = "default"): Promise<CommodityRecord> {
    const rows = await this.driver.query(
      `SELECT * FROM commodities WHERE company_id = ${this.ph(1)} AND namespace = ${this.ph(2)} ORDER BY id LIMIT 1`,
      [companyId, "CURRENCY"],
    );
    if (!rows[0]) {
      throw new AccountingError(
        "E_COMPANY_NOT_FOUND",
        `no currency commodity exists for company "${companyId}"`,
      );
    }
    return this.commodityFromRow(rows[0]);
  }

  async listCommodities(companyId = "default"): Promise<CommodityRecord[]> {
    const rows = await this.driver.query(
      `SELECT * FROM commodities WHERE company_id = ${this.ph(1)} ORDER BY namespace, mnemonic`,
      [companyId],
    );
    return rows.map((row) => this.commodityFromRow(row));
  }

  async createAccount(input: CreateAccountInput): Promise<AccountRecord> {
    const now = input.now ?? (() => new Date());
    const timestamp = now().toISOString();
    const id = input.id ?? newId();
    const companyId = input.companyId ?? "default";
    const accountType = assertAccountType(input.accountType);
    const normalBalance = input.normalBalance ?? defaultNormalBalance(accountType);
    if (normalBalance !== "DEBIT" && normalBalance !== "CREDIT") {
      throw new AccountingError("E_CLI_ARGS", `invalid normal balance "${normalBalance}"`);
    }
    const bookRows = await this.driver.query(
      `SELECT id FROM books WHERE id = ${this.ph(1)} AND company_id = ${this.ph(2)}`,
      [input.bookId, companyId],
    );
    if (!bookRows[0]) {
      throw new AccountingError(
        "E_COMPANY_NOT_FOUND",
        `book "${input.bookId}" does not exist in company "${companyId}"`,
      );
    }
    const commodityRows = await this.driver.query(
      `SELECT id FROM commodities WHERE id = ${this.ph(1)} AND company_id = ${this.ph(2)}`,
      [input.commodityId, companyId],
    );
    if (!commodityRows[0]) {
      throw new AccountingError(
        "E_COMPANY_NOT_FOUND",
        `commodity "${input.commodityId}" does not exist in company "${companyId}"`,
      );
    }
    if (input.parentId) {
      const parentRows = await this.driver.query(
        `SELECT id, book_id, company_id FROM accounts WHERE id = ${this.ph(1)}`,
        [input.parentId],
      );
      const parent = parentRows[0];
      if (!parent || String(parent.book_id) !== input.bookId || String(parent.company_id) !== companyId) {
        throw new AccountingError(
          "E_ACCOUNT_NOT_FOUND",
          `parent account "${input.parentId}" does not exist in the active book`,
        );
      }
    }
    const placeholder = Boolean(input.placeholder);
    const commodityScu = positiveBigInt(input.commodityScu ?? 100, "commodityScu");
    const values = [
      id,
      companyId,
      input.bookId,
      input.code ?? null,
      input.name,
      accountType,
      input.commodityId,
      commodityScu,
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
    try {
      await this.driver.execute(
        `INSERT INTO accounts (id, company_id, book_id, code, name, account_type, commodity_id, commodity_scu, non_std_scu, parent_id, description, hidden, placeholder, normal_balance, archived, version, created_at, updated_at) VALUES (${ph})`,
        values as never[],
      );
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AccountingError(
          "E_CONFLICT",
          `account code "${input.code ?? ""}" or id "${id}" already exists in this book`,
          { code: input.code ?? null, id },
          { cause: error },
        );
      }
      throw error;
    }
    const record: AccountRecord = {
      id,
      companyId,
      bookId: input.bookId,
      code: input.code ?? null,
      name: input.name,
      accountType,
      commodityId: input.commodityId,
      commodityScu,
      nonStdScu: Boolean(input.nonStdScu),
      parentId: input.parentId ?? null,
      description: input.description ?? null,
      hidden: Boolean(input.hidden),
      placeholder,
      normalBalance,
      archived: Boolean(input.archived),
      version: 1,
    };
    await this.appendWormEvent({
      companyId,
      bookId: input.bookId,
      eventType: "account.mutated",
      objId: record.id,
      payload: { action: "created", account: this.accountSnapshot(record) },
      occurredAt: timestamp,
    });
    return record;
  }

  async getAccount(accountId: string, scope: StoreScope = {}): Promise<AccountRecord | null> {
    const clauses = [`id = ${this.ph(1)}`];
    const params: string[] = [accountId];
    if (scope.companyId) {
      params.push(scope.companyId);
      clauses.push(`company_id = ${this.ph(params.length)}`);
    }
    if (scope.bookId) {
      params.push(scope.bookId);
      clauses.push(`book_id = ${this.ph(params.length)}`);
    }
    const rows = await this.driver.query(
      `SELECT * FROM accounts WHERE ${clauses.join(" AND ")}`,
      params,
    );
    return rows[0] ? this.accountFromRow(rows[0]) : null;
  }

  async getAccountByCode(bookId: string, code: string, companyId?: string): Promise<AccountRecord | null> {
    const rows = companyId
      ? await this.driver.query(
          `SELECT * FROM accounts WHERE book_id = ${this.ph(1)} AND code = ${this.ph(2)} AND company_id = ${this.ph(3)}`,
          [bookId, code, companyId],
        )
      : await this.driver.query(
          `SELECT * FROM accounts WHERE book_id = ${this.ph(1)} AND code = ${this.ph(2)}`,
          [bookId, code],
        );
    return rows[0] ? this.accountFromRow(rows[0]) : null;
  }

  async resolveAccount(bookId: string, identifier: string, companyId?: string): Promise<AccountRecord | null> {
    const direct = await this.getAccount(identifier, {
      ...(companyId !== undefined ? { companyId } : {}),
      bookId,
    });
    if (direct) return direct;
    return this.getAccountByCode(bookId, identifier, companyId);
  }

  async listAccounts(
    bookId?: string,
    options: {
      companyId?: string;
      includeArchived?: boolean;
      accountType?: string;
      code?: string;
    } = {},
  ): Promise<AccountRecord[]> {
    const clauses: string[] = [];
    const params: string[] = [];
    const add = (column: string, value: string): void => {
      params.push(value);
      clauses.push(`${column} = ${this.ph(params.length)}`);
    };
    if (bookId) add("book_id", bookId);
    if (options.companyId) add("company_id", options.companyId);
    if (options.accountType) add("account_type", options.accountType);
    if (options.code) add("code", options.code);
    if (!options.includeArchived) clauses.push("archived = " + (this.driver.engineName === "postgres" ? "FALSE" : "0"));
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
    const rows = await this.driver.query(
      `SELECT * FROM accounts${where} ORDER BY COALESCE(code, ''), name, id`,
      params,
    );
    return rows.map((row) => this.accountFromRow(row));
  }

  async updateAccount(input: UpdateAccountInput): Promise<AccountRecord> {
    const existing = await this.getAccount(input.id, {
      ...(input.bookId !== undefined ? { bookId: input.bookId } : {}),
      ...(input.companyId !== undefined ? { companyId: input.companyId } : {}),
    });
    if (!existing) {
      throw new AccountingError("E_ACCOUNT_NOT_FOUND", `account "${input.id}" does not exist in the active book`);
    }
    if (input.expectedVersion !== undefined && existing.version !== input.expectedVersion) {
      throw new AccountingError("E_CONFLICT", "account version mismatch; re-fetch and retry", {
        expectedVersion: input.expectedVersion,
        currentVersion: existing.version,
      });
    }
    if (input.accountType !== undefined) assertAccountType(input.accountType);
    if (input.normalBalance !== undefined && input.normalBalance !== "DEBIT" && input.normalBalance !== "CREDIT") {
      throw new AccountingError("E_CLI_ARGS", `invalid normal balance "${input.normalBalance}"`);
    }
    if (input.commodityId !== undefined) {
      const commodityRows = await this.driver.query(
        `SELECT id FROM commodities WHERE id = ${this.ph(1)} AND company_id = ${this.ph(2)}`,
        [input.commodityId, existing.companyId],
      );
      if (!commodityRows[0]) {
        throw new AccountingError(
          "E_COMPANY_NOT_FOUND",
          `commodity "${input.commodityId}" does not exist in company "${existing.companyId}"`,
        );
      }
      if (input.commodityId !== existing.commodityId) {
        const splitRows = await this.driver.query(
          `SELECT id FROM splits WHERE account_id = ${this.ph(1)} LIMIT 1`,
          [existing.id],
        );
        if (splitRows[0]) {
          throw new AccountingError(
            "E_CONFLICT",
            `account "${existing.id}" already has splits; commodityId cannot be changed`,
          );
        }
      }
    }
    if (input.placeholder === true && existing.placeholder !== true) {
      const splitRows = await this.driver.query(
        `SELECT id FROM splits WHERE account_id = ${this.ph(1)} LIMIT 1`,
        [existing.id],
      );
      if (splitRows[0]) {
        throw new AccountingError(
          "E_CONFLICT",
          `account "${existing.id}" already has splits and cannot become a placeholder`,
        );
      }
    }
    let commodityScu: bigint | undefined;
    if (input.commodityScu !== undefined) {
      commodityScu = positiveBigInt(input.commodityScu, "commodityScu");
    }
    let newParentId = existing.parentId;
    if (input.parentId !== undefined) {
      newParentId = input.parentId;
      if (newParentId) {
        if (newParentId === existing.id) {
          throw new AccountingError("E_CONFLICT", "account cannot be its own parent");
        }
        const parentRows = await this.driver.query(
          `SELECT id, book_id, company_id, parent_id FROM accounts WHERE id = ${this.ph(1)}`,
          [newParentId],
        );
        const parent = parentRows[0];
        if (
          !parent ||
          String(parent.book_id) !== existing.bookId ||
          String(parent.company_id) !== existing.companyId
        ) {
          throw new AccountingError(
            "E_ACCOUNT_NOT_FOUND",
            `parent account "${newParentId}" does not exist in the active book`,
          );
        }
        let cursor: string | null = parent.parent_id == null ? null : String(parent.parent_id);
        let guard = 0;
        while (cursor && guard < 1024) {
          if (cursor === existing.id) {
            throw new AccountingError("E_CONFLICT", "parent assignment would create an account cycle");
          }
          const nextRows = await this.driver.query(
            `SELECT parent_id FROM accounts WHERE id = ${this.ph(1)}`,
            [cursor],
          );
          cursor = nextRows[0]?.parent_id == null ? null : String(nextRows[0].parent_id);
          guard += 1;
        }
      }
    }
    const now = input.now ?? (() => new Date());
    const timestamp = now().toISOString();
    const sets: string[] = [];
    const params: Array<string | number | bigint | boolean | null> = [];
    const set = (column: string, value: string | number | bigint | boolean | null): void => {
      params.push(value);
      sets.push(`${column} = ${this.ph(params.length)}`);
    };
    if (input.code !== undefined) set("code", input.code);
    if (input.name !== undefined) set("name", input.name);
    if (input.accountType !== undefined) set("account_type", input.accountType);
    if (input.commodityId !== undefined) set("commodity_id", input.commodityId);
    if (commodityScu !== undefined) set("commodity_scu", commodityScu);
    if (input.nonStdScu !== undefined) set("non_std_scu", boolParam(this.driver, input.nonStdScu));
    if (input.parentId !== undefined) set("parent_id", newParentId);
    if (input.description !== undefined) set("description", input.description);
    if (input.hidden !== undefined) set("hidden", boolParam(this.driver, input.hidden));
    if (input.placeholder !== undefined) set("placeholder", boolParam(this.driver, input.placeholder));
    if (input.normalBalance !== undefined) set("normal_balance", input.normalBalance);
    if (input.archived !== undefined) set("archived", boolParam(this.driver, input.archived));
    set("version", existing.version + 1);
    set("updated_at", timestamp);
    params.push(existing.id, existing.version);
    const versionIndex = params.length;
    const idIndex = params.length - 1;
    const sql = `UPDATE accounts SET ${sets.join(", ")} WHERE id = ${this.ph(idIndex)} AND version = ${this.ph(versionIndex)}`;
    try {
      const result = await this.driver.execute(sql, params as never[]);
      if (result.affectedRows === 0) {
        throw new AccountingError("E_CONFLICT", "account changed concurrently; re-fetch and retry");
      }
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AccountingError("E_CONFLICT", "account code already exists in this book", undefined, {
          cause: error,
        });
      }
      throw error;
    }
    const updated = await this.getAccount(existing.id, {
      companyId: existing.companyId,
      bookId: existing.bookId,
    });
    if (!updated) throw new AccountingError("E_ACCOUNT_NOT_FOUND", `account "${existing.id}" disappeared`);
    await this.appendWormEvent({
      companyId: existing.companyId,
      bookId: existing.bookId,
      eventType: "account.mutated",
      objId: updated.id,
      payload: { action: "updated", account: this.accountSnapshot(updated) },
      occurredAt: timestamp,
    });
    return updated;
  }

  async archiveAccount(
    accountId: string,
    options: {
      companyId?: string;
      bookId?: string;
      expectedVersion?: number;
      now?: () => Date;
    } = {},
  ): Promise<AccountRecord> {
    const existing = await this.getAccount(accountId, {
      ...(options.companyId !== undefined ? { companyId: options.companyId } : {}),
      ...(options.bookId !== undefined ? { bookId: options.bookId } : {}),
    });
    if (!existing) {
      throw new AccountingError("E_ACCOUNT_NOT_FOUND", `account "${accountId}" does not exist in the active book`);
    }
    if (options.expectedVersion !== undefined && existing.version !== options.expectedVersion) {
      throw new AccountingError("E_CONFLICT", "account version mismatch; re-fetch and retry", {
        expectedVersion: options.expectedVersion,
        currentVersion: existing.version,
      });
    }
    if (existing.archived) return existing;
    const now = options.now ?? (() => new Date());
    const timestamp = now().toISOString();
    const expectedVersion = options.expectedVersion ?? existing.version;
    const result = await this.driver.execute(
      `UPDATE accounts SET archived = ${this.ph(1)}, version = version + 1, updated_at = ${this.ph(2)} WHERE id = ${this.ph(3)} AND version = ${this.ph(4)}`,
      [boolParam(this.driver, true), timestamp, existing.id, expectedVersion],
    );
    if (result.affectedRows === 0) {
      throw new AccountingError("E_CONFLICT", "account changed concurrently; re-fetch and retry");
    }
    const updated = await this.getAccount(existing.id, {
      companyId: existing.companyId,
      bookId: existing.bookId,
    });
    if (!updated) throw new AccountingError("E_ACCOUNT_NOT_FOUND", `account "${existing.id}" disappeared`);
    await this.appendWormEvent({
      companyId: existing.companyId,
      bookId: existing.bookId,
      eventType: "account.mutated",
      objId: updated.id,
      payload: { action: "archived", account: this.accountSnapshot(updated) },
      occurredAt: timestamp,
    });
    return updated;
  }

  private async assertPostingPeriodOpen(
    executor: StoreExecutor,
    bookId: string,
    postDate: string,
    roles: readonly string[],
  ): Promise<string | null> {
    assertIsoDate(postDate, "postDate");
    const ph = (index: number) => placeholderFor(executor as never, index);
    const rows = await executor.query(
      `SELECT id, name, status FROM accounting_periods WHERE book_id = ${ph(1)} AND start_date <= ${ph(2)} AND end_date >= ${ph(3)} ORDER BY start_date`,
      [bookId, postDate, postDate],
    );
    let periodId: string | null = null;
    for (const row of rows) {
      const status = String(row.status);
      if (periodId === null) periodId = String(row.id);
      if (status === "hard_closed") {
        throw new AccountingError(
          "E_PERIOD_CLOSED",
          `posting date ${postDate} falls inside hard-closed period "${String(row.name)}"`,
          { periodId: String(row.id), periodName: String(row.name), status },
        );
      }
      if (status === "soft_closed" && !roles.some((role) => PRIVILEGED_SOFT_CLOSE_ROLES.has(role))) {
        throw new AccountingError(
          "E_PERIOD_CLOSED",
          `posting date ${postDate} falls inside soft-closed period "${String(row.name)}"; controller or company_owner role required`,
          { periodId: String(row.id), periodName: String(row.name), status, requiredRole: "controller" },
        );
      }
    }
    return periodId;
  }

  private prepareSplits(splits: readonly SplitRecordInput[]): PreparedSplit[] {
    let order = 0;
    const normalizeDenominator = (num: bigint, denom: bigint): [bigint, bigint] => {
      if (denom === 0n) {
        throw new AccountingError("E_NUMERIC_OVERFLOW", "split denominator must be non-zero");
      }
      if (denom < 0n) {
        return [negateExact(num), negateExact(denom)];
      }
      return [num, denom];
    };
    return splits.map((split) => {
      const rawValueNum = exactBigInt(split.valueNum);
      const rawValueDenom = exactBigInt(split.valueDenom);
      const [valueNum, valueDenom] = normalizeDenominator(rawValueNum, rawValueDenom);
      const rawQuantityNum = exactBigInt(split.quantityNum ?? rawValueNum);
      const rawQuantityDenom = exactBigInt(split.quantityDenom ?? rawValueDenom);
      const [quantityNum, quantityDenom] = normalizeDenominator(rawQuantityNum, rawQuantityDenom);
      const lineOrder = split.lineOrder ?? order;
      order += 1;
      return {
        accountId: split.accountId,
        valueNum,
        valueDenom,
        quantityNum,
        quantityDenom,
        memo: split.memo ?? null,
        action: split.action ?? null,
        lotId: split.lotId ?? null,
        lineOrder,
      };
    });
  }

  private async validateSplitsWithExecutor(
    executor: StoreExecutor,
    core: LoadedCore,
    bookId: string,
    companyId: string,
    prepared: readonly PreparedSplit[],
  ): Promise<void> {
    if (prepared.length < 2) {
      throw new AccountingError("E_UNBALANCED_TX", "transaction requires at least two splits");
    }
    const ph = (index: number) => placeholderFor(executor as never, index);
    const accounts = new Map<string, { placeholder: boolean; archived: boolean; accountType: string; commodityId: string }>();
    for (const split of prepared) {
      if (accounts.has(split.accountId)) continue;
      const rows = await executor.query(
        `SELECT id, placeholder, archived, account_type, commodity_id FROM accounts WHERE id = ${ph(1)} AND book_id = ${ph(2)} AND company_id = ${ph(3)}`,
        [split.accountId, bookId, companyId],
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
      if (readBool(row.placeholder)) {
        throw new AccountingError(
          "E_PLACEHOLDER_ACCOUNT",
          `account "${split.accountId}" is a placeholder and cannot accept direct splits`,
        );
      }
      accounts.set(split.accountId, {
        placeholder: false,
        archived: false,
        accountType: String(row.account_type),
        commodityId: String(row.commodity_id),
      });
    }

    // (a) Transaction value splits all share the single transaction currency.
    const valueValidation = core.validateSplits(
      prepared.map((split) => ({
        valueNum: split.valueNum,
        valueDenom: split.valueDenom,
        currency: 0,
      })),
    );
    if (!valueValidation.ok) {
      const code = valueValidation.code === "E_NUMERIC_OVERFLOW" ? "E_NUMERIC_OVERFLOW" : "E_UNBALANCED_TX";
      throw new AccountingError(code, valueValidation.error ?? "invalid transaction value splits");
    }

    // (b) Each account-commodity quantity group must independently sum to zero.
    const commodityGroups = new Map<string, number>();
    let nextGroup = 1;
    const quantityValidation = core.validateSplits(
      prepared.map((split) => {
        const account = accounts.get(split.accountId)!;
        let group = commodityGroups.get(account.commodityId);
        if (group === undefined) {
          group = nextGroup;
          nextGroup += 1;
          commodityGroups.set(account.commodityId, group);
        }
        return {
          valueNum: split.quantityNum,
          valueDenom: split.quantityDenom,
          currency: group,
          trading: account.accountType === "TRADING",
        };
      }),
      { allowTrading: true },
    );
    if (!quantityValidation.ok) {
      const code = quantityValidation.code === "E_NUMERIC_OVERFLOW" ? "E_NUMERIC_OVERFLOW" : "E_UNBALANCED_TX";
      throw new AccountingError(code, quantityValidation.error ?? "invalid transaction quantity splits");
    }
  }

  private transactionMatchesPayload(
    existing: TransactionRecord,
    input: CreateTransactionInput,
    prepared: readonly PreparedSplit[],
    attachments: readonly string[],
    expected: {
      companyId: string;
      status: string;
      idempotencyKey: string | null;
      explicitId: string | null;
    },
  ): boolean {
    if (expected.explicitId !== null && existing.id !== expected.explicitId) return false;
    if (existing.companyId !== expected.companyId) return false;
    if (existing.bookId !== input.bookId) return false;
    if (existing.currencyId !== input.currencyId) return false;
    if (existing.postDate !== input.postDate) return false;
    if (existing.description !== (input.description ?? null)) return false;
    if (existing.num !== (input.num ?? null)) return false;
    if (existing.status !== expected.status) return false;
    if (existing.idempotencyKey !== expected.idempotencyKey) return false;
    if (existing.reversesTxId !== (input.reversesTxId ?? null)) return false;
    const existingAttachments = [...existing.attachments].sort();
    const expectedAttachments = [...attachments].sort();
    if (existingAttachments.length !== expectedAttachments.length) return false;
    for (let index = 0; index < existingAttachments.length; index += 1) {
      if (existingAttachments[index] !== expectedAttachments[index]) return false;
    }
    if (existing.splits.length !== prepared.length) return false;
    for (let index = 0; index < prepared.length; index += 1) {
      const left = existing.splits[index]!;
      const right = prepared[index]!;
      if (left.accountId !== right.accountId) return false;
      if ((left.memo ?? null) !== (right.memo ?? null)) return false;
      if ((left.action ?? null) !== (right.action ?? null)) return false;
      if (left.lineOrder !== right.lineOrder) return false;
      if (!rationalPartsEqual(left.valueNum, left.valueDenom, right.valueNum, right.valueDenom)) {
        return false;
      }
      if (
        !rationalPartsEqual(
          left.quantityNum,
          left.quantityDenom,
          right.quantityNum,
          right.quantityDenom,
        )
      ) {
        return false;
      }
    }
    return true;
  }

  private async getTransactionWithExecutor(
    executor: StoreExecutor,
    txId: string,
    scope: StoreScope = {},
  ): Promise<TransactionRecord | null> {
    const ph = (index: number) => placeholderFor(executor as never, index);
    const clauses = [`id = ${ph(1)}`];
    const params: string[] = [txId];
    if (scope.companyId) {
      params.push(scope.companyId);
      clauses.push(`company_id = ${ph(params.length)}`);
    }
    if (scope.bookId) {
      params.push(scope.bookId);
      clauses.push(`book_id = ${ph(params.length)}`);
    }
    const rows = await executor.query(
      `SELECT * FROM transactions WHERE ${clauses.join(" AND ")}`,
      params,
    );
    const row = rows[0];
    if (!row) return null;
    const splitClauses = [`tx_id = ${ph(1)}`];
    const splitParams: string[] = [txId];
    if (scope.companyId) {
      splitParams.push(scope.companyId);
      splitClauses.push(`company_id = ${ph(splitParams.length)}`);
    }
    const splitRows = await executor.query(
      `SELECT * FROM splits WHERE ${splitClauses.join(" AND ")} ORDER BY line_order`,
      splitParams,
    );
    const attachmentClauses = [
      `obj_type = ${ph(1)}`,
      `obj_id = ${ph(2)}`,
      `slot_key LIKE ${ph(3)}`,
    ];
    const attachmentParams: string[] = ["transaction", txId, "attachment.sha256.%"];
    if (scope.companyId) {
      attachmentParams.push(scope.companyId);
      attachmentClauses.push(`company_id = ${ph(attachmentParams.length)}`);
    }
    const attachmentRows = await executor.query(
      `SELECT slot_key, string_val FROM metadata_slots WHERE ${attachmentClauses.join(" AND ")} ORDER BY slot_key`,
      attachmentParams,
    );
    const attachments = attachmentRows
      .map((attachmentRow) => {
        const stringValue = attachmentRow.string_val == null ? null : String(attachmentRow.string_val);
        const key = String(attachmentRow.slot_key);
        return stringValue ?? key.slice("attachment.sha256.".length);
      })
      .filter((value) => SHA256_HEX.test(value));
    return this.txFromRow(
      row,
      splitRows.map((split) => this.splitFromRow(split)),
      attachments,
    );
  }

  async findTransactionByIdempotencyKey(
    bookId: string,
    idempotencyKey: string,
    companyId?: string,
  ): Promise<TransactionRecord | null> {
    const clauses = [`book_id = ${this.ph(1)}`, `idempotency_key = ${this.ph(2)}`];
    const params: string[] = [bookId, idempotencyKey];
    if (companyId) {
      params.push(companyId);
      clauses.push(`company_id = ${this.ph(params.length)}`);
    }
    const rows = await this.driver.query(
      `SELECT id FROM transactions WHERE ${clauses.join(" AND ")} LIMIT 1`,
      params,
    );
    if (!rows[0]) return null;
    return this.getTransaction(String(rows[0].id), companyId ? { companyId } : {});
  }

  private async findTransactionByIdempotencyKeyWithExecutor(
    executor: StoreExecutor,
    bookId: string,
    idempotencyKey: string,
    companyId?: string,
  ): Promise<TransactionRecord | null> {
    const ph = (index: number) => placeholderFor(executor as never, index);
    const clauses = [`book_id = ${ph(1)}`, `idempotency_key = ${ph(2)}`];
    const params: string[] = [bookId, idempotencyKey];
    if (companyId) {
      params.push(companyId);
      clauses.push(`company_id = ${ph(params.length)}`);
    }
    const rows = await executor.query(
      `SELECT id FROM transactions WHERE ${clauses.join(" AND ")} LIMIT 1`,
      params,
    );
    if (!rows[0]) return null;
    return this.getTransactionWithExecutor(executor, String(rows[0].id), companyId ? { companyId } : {});
  }

  private async createTransactionInExecutor(
    tx: StoreExecutor,
    core: LoadedCore,
    input: CreateTransactionInput,
    prepared: readonly PreparedSplit[],
    attachments: readonly string[],
    context: {
      id: string;
      companyId: string;
      status: string;
      idempotencyKey: string | null;
      explicitId: string | null;
      enterDate: string;
      timestamp: string;
      roles: readonly string[];
      skipIdempotencyCheck?: boolean;
    },
    wormContext: { worm: typeof import("./worm.js"); config: ResolvedWormConfig } | null = null,
  ): Promise<TransactionRecord> {
    assertIsoDate(input.postDate, "postDate");
    const ph = (index: number) => placeholderFor(tx as never, index);
    const bookRows = await tx.query(
      `SELECT id, company_id FROM books WHERE id = ${ph(1)} AND company_id = ${ph(2)}`,
      [input.bookId, context.companyId],
    );
    if (!bookRows[0]) {
      throw new AccountingError(
        "E_COMPANY_NOT_FOUND",
        `book "${input.bookId}" does not exist in company "${context.companyId}"`,
      );
    }
    const currencyRows = await tx.query(
      `SELECT id, company_id FROM commodities WHERE id = ${ph(1)} AND company_id = ${ph(2)}`,
      [input.currencyId, context.companyId],
    );
    if (!currencyRows[0]) {
      throw new AccountingError(
        "E_COMPANY_NOT_FOUND",
        `commodity "${input.currencyId}" does not exist in company "${context.companyId}"`,
      );
    }
    if (context.idempotencyKey && !context.skipIdempotencyCheck) {
      const existing = await this.findTransactionByIdempotencyKeyWithExecutor(
        tx,
        input.bookId,
        context.idempotencyKey,
        context.companyId,
      );
      if (existing) {
        if (
          this.transactionMatchesPayload(existing, input, prepared, attachments, {
            companyId: context.companyId,
            status: context.status,
            idempotencyKey: context.idempotencyKey,
            explicitId: context.explicitId,
          })
        ) {
          return existing;
        }
        throw new AccountingError(
          "E_CONFLICT",
          `idempotency key "${context.idempotencyKey}" was already used with a different payload`,
          { idempotencyKey: context.idempotencyKey, existingTransactionId: existing.id },
        );
      }
    }
    if (context.explicitId) {
      const existingById = await this.getTransactionWithExecutor(tx, context.explicitId, {
        companyId: context.companyId,
        bookId: input.bookId,
      });
      if (existingById) {
        if (IMMUTABLE_STATUSES.has(existingById.status)) {
          throw new AccountingError(
            "E_TX_IMMUTABLE",
            `transaction "${context.explicitId}" is ${existingById.status} and cannot be edited or overwritten; issue a reversing entry instead`,
          );
        }
        throw new AccountingError("E_CONFLICT", `transaction id "${context.explicitId}" already exists`);
      }
    }
    if (input.reversesTxId) {
      const originalRows = await tx.query(
        `SELECT id FROM transactions WHERE id = ${ph(1)} AND company_id = ${ph(2)} AND book_id = ${ph(3)}`,
        [input.reversesTxId, context.companyId, input.bookId],
      );
      if (!originalRows[0]) {
        throw new AccountingError(
          "E_TX_NOT_FOUND",
          `transaction "${input.reversesTxId}" does not exist in the active book`,
        );
      }
    }
    await this.validateSplitsWithExecutor(tx, core, input.bookId, context.companyId, prepared);

    let periodId: string | null = null;
    if (context.status === "posted" || context.status === "posting_pending_worm") {
      periodId = await this.assertPostingPeriodOpen(
        tx,
        input.bookId,
        input.postDate,
        context.roles,
      );
      requireApprovalRole(context.roles, "posting journal");
    }

    const wormActive = Boolean(wormContext?.config.enabled);
    const actualStatus =
      context.status === "posted" && wormActive && wormContext!.config.mode === "strict"
        ? "posting_pending_worm"
        : context.status;
    const postedBy =
      input.postedBy ?? (context.status === "posted" ? input.createdBy ?? null : null);
    const postedAt = input.postedAt ?? (context.status === "posted" ? context.timestamp : null);
    const txValues: Array<string | number | bigint | boolean | null> = [
      context.id,
      context.companyId,
      input.bookId,
      input.currencyId,
      input.num ?? null,
      input.postDate,
      context.enterDate,
      input.description ?? null,
      actualStatus,
      context.idempotencyKey,
      input.reversesTxId ?? null,
      input.createdBy ?? null,
      input.approvedBy ?? null,
      postedBy,
      postedAt,
      periodId,
      1,
      context.timestamp,
      context.timestamp,
    ];
    const txPh = txValues.map((_, index) => ph(index + 1)).join(", ");
    await tx.execute(
      `INSERT INTO transactions (id, company_id, book_id, currency_id, num, post_date, enter_date, description, status, idempotency_key, reverses_tx_id, created_by, approved_by, posted_by, posted_at, period_id, version, created_at, updated_at) VALUES (${txPh})`,
      txValues as never[],
    );

    const splits: SplitRecord[] = [];
    for (const split of prepared) {
      const splitId = newId();
      const splitValues: Array<string | number | bigint | null> = [
        splitId,
        context.companyId,
        context.id,
        split.accountId,
        split.memo,
        split.action,
        "n",
        null,
        split.valueNum,
        split.valueDenom,
        split.quantityNum,
        split.quantityDenom,
        split.lotId,
        split.lineOrder,
      ];
      const splitPh = splitValues.map((_, index) => ph(index + 1)).join(", ");
      await tx.execute(
        `INSERT INTO splits (id, company_id, tx_id, account_id, memo, action, reconcile_state, reconcile_date, value_num, value_denom, quantity_num, quantity_denom, lot_id, line_order) VALUES (${splitPh})`,
        splitValues as never[],
      );
      splits.push({
        id: splitId,
        txId: context.id,
        accountId: split.accountId,
        memo: split.memo,
        action: split.action,
        reconcileState: "n",
        reconcileDate: null,
        valueNum: split.valueNum,
        valueDenom: split.valueDenom,
        quantityNum: split.quantityNum,
        quantityDenom: split.quantityDenom,
        lineOrder: split.lineOrder,
      });
    }
    for (const sha of attachments) {
      const slotValues: Array<string | null> = [
        newId(),
        context.companyId,
        "transaction",
        context.id,
        `attachment.sha256.${sha}`,
        "string",
        null,
        null,
        null,
        sha,
        null,
        null,
      ];
      const slotPh = slotValues.map((_, index) => ph(index + 1)).join(", ");
      await tx.execute(
        `INSERT INTO metadata_slots (id, company_id, obj_type, obj_id, slot_key, slot_type, int_val, num_val, denom_val, string_val, json_val, guid_val) VALUES (${slotPh})`,
        slotValues as never[],
      );
    }
    const record: TransactionRecord = {
      id: context.id,
      companyId: context.companyId,
      bookId: input.bookId,
      currencyId: input.currencyId,
      num: input.num ?? null,
      postDate: input.postDate,
      enterDate: context.enterDate,
      description: input.description ?? null,
      status: actualStatus,
      idempotencyKey: context.idempotencyKey,
      reversesTxId: input.reversesTxId ?? null,
      createdBy: input.createdBy ?? null,
      approvedBy: input.approvedBy ?? null,
      postedBy,
      postedAt,
      periodId,
      version: 1,
      createdAt: context.timestamp,
      updatedAt: context.timestamp,
      attachments: [...attachments],
      splits,
    };
    if (wormActive && context.status === "posted") {
      const logicalRecord: TransactionRecord = { ...record, status: "posted" };
      await wormContext!.worm.appendWormEventWithExecutor(
        tx,
        this.wormRuntime(),
        wormContext!.config,
        {
          companyId: context.companyId,
          bookId: input.bookId,
          eventType: "tx.posted",
          objId: context.id,
          payload: this.txPostedPayload(logicalRecord),
          provenance: this.txProvenance(logicalRecord, context.roles),
          occurredAt: context.timestamp,
        },
      );
      for (const sha of attachments) {
        await wormContext!.worm.appendWormEventWithExecutor(
          tx,
          this.wormRuntime(),
          wormContext!.config,
          {
            companyId: context.companyId,
            bookId: input.bookId,
            eventType: "attachment.sealed",
            objId: context.id,
            payload: {
              attachmentId: `${context.id}:${sha}`,
              txId: context.id,
              sha256: sha,
              contentAddress: `blobs/sha256/${sha.slice(0, 2)}/${sha.slice(2, 4)}/${sha}`,
              s3Key: `blobs/sha256/${sha.slice(0, 2)}/${sha.slice(2, 4)}/${sha}`,
              objType: "transaction",
              objId: context.id,
              referenceOnly: true,
            },
            provenance: this.txProvenance(logicalRecord, context.roles),
            occurredAt: context.timestamp,
          },
        );
      }
    }
    return record;
  }

  async createTransaction(input: CreateTransactionInput): Promise<TransactionRecord> {
    if (!Array.isArray(input.splits) || input.splits.length < 2) {
      throw new AccountingError(
        "E_UNBALANCED_TX",
        "transaction requires at least two splits",
      );
    }
    assertIsoDate(input.postDate, "postDate");
    const idempotencyKey = input.idempotencyKey ?? null;
    const explicitId = input.id ?? null;
    const status = input.status ?? "draft";
    if (!ALLOWED_CREATE_STATUSES.has(status)) {
      throw new AccountingError("E_CLI_ARGS", `cannot create transaction in status "${status}"`);
    }
    const now = input.now ?? (() => new Date());
    const timestamp = now().toISOString();
    const id = explicitId ?? newId();
    const companyId = input.companyId ?? "default";
    const enterDate = input.enterDate ?? timestamp;
    const roles = rolesOf(input);
    const core = await this.core();
    const prepared = this.prepareSplits(input.splits);
    const attachments = normalizeAttachments(input.attachments);
    const hasWorm = await this.hasWormTables();
    let strictWormPending = false;
    let created: TransactionRecord;
    try {
      created = await this.driver.withTransaction(async (tx) => {
        let wormContext: { worm: typeof import("./worm.js"); config: ResolvedWormConfig } | null = null;
        if (hasWorm) {
          const worm = await import("./worm.js");
          const config = await worm.resolveWormConfigWithExecutor(
            tx,
            this.wormRuntime(),
            companyId,
            input.bookId,
          );
          if (config.enabled) {
            wormContext = { worm, config };
            if (status === "posted" && config.mode === "strict") strictWormPending = true;
          }
        }
        return this.createTransactionInExecutor(
          tx,
          core,
          input,
          prepared,
          attachments,
          {
            id,
            companyId,
            status,
            idempotencyKey,
            explicitId,
            enterDate,
            timestamp,
            roles,
          },
          wormContext,
        );
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        if (idempotencyKey) {
          const existing = await this.findTransactionByIdempotencyKey(
            input.bookId,
            idempotencyKey,
            companyId,
          );
          if (existing) {
            if (
              this.transactionMatchesPayload(existing, input, prepared, attachments, {
                companyId,
                status,
                idempotencyKey,
                explicitId,
              })
            ) {
              return existing;
            }
            throw new AccountingError(
              "E_CONFLICT",
              `idempotency key "${idempotencyKey}" was already used with a different payload`,
              { idempotencyKey, existingTransactionId: existing.id },
            );
          }
        }
        throw new AccountingError(
          "E_CONFLICT",
          "transaction id, idempotency key, or active reversal already exists",
          { id, idempotencyKey },
          { cause: error },
        );
      }
      throw error;
    }
    if (strictWormPending && created.status === "posting_pending_worm") {
      await this.flushStrictWorm(companyId, input.bookId);
      const posted = await this.getTransaction(created.id, { companyId, bookId: input.bookId });
      return posted ?? { ...created, status: "posted" };
    }
    return created;
  }

  async getTransaction(txId: string, scope: StoreScope = {}): Promise<TransactionRecord | null> {
    return this.getTransactionWithExecutor(this.driver, txId, scope);
  }

  async listTransactions(
    bookId?: string,
    options: ListTransactionsOptions = {},
  ): Promise<TransactionRecord[]> {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (bookId) {
      params.push(bookId);
      clauses.push(`book_id = ${this.ph(params.length)}`);
    }
    if (options.companyId) {
      params.push(options.companyId);
      clauses.push(`company_id = ${this.ph(params.length)}`);
    }
    if (options.statuses && options.statuses.length > 0) {
      const marks = options.statuses.map((status) => {
        params.push(status);
        return this.ph(params.length);
      });
      clauses.push(`status IN (${marks.join(", ")})`);
    }
    if (options.fromDate) {
      params.push(options.fromDate);
      clauses.push(`post_date >= ${this.ph(params.length)}`);
    }
    if (options.toDate) {
      params.push(options.toDate);
      clauses.push(`post_date <= ${this.ph(params.length)}`);
    }
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
    let sql = `SELECT id FROM transactions${where} ORDER BY post_date DESC, created_at DESC, id DESC`;
    if (options.limit !== undefined) {
      if (!Number.isInteger(options.limit) || options.limit < 1) {
        throw new AccountingError("E_CLI_ARGS", "limit must be a positive integer");
      }
      params.push(options.limit);
      sql += ` LIMIT ${this.ph(params.length)}`;
    }
    const rows = await this.driver.query(sql, params);
    const results: TransactionRecord[] = [];
    for (const row of rows) {
      const tx = await this.getTransaction(
        String(row.id),
        options.companyId ? { companyId: options.companyId } : {},
      );
      if (tx) results.push(tx);
    }
    return results;
  }

  async updateDraft(
    txId: string,
    updates: UpdateDraftInput,
    scope: StoreScope = {},
  ): Promise<TransactionRecord> {
    const existing = await this.getTransaction(txId, scope);
    if (!existing) {
      throw new AccountingError("E_TX_NOT_FOUND", `transaction "${txId}" does not exist`);
    }
    if (existing.status !== "draft") {
      throw new AccountingError(
        "E_TX_IMMUTABLE",
        `transaction "${txId}" is ${existing.status} and cannot be edited; issue a reversing entry instead`,
      );
    }
    if (updates.expectedVersion !== undefined && existing.version !== updates.expectedVersion) {
      throw new AccountingError("E_CONFLICT", "draft version mismatch; re-fetch and retry", {
        expectedVersion: updates.expectedVersion,
        currentVersion: existing.version,
      });
    }
    const now = updates.now ?? (() => new Date());
    const timestamp = now().toISOString();
    const core = await this.core();
    const nextSplits = updates.splits ? this.prepareSplits(updates.splits) : null;
    if (nextSplits && nextSplits.length < 2) {
      throw new AccountingError("E_UNBALANCED_TX", "transaction requires at least two splits");
    }
    const nextAttachments =
      updates.attachments !== undefined ? normalizeAttachments(updates.attachments) : null;
    const nextCurrencyId = updates.currencyId ?? existing.currencyId;
    const nextPostDate = updates.postDate ?? existing.postDate;
    assertIsoDate(nextPostDate, "postDate");
    try {
      await this.driver.withTransaction(async (tx) => {
        const ph = (index: number) => placeholderFor(tx as never, index);
        if (updates.currencyId !== undefined) {
          const currencyRows = await tx.query(
            `SELECT id FROM commodities WHERE id = ${ph(1)} AND company_id = ${ph(2)}`,
            [updates.currencyId, existing.companyId],
          );
          if (!currencyRows[0]) {
            throw new AccountingError(
              "E_COMPANY_NOT_FOUND",
              `commodity "${updates.currencyId}" does not exist in company "${existing.companyId}"`,
            );
          }
        }
        if (nextSplits) {
          await this.validateSplitsWithExecutor(tx, core, existing.bookId, existing.companyId, nextSplits);
          await tx.execute(`DELETE FROM splits WHERE tx_id = ${ph(1)}`, [existing.id]);
          for (const split of nextSplits) {
            const splitValues: Array<string | number | bigint | null> = [
              newId(),
              existing.companyId,
              existing.id,
              split.accountId,
              split.memo,
              split.action,
              "n",
              null,
              split.valueNum,
              split.valueDenom,
              split.quantityNum,
              split.quantityDenom,
              split.lotId,
              split.lineOrder,
            ];
            const splitPh = splitValues.map((_, index) => ph(index + 1)).join(", ");
            await tx.execute(
              `INSERT INTO splits (id, company_id, tx_id, account_id, memo, action, reconcile_state, reconcile_date, value_num, value_denom, quantity_num, quantity_denom, lot_id, line_order) VALUES (${splitPh})`,
              splitValues as never[],
            );
          }
        }
        if (nextAttachments) {
          await tx.execute(
            `DELETE FROM metadata_slots WHERE obj_type = ${ph(1)} AND obj_id = ${ph(2)} AND slot_key LIKE ${ph(3)}`,
            ["transaction", existing.id, "attachment.sha256.%"],
          );
          for (const sha of nextAttachments) {
            const slotValues: Array<string | null> = [
              newId(),
              existing.companyId,
              "transaction",
              existing.id,
              `attachment.sha256.${sha}`,
              "string",
              null,
              null,
              null,
              sha,
              null,
              null,
            ];
            const slotPh = slotValues.map((_, index) => ph(index + 1)).join(", ");
            await tx.execute(
              `INSERT INTO metadata_slots (id, company_id, obj_type, obj_id, slot_key, slot_type, int_val, num_val, denom_val, string_val, json_val, guid_val) VALUES (${slotPh})`,
              slotValues as never[],
            );
          }
        }
        const values: Array<string | number | null> = [
          updates.description !== undefined ? updates.description : existing.description,
          updates.num !== undefined ? updates.num : existing.num,
          nextPostDate,
          nextCurrencyId,
          updates.idempotencyKey !== undefined ? updates.idempotencyKey : existing.idempotencyKey,
          timestamp,
          updates.expectedVersion ?? existing.version,
          existing.id,
        ];
        const marks = values.map((_, index) => ph(index + 1));
        const result = await tx.execute(
          `UPDATE transactions SET description = ${marks[0]}, num = ${marks[1]}, post_date = ${marks[2]}, currency_id = ${marks[3]}, idempotency_key = ${marks[4]}, updated_at = ${marks[5]}, version = version + 1 WHERE version = ${marks[6]} AND id = ${marks[7]} AND status = 'draft'`,
          values as never[],
        );
        if (result.affectedRows === 0) {
          throw new AccountingError("E_CONFLICT", "draft changed concurrently; re-fetch and retry");
        }
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AccountingError("E_CONFLICT", "idempotency key already exists in this book", undefined, {
          cause: error,
        });
      }
      throw error;
    }
    const updated = await this.getTransaction(existing.id, {
      companyId: existing.companyId,
      bookId: existing.bookId,
    });
    if (!updated) {
      throw new AccountingError("E_TX_NOT_FOUND", `transaction "${existing.id}" disappeared`);
    }
    return updated;
  }

  async approveTransaction(txId: string, options: ApproveTransactionOptions = {}): Promise<TransactionRecord> {
    const scope: StoreScope = {
      ...(options.companyId !== undefined ? { companyId: options.companyId } : {}),
      ...(options.bookId !== undefined ? { bookId: options.bookId } : {}),
    };
    const existing = await this.getTransaction(txId, scope);
    if (!existing) {
      throw new AccountingError("E_TX_NOT_FOUND", `transaction "${txId}" does not exist`);
    }
    if (IMMUTABLE_STATUSES.has(existing.status)) {
      throw new AccountingError(
        "E_TX_IMMUTABLE",
        `transaction "${txId}" is ${existing.status} and cannot be approved or edited`,
      );
    }
    if (existing.status !== "draft" && existing.status !== "pending_approval") {
      throw new AccountingError("E_TX_IMMUTABLE", `transaction "${txId}" is not approvable (status=${existing.status})`);
    }
    if (options.expectedVersion !== undefined && existing.version !== options.expectedVersion) {
      throw new AccountingError("E_CONFLICT", "transaction version mismatch; re-fetch and retry", {
        expectedVersion: options.expectedVersion,
        currentVersion: existing.version,
      });
    }
    const roles = rolesOf(options);
    requireApprovalRole(roles, "approving journal");
    const now = options.now ?? (() => new Date());
    const timestamp = now().toISOString();
    const approvedBy = options.approvedBy ?? existing.approvedBy ?? null;
    if (
      roles.length > 0 &&
      approvedBy !== null &&
      existing.createdBy !== null &&
      approvedBy === existing.createdBy
    ) {
      throw new AccountingError(
        "E_AUTH_DENIED",
        "separation of duties: creator cannot approve the same transaction",
        { createdBy: existing.createdBy, approvedBy },
      );
    }
    if (existing.status === "pending_approval" && approvedBy === existing.approvedBy) {
      return existing;
    }
    const expectedVersion = options.expectedVersion ?? existing.version;
    const result = await this.driver.execute(
      `UPDATE transactions SET status = ${this.ph(1)}, approved_by = ${this.ph(2)}, updated_at = ${this.ph(3)}, version = version + 1 WHERE id = ${this.ph(4)} AND version = ${this.ph(5)} AND status IN ('draft', 'pending_approval')`,
      ["pending_approval", approvedBy, timestamp, existing.id, expectedVersion],
    );
    if (result.affectedRows === 0) {
      const current = await this.getTransaction(existing.id, scope);
      if (current && IMMUTABLE_STATUSES.has(current.status)) {
        throw new AccountingError("E_TX_IMMUTABLE", `transaction "${existing.id}" is ${current.status}`);
      }
      throw new AccountingError("E_CONFLICT", "transaction changed concurrently; re-fetch and retry");
    }
    const updated = await this.getTransaction(existing.id, scope);
    if (!updated) throw new AccountingError("E_TX_NOT_FOUND", `transaction "${existing.id}" disappeared`);
    return updated;
  }

  async postTransaction(txId: string, options: PostTransactionOptions = {}): Promise<TransactionRecord> {
    const scope: StoreScope = {
      ...(options.companyId !== undefined ? { companyId: options.companyId } : {}),
      ...(options.bookId !== undefined ? { bookId: options.bookId } : {}),
    };
    const roles = rolesOf(options);
    const now = options.now ?? (() => new Date());
    const timestamp = now().toISOString();
    const core = await this.core();
    const hasWorm = await this.hasWormTables();
    let strictWormPending = false;
    let resolvedScope: { companyId: string; bookId: string } | null = null;
    await this.driver.withTransaction(async (tx) => {
      const existing = await this.getTransactionWithExecutor(tx, txId, scope);
      if (!existing) {
        throw new AccountingError("E_TX_NOT_FOUND", `transaction "${txId}" does not exist`);
      }
      if (IMMUTABLE_STATUSES.has(existing.status)) {
        throw new AccountingError(
          "E_TX_IMMUTABLE",
          `transaction "${txId}" is ${existing.status} and cannot be posted over; issue a reversing entry instead`,
        );
      }
      if (existing.status !== "draft" && existing.status !== "pending_approval") {
        throw new AccountingError("E_TX_IMMUTABLE", `transaction "${txId}" cannot be posted from status ${existing.status}`);
      }
      if (options.expectedVersion !== undefined && existing.version !== options.expectedVersion) {
        throw new AccountingError("E_CONFLICT", "transaction version mismatch; re-fetch and retry", {
          expectedVersion: options.expectedVersion,
          currentVersion: existing.version,
        });
      }
      const ph = (index: number) => placeholderFor(tx as never, index);
      const periodId = await this.assertPostingPeriodOpen(tx, existing.bookId, existing.postDate, roles);
      requireApprovalRole(roles, "posting journal");
      const postedBy = options.postedBy ?? existing.postedBy ?? existing.createdBy ?? null;
      const approvedBy = options.approvedBy ?? existing.approvedBy ?? null;
      if (roles.length > 0 && existing.createdBy !== null) {
        if (approvedBy !== null && approvedBy === existing.createdBy) {
          throw new AccountingError(
            "E_AUTH_DENIED",
            "separation of duties: creator cannot approve the same transaction",
            { createdBy: existing.createdBy, approvedBy },
          );
        }
        if (postedBy !== null && postedBy === existing.createdBy) {
          throw new AccountingError(
            "E_AUTH_DENIED",
            "separation of duties: creator cannot post the same transaction",
            { createdBy: existing.createdBy, postedBy },
          );
        }
      }
      const prepared: PreparedSplit[] = existing.splits.map((split) => ({
        accountId: split.accountId,
        valueNum: split.valueNum,
        valueDenom: split.valueDenom,
        quantityNum: split.quantityNum,
        quantityDenom: split.quantityDenom,
        memo: split.memo,
        action: split.action,
        lotId: null,
        lineOrder: split.lineOrder,
      }));
      await this.validateSplitsWithExecutor(tx, core, existing.bookId, existing.companyId, prepared);
      let wormContext: { worm: typeof import("./worm.js"); config: ResolvedWormConfig } | null = null;
      if (hasWorm) {
        const worm = await import("./worm.js");
        const config = await worm.resolveWormConfigWithExecutor(
          tx,
          this.wormRuntime(),
          existing.companyId,
          existing.bookId,
        );
        if (config.enabled) wormContext = { worm, config };
      }
      const targetStatus =
        wormContext && wormContext.config.mode === "strict" ? "posting_pending_worm" : "posted";
      if (targetStatus === "posting_pending_worm") strictWormPending = true;
      const expectedVersion = options.expectedVersion ?? existing.version;
      const result = await tx.execute(
        `UPDATE transactions SET status = ${ph(1)}, posted_by = ${ph(2)}, approved_by = ${ph(3)}, posted_at = ${ph(4)}, period_id = ${ph(5)}, updated_at = ${ph(6)}, version = version + 1 WHERE id = ${ph(7)} AND version = ${ph(8)} AND status IN ('draft', 'pending_approval')`,
        [targetStatus, postedBy, approvedBy, timestamp, periodId, timestamp, existing.id, expectedVersion],
      );
      if (result.affectedRows === 0) {
        const currentStatus = (
          await tx.query(`SELECT status FROM transactions WHERE id = ${ph(1)}`, [existing.id])
        )[0]?.status;
        if (currentStatus && IMMUTABLE_STATUSES.has(String(currentStatus))) {
          throw new AccountingError(
            "E_TX_IMMUTABLE",
            `transaction "${existing.id}" is ${String(currentStatus)} and cannot be posted over`,
          );
        }
        throw new AccountingError("E_CONFLICT", "transaction changed concurrently; re-fetch and retry");
      }
      resolvedScope = { companyId: existing.companyId, bookId: existing.bookId };
      if (wormContext) {
        const logicalRecord: TransactionRecord = {
          ...existing,
          status: "posted",
          postedBy,
          approvedBy,
          postedAt: timestamp,
          periodId,
          updatedAt: timestamp,
          version: existing.version + 1,
        };
        await wormContext.worm.appendWormEventWithExecutor(
          tx,
          this.wormRuntime(),
          wormContext.config,
          {
            companyId: existing.companyId,
            bookId: existing.bookId,
            eventType: "tx.posted",
            objId: existing.id,
            payload: this.txPostedPayload(logicalRecord),
            provenance: this.txProvenance(logicalRecord, roles),
            occurredAt: timestamp,
          },
        );
        for (const sha of existing.attachments) {
          await wormContext.worm.appendWormEventWithExecutor(
            tx,
            this.wormRuntime(),
            wormContext.config,
            {
              companyId: existing.companyId,
              bookId: existing.bookId,
              eventType: "attachment.sealed",
              objId: existing.id,
              payload: {
                attachmentId: `${existing.id}:${sha}`,
                txId: existing.id,
                sha256: sha,
                contentAddress: `blobs/sha256/${sha.slice(0, 2)}/${sha.slice(2, 4)}/${sha}`,
                s3Key: `blobs/sha256/${sha.slice(0, 2)}/${sha.slice(2, 4)}/${sha}`,
                objType: "transaction",
                objId: existing.id,
                referenceOnly: true,
              },
              provenance: this.txProvenance(logicalRecord, roles),
              occurredAt: timestamp,
            },
          );
        }
      }
    });
    const flushScope = resolvedScope as { companyId: string; bookId: string } | null;
    if (strictWormPending && flushScope) {
      await this.flushStrictWorm(flushScope.companyId, flushScope.bookId);
    }
    const updated = await this.getTransaction(txId, scope);
    if (!updated) throw new AccountingError("E_TX_NOT_FOUND", `transaction "${txId}" disappeared`);
    return updated;
  }

  async reverseTransaction(txId: string, options: ReverseTransactionOptions = {}): Promise<TransactionRecord> {
    const scope: StoreScope = {
      ...(options.companyId !== undefined ? { companyId: options.companyId } : {}),
      ...(options.bookId !== undefined ? { bookId: options.bookId } : {}),
    };
    const roles = rolesOf(options);
    const core = await this.core();
    const now = options.now ?? (() => new Date());
    const timestamp = now().toISOString();
    const hasWorm = await this.hasWormTables();
    let strictPendingScope: { companyId: string; bookId: string; txId: string } | null = null;
    let reversal: TransactionRecord;
    try {
      reversal = await this.driver.withTransaction(async (tx) => {
        const original = await this.getTransactionWithExecutor(tx, txId, scope);
        if (!original) {
          throw new AccountingError("E_TX_NOT_FOUND", `transaction "${txId}" does not exist`);
        }
        const splits: SplitRecordInput[] = original.splits.map((split) => ({
          accountId: split.accountId,
          valueNum: negateExact(split.valueNum),
          valueDenom: split.valueDenom,
          quantityNum: negateExact(split.quantityNum),
          quantityDenom: split.quantityDenom,
          memo: split.memo,
          action: split.action,
          lineOrder: split.lineOrder,
        }));
        const reversalInput: CreateTransactionInput = {
          bookId: original.bookId,
          companyId: original.companyId,
          currencyId: original.currencyId,
          postDate: options.postDate ?? original.postDate,
          description:
            options.description !== undefined
              ? options.description
              : `Reversal of ${original.description ?? original.id}`,
          num: options.num !== undefined ? options.num : original.num,
          status: "posted",
          idempotencyKey: options.idempotencyKey ?? null,
          createdBy: options.createdBy ?? original.createdBy ?? null,
          postedBy: options.postedBy ?? original.postedBy ?? null,
          reversesTxId: original.id,
          splits,
        };
        assertIsoDate(reversalInput.postDate, "postDate");
        const prepared = this.prepareSplits(splits);
        if (options.idempotencyKey) {
          const replay = await this.findTransactionByIdempotencyKeyWithExecutor(
            tx,
            original.bookId,
            options.idempotencyKey,
            original.companyId,
          );
          if (replay) {
            if (replay.reversesTxId !== original.id) {
              throw new AccountingError(
                "E_CONFLICT",
                `idempotency key "${options.idempotencyKey}" belongs to an unrelated transaction`,
                {
                  idempotencyKey: options.idempotencyKey,
                  originalTxId: original.id,
                  reversalTxId: replay.id,
                  reversesTxId: replay.reversesTxId,
                },
              );
            }
            if (
              !this.transactionMatchesPayload(replay, reversalInput, prepared, [], {
                companyId: original.companyId,
                status: "posted",
                idempotencyKey: options.idempotencyKey,
                explicitId: null,
              })
            ) {
              throw new AccountingError(
                "E_CONFLICT",
                `idempotency key "${options.idempotencyKey}" was already used with a different payload`,
                { idempotencyKey: options.idempotencyKey, existingTransactionId: replay.id },
              );
            }
            return replay;
          }
        }
        if (original.status !== "posted") {
          throw new AccountingError(
            "E_CONFLICT",
            `only posted transactions can be reversed (status=${original.status})`,
          );
        }
        const ph = (index: number) => placeholderFor(tx as never, index);
        const existingReversal = await tx.query(
          `SELECT id FROM transactions WHERE book_id = ${ph(1)} AND company_id = ${ph(2)} AND reverses_tx_id = ${ph(3)} AND status NOT IN ('voided') ORDER BY created_at LIMIT 1`,
          [original.bookId, original.companyId, original.id],
        );
        if (existingReversal[0]) {
          throw new AccountingError(
            "E_CONFLICT",
            `transaction "${original.id}" already has reversing transaction "${String(existingReversal[0].id)}"`,
            { originalTxId: original.id, reversalTxId: String(existingReversal[0].id) },
          );
        }
        let wormContext: { worm: typeof import("./worm.js"); config: ResolvedWormConfig } | null = null;
        if (hasWorm) {
          const worm = await import("./worm.js");
          const config = await worm.resolveWormConfigWithExecutor(
            tx,
            this.wormRuntime(),
            original.companyId,
            original.bookId,
          );
          if (config.enabled) wormContext = { worm, config };
        }
        const reversalId = newId();
        const created = await this.createTransactionInExecutor(
          tx,
          core,
          reversalInput,
          prepared,
          [],
          {
            id: reversalId,
            companyId: original.companyId,
            status: "posted",
            idempotencyKey: options.idempotencyKey ?? null,
            explicitId: null,
            enterDate: timestamp,
            timestamp,
            roles,
            skipIdempotencyCheck: true,
          },
          wormContext,
        );
        if (created.status === "posting_pending_worm") {
          strictPendingScope = { companyId: original.companyId, bookId: original.bookId, txId: created.id };
        }
        return created;
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AccountingError(
          "E_CONFLICT",
          `transaction "${txId}" already has an active reversing transaction`,
          { originalTxId: txId },
          { cause: error },
        );
      }
      throw error;
    }
    if (strictPendingScope) {
      const pendingScope: { companyId: string; bookId: string; txId: string } = strictPendingScope;
      await this.flushStrictWorm(pendingScope.companyId, pendingScope.bookId);
      const posted = await this.getTransaction(pendingScope.txId, {
        companyId: pendingScope.companyId,
        bookId: pendingScope.bookId,
      });
      if (posted) return posted;
    }
    return reversal;
  }

  async voidTransaction(
    txId: string,
    options: VoidTransactionOptions = {},
  ): Promise<TransactionRecord> {
    const scope: StoreScope = {
      ...(options.companyId !== undefined ? { companyId: options.companyId } : {}),
      ...(options.bookId !== undefined ? { bookId: options.bookId } : {}),
    };
    const existing = await this.getTransaction(txId, scope);
    if (!existing) {
      throw new AccountingError("E_TX_NOT_FOUND", `transaction "${txId}" does not exist`);
    }
    if (options.expectedVersion !== undefined && existing.version !== options.expectedVersion) {
      throw new AccountingError("E_CONFLICT", "transaction version mismatch; re-fetch and retry", {
        expectedVersion: options.expectedVersion,
        currentVersion: existing.version,
      });
    }
    const roles = rolesOf(options);
    if (existing.status === "voided") return existing;
    if (IMMUTABLE_STATUSES.has(existing.status)) {
      throw new AccountingError(
        "E_TX_IMMUTABLE",
        `transaction "${txId}" is ${existing.status} and cannot be voided; issue a reversing entry instead`,
      );
    }
    if (existing.status !== "draft" && existing.status !== "pending_approval") {
      throw new AccountingError(
        "E_TX_IMMUTABLE",
        `transaction "${txId}" cannot be voided from status ${existing.status}`,
      );
    }
    const now = options.now ?? (() => new Date());
    const timestamp = now().toISOString();
    const expectedVersion = options.expectedVersion ?? existing.version;
    const hasWorm = await this.hasWormTables();
    let strictWorm = false;
    if (hasWorm) {
      const worm = await import("./worm.js");
      const config = await worm.resolveWormConfig(this.wormRuntime(), existing.companyId, existing.bookId);
      if (config.enabled) {
        await this.driver.withTransaction(async (tx) => {
          const ph = (index: number) => placeholderFor(tx as never, index);
          const result = await tx.execute(
            `UPDATE transactions SET status = ${ph(1)}, updated_at = ${ph(2)}, version = version + 1 WHERE id = ${ph(3)} AND version = ${ph(4)} AND status IN ('draft', 'pending_approval')`,
            ["voided", timestamp, existing.id, expectedVersion],
          );
          if (result.affectedRows === 0) {
            throw new AccountingError("E_CONFLICT", "transaction changed concurrently; re-fetch and retry");
          }
          const voidedRecord: TransactionRecord = {
            ...existing,
            status: "voided",
            updatedAt: timestamp,
            version: existing.version + 1,
          };
          await worm.appendWormEventWithExecutor(tx, this.wormRuntime(), config, {
            companyId: existing.companyId,
            bookId: existing.bookId,
            eventType: "tx.voided",
            objId: existing.id,
            payload: {
              txId: existing.id,
              txGuid: existing.id,
              companyId: existing.companyId,
              bookId: existing.bookId,
              postDate: existing.postDate,
              previousStatus: existing.status,
              status: "voided",
              actor: options.actor ?? null,
              voidedAt: timestamp,
              transaction: this.txPostedPayload({ ...voidedRecord, status: "posted" }),
            },
            provenance: {
              actor: options.actor ?? null,
              roles,
              authMethod: roles.length > 0 ? "session" : "local",
            },
            occurredAt: timestamp,
          });
        });
        if (config.mode === "strict") strictWorm = true;
      } else {
        const result = await this.driver.execute(
          `UPDATE transactions SET status = ${this.ph(1)}, updated_at = ${this.ph(2)}, version = version + 1 WHERE id = ${this.ph(3)} AND version = ${this.ph(4)} AND status IN ('draft', 'pending_approval')`,
          ["voided", timestamp, existing.id, expectedVersion],
        );
        if (result.affectedRows === 0) {
          throw new AccountingError("E_CONFLICT", "transaction changed concurrently; re-fetch and retry");
        }
      }
    } else {
      const result = await this.driver.execute(
        `UPDATE transactions SET status = ${this.ph(1)}, updated_at = ${this.ph(2)}, version = version + 1 WHERE id = ${this.ph(3)} AND version = ${this.ph(4)} AND status IN ('draft', 'pending_approval')`,
        ["voided", timestamp, existing.id, expectedVersion],
      );
      if (result.affectedRows === 0) {
        const current = await this.getTransaction(existing.id, scope);
        if (current && IMMUTABLE_STATUSES.has(current.status)) {
          throw new AccountingError("E_TX_IMMUTABLE", `transaction "${existing.id}" is ${current.status}`);
        }
        throw new AccountingError("E_CONFLICT", "transaction changed concurrently; re-fetch and retry");
      }
    }
    if (strictWorm) await this.flushStrictWorm(existing.companyId, existing.bookId);
    const updated = await this.getTransaction(existing.id, scope);
    if (!updated) throw new AccountingError("E_TX_NOT_FOUND", `transaction "${existing.id}" disappeared`);
    return updated;
  }

  async accountBalances(
    bookId?: string,
    statuses: readonly string[] = ["posted"],
    options: { companyId?: string; currencyId?: string } = {},
  ): Promise<AccountBalance[]> {
    if (statuses.length === 0) return [];
    const core = await this.core();
    const whereStatus = statuses.map((_, index) => this.ph(index + 1)).join(", ");
    const params: string[] = [...statuses];
    let filterClause = "";
    if (bookId) {
      params.push(bookId);
      filterClause += ` AND t.book_id = ${this.ph(params.length)}`;
    }
    if (options.companyId) {
      params.push(options.companyId);
      filterClause += ` AND t.company_id = ${this.ph(params.length)}`;
    }
    if (options.currencyId) {
      params.push(options.currencyId);
      filterClause += ` AND t.currency_id = ${this.ph(params.length)}`;
    }
    const rows = await this.driver.query(
      `SELECT s.account_id, s.value_num, s.value_denom, t.currency_id FROM splits s JOIN transactions t ON t.id = s.tx_id WHERE t.status IN (${whereStatus})${filterClause} ORDER BY s.account_id, s.line_order`,
      params,
    );
    if (!options.currencyId) {
      const currencies = new Set(rows.map((row) => String(row.currency_id)));
      if (currencies.size > 1) {
        throw new AccountingError(
          "E_CLI_ARGS",
          "account balances mix multiple transaction currencies; pass currencyId to aggregate explicitly",
          { currencies: [...currencies].sort() },
        );
      }
    }
    const totals = new Map<string, RationalAmount>();
    for (const row of rows) {
      const accountId = String(row.account_id);
      const current = totals.get(accountId) ?? ZERO;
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

  async trialBalance(
    bookId?: string,
    statuses: readonly string[] = ["posted"],
    options: { companyId?: string; currencyId?: string } = {},
  ): Promise<{
    bookId: string | null;
    accounts: AccountBalance[];
    total: RationalAmount;
  }> {
    const core = await this.core();
    const accounts = await this.accountBalances(bookId, statuses, options);
    const total = core.sum(accounts.map((entry) => entry.value));
    return { bookId: bookId ?? null, accounts, total };
  }

  async trialBalanceReport(options: TrialBalanceOptions = {}): Promise<TrialBalanceReport> {
    const statuses = [...(options.statuses ?? ["posted"])];
    const asOf = options.asOf ?? null;
    if (asOf !== null) assertIsoDate(asOf, "asOf");
    if (statuses.length === 0) {
      return {
        bookId: options.bookId ?? null,
        asOf,
        statuses,
        accounts: [],
        total: ZERO,
        totalDebit: ZERO,
        totalCredit: ZERO,
        difference: ZERO,
        balanced: true,
      };
    }
    const core = await this.core();
    const params: Array<string | number> = [...statuses];
    const whereStatus = statuses.map((_, index) => this.ph(index + 1)).join(", ");
    let sql = `SELECT s.account_id, s.value_num, s.value_denom, t.currency_id FROM splits s JOIN transactions t ON t.id = s.tx_id WHERE t.status IN (${whereStatus})`;
    if (options.bookId) {
      params.push(options.bookId);
      sql += ` AND t.book_id = ${this.ph(params.length)}`;
    }
    if (options.companyId) {
      params.push(options.companyId);
      sql += ` AND t.company_id = ${this.ph(params.length)}`;
    }
    if (options.currencyId) {
      params.push(options.currencyId);
      sql += ` AND t.currency_id = ${this.ph(params.length)}`;
    }
    if (asOf !== null) {
      params.push(asOf);
      sql += ` AND t.post_date <= ${this.ph(params.length)}`;
    }
    sql += " ORDER BY s.account_id, s.line_order";
    const rows = await this.driver.query(sql, params);
    if (!options.currencyId) {
      const currencies = new Set(rows.map((row) => String(row.currency_id)));
      if (currencies.size > 1) {
        throw new AccountingError(
          "E_CLI_ARGS",
          "trial balance mixes multiple transaction currencies; pass currencyId to aggregate explicitly",
          { currencies: [...currencies].sort() },
        );
      }
    }
    const totals = new Map<string, RationalAmount>();
    for (const row of rows) {
      const accountId = String(row.account_id);
      const current = totals.get(accountId) ?? ZERO;
      const next = core.add(current, {
        num: BigInt(row.value_num as bigint | number | string),
        denom: BigInt(row.value_denom as bigint | number | string),
      });
      totals.set(accountId, next);
    }
    const accountClauses: string[] = [];
    const accountParams: string[] = [];
    if (options.bookId) {
      accountParams.push(options.bookId);
      accountClauses.push(`book_id = ${this.ph(accountParams.length)}`);
    }
    if (options.companyId) {
      accountParams.push(options.companyId);
      accountClauses.push(`company_id = ${this.ph(accountParams.length)}`);
    }
    const accountWhere = accountClauses.length > 0 ? ` WHERE ${accountClauses.join(" AND ")}` : "";
    const accountRows = await this.driver.query(
      `SELECT * FROM accounts${accountWhere} ORDER BY COALESCE(code, ''), name, id`,
      accountParams,
    );
    const accounts: AccountBalanceDetail[] = [];
    let totalDebit = ZERO;
    let totalCredit = ZERO;
    const allValues: RationalAmount[] = [];
    for (const accountRow of accountRows) {
      const account = this.accountFromRow(accountRow);
      const value = totals.get(account.id) ?? ZERO;
      if (!options.includeZero && value.num === 0n) continue;
      const debit = value.num > 0n ? value : ZERO;
      const credit =
        value.num < 0n ? { num: negateExact(value.num), denom: value.denom } : ZERO;
      totalDebit = core.add(totalDebit, debit);
      totalCredit = core.add(totalCredit, credit);
      allValues.push(value);
      accounts.push({
        accountId: account.id,
        code: account.code,
        name: account.name,
        accountType: account.accountType,
        normalBalance: account.normalBalance,
        currencyId: account.commodityId,
        value,
        debit,
        credit,
      });
    }
    const total = core.sum(allValues);
    const difference = core.sub(totalDebit, totalCredit);
    return {
      bookId: options.bookId ?? null,
      asOf,
      statuses,
      accounts,
      total,
      totalDebit,
      totalCredit,
      difference,
      balanced: difference.num === 0n && total.num === 0n,
    };
  }

  async getRegister(options: {
    bookId?: string;
    account: string;
    companyId?: string;
    statuses?: readonly string[];
    fromDate?: string | null;
    toDate?: string | null;
    reconcileState?: string | null;
  }): Promise<RegisterReport> {
    const book = await this.getBook(options.bookId, options.companyId);
    if (!book) throw new AccountingError("E_COMPANY_NOT_FOUND", "no active book found");
    const account = await this.resolveAccount(book.id, options.account, book.companyId);
    if (!account) {
      throw new AccountingError(
        "E_ACCOUNT_NOT_FOUND",
        `account "${options.account}" does not exist in the active book`,
      );
    }
    const statuses = [...(options.statuses ?? ["posted"])];
    if (statuses.length === 0) {
      return {
        account,
        fromDate: options.fromDate ?? null,
        toDate: options.toDate ?? null,
        reconcileState: options.reconcileState ?? null,
        openingBalance: ZERO,
        closingBalance: ZERO,
        entries: [],
      };
    }
    const fromDate = options.fromDate ?? null;
    const toDate = options.toDate ?? null;
    if (fromDate !== null) assertIsoDate(fromDate, "fromDate");
    if (toDate !== null) assertIsoDate(toDate, "toDate");
    const core = await this.core();
    const params: string[] = [];
    const whereStatus = statuses
      .map((status) => {
        params.push(status);
        return this.ph(params.length);
      })
      .join(", ");
    params.push(account.id);
    const accountMark = this.ph(params.length);
    params.push(book.id);
    const bookMark = this.ph(params.length);
    params.push(book.companyId);
    const companyMark = this.ph(params.length);
    let sql = `SELECT s.id, s.tx_id, s.account_id, s.memo, s.action, s.reconcile_state, s.value_num, s.value_denom, s.quantity_num, s.quantity_denom, t.post_date, t.description, t.num, t.status AS tx_status FROM splits s JOIN transactions t ON t.id = s.tx_id WHERE t.status IN (${whereStatus}) AND s.account_id = ${accountMark} AND t.book_id = ${bookMark} AND t.company_id = ${companyMark}`;
    if (toDate !== null) {
      params.push(toDate);
      sql += ` AND t.post_date <= ${this.ph(params.length)}`;
    }
    sql += " ORDER BY t.post_date, t.created_at, t.id, s.line_order";
    const rows = await this.driver.query(sql, params);
    let running = ZERO;
    let opening = ZERO;
    const entries: RegisterEntry[] = [];
    for (const row of rows) {
      const postDate = String(row.post_date);
      const value: RationalAmount = {
        num: BigInt(row.value_num as bigint | number | string),
        denom: BigInt(row.value_denom as bigint | number | string),
      };
      const quantity: RationalAmount = {
        num: BigInt(row.quantity_num as bigint | number | string),
        denom: BigInt(row.quantity_denom as bigint | number | string),
      };
      const nextRunning = core.add(running, quantity);
      if (fromDate !== null && postDate < fromDate) {
        opening = nextRunning;
        running = nextRunning;
        continue;
      }
      running = nextRunning;
      const reconcileState = String(row.reconcile_state ?? "n");
      if (options.reconcileState && reconcileState !== options.reconcileState) continue;
      entries.push({
        splitId: String(row.id),
        txId: String(row.tx_id),
        accountId: String(row.account_id),
        postDate,
        description: row.description == null ? null : String(row.description),
        num: row.num == null ? null : String(row.num),
        txStatus: String(row.tx_status),
        memo: row.memo == null ? null : String(row.memo),
        action: row.action == null ? null : String(row.action),
        reconcileState,
        value,
        quantity,
        runningBalance: running,
      });
    }
    return {
      account,
      fromDate,
      toDate,
      reconcileState: options.reconcileState ?? null,
      openingBalance: opening,
      closingBalance: running,
      entries,
    };
  }

  async getPeriod(periodId: string, scope: StoreScope = {}): Promise<PeriodRecord | null> {
    const clauses = [`id = ${this.ph(1)}`];
    const params: string[] = [periodId];
    if (scope.companyId) {
      params.push(scope.companyId);
      clauses.push(`company_id = ${this.ph(params.length)}`);
    }
    if (scope.bookId) {
      params.push(scope.bookId);
      clauses.push(`book_id = ${this.ph(params.length)}`);
    }
    const rows = await this.driver.query(
      `SELECT * FROM accounting_periods WHERE ${clauses.join(" AND ")}`,
      params,
    );
    return rows[0] ? this.periodFromRow(rows[0]) : null;
  }

  async listPeriods(bookId?: string, companyId?: string): Promise<PeriodRecord[]> {
    const clauses: string[] = [];
    const params: string[] = [];
    if (bookId) {
      params.push(bookId);
      clauses.push(`book_id = ${this.ph(params.length)}`);
    }
    if (companyId) {
      params.push(companyId);
      clauses.push(`company_id = ${this.ph(params.length)}`);
    }
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
    const rows = await this.driver.query(
      `SELECT * FROM accounting_periods${where} ORDER BY start_date, name`,
      params,
    );
    return rows.map((row) => this.periodFromRow(row));
  }

  async findPeriodForDate(
    bookId: string,
    date: string,
    companyId?: string,
  ): Promise<PeriodRecord | null> {
    assertIsoDate(date, "date");
    const clauses = [
      `book_id = ${this.ph(1)}`,
      `start_date <= ${this.ph(2)}`,
      `end_date >= ${this.ph(3)}`,
    ];
    const params: string[] = [bookId, date, date];
    if (companyId) {
      params.push(companyId);
      clauses.push(`company_id = ${this.ph(params.length)}`);
    }
    const rows = await this.driver.query(
      `SELECT * FROM accounting_periods WHERE ${clauses.join(" AND ")} ORDER BY start_date LIMIT 1`,
      params,
    );
    return rows[0] ? this.periodFromRow(rows[0]) : null;
  }

  async openPeriod(input: OpenPeriodInput): Promise<PeriodRecord & { created: boolean }> {
    const startDate = assertIsoDate(input.startDate, "startDate");
    const endDate = assertIsoDate(input.endDate, "endDate");
    if (startDate > endDate) {
      throw new AccountingError("E_CLI_ARGS", "period startDate must be on or before endDate");
    }
    if (!input.name || input.name.trim().length === 0) {
      throw new AccountingError("E_CLI_ARGS", "period name is required");
    }
    const roles = rolesOf(input);
    const now = input.now ?? (() => new Date());
    const timestamp = now().toISOString();
    const hasWorm = await this.hasWormTables();
    let strictFlushScope: { companyId: string; bookId: string } | null = null;
    let openedPeriod: PeriodRecord & { created: boolean };
    try {
      openedPeriod = await this.driver.withTransaction(async (tx) => {
        const ph = (index: number) => placeholderFor(tx as never, index);
        let wormContext: { worm: typeof import("./worm.js"); config: ResolvedWormConfig } | null | undefined;
        const getWormContext = async () => {
          if (wormContext === undefined) {
            if (!hasWorm) {
              wormContext = null;
            } else {
              const worm = await import("./worm.js");
              const config = await worm.resolveWormConfigWithExecutor(
                tx,
                this.wormRuntime(),
                bookCompanyId,
                bookId,
              );
              wormContext = config.enabled ? { worm, config } : null;
            }
          }
          return wormContext;
        };
        const bookClauses: string[] = [];
        const bookParams: string[] = [];
        if (input.bookId) {
          bookParams.push(input.bookId);
          bookClauses.push(`id = ${ph(bookParams.length)}`);
        }
        if (input.companyId) {
          bookParams.push(input.companyId);
          bookClauses.push(`company_id = ${ph(bookParams.length)}`);
        }
        const bookWhere = bookClauses.length > 0 ? ` WHERE ${bookClauses.join(" AND ")}` : "";
        const bookRows = await tx.query(
          `SELECT id, company_id FROM books${bookWhere} ORDER BY created_at LIMIT 1`,
          bookParams,
        );
        const bookRow = bookRows[0];
        if (!bookRow) {
          throw new AccountingError(
            "E_COMPANY_NOT_FOUND",
            input.bookId
              ? `book "${input.bookId}" does not exist in company "${input.companyId ?? "unknown"}"`
              : "no active book found",
          );
        }
        const bookId = String(bookRow.id);
        const bookCompanyId = String(bookRow.company_id);
        // Serialize concurrent period mutations per book on engines whose
        // transactions are not globally serialized (row lock on PostgreSQL).
        await tx.execute(`UPDATE books SET updated_at = updated_at WHERE id = ${ph(1)}`, [bookId]);
        const existingRows = await tx.query(
          `SELECT * FROM accounting_periods WHERE book_id = ${ph(1)} AND name = ${ph(2)}`,
          [bookId, input.name],
        );
        if (existingRows[0]) {
          const existing = this.periodFromRow(existingRows[0]);
          if (
            existing.status === "open" &&
            existing.startDate === startDate &&
            existing.endDate === endDate
          ) {
            if (
              input.expectedVersion !== undefined &&
              existing.version !== input.expectedVersion
            ) {
              throw new AccountingError("E_CONFLICT", "period version mismatch; re-fetch and retry", {
                expectedVersion: input.expectedVersion,
                currentVersion: existing.version,
              });
            }
            return { ...existing, created: false };
          }
          if (!input.reopen) {
            throw new AccountingError(
              "E_CONFLICT",
              `period "${input.name}" already exists with status ${existing.status}; pass reopen=true to reopen it`,
              { periodId: existing.id, status: existing.status },
            );
          }
          if (existing.status !== "open") {
            requireReopenRole(roles, "reopening a closed accounting period");
          }
          if (
            input.expectedVersion !== undefined &&
            existing.version !== input.expectedVersion
          ) {
            throw new AccountingError("E_CONFLICT", "period version mismatch; re-fetch and retry", {
              expectedVersion: input.expectedVersion,
              currentVersion: existing.version,
            });
          }
          const overlapRows = await tx.query(
            `SELECT id, name FROM accounting_periods WHERE book_id = ${ph(1)} AND id <> ${ph(2)} AND start_date <= ${ph(3)} AND end_date >= ${ph(4)} LIMIT 1`,
            [bookId, existing.id, endDate, startDate],
          );
          if (overlapRows[0]) {
            throw new AccountingError(
              "E_CONFLICT",
              `period dates overlap with "${String(overlapRows[0].name)}"`,
              { periodId: String(overlapRows[0].id) },
            );
          }
          const expectedVersion = input.expectedVersion ?? existing.version;
          const result = await tx.execute(
            `UPDATE accounting_periods SET start_date = ${ph(1)}, end_date = ${ph(2)}, status = ${ph(3)}, closed_by = ${ph(4)}, closed_at = ${ph(5)}, version = version + 1 WHERE id = ${ph(6)} AND version = ${ph(7)}`,
            [startDate, endDate, "open", null, null, existing.id, expectedVersion],
          );
          if (result.affectedRows === 0) {
            throw new AccountingError("E_CONFLICT", "period changed concurrently; re-fetch and retry");
          }
          const updatedRows = await tx.query(
            `SELECT * FROM accounting_periods WHERE id = ${ph(1)}`,
            [existing.id],
          );
          if (!updatedRows[0]) {
            throw new AccountingError("E_PERIOD_NOT_FOUND", `period "${existing.id}" disappeared`);
          }
          const reopened = this.periodFromRow(updatedRows[0]);
          const wormCtx = await getWormContext();
          if (wormCtx) {
            await wormCtx.worm.appendWormEventWithExecutor(tx, this.wormRuntime(), wormCtx.config, {
              companyId: bookCompanyId,
              bookId,
              eventType: "period.reopened",
              objId: reopened.id,
              payload: { action: "reopened", period: this.periodSnapshot(reopened) },
              provenance: { actor: input.actor ?? null, roles, authMethod: roles.length > 0 ? "session" : "local" },
              occurredAt: timestamp,
            });
            if (wormCtx.config.mode === "strict") strictFlushScope = { companyId: bookCompanyId, bookId };
          }
          return { ...reopened, created: false };
        }
        const overlapRows = await tx.query(
          `SELECT id, name FROM accounting_periods WHERE book_id = ${ph(1)} AND start_date <= ${ph(2)} AND end_date >= ${ph(3)} LIMIT 1`,
          [bookId, endDate, startDate],
        );
        if (overlapRows[0]) {
          throw new AccountingError(
            "E_CONFLICT",
            `period dates overlap with "${String(overlapRows[0].name)}"`,
            { periodId: String(overlapRows[0].id) },
          );
        }
        const id = input.id ?? newId();
        const values = [
          id,
          bookCompanyId,
          bookId,
          input.name,
          startDate,
          endDate,
          "open",
          null,
          null,
          null,
          1,
        ];
        const marks = values.map((_, index) => ph(index + 1)).join(", ");
        try {
          await tx.execute(
            `INSERT INTO accounting_periods (id, company_id, book_id, name, start_date, end_date, status, closed_by, closed_at, closing_tx_id, version) VALUES (${marks})`,
            values as never[],
          );
        } catch (error) {
          if (isUniqueViolation(error)) {
            throw new AccountingError(
              "E_CONFLICT",
              `period "${input.name}" already exists in this book`,
              undefined,
              { cause: error },
            );
          }
          throw error;
        }
        const createdRows = await tx.query(
          `SELECT * FROM accounting_periods WHERE id = ${ph(1)}`,
          [id],
        );
        if (!createdRows[0]) {
          throw new AccountingError("E_PERIOD_NOT_FOUND", `period "${id}" was not created`);
        }
        const createdPeriod = this.periodFromRow(createdRows[0]);
        const wormCtx = await getWormContext();
        if (wormCtx) {
          await wormCtx.worm.appendWormEventWithExecutor(tx, this.wormRuntime(), wormCtx.config, {
            companyId: bookCompanyId,
            bookId,
            eventType: "period.opened",
            objId: createdPeriod.id,
            payload: { action: "opened", period: this.periodSnapshot(createdPeriod) },
            provenance: { actor: input.actor ?? null, roles, authMethod: roles.length > 0 ? "session" : "local" },
            occurredAt: timestamp,
          });
          if (wormCtx.config.mode === "strict") strictFlushScope = { companyId: bookCompanyId, bookId };
        }
        return { ...createdPeriod, created: true };
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AccountingError("E_CONFLICT", `period "${input.name}" already exists in this book`, undefined, {
          cause: error,
        });
      }
      throw error;
    }
    if (strictFlushScope) {
      const scope: { companyId: string; bookId: string } = strictFlushScope;
      await this.flushStrictWorm(scope.companyId, scope.bookId);
    }
    return openedPeriod;
  }

  async closePeriod(input: ClosePeriodInput): Promise<PeriodRecord> {
    const roles = rolesOf(input);
    requireApprovalRole(roles, "closing accounting period");
    const companyId = input.companyId;
    let period: PeriodRecord | null = null;
    if (input.periodId) {
      period = await this.getPeriod(input.periodId, {
        ...(input.bookId !== undefined ? { bookId: input.bookId } : {}),
        ...(companyId !== undefined ? { companyId } : {}),
      });
    } else {
      const book = await this.getBook(input.bookId, companyId);
      if (!book) throw new AccountingError("E_COMPANY_NOT_FOUND", "no active book found");
      if (input.name) {
        const rows = await this.driver.query(
          `SELECT * FROM accounting_periods WHERE book_id = ${this.ph(1)} AND name = ${this.ph(2)}`,
          [book.id, input.name],
        );
        if (rows[0]) period = this.periodFromRow(rows[0]);
      } else if (input.date) {
        period = await this.findPeriodForDate(book.id, input.date, book.companyId);
      }
    }
    if (!period) {
      throw new AccountingError("E_PERIOD_NOT_FOUND", "accounting period not found");
    }
    if (input.status !== "soft_closed" && input.status !== "hard_closed") {
      throw new AccountingError("E_CLI_ARGS", `invalid period close status "${String(input.status)}"`);
    }
    if (input.expectedVersion !== undefined && period.version !== input.expectedVersion) {
      throw new AccountingError("E_CONFLICT", "period version mismatch; re-fetch and retry", {
        expectedVersion: input.expectedVersion,
        currentVersion: period.version,
      });
    }
    if (period.status === input.status) return period;
    if (period.status === "hard_closed" && input.status === "soft_closed") {
      throw new AccountingError(
        "E_CONFLICT",
        `period "${period.name}" is already hard_closed and cannot be downgraded to soft_closed`,
      );
    }
    const now = input.now ?? (() => new Date());
    const timestamp = now().toISOString();
    const expectedVersion = input.expectedVersion ?? period.version;
    const hasWorm = await this.hasWormTables();
    let wormContext: { worm: typeof import("./worm.js"); config: ResolvedWormConfig } | null = null;
    if (hasWorm) {
      const worm = await import("./worm.js");
      const config = await worm.resolveWormConfig(this.wormRuntime(), period.companyId, period.bookId);
      if (config.enabled) {
        await worm.assertWormCloseGate(this.wormRuntime(), config, period.bookId, "period close");
        wormContext = { worm, config };
      }
    }
    const updatedRecord: PeriodRecord = {
      ...period,
      status: input.status,
      closedBy: input.actor ?? period.closedBy,
      closedAt: timestamp,
      version: period.version + 1,
    };
    if (wormContext) {
      await this.driver.withTransaction(async (tx) => {
        const ph = (index: number) => placeholderFor(tx as never, index);
        const result = await tx.execute(
          `UPDATE accounting_periods SET status = ${ph(1)}, closed_by = ${ph(2)}, closed_at = ${ph(3)}, version = version + 1 WHERE id = ${ph(4)} AND version = ${ph(5)}`,
          [input.status, input.actor ?? period!.closedBy, timestamp, period!.id, expectedVersion],
        );
        if (result.affectedRows === 0) {
          throw new AccountingError("E_CONFLICT", "period changed concurrently; re-fetch and retry");
        }
        await wormContext.worm.appendWormEventWithExecutor(tx, this.wormRuntime(), wormContext.config, {
          companyId: period!.companyId,
          bookId: period!.bookId,
          eventType: input.status === "soft_closed" ? "period.soft_closed" : "period.hard_closed",
          objId: period!.id,
          payload: {
            action: input.status === "soft_closed" ? "soft_closed" : "hard_closed",
            period: this.periodSnapshot(updatedRecord),
          },
          provenance: {
            actor: input.actor ?? null,
            roles,
            authMethod: roles.length > 0 ? "session" : "local",
          },
          occurredAt: timestamp,
        });
      });
      if (wormContext.config.mode === "strict") {
        await this.flushStrictWorm(period.companyId, period.bookId);
      }
    } else {
      const result = await this.driver.execute(
        `UPDATE accounting_periods SET status = ${this.ph(1)}, closed_by = ${this.ph(2)}, closed_at = ${this.ph(3)}, version = version + 1 WHERE id = ${this.ph(4)} AND version = ${this.ph(5)}`,
        [input.status, input.actor ?? period.closedBy, timestamp, period.id, expectedVersion],
      );
      if (result.affectedRows === 0) {
        throw new AccountingError("E_CONFLICT", "period changed concurrently; re-fetch and retry");
      }
    }
    const updated = await this.getPeriod(period.id, {
      companyId: period.companyId,
      bookId: period.bookId,
    });
    if (!updated) throw new AccountingError("E_PERIOD_NOT_FOUND", `period "${period.id}" disappeared`);
    return updated;
  }

  async yearEndClose(input: YearEndCloseInput): Promise<{ period: PeriodRecord; closingTransaction: TransactionRecord | null }> {
    const roles = rolesOf(input);
    requireApprovalRole(roles, "closing accounting period at year-end");
    const companyIdInput = input.companyId;
    let period: PeriodRecord | null = null;
    if (input.periodId) {
      period = await this.getPeriod(input.periodId, {
        ...(input.bookId !== undefined ? { bookId: input.bookId } : {}),
        ...(companyIdInput !== undefined ? { companyId: companyIdInput } : {}),
      });
    } else {
      const book = await this.getBook(input.bookId, companyIdInput);
      if (!book) throw new AccountingError("E_COMPANY_NOT_FOUND", "no active book found");
      if (input.name) {
        const rows = await this.driver.query(
          `SELECT * FROM accounting_periods WHERE book_id = ${this.ph(1)} AND name = ${this.ph(2)}`,
          [book.id, input.name],
        );
        if (rows[0]) period = this.periodFromRow(rows[0]);
      } else if (input.date) {
        period = await this.findPeriodForDate(book.id, input.date, book.companyId);
      }
    }
    if (!period) throw new AccountingError("E_PERIOD_NOT_FOUND", "accounting period not found");
    if (period.status === "hard_closed") {
      throw new AccountingError("E_CONFLICT", `period "${period.name}" is already hard_closed`);
    }
    if (period.status !== "open" && period.status !== "soft_closed") {
      throw new AccountingError("E_CONFLICT", `period "${period.name}" cannot be year-end closed from ${period.status}`);
    }
    if (input.expectedVersion !== undefined && period.version !== input.expectedVersion) {
      throw new AccountingError("E_CONFLICT", "period version mismatch; re-fetch and retry", {
        expectedVersion: input.expectedVersion,
        currentVersion: period.version,
      });
    }
    const hasWorm = await this.hasWormTables();
    if (hasWorm) {
      const worm = await import("./worm.js");
      const config = await worm.resolveWormConfig(this.wormRuntime(), period.companyId, period.bookId);
      if (config.enabled) {
        await worm.assertWormCloseGate(this.wormRuntime(), config, period.bookId, "period year-end-close");
      }
    }
    const now = input.now ?? (() => new Date());
    const timestamp = now().toISOString();
    let retained: AccountRecord | null = null;
    if (input.closingAccountId) {
      retained = await this.resolveAccount(period.bookId, input.closingAccountId, period.companyId);
      if (!retained) {
        throw new AccountingError("E_ACCOUNT_NOT_FOUND", `closing account "${input.closingAccountId}" does not exist`);
      }
      if (retained.accountType !== "EQUITY" || retained.archived || retained.placeholder) {
        throw new AccountingError("E_CLI_ARGS", "closing account must be an active non-placeholder EQUITY account");
      }
    } else {
      const equity = await this.listAccounts(period.bookId, {
        companyId: period.companyId,
        accountType: "EQUITY",
      });
      retained =
        equity.find((account) => !account.placeholder && /retained earnings/i.test(account.name)) ??
        equity.find((account) => !account.placeholder && (account.code === "3900" || account.code === "3020" || account.code === "3030")) ??
        null;
      if (!retained) {
        const commodity = await this.getDefaultCommodity(period.companyId);
        const takenCodes = new Set(
          (await this.listAccounts(period.bookId, { companyId: period.companyId, includeArchived: true }))
            .map((account) => account.code)
            .filter((code): code is string => Boolean(code)),
        );
        let code = "3900";
        for (let offset = 0; takenCodes.has(code) && offset < 100; offset += 1) {
          code = String(3900 + offset);
        }
        retained = await this.createAccount({
          companyId: period.companyId,
          bookId: period.bookId,
          code,
          name: "Retained Earnings",
          accountType: "EQUITY",
          commodityId: commodity.id,
          normalBalance: "CREDIT",
          ...(input.now ? { now: input.now } : {}),
        });
      }
    }
    const core = await this.core();
    const report = await this.trialBalanceReport({
      bookId: period.bookId,
      companyId: period.companyId,
      asOf: period.endDate,
      statuses: ["posted"],
      includeZero: false,
    });
    const pnl = report.accounts.filter(
      (account) => (account.accountType === "INCOME" || account.accountType === "EXPENSE") && account.value.num !== 0n,
    );
    let total: RationalAmount = ZERO;
    for (const account of pnl) total = core.add(total, account.value);
    let closingTransaction: TransactionRecord | null = null;
    if (pnl.length > 0) {
      const splits: SplitRecordInput[] = [];
      for (const account of pnl) {
        const closing = { num: negateExact(account.value.num), denom: account.value.denom };
        splits.push({
          accountId: account.accountId,
          valueNum: closing.num,
          valueDenom: closing.denom,
          quantityNum: closing.num,
          quantityDenom: closing.denom,
          memo: `Year-end close ${period.name}`,
        });
      }
      if (total.num !== 0n) {
        splits.push({
          accountId: retained.id,
          valueNum: total.num,
          valueDenom: total.denom,
          quantityNum: total.num,
          quantityDenom: total.denom,
          memo: `Year-end close ${period.name} retained earnings`,
        });
      }
      if (splits.length >= 2) {
        const commodity = await this.getDefaultCommodity(period.companyId);
        closingTransaction = await this.createTransaction({
          companyId: period.companyId,
          bookId: period.bookId,
          currencyId: commodity.id,
          postDate: period.endDate,
          description: `Year-end close ${period.name}`,
          num: `YE-${period.name}`,
          status: "posted",
          idempotencyKey: `year-end-close:${period.companyId}:${period.bookId}:${period.name}`,
          createdBy: input.actor ?? null,
          approvedBy: input.actor ?? null,
          postedBy: input.actor ?? null,
          ...(input.actorRole ? { actorRole: input.actorRole } : {}),
          actorRoles: roles,
          splits,
          ...(input.now ? { now: input.now } : {}),
        });
      }
    }
    const expectedVersion = input.expectedVersion ?? period.version;
    const result = await this.driver.execute(
      `UPDATE accounting_periods SET status = ${this.ph(1)}, closed_by = ${this.ph(2)}, closed_at = ${this.ph(3)}, closing_tx_id = ${this.ph(4)}, version = version + 1 WHERE id = ${this.ph(5)} AND version = ${this.ph(6)} AND status IN ('open', 'soft_closed')`,
      ["hard_closed", input.actor ?? null, timestamp, closingTransaction?.id ?? null, period.id, expectedVersion],
    );
    if (result.affectedRows === 0) {
      throw new AccountingError("E_CONFLICT", "period changed concurrently; re-fetch and retry");
    }
    const updated = await this.getPeriod(period.id, {
      companyId: period.companyId,
      bookId: period.bookId,
    });
    if (!updated) throw new AccountingError("E_PERIOD_NOT_FOUND", `period "${period.id}" disappeared`);
    await this.appendWormEvent({
      companyId: period.companyId,
      bookId: period.bookId,
      eventType: "period.year_end_closed",
      objId: period.id,
      payload: {
        action: "year_end_closed",
        period: this.periodSnapshot(updated),
        closingTransactionId: closingTransaction?.id ?? null,
        closingTransaction: closingTransaction ? this.txPostedPayload(closingTransaction) : null,
        retainedEarningsAccountId: retained.id,
        netIncome: { num: total.num.toString(), denom: total.denom.toString() },
        pnlAccountIds: pnl.map((account) => account.accountId),
      },
      provenance: {
        actor: input.actor ?? null,
        roles,
        authMethod: roles.length > 0 ? "session" : "local",
      },
      occurredAt: timestamp,
      ...(input.now ? { now: input.now } : {}),
    });
    return { period: updated, closingTransaction };
  }

  private async resolveWormBookScope(scope: { companyId?: string; bookId?: string } = {}): Promise<{
    companyId: string;
    bookId: string;
  }> {
    const book = await this.getBook(scope.bookId, scope.companyId);
    if (!book) {
      throw new AccountingError("E_COMPANY_NOT_FOUND", "no active book found");
    }
    return { companyId: book.companyId, bookId: book.id };
  }

  async recordWormEvent(input: WormEventRecordInput): Promise<{ id: string; seqNo: number; entryHash: string } | null> {
    const companyId = input.companyId ?? "default";
    const book = await this.getBook(input.bookId, companyId);
    if (!book) throw new AccountingError("E_COMPANY_NOT_FOUND", "no active book found");
    return this.appendWormEvent({
      ...input,
      companyId: book.companyId,
      bookId: book.id,
    });
  }

  async wormStatus(scope: { companyId?: string; bookId?: string } = {}): Promise<Record<string, unknown>> {
    const resolved = await this.resolveWormBookScope(scope);
    const worm = await import("./worm.js");
    return worm.wormStatus(this.wormRuntime(), resolved);
  }

  async wormSync(scope: { companyId?: string; bookId?: string } = {}): Promise<Record<string, unknown>> {
    const resolved = await this.resolveWormBookScope(scope);
    if (!(await this.hasWormTables())) {
      return { synced: 0, failed: 0, entries: [], head: { seqNo: 0, hash: "0".repeat(64) } };
    }
    const worm = await import("./worm.js");
    const result = await worm.flushPendingWorm(this.wormRuntime(), resolved);
    const status = await worm.wormStatus(this.wormRuntime(), resolved);
    return { ...result, head: status.head, pending: status.pending };
  }

  async recoverPendingWorm(scope: { companyId?: string; bookId?: string } = {}): Promise<Record<string, unknown>> {
    return this.wormSync(scope);
  }

  async wormVerify(
    scope: { companyId?: string; bookId?: string } = {},
    options: {
      mode?: "s3-only" | "db-vs-s3";
      s3Only?: boolean;
      full?: boolean;
      checkRetention?: boolean;
      checkLastModified?: boolean;
      now?: () => Date;
    } = {},
  ): Promise<Record<string, unknown>> {
    const resolved = await this.resolveWormBookScope(scope);
    const worm = await import("./worm.js");
    const mode: "s3-only" | "db-vs-s3" = options.s3Only || options.mode === "s3-only" ? "s3-only" : "db-vs-s3";
    const checkRetention = options.checkRetention ?? options.full ?? true;
    const checkLastModified = options.checkLastModified ?? options.full ?? false;
    const report = await worm.verifyWormChain(this.wormRuntime(), {
      ...resolved,
      mode,
      checkRetention,
      checkLastModified,
    });
    if (mode === "db-vs-s3" && report.ok) {
      const lib = await import("@shing.wong/sure-worm");
      const ph = (index: number) => placeholderFor(this.driver, index);
      const rows = await this.driver.query(
        `SELECT * FROM worm_archives WHERE company_id = ${ph(1)} AND book_id = ${ph(2)} AND event_type = 'tx.posted' ORDER BY seq_no`,
        [resolved.companyId, resolved.bookId],
      );
      let checked = 0;
      for (const row of rows) {
        const entry = parseJsonColumn(row.entry_json) as import("@shing.wong/sure-worm").WormEntry | null;
        if (!entry) {
          report.errors.push({ code: "E_DB_MISMATCH", seqNo: Number(row.seq_no), message: "missing canonical entry" });
          continue;
        }
        const txId =
          (row.obj_id == null ? null : String(row.obj_id)) ??
          String((entry.payload as Record<string, unknown> | null)?.txId ?? "");
        const tx = txId ? await this.getTransaction(txId, resolved) : null;
        if (!tx) {
          report.errors.push({
            code: "E_DB_MISMATCH",
            seqNo: entry.seqNo,
            message: `ledger transaction ${txId} referenced by WORM entry is missing`,
          });
          continue;
        }
        const expected = this.txPostedPayload({ ...tx, status: "posted" });
        const actual = entry.payload;
        const stable = (value: unknown): unknown => {
          if (Array.isArray(value)) return value.map(stable);
          if (value && typeof value === "object") {
            const out: Record<string, unknown> = {};
            for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
              if (key === "version" || key === "updatedAt") continue;
              out[key] = stable(child);
            }
            return out;
          }
          return value;
        };
        if (lib.canonicalJson(stable(expected)) !== lib.canonicalJson(stable(actual))) {
          report.errors.push({
            code: "E_DB_MISMATCH",
            seqNo: entry.seqNo,
            message: `ledger transaction ${txId} differs from its WORM payload`,
          });
        }
        checked += 1;
      }
      if (report.errors.length > 0) report.ok = false;
      if (report.ok) {
        const timestamp = (options.now ?? (() => new Date()))().toISOString();
        await this.driver.execute(
          `UPDATE worm_archives SET status = ${ph(1)}, verified_at = ${ph(2)} WHERE company_id = ${ph(3)} AND book_id = ${ph(4)} AND status = 'archived'`,
          ["verified", timestamp, resolved.companyId, resolved.bookId],
        );
      }
      if (!report.ok) {
        throw new AccountingError("E_WORM_VERIFY_FAILED", "WORM verification failed", {
          report: { ...report, ledgerChecked: checked },
        });
      }
      return { ...report, ledgerChecked: checked } as unknown as Record<string, unknown>;
    }
    if (!report.ok) {
      throw new AccountingError("E_WORM_VERIFY_FAILED", "WORM verification failed", { report });
    }
    return report as unknown as Record<string, unknown>;
  }

  async wormExportProof(
    scope: { companyId?: string; bookId?: string } = {},
    txGuid: string,
  ): Promise<Record<string, unknown>> {
    const resolved = await this.resolveWormBookScope(scope);
    const worm = await import("./worm.js");
    return worm.exportWormProof(this.wormRuntime(), { ...resolved, txGuid });
  }

  async wormBackup(input: {
    companyId?: string;
    bookId?: string;
    mode?: "full" | "incremental" | "baseline";
    granularity?: "monthly" | "weekly";
    date?: string | Date;
    retentionDays?: number;
    lockMode?: "COMPLIANCE" | "GOVERNANCE";
    chunkSize?: number;
    backupId?: string;
    now?: () => Date;
  }): Promise<Record<string, unknown>> {
    const resolved = await this.resolveWormBookScope(input);
    const worm = await import("./worm.js");
    return worm.createWormBackup(this.wormRuntime(), {
      ...resolved,
      ...(input.mode ? { mode: input.mode } : {}),
      ...(input.granularity ? { granularity: input.granularity } : {}),
      ...(input.date !== undefined ? { date: input.date } : {}),
      ...(input.retentionDays !== undefined ? { retentionDays: input.retentionDays } : {}),
      ...(input.lockMode ? { lockMode: input.lockMode } : {}),
      ...(input.chunkSize !== undefined ? { chunkSize: input.chunkSize } : {}),
      ...(input.backupId ? { backupId: input.backupId } : {}),
      ...(input.now ? { now: input.now } : {}),
    });
  }

  async wormRestore(input: {
    manifestId: string;
    replay?: boolean;
    companyId?: string;
    bookId?: string;
    secretKeyPath?: string | null;
    verifyKeyPath?: string | null;
    now?: () => Date;
  }): Promise<Record<string, unknown>> {
    const worm = await import("./worm.js");
    return worm.restoreWormBackup(this.wormRuntime(), {
      manifestId: input.manifestId,
      ...(input.replay !== undefined ? { replay: input.replay } : {}),
      ...(input.companyId ? { companyId: input.companyId } : {}),
      ...(input.bookId ? { bookId: input.bookId } : {}),
      ...(input.secretKeyPath ? { secretKeyPath: input.secretKeyPath } : {}),
      ...(input.verifyKeyPath ? { verifyKeyPath: input.verifyKeyPath } : {}),
      ...(input.now ? { now: input.now } : {}),
    });
  }

  async updateWormPolicy(input: UpdateWormPolicyInput): Promise<Record<string, unknown>> {
    const companyId = input.companyId ?? (input.bookId ? (await this.getBook(input.bookId))?.companyId : undefined);
    if (!companyId) throw new AccountingError("E_COMPANY_NOT_FOUND", "companyId or bookId is required");
    const book = await this.getBook(input.bookId, companyId);
    if (!book) throw new AccountingError("E_COMPANY_NOT_FOUND", "no active book found");
    const hasWorm = await this.hasWormTables();
    if (!hasWorm) {
      throw new AccountingError("E_WORM_BACKUP_FAILED", "WORM module is not installed in this database");
    }
    const worm = await import("./worm.js");
    const previous = await worm.resolveWormConfig(this.wormRuntime(), companyId, book.id);
    const columns: string[] = [];
    const params: Array<string | number | boolean | null> = [];
    const ph = (index: number) => placeholderFor(this.driver, index);
    const set = (column: string, value: string | number | boolean | null): void => {
      params.push(value);
      columns.push(`${column} = ${ph(params.length)}`);
    };
    if (input.enabled !== undefined) set("worm_enabled", boolParam(this.driver, input.enabled));
    if (input.mode !== undefined) set("worm_mode", input.mode);
    if (input.bucket !== undefined) set("worm_bucket", input.bucket);
    if (input.prefix !== undefined) set("worm_prefix", input.prefix);
    if (input.lockMode !== undefined) set("worm_lock_mode", input.lockMode);
    if (input.retentionDays !== undefined) set("worm_retention_days", input.retentionDays);
    if (input.backupPolicy !== undefined) {
      set("worm_backup_policy_json", input.backupPolicy === null ? null : JSON.stringify(input.backupPolicy));
    }
    let updated = previous;
    if (columns.length > 0) {
      const timestamp = (input.now ?? (() => new Date()))().toISOString();
      params.push(timestamp);
      columns.push(`updated_at = ${ph(params.length)}`);
      params.push(companyId);
      const companyMark = ph(params.length);
      try {
        await this.driver.execute(
          `UPDATE companies SET ${columns.join(", ")}, version = version + 1 WHERE id = ${companyMark}`,
          params as never[],
        );
      } catch (error) {
        throw new AccountingError("E_WORM_BACKUP_FAILED", `failed to update WORM policy: ${error instanceof Error ? error.message : String(error)}`, undefined, { cause: error });
      }
      updated = await worm.resolveWormConfig(this.wormRuntime(), companyId, book.id);
    }
    const effective = updated.enabled ? updated : { ...previous, enabled: true };
    const summary = (config: ResolvedWormConfig) => ({
      enabled: config.enabled,
      mode: config.mode,
      bucket: config.bucket,
      prefix: config.prefix,
      lockMode: config.lockMode,
      retentionDays: config.retentionDays,
      backupPolicy: config.backupPolicy,
    });
    await this.appendWormEvent(
      {
        companyId,
        bookId: book.id,
        eventType: "policy.changed",
        objId: companyId,
        payload: { previous: summary(previous), next: summary(updated) },
        provenance: {
          actor: input.actor ?? null,
          authMethod: input.actor ? "session" : "local",
        },
        ...(input.now ? { now: input.now } : {}),
      },
      { config: effective },
    );
    const status = await worm.wormStatus(this.wormRuntime(), { companyId, bookId: book.id });
    return { policy: summary(updated), status };
  }

  async rotateWormSigningKey(scope: { companyId?: string; bookId?: string } = {}): Promise<Record<string, unknown>> {
    const resolved = await this.resolveWormBookScope(scope);
    const worm = await import("./worm.js");
    const config = await worm.resolveWormConfig(this.wormRuntime(), resolved.companyId, resolved.bookId);
    if (!config.enabled) throw new AccountingError("E_WORM_BACKUP_FAILED", "WORM is not enabled for this company");
    const rotated = await worm.rotateWormSigningKey(this.wormRuntime(), config);
    const event = await this.appendWormEvent(
      {
        companyId: resolved.companyId,
        bookId: resolved.bookId,
        eventType: "key.rotated",
        objId: rotated.newKeyId,
        payload: {
          algorithm: "Ed25519+ML-DSA-65",
          previousKeyId: rotated.previousKeyId,
          newKeyId: rotated.newKeyId,
          newPublicKey: rotated.newPublicKey,
        },
        provenance: { authMethod: "local", operation: "key.rotation" },
      },
      { config },
    );
    return {
      previousKeyId: rotated.previousKeyId,
      newKeyId: rotated.newKeyId,
      event,
    };
  }

  async recordAiDecision(input: {
    companyId?: string;
    bookId?: string;
    proposalId?: string;
    model: string;
    skillVersion: string;
    sourceAttachmentSha256?: string | null;
    proposalHash: string;
    humanEdits?: unknown;
    approver?: string | null;
    mfaVerified?: boolean;
    actor?: string | null;
  }): Promise<{ id: string; seqNo: number; entryHash: string } | null> {
    const companyId = input.companyId ?? "default";
    const book = await this.getBook(input.bookId, companyId);
    if (!book) throw new AccountingError("E_COMPANY_NOT_FOUND", "no active book found");
    return this.appendWormEvent({
      companyId: book.companyId,
      bookId: book.id,
      eventType: "ai.decision_sealed",
      objId: input.proposalId ?? null,
      payload: {
        proposalId: input.proposalId ?? null,
        model: input.model,
        skillVersion: input.skillVersion,
        sourceAttachmentSha256: input.sourceAttachmentSha256 ?? null,
        proposalHash: input.proposalHash,
        humanEdits: input.humanEdits ?? null,
        approver: input.approver ?? null,
        mfaVerified: Boolean(input.mfaVerified),
      },
      provenance: {
        actor: input.actor ?? input.approver ?? null,
        approver: input.approver ? { userId: input.approver, mfaVerified: Boolean(input.mfaVerified) } : null,
      },
    });
  }

  async sealSubledgerDocument(input: {
    companyId?: string;
    bookId?: string;
    documentType: string;
    documentId: string;
    payload: unknown;
    actor?: string | null;
  }): Promise<{ id: string; seqNo: number; entryHash: string } | null> {
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(input.documentType)) {
      throw new AccountingError("E_CLI_ARGS", "documentType must match ^[a-z0-9][a-z0-9._-]*$");
    }
    const companyId = input.companyId ?? "default";
    const book = await this.getBook(input.bookId, companyId);
    if (!book) throw new AccountingError("E_COMPANY_NOT_FOUND", "no active book found");
    return this.appendWormEvent({
      companyId: book.companyId,
      bookId: book.id,
      eventType: `subledger.${input.documentType}`,
      objId: input.documentId,
      payload: {
        documentType: input.documentType,
        documentId: input.documentId,
        ...(input.payload && typeof input.payload === "object" && !Array.isArray(input.payload)
          ? (input.payload as Record<string, unknown>)
          : { data: input.payload }),
      },
      provenance: { actor: input.actor ?? null },
    });
  }

  async sealAttachment(input: SealAttachmentInput): Promise<Record<string, unknown>> {
    const companyId = input.companyId ?? (await this.getBook(input.bookId))?.companyId;
    if (!companyId) throw new AccountingError("E_COMPANY_NOT_FOUND", "no active book found");
    const book = await this.getBook(input.bookId, companyId);
    if (!book) throw new AccountingError("E_COMPANY_NOT_FOUND", "no active book found");
    const now = input.now ?? (() => new Date());
    const timestamp = now().toISOString();
    if (!(input.bytes instanceof Uint8Array)) {
      throw new AccountingError("E_CLI_ARGS", "attachment bytes must be a Uint8Array");
    }
    const sha256 = createHash("sha256").update(Buffer.from(input.bytes)).digest("hex");
    const contentAddress = `blobs/sha256/${sha256.slice(0, 2)}/${sha256.slice(2, 4)}/${sha256}`;
    const id = newId();
    const hasWorm = await this.hasWormTables();
    let wormContext: { worm: typeof import("./worm.js"); config: ResolvedWormConfig } | null = null;
    let blob: Awaited<ReturnType<typeof import("./worm.js").putWormBlob>> | null = null;
    if (hasWorm) {
      const worm = await import("./worm.js");
      const config = await worm.resolveWormConfig(this.wormRuntime(), companyId, book.id);
      if (config.enabled) {
        wormContext = { worm, config };
        blob = await worm.putWormBlob(this.wormRuntime(), config, contentAddress, input.bytes);
      }
    }
    const values: Array<string | number | bigint | null> = [
      id,
      companyId,
      input.objType ?? "transaction",
      input.objId ?? null,
      input.filename,
      input.mimeType ?? "application/octet-stream",
      BigInt(input.bytes.length),
      sha256,
      contentAddress,
      blob ? contentAddress : null,
      input.source ?? "cli",
      input.createdBy ?? null,
      timestamp,
    ];
    const ph = (index: number) => this.ph(index + 1);
    try {
      await this.driver.execute(
        `INSERT INTO attachments (id, company_id, obj_type, obj_id, filename, mime_type, byte_size, sha256, storage_uri, worm_key, source, created_by, created_at) VALUES (${values.map((_, index) => ph(index)).join(", ")})`,
        values as never[],
      );
    } catch (error) {
      throw new AccountingError(
        "E_WORM_WRITE_FAILED",
        `failed to record attachment: ${error instanceof Error ? error.message : String(error)}`,
        undefined,
        { cause: error },
      );
    }
    const record: Record<string, unknown> = {
      id,
      attachmentId: id,
      companyId,
      objType: input.objType ?? "transaction",
      objId: input.objId ?? null,
      filename: input.filename,
      mimeType: input.mimeType ?? "application/octet-stream",
      byteSize: input.bytes.length,
      sha256,
      storageUri: contentAddress,
      contentAddress,
      wormKey: blob ? contentAddress : null,
      source: input.source ?? "cli",
      createdBy: input.createdBy ?? null,
      createdAt: timestamp,
    };
    let event: { id: string; seqNo: number; entryHash: string } | null = null;
    if (wormContext) {
      event = await this.appendWormEvent(
        {
          companyId,
          bookId: book.id,
          eventType: "attachment.sealed",
          objId: id,
          payload: {
            ...record,
            s3Key: contentAddress,
            s3Bucket: blob?.bucket ?? null,
            s3Etag: blob?.etag ?? null,
            retentionMode: blob?.retentionMode ?? null,
            retainUntil: blob?.retainUntil ?? null,
          },
          provenance: { actor: input.createdBy ?? null },
          occurredAt: timestamp,
          now,
        },
        { config: wormContext.config },
      );
    }
    return {
      attachment: record,
      sealed: Boolean(wormContext),
      wormKey: blob ? contentAddress : null,
      s3: blob,
      event,
    };
  }
}

export function createAccountingStore(driver: StoreDriver, options: AccountingStoreOptions = {}): AccountingStore {
  return new AccountingStore(driver, options);
}
