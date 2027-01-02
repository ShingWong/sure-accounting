// SPDX-License-Identifier: MIT
// Unified QuickBooks import planner, committer, stale-plan fingerprinting and
// L1-L4 reconciliation. All database reads/writes execute on one pinned tx.

import { randomBytes } from "node:crypto";
import type { StoreTransaction } from "@shing.wong/sure-store";
import {
  addRational,
  compareRational,
  normalizeRational,
  type RationalAmount,
} from "@shing.wong/sure-accounting-model";
import { AccountingError } from "../errors.js";
import { placeholderFor } from "../driver.js";
import { appendAuditEventInTransaction } from "../audit-chain.js";
import {
  canonicalJson,
  importError,
  mapQbAccountType,
  normalizeAccountPath,
  normalizeContactName,
  parentAccountTypeForChild,
  parseQbAmount,
  rationalEquals,
  rationalKey,
  sha256Hex,
  sumRationals,
} from "./util.js";
import type {
  CanonicalAccount,
  CanonicalDocument,
  CanonicalMigrationDataset,
  CanonicalParty,
  CanonicalTransaction,
  CanonicalTrialBalanceReference,
  CanonicalTrialBalanceRow,
  LegacySubledgerAdjustment,
  MigrationProvenance,
  QuickBooksEncoding,
  QuickBooksImportResult,
  QuickBooksSourceFormat,
  QuickBooksSourceSystem,
  ReconciliationReport,
  TrialBalancePreviewRow,
} from "./types.js";

const CANONICALIZATION_VERSION = "qb-canon-v1" as const;
const MAPPING_VERSION = "qb-map-v1" as const;

type Executor = StoreTransaction;

function ph(tx: Executor, index: number): string {
  return placeholderFor(tx as never, index);
}

function boolValue(tx: Executor, value: boolean): boolean | number {
  return tx.engineName === "postgres" ? value : value ? 1 : 0;
}

function newId(): string {
  return randomBytes(16).toString("hex");
}

function quoteId(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function coerceValue(tx: Executor, value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return boolValue(tx, value);
  if (typeof value === "bigint" || typeof value === "number" || typeof value === "string") return value;
  if (value instanceof Uint8Array) return value;
  return JSON.stringify(value);
}

async function insertRow(tx: Executor, table: string, row: Record<string, unknown>): Promise<void> {
  const columns = Object.keys(row);
  const values = columns.map((column) => coerceValue(tx, row[column]));
  const marks = columns.map((_, index) => ph(tx, index + 1)).join(", ");
  await tx.execute(
    `INSERT INTO ${quoteId(table)} (${columns.map(quoteId).join(", ")}) VALUES (${marks})`,
    values as never[],
  );
}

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

async function tableExistsCatalog(tx: Executor, table: string): Promise<boolean> {
  if (tx.engineName === "postgres") {
    const rows = await tx.query(
      `SELECT 1 AS present FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = ${ph(tx, 1)} LIMIT 1`,
      [table] as never[],
    );
    return rows.length > 0;
  }
  const rows = await tx.query(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${ph(tx, 1)} LIMIT 1`,
    [table] as never[],
  );
  return rows.length > 0;
}

function normalizeScalar(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isInteger(value) ? value : String(value);
  if (typeof value === "string") return value;
  return String(value);
}

export async function computeMigrationDbStateFingerprint(
  tx: Executor,
  companyId: string,
  bookId: string,
): Promise<string> {
  const accountsRows = await tx.query(
    `SELECT id, code, name, account_type, parent_id, normal_balance, commodity_scu, placeholder, archived, version, updated_at FROM accounts WHERE company_id = ${ph(tx, 1)} AND book_id = ${ph(tx, 2)} ORDER BY id`,
    [companyId, bookId] as never[],
  );
  const accounts = accountsRows.map((row) => ({
    id: normalizeScalar(row.id),
    code: normalizeScalar(row.code),
    name: normalizeScalar(row.name),
    account_type: normalizeScalar(row.account_type),
    parent_id: normalizeScalar(row.parent_id),
    normal_balance: normalizeScalar(row.normal_balance),
    commodity_scu: String(row.commodity_scu ?? ""),
    placeholder: Boolean(Number(row.placeholder ?? 0) || row.placeholder === true),
    archived: Boolean(Number(row.archived ?? 0) || row.archived === true),
    version: Number(row.version ?? 0),
    updated_at: normalizeScalar(row.updated_at),
  }));
  const txRows = await tx.query(
    `SELECT id, status, post_date, num, idempotency_key, version, updated_at FROM transactions WHERE company_id = ${ph(tx, 1)} AND book_id = ${ph(tx, 2)} ORDER BY id`,
    [companyId, bookId] as never[],
  );
  const transactions = txRows.map((row) => ({
    id: normalizeScalar(row.id),
    status: normalizeScalar(row.status),
    post_date: normalizeScalar(row.post_date),
    num: normalizeScalar(row.num),
    idempotency_key: normalizeScalar(row.idempotency_key),
    version: Number(row.version ?? 0),
    updated_at: normalizeScalar(row.updated_at),
  }));
  const splitRows = await tx.query(
    `SELECT s.id, s.tx_id, s.account_id, s.value_num, s.value_denom, s.quantity_num, s.quantity_denom
       FROM splits s JOIN transactions t ON t.id = s.tx_id
      WHERE t.company_id = ${ph(tx, 1)} AND t.book_id = ${ph(tx, 2)}
      ORDER BY s.tx_id, s.id`,
    [companyId, bookId] as never[],
  );
  const splits = splitRows.map((row) => ({
    id: normalizeScalar(row.id),
    tx_id: normalizeScalar(row.tx_id),
    account_id: normalizeScalar(row.account_id),
    value_num: String(row.value_num),
    value_denom: String(row.value_denom),
    quantity_num: String(row.quantity_num),
    quantity_denom: String(row.quantity_denom),
  }));
  const hasCustomers = await tableExistsCatalog(tx, "customers");
  const hasVendors = await tableExistsCatalog(tx, "vendors");
  const hasInvoices = await tableExistsCatalog(tx, "invoices");
  const hasInvoicePayments = await tableExistsCatalog(tx, "invoice_payments");
  let customers: unknown[] = [];
  let vendors: unknown[] = [];
  let invoices: unknown[] = [];
  let invoicePayments: unknown[] = [];
  if (hasCustomers) {
    const rows = await tx.query(
      `SELECT id, name, email, phone, currency_id, terms_days, status, version, updated_at FROM customers WHERE company_id = ${ph(tx, 1)} AND book_id = ${ph(tx, 2)} ORDER BY id`,
      [companyId, bookId] as never[],
    );
    customers = rows.map((row) => ({
      id: normalizeScalar(row.id),
      name: normalizeScalar(row.name),
      email: normalizeScalar(row.email),
      phone: normalizeScalar(row.phone),
      currency_id: normalizeScalar(row.currency_id),
      terms_days: Number(row.terms_days ?? 0),
      status: normalizeScalar(row.status),
      version: Number(row.version ?? 0),
      updated_at: normalizeScalar(row.updated_at),
    }));
  }
  if (hasVendors) {
    const rows = await tx.query(
      `SELECT id, name, email, phone, is_1099, currency_id, terms_days, status, version, updated_at FROM vendors WHERE company_id = ${ph(tx, 1)} AND book_id = ${ph(tx, 2)} ORDER BY id`,
      [companyId, bookId] as never[],
    );
    vendors = rows.map((row) => ({
      id: normalizeScalar(row.id),
      name: normalizeScalar(row.name),
      email: normalizeScalar(row.email),
      phone: normalizeScalar(row.phone),
      is_1099: Boolean(Number(row.is_1099 ?? 0) || row.is_1099 === true),
      currency_id: normalizeScalar(row.currency_id),
      terms_days: Number(row.terms_days ?? 0),
      status: normalizeScalar(row.status),
      version: Number(row.version ?? 0),
      updated_at: normalizeScalar(row.updated_at),
    }));
  }
  if (hasInvoices) {
    const rows = await tx.query(
      `SELECT id, doc_type, number, contact_id, issue_date, due_date, status, total_num, total_denom, gl_tx_id, idempotency_key, version, updated_at FROM invoices WHERE company_id = ${ph(tx, 1)} AND book_id = ${ph(tx, 2)} ORDER BY id`,
      [companyId, bookId] as never[],
    );
    invoices = rows.map((row) => ({
      id: normalizeScalar(row.id),
      doc_type: normalizeScalar(row.doc_type),
      number: normalizeScalar(row.number),
      contact_id: normalizeScalar(row.contact_id),
      issue_date: normalizeScalar(row.issue_date),
      due_date: normalizeScalar(row.due_date),
      status: normalizeScalar(row.status),
      total_num: String(row.total_num),
      total_denom: String(row.total_denom),
      gl_tx_id: normalizeScalar(row.gl_tx_id),
      idempotency_key: normalizeScalar(row.idempotency_key),
      version: Number(row.version ?? 0),
      updated_at: normalizeScalar(row.updated_at),
    }));
  }
  if (hasInvoicePayments) {
    const rows = await tx.query(
      `SELECT id, invoice_id, payment_date, amount_num, amount_denom, gl_tx_id, idempotency_key, created_at FROM invoice_payments WHERE company_id = ${ph(tx, 1)} AND book_id = ${ph(tx, 2)} ORDER BY id`,
      [companyId, bookId] as never[],
    );
    invoicePayments = rows.map((row) => ({
      id: normalizeScalar(row.id),
      invoice_id: normalizeScalar(row.invoice_id),
      payment_date: normalizeScalar(row.payment_date),
      amount_num: String(row.amount_num),
      amount_denom: String(row.amount_denom),
      gl_tx_id: normalizeScalar(row.gl_tx_id),
      idempotency_key: normalizeScalar(row.idempotency_key),
      created_at: normalizeScalar(row.created_at),
    }));
  }
  const slotPrefix = `${companyId}:${bookId}:%`;
  const slotRows = await tx.query(
    `SELECT obj_type, obj_id, slot_key, json_val FROM metadata_slots WHERE company_id = ${ph(tx, 1)} AND slot_key LIKE ${ph(tx, 2)} AND obj_id LIKE ${ph(tx, 3)} ORDER BY obj_type, obj_id, slot_key`,
    [companyId, "migration.%", slotPrefix] as never[],
  );
  const metadata = slotRows.map((row) => ({
    obj_type: normalizeScalar(row.obj_type),
    obj_id: normalizeScalar(row.obj_id),
    slot_key: normalizeScalar(row.slot_key),
    json_val: parseJsonColumn(row.json_val),
  }));
  const payload = {
    accounts,
    transactions,
    splits,
    customers,
    vendors,
    invoices,
    invoicePayments,
    metadataSlots: metadata,
  };
  return sha256Hex(canonicalJson(payload));
}

export interface PlannedAccount {
  action: "match" | "create";
  id: string;
  normalizedPath: string;
  fullPath: string;
  segments: readonly string[];
  leafName: string;
  code: string | null;
  qbType: string;
  accountType: string;
  normalBalance: "DEBIT" | "CREDIT";
  description: string | null;
  hidden: boolean;
  implicit: boolean;
  sourceIdentity: string;
  sourceFingerprint: string;
  sourcePosition: number | null;
}

export interface PlannedParty {
  action: "match" | "create";
  kind: "customer" | "vendor";
  id: string;
  name: string;
  normalizedName: string;
  companyName: string | null;
  email: string | null;
  phone: string | null;
  address: string | null;
  sourceIdentity: string;
  sourceFingerprint: string;
}

export interface PlannedSplit {
  id: string;
  accountId: string;
  accountPath: string;
  value: RationalAmount;
  memo: string | null;
  lineOrder: number;
}

export interface PlannedTransaction {
  action: "create" | "replay";
  id: string;
  existingTxId?: string;
  sourceIdentity: string;
  idempotencyKey: string;
  contentFingerprint: string;
  postDate: string;
  num: string | null;
  description: string | null;
  transactionType: string | null;
  partyName: string | null;
  currencyId: string;
  occurrenceIndex: number;
  sourcePosition: number;
  splits: readonly PlannedSplit[];
  existingSplits?: readonly { accountId: string; value: RationalAmount }[];
  provenance?: MigrationProvenance;
}

export interface PlannedPayment {
  id: string;
  invoiceId: string;
  paymentDate: string;
  amount: RationalAmount;
  method: "quickbooks_import";
  reference: string;
  glTxId: string;
  idempotencyKey: string;
  createdAt: string;
  sourceIdentity: string;
  sourceFingerprint: string;
  provenance: MigrationProvenance;
}

export interface PlannedCreditNote {
  id: string;
  docType: "credit_note" | "bill_credit";
  number: string;
  contactType: "customer" | "vendor";
  contactId: string;
  issueDate: string;
  dueDate: string;
  currencyId: string;
  memo: string;
  subtotal: RationalAmount;
  tax: RationalAmount;
  total: RationalAmount;
  glTxId: string;
  idempotencyKey: string;
  createdAt: string;
  entryAccountId: string;
  provenance: MigrationProvenance;
  sourceIdentity: string;
  sourceFingerprint: string;
}

export interface PlannedDocument {
  action: "create" | "replay";
  docType: "invoice" | "bill";
  number: string;
  id: string;
  existingId?: string;
  partyName: string;
  contactId: string;
  contactType: "customer" | "vendor";
  issueDate: string;
  dueDate: string;
  currencyId: string;
  accountId: string;
  memo: string | null;
  subtotal: RationalAmount;
  tax: RationalAmount;
  originalAmount: RationalAmount;
  appliedPayments: RationalAmount;
  paymentRef: string | null;
  appliedCredits: RationalAmount;
  creditRef: string | null;
  remainingBalance: RationalAmount;
  status: "posted" | "paid" | "voided";
  glTxId: string;
  idempotencyKey: string;
  createdAt: string;
  provenance?: MigrationProvenance;
  sourceIdentity: string;
  sourceFingerprint: string;
  sourcePosition: number;
  payments: PlannedPayment[];
  creditNote?: PlannedCreditNote;
  existingCreditNotesMatched?: number;
  existingPaymentsMatched?: number;
}

export interface MigrationPlan {
  companyId: string;
  bookId: string;
  sourceSystem: QuickBooksSourceSystem;
  sourceFormat: QuickBooksSourceFormat;
  sourceFileHash: string;
  migrationSourceId: string;
  detectedEncoding: QuickBooksEncoding;
  importBatchId: string;
  importTimestamp: string;
  dryRun: boolean;
  planFingerprint: string;
  dbStateFingerprint: string;
  baseCurrency: { id: string; mnemonic: string };
  hasSubledgerTables: boolean;
  warnings: string[];
  source: CanonicalMigrationDataset;
  trialBalanceReference: CanonicalTrialBalanceReference | null;
  trialBalanceRows: readonly CanonicalTrialBalanceRow[];
  requireFullPeriodCoverage: boolean;
  legacyAdjustments: LegacySubledgerAdjustment[];
  legacyAmounts: { ar: RationalAmount; ap: RationalAmount };
  accounts: PlannedAccount[];
  accountByPath: Map<string, PlannedAccount>;
  allAccountsByPath: Map<string, PlannedAccount>;
  allAccountsById: Map<string, PlannedAccount>;
  customers: PlannedParty[];
  vendors: PlannedParty[];
  partyByKey: Map<string, PlannedParty>;
  transactions: PlannedTransaction[];
  documents: PlannedDocument[];
  matchUpdates: Map<string, { matches: Array<Record<string, unknown>> }>;
  provenanceRecords: Array<{ entityKind: string; entityId: string; provenance: MigrationProvenance }>;
  parsedCounts: Record<string, number>;
  counts: Record<string, number>;
  sourceDebitVolume: RationalAmount;
  sourceMinPostDate: string | null;
  sourceMaxPostDate: string | null;
  preExistingActivityThroughAsOf: boolean;
  sawInvoicesFile: boolean;
  sawBillsFile: boolean;
  trialBalanceState: {
    asOfDate: string | null;
  };
}

function normalizeBoolean(value: unknown): boolean {
  return value === true || value === 1 || value === 1n || value === "1" || value === "true";
}

async function loadBooks(tx: Executor, options: { companyId?: string; bookId?: string }): Promise<{ bookId: string; companyId: string }> {
  if (options.bookId) {
    const rows = await tx.query(
      `SELECT id, company_id FROM books WHERE id = ${ph(tx, 1)}`,
      [options.bookId] as never[],
    );
    if (!rows[0]) throw new AccountingError("E_COMPANY_NOT_FOUND", `book "${options.bookId}" does not exist`);
    const companyId = options.companyId ?? String(rows[0].company_id);
    if (String(rows[0].company_id) !== companyId) {
      throw new AccountingError("E_COMPANY_NOT_FOUND", `book "${options.bookId}" does not belong to company "${companyId}"`);
    }
    return { bookId: String(rows[0].id), companyId };
  }
  const companyId = options.companyId ?? "default";
  const rows = await tx.query(
    `SELECT id, company_id FROM books WHERE company_id = ${ph(tx, 1)} ORDER BY created_at LIMIT 1`,
    [companyId] as never[],
  );
  if (rows[0]) return { bookId: String(rows[0].id), companyId: String(rows[0].company_id) };
  const anyBook = await tx.query(`SELECT id, company_id FROM books ORDER BY created_at LIMIT 1`);
  if (!anyBook[0]) throw new AccountingError("E_COMPANY_NOT_FOUND", "no accounting book exists");
  if (options.companyId && String(anyBook[0].company_id) !== options.companyId) {
    throw new AccountingError("E_COMPANY_NOT_FOUND", `no book exists for company "${options.companyId}"`);
  }
  return { bookId: String(anyBook[0].id), companyId: String(anyBook[0].company_id) };
}

async function resolveBaseCurrency(tx: Executor, companyId: string): Promise<{ id: string; mnemonic: string }> {
  let baseCode: string | null = null;
  if (await tableExistsCatalog(tx, "companies")) {
    const rows = await tx.query(
      `SELECT base_currency_code FROM companies WHERE id = ${ph(tx, 1)} LIMIT 1`,
      [companyId] as never[],
    );
    if (rows[0]?.base_currency_code) baseCode = String(rows[0].base_currency_code).toUpperCase();
  }
  if (baseCode) {
    const rows = await tx.query(
      `SELECT id, mnemonic FROM commodities WHERE company_id = ${ph(tx, 1)} AND namespace = 'CURRENCY' AND upper(mnemonic) = ${ph(tx, 2)} ORDER BY id LIMIT 1`,
      [companyId, baseCode] as never[],
    );
    if (rows[0]) return { id: String(rows[0].id), mnemonic: String(rows[0].mnemonic).toUpperCase() };
  }
  const rows = await tx.query(
    `SELECT id, mnemonic FROM commodities WHERE company_id = ${ph(tx, 1)} AND namespace = 'CURRENCY' ORDER BY id LIMIT 1`,
    [companyId] as never[],
  );
  if (!rows[0]) throw new AccountingError("E_COMPANY_NOT_FOUND", `no currency commodity exists for company "${companyId}"`);
  return { id: String(rows[0].id), mnemonic: String(rows[0].mnemonic).toUpperCase() };
}

interface ExistingAccount {
  id: string;
  companyId: string;
  bookId: string;
  code: string | null;
  name: string;
  accountType: string;
  normalBalance: "DEBIT" | "CREDIT";
  parentId: string | null;
  description: string | null;
  hidden: boolean;
  archived: boolean;
  version: number;
  fullPath: string;
  normalizedPath: string;
}

async function loadExistingAccounts(tx: Executor, companyId: string, bookId: string): Promise<ExistingAccount[]> {
  const rows = await tx.query(
    `SELECT * FROM accounts WHERE company_id = ${ph(tx, 1)} AND book_id = ${ph(tx, 2)} ORDER BY COALESCE(code, ''), name, id`,
    [companyId, bookId] as never[],
  );
  const byId = new Map<string, Record<string, unknown>>();
  for (const row of rows) byId.set(String(row.id), row);
  const pathCache = new Map<string, { fullPath: string; segments: string[] }>();
  const pathFor = (id: string, guard = new Set<string>()): { fullPath: string; segments: string[] } => {
    const cached = pathCache.get(id);
    if (cached) return cached;
    if (guard.has(id)) return { fullPath: "", segments: [] };
    guard.add(id);
    const row = byId.get(id);
    if (!row) return { fullPath: "", segments: [] };
    const name = String(row.name);
    const parentId = row.parent_id == null ? null : String(row.parent_id);
    const parent = parentId ? pathFor(parentId, guard) : { fullPath: "", segments: [] };
    const segments = parent.segments.length > 0 ? [...parent.segments, name] : [name];
    const result = { fullPath: segments.join(":"), segments };
    pathCache.set(id, result);
    return result;
  };
  return rows.map((row) => {
    const path = pathFor(String(row.id));
    return {
      id: String(row.id),
      companyId: String(row.company_id),
      bookId: String(row.book_id),
      code: row.code == null ? null : String(row.code),
      name: String(row.name),
      accountType: String(row.account_type),
      normalBalance: String(row.normal_balance) === "CREDIT" ? "CREDIT" : "DEBIT",
      parentId: row.parent_id == null ? null : String(row.parent_id),
      description: row.description == null ? null : String(row.description),
      hidden: normalizeBoolean(row.hidden),
      archived: normalizeBoolean(row.archived),
      version: Number(row.version ?? 1),
      fullPath: path.fullPath || String(row.name),
      normalizedPath: normalizeAccountPath(path.fullPath || String(row.name)),
    };
  });
}

function defaultNormalBalanceFor(accountType: string): "DEBIT" | "CREDIT" {
  return ["LIABILITY", "CREDIT", "PAYABLE", "EQUITY", "INCOME"].includes(accountType) ? "CREDIT" : "DEBIT";
}

function accountFingerprint(account: {
  fullPath: string;
  code: string | null;
  accountType: string;
  normalBalance: string;
  description: string | null;
  hidden: boolean;
}): string {
  return sha256Hex(
    canonicalJson({
      fullPath: account.fullPath.trim().toLowerCase(),
      code: account.code,
      accountType: account.accountType,
      normalBalance: account.normalBalance,
      description: account.description,
      hidden: account.hidden,
    }),
  );
}

function partyFingerprint(party: CanonicalParty): string {
  return sha256Hex(
    canonicalJson({
      name: normalizeContactName(party.name),
      companyName: party.companyName,
      email: party.email,
      phone: party.phone,
      address: party.address,
    }),
  );
}

function transactionSplitsCanonical(
  splits: readonly { accountPath: string; value: RationalAmount }[],
): string {
  return splits
    .map((split) => `${normalizeAccountPath(split.accountPath)}=${rationalKey(split.value)}`)
    .sort()
    .join(";");
}

export function transactionContentFingerprint(
  postDate: string,
  num: string | null,
  description: string | null,
  splits: readonly { accountPath: string; value: RationalAmount }[],
): string {
  return sha256Hex(
    `${postDate}|${num ?? ""}|${description ?? ""}|${transactionSplitsCanonical(splits)}`,
  );
}

function sourceIdentityForTx(
  canonical: CanonicalMigrationDataset,
  tx: CanonicalTransaction,
  migrationSourceId: string,
): string {
  if (tx.nativeId && tx.nativeId.trim().length > 0) {
    return `qb:${canonical.sourceSystem}:tx:native:${tx.nativeId.trim()}`;
  }
  return `qb:${canonical.sourceSystem}:tx:src:${migrationSourceId}:${tx.fileKey}:occ:${tx.occurrenceIndex}`;
}

async function loadExistingTransactions(
  tx: Executor,
  companyId: string,
  bookId: string,
  accountsById: Map<string, PlannedAccount>,
): Promise<Array<Record<string, unknown>>> {
  const rows = await tx.query(
    `SELECT * FROM transactions WHERE company_id = ${ph(tx, 1)} AND book_id = ${ph(tx, 2)} ORDER BY created_at, id`,
    [companyId, bookId] as never[],
  );
  const result: Array<Record<string, unknown>> = [];
  for (const row of rows) {
    const splitRows = await tx.query(
      `SELECT * FROM splits WHERE tx_id = ${ph(tx, 1)} ORDER BY line_order, id`,
      [String(row.id)] as never[],
    );
    const splits = splitRows.map((split) => ({
      accountId: String(split.account_id),
      accountPath: accountsById.get(String(split.account_id))?.fullPath ?? String(split.account_id),
      value: normalizeRational({
        num: BigInt(split.value_num as bigint | number | string),
        denom: BigInt(split.value_denom as bigint | number | string),
      }),
      memo: split.memo == null ? null : String(split.memo),
    }));
    result.push({
      id: String(row.id),
      status: String(row.status),
      postDate: String(row.post_date),
      num: row.num == null ? null : String(row.num),
      description: row.description == null ? null : String(row.description),
      idempotencyKey: row.idempotency_key == null ? null : String(row.idempotency_key),
      currencyId: String(row.currency_id),
      splits,
    });
  }
  return result;
}

function fingerprintFromExistingTransaction(existing: Record<string, unknown>): string {
  const splits = (existing.splits as Array<{ accountPath: string; value: RationalAmount }>) ?? [];
  return transactionContentFingerprint(
    String(existing.postDate),
    existing.num == null ? null : String(existing.num),
    existing.description == null ? null : String(existing.description),
    splits,
  );
}

export async function planQuickBooksImport(
  tx: Executor,
  canonical: CanonicalMigrationDataset,
  options: {
    companyId?: string;
    bookId?: string;
    dryRun?: boolean;
    importBatchId?: string;
    importTimestamp?: string;
    expectedPlanFingerprint?: string;
    trialBalanceReference?: Partial<CanonicalTrialBalanceReference> & {
      rows?: readonly CanonicalTrialBalanceRow[];
    };
    requireFullPeriodCoverage?: boolean;
    legacyAdjustments?: readonly LegacySubledgerAdjustment[];
  } = {},
): Promise<MigrationPlan> {
  const { bookId, companyId } = await loadBooks(tx, options);
  const baseCurrency = await resolveBaseCurrency(tx, companyId);
  const importBatchId = options.importBatchId ?? newId();
  const importTimestamp = options.importTimestamp ?? new Date().toISOString();
  const dryRun = options.dryRun === true;
  const warnings: string[] = [...canonical.warnings];
  const dbStateFingerprint = await computeMigrationDbStateFingerprint(tx, companyId, bookId);
  const planFingerprint = sha256Hex(
    [
      canonical.sourceFileHash,
      canonical.migrationSourceId,
      canonical.detectedEncoding,
      CANONICALIZATION_VERSION,
      MAPPING_VERSION,
      companyId,
      bookId,
      dbStateFingerprint,
    ].join("|"),
  );
  if (options.expectedPlanFingerprint && options.expectedPlanFingerprint !== planFingerprint) {
    throw new AccountingError(
      "E_CONFLICT",
      "stale QuickBooks import plan; re-run dry-run preview",
      {
        reason: "stale_plan_fingerprint",
        expectedPlanFingerprint: options.expectedPlanFingerprint,
        planFingerprint,
      },
    );
  }

  const hasCustomers = await tableExistsCatalog(tx, "customers");
  const hasVendors = await tableExistsCatalog(tx, "vendors");
  const hasInvoices = await tableExistsCatalog(tx, "invoices");
  const hasInvoiceEntries = await tableExistsCatalog(tx, "invoice_entries");
  const hasInvoicePayments = await tableExistsCatalog(tx, "invoice_payments");
  const hasSubledgerTables =
    hasCustomers && hasVendors && hasInvoices && hasInvoiceEntries && hasInvoicePayments;
  if (!hasSubledgerTables) {
    if (canonical.customers.length > 0 || canonical.vendors.length > 0) {
      warnings.push("subledgers tables are absent; customer/vendor contacts were not persisted");
    }
    if (canonical.invoices.length > 0 || canonical.bills.length > 0) {
      warnings.push("subledgers tables are absent; invoice/bill subledger documents were not persisted");
    }
  }

  const existingAccounts = await loadExistingAccounts(tx, companyId, bookId);
  const allAccountsByPath = new Map<string, PlannedAccount>();
  const allAccountsById = new Map<string, PlannedAccount>();
  const existingByCode = new Map<string, ExistingAccount>();
  for (const existing of existingAccounts) {
    const planned: PlannedAccount = {
      action: "match",
      id: existing.id,
      normalizedPath: existing.normalizedPath,
      fullPath: existing.fullPath,
      segments: existing.fullPath.split(":"),
      leafName: existing.name,
      code: existing.code,
      qbType: "",
      accountType: existing.accountType,
      normalBalance: existing.normalBalance,
      description: existing.description,
      hidden: existing.hidden,
      implicit: false,
      sourceIdentity: "",
      sourceFingerprint: "",
      sourcePosition: null,
    };
    allAccountsByPath.set(existing.normalizedPath, planned);
    allAccountsById.set(existing.id, planned);
    if (existing.code !== null) existingByCode.set(existing.code, existing);
  }

  const explicitAccountByPath = new Map<string, CanonicalAccount>();
  for (const account of canonical.accounts) {
    const normalized = normalizeAccountPath(account.fullPath);
    if (explicitAccountByPath.has(normalized)) {
      throw importError(`duplicate QuickBooks account path "${account.fullPath}"`);
    }
    explicitAccountByPath.set(normalized, account);
  }
  const codesInSource = new Map<string, string>();
  for (const account of canonical.accounts) {
    if (account.code !== null) {
      const normalized = normalizeAccountPath(account.fullPath);
      const previous = codesInSource.get(account.code);
      if (previous && previous !== normalized) {
        throw importError(`duplicate QuickBooks account code "${account.code}"`);
      }
      codesInSource.set(account.code, normalized);
    }
  }
  const implicitParents = new Map<string, { fullPath: string; segments: string[]; accountType: string }>();
  for (const account of canonical.accounts) {
    for (let length = 1; length < account.segments.length; length += 1) {
      const prefixSegments = account.segments.slice(0, length);
      const prefixPath = prefixSegments.join(":");
      const normalized = normalizeAccountPath(prefixPath);
      if (explicitAccountByPath.has(normalized)) continue;
      if (!implicitParents.has(normalized)) {
        implicitParents.set(normalized, {
          fullPath: prefixPath,
          segments: prefixSegments,
          accountType: parentAccountTypeForChild(account.accountType),
        });
      }
    }
  }
  const accountCandidates: Array<{
    explicit: CanonicalAccount | null;
    fullPath: string;
    segments: string[];
    normalizedPath: string;
    leafName: string;
    code: string | null;
    qbType: string;
    accountType: string;
    normalBalance: "DEBIT" | "CREDIT";
    description: string | null;
    hidden: boolean;
    implicit: boolean;
    sourcePosition: number | null;
  }> = [];
  for (const account of canonical.accounts) {
    accountCandidates.push({
      explicit: account,
      fullPath: account.fullPath,
      segments: [...account.segments],
      normalizedPath: normalizeAccountPath(account.fullPath),
      leafName: account.leafName,
      code: account.code,
      qbType: account.qbType,
      accountType: account.accountType,
      normalBalance: account.normalBalance,
      description: account.description,
      hidden: account.hidden,
      implicit: false,
      sourcePosition: null,
    });
  }
  for (const [normalized, implicit] of implicitParents) {
    const accountType = implicit.accountType;
    accountCandidates.push({
      explicit: null,
      fullPath: implicit.fullPath,
      segments: implicit.segments,
      normalizedPath: normalized,
      leafName: implicit.segments[implicit.segments.length - 1]!,
      code: null,
      qbType: "",
      accountType,
      normalBalance: defaultNormalBalanceFor(accountType),
      description: null,
      hidden: false,
      implicit: true,
      sourcePosition: null,
    });
  }
  accountCandidates.sort((left, right) => {
    if (left.segments.length !== right.segments.length) return left.segments.length - right.segments.length;
    return left.normalizedPath.localeCompare(right.normalizedPath);
  });

  const accounts: PlannedAccount[] = [];
  const accountByPath = new Map<string, PlannedAccount>();
  let accountsCreated = 0;
  let accountsMatched = 0;
  let implicitParentAccounts = 0;
  for (const candidate of accountCandidates) {
    const existing = existingAccounts.find((row) => row.normalizedPath === candidate.normalizedPath);
    if (existing) {
      if (candidate.explicit) {
        if (existing.accountType !== candidate.accountType) {
          throw new AccountingError(
            "E_CONFLICT",
            `account "${candidate.fullPath}" already exists with a different account type`,
            {
              reason: "account_type_conflict",
              accountPath: candidate.fullPath,
              existingAccountId: existing.id,
              existingAccountType: existing.accountType,
              incomingAccountType: candidate.accountType,
            },
          );
        }
        if (existing.code !== null && candidate.code !== null && existing.code !== candidate.code) {
          throw new AccountingError(
            "E_CONFLICT",
            `account "${candidate.fullPath}" already exists with a different account code`,
            {
              reason: "account_code_conflict",
              accountPath: candidate.fullPath,
              existingAccountId: existing.id,
              existingCode: existing.code,
              incomingCode: candidate.code,
            },
          );
        }
        accountsMatched += 1;
        const matched: PlannedAccount = {
          action: "match",
          id: existing.id,
          normalizedPath: candidate.normalizedPath,
          fullPath: existing.fullPath,
          segments: existing.fullPath.split(":"),
          leafName: existing.name,
          code: existing.code,
          qbType: candidate.qbType,
          accountType: existing.accountType,
          normalBalance: existing.normalBalance,
          description: existing.description,
          hidden: existing.hidden,
          implicit: false,
          sourceIdentity: `qb:${canonical.sourceSystem}:acc:${candidate.normalizedPath}`,
          sourceFingerprint: accountFingerprint({
            fullPath: candidate.fullPath,
            code: candidate.code,
            accountType: candidate.accountType,
            normalBalance: candidate.normalBalance,
            description: candidate.description,
            hidden: candidate.hidden,
          }),
          sourcePosition: null,
        };
        accounts.push(matched);
        accountByPath.set(candidate.normalizedPath, matched);
        allAccountsByPath.set(candidate.normalizedPath, matched);
        allAccountsById.set(matched.id, matched);
        continue;
      }
      // Implicit parent already exists: reuse it without creating a source record.
      const reused = allAccountsByPath.get(candidate.normalizedPath)!;
      accountByPath.set(candidate.normalizedPath, reused);
      continue;
    }
    if (candidate.code !== null && existingByCode.has(candidate.code)) {
      const conflictAccount = existingByCode.get(candidate.code)!;
      throw new AccountingError(
        "E_CONFLICT",
        `account code "${candidate.code}" already exists on account "${conflictAccount.fullPath}"`,
        {
          reason: "account_code_conflict",
          accountPath: candidate.fullPath,
          existingAccountId: conflictAccount.id,
          existingCode: conflictAccount.code,
          incomingCode: candidate.code,
        },
      );
    }
    let parentId: string | null = null;
    if (candidate.segments.length > 1) {
      const parentPath = candidate.segments.slice(0, -1).join(":");
      const parent = allAccountsByPath.get(normalizeAccountPath(parentPath));
      if (!parent) {
        throw importError(`account "${candidate.fullPath}" is missing parent "${parentPath}"`);
      }
      parentId = parent.id;
    }
    const id = newId();
    const created: PlannedAccount = {
      action: "create",
      id,
      normalizedPath: candidate.normalizedPath,
      fullPath: candidate.fullPath,
      segments: candidate.segments,
      leafName: candidate.leafName,
      code: candidate.code,
      qbType: candidate.qbType,
      accountType: candidate.accountType,
      normalBalance: candidate.normalBalance,
      description: candidate.description,
      hidden: candidate.hidden,
      implicit: candidate.implicit,
      sourceIdentity: candidate.implicit
        ? `qb:${canonical.sourceSystem}:acc:implicit:${candidate.normalizedPath}`
        : `qb:${canonical.sourceSystem}:acc:${candidate.normalizedPath}`,
      sourceFingerprint: accountFingerprint({
        fullPath: candidate.fullPath,
        code: candidate.code,
        accountType: candidate.accountType,
        normalBalance: candidate.normalBalance,
        description: candidate.description,
        hidden: candidate.hidden,
      }),
      sourcePosition: null,
    };
    accounts.push(created);
    accountByPath.set(candidate.normalizedPath, created);
    allAccountsByPath.set(candidate.normalizedPath, created);
    allAccountsById.set(id, created);
    if (candidate.code !== null) {
      existingByCode.set(candidate.code, {
        id,
        companyId,
        bookId,
        code: candidate.code,
        name: candidate.leafName,
        accountType: candidate.accountType,
        normalBalance: candidate.normalBalance,
        parentId,
        description: candidate.description,
        hidden: candidate.hidden,
        archived: false,
        version: 1,
        fullPath: candidate.fullPath,
        normalizedPath: candidate.normalizedPath,
      });
    }
    if (candidate.implicit) implicitParentAccounts += 1;
    else accountsCreated += 1;
  }

  // Contacts (only when the subledgers module is installed).
  const customerList: CanonicalParty[] = [...canonical.customers];
  const vendorList: CanonicalParty[] = [...canonical.vendors];
  const customerNames = new Set(customerList.map((party) => normalizeContactName(party.name)));
  const vendorNames = new Set(vendorList.map((party) => normalizeContactName(party.name)));
  for (const doc of canonical.invoices) {
    const normalized = normalizeContactName(doc.partyName);
    if (hasSubledgerTables && !customerNames.has(normalized)) {
      customerList.push({ name: doc.partyName, companyName: null, email: null, phone: null, address: null });
      customerNames.add(normalized);
      warnings.push(`customer "${doc.partyName}" referenced by an invoice was added as a contact`);
    }
  }
  for (const doc of canonical.bills) {
    const normalized = normalizeContactName(doc.partyName);
    if (hasSubledgerTables && !vendorNames.has(normalized)) {
      vendorList.push({ name: doc.partyName, companyName: null, email: null, phone: null, address: null });
      vendorNames.add(normalized);
      warnings.push(`vendor "${doc.partyName}" referenced by a bill was added as a contact`);
    }
  }

  const customers: PlannedParty[] = [];
  const vendors: PlannedParty[] = [];
  const partyByKey = new Map<string, PlannedParty>();
  let customersCreated = 0;
  let customersMatched = 0;
  let vendorsCreated = 0;
  let vendorsMatched = 0;
  if (hasSubledgerTables) {
    const existingCustomers = await tx.query(
      `SELECT id, name FROM customers WHERE company_id = ${ph(tx, 1)} AND book_id = ${ph(tx, 2)} ORDER BY created_at, id`,
      [companyId, bookId] as never[],
    );
    const existingVendors = await tx.query(
      `SELECT id, name FROM vendors WHERE company_id = ${ph(tx, 1)} AND book_id = ${ph(tx, 2)} ORDER BY created_at, id`,
      [companyId, bookId] as never[],
    );
    const customerByName = new Map<string, string>();
    for (const row of existingCustomers) {
      const key = normalizeContactName(String(row.name));
      if (!customerByName.has(key)) customerByName.set(key, String(row.id));
    }
    const vendorByName = new Map<string, string>();
    for (const row of existingVendors) {
      const key = normalizeContactName(String(row.name));
      if (!vendorByName.has(key)) vendorByName.set(key, String(row.id));
    }
    for (const party of customerList) {
      const normalized = normalizeContactName(party.name);
      if (!normalized) throw importError("customer name is empty");
      const existingId = customerByName.get(normalized);
      const planned: PlannedParty = {
        action: existingId ? "match" : "create",
        kind: "customer",
        id: existingId ?? newId(),
        name: party.name.trim(),
        normalizedName: normalized,
        companyName: party.companyName,
        email: party.email,
        phone: party.phone,
        address: party.address,
        sourceIdentity: `qb:${canonical.sourceSystem}:customer:${normalized}`,
        sourceFingerprint: partyFingerprint(party),
      };
      if (existingId) customersMatched += 1;
      else {
        customersCreated += 1;
        customerByName.set(normalized, planned.id);
      }
      customers.push(planned);
      partyByKey.set(`customer:${normalized}`, planned);
    }
    for (const party of vendorList) {
      const normalized = normalizeContactName(party.name);
      if (!normalized) throw importError("vendor name is empty");
      const existingId = vendorByName.get(normalized);
      const planned: PlannedParty = {
        action: existingId ? "match" : "create",
        kind: "vendor",
        id: existingId ?? newId(),
        name: party.name.trim(),
        normalizedName: normalized,
        companyName: party.companyName,
        email: party.email,
        phone: party.phone,
        address: party.address,
        sourceIdentity: `qb:${canonical.sourceSystem}:vendor:${normalized}`,
        sourceFingerprint: partyFingerprint(party),
      };
      if (existingId) vendorsMatched += 1;
      else {
        vendorsCreated += 1;
        vendorByName.set(normalized, planned.id);
      }
      vendors.push(planned);
      partyByKey.set(`vendor:${normalized}`, planned);
    }
  }

  // Load existing provenance and fingerprint index entries.
  const slotPrefix = `${companyId}:${bookId}:%`;
  const existingProvenance = new Map<string, MigrationProvenance>();
  const provenanceRows = await tx.query(
    `SELECT obj_id, json_val FROM metadata_slots WHERE company_id = ${ph(tx, 1)} AND obj_type = 'migration_provenance' AND slot_key = 'migration.provenance' AND obj_id LIKE ${ph(tx, 2)}`,
    [companyId, slotPrefix] as never[],
  );
  for (const row of provenanceRows) {
    const parsed = parseJsonColumn(row.json_val);
    if (parsed && typeof parsed === "object") {
      existingProvenance.set(String(row.obj_id), parsed as MigrationProvenance);
    }
  }
  const existingMatches = new Map<string, Array<Record<string, unknown>>>();
  const fingerprintRows = await tx.query(
    `SELECT obj_id, json_val FROM metadata_slots WHERE company_id = ${ph(tx, 1)} AND obj_type = 'migration_fingerprint' AND slot_key = 'migration.matches' AND obj_id LIKE ${ph(tx, 2)}`,
    [companyId, slotPrefix] as never[],
  );
  for (const row of fingerprintRows) {
    const parsed = parseJsonColumn(row.json_val) as { matches?: Array<Record<string, unknown>> } | null;
    if (parsed && Array.isArray(parsed.matches)) {
      existingMatches.set(String(row.obj_id), parsed.matches);
    }
  }

  const existingTransactions = await loadExistingTransactions(tx, companyId, bookId, allAccountsById);
  const existingTransactionById = new Map<string, Record<string, unknown>>();
  const existingTransactionByIdempotency = new Map<string, Record<string, unknown>>();
  for (const existing of existingTransactions) {
    existingTransactionById.set(String(existing.id), existing);
    if (existing.idempotencyKey) {
      existingTransactionByIdempotency.set(String(existing.idempotencyKey), existing);
    }
  }

  const transactions: PlannedTransaction[] = [];
  const matchUpdates = new Map<string, { matches: Array<Record<string, unknown>> }>();
  const pendingMatches = new Map<string, Array<Record<string, unknown>>>();
  let transactionsCreated = 0;
  let transactionsSkipped = 0;
  let skippedDuplicates = 0;
  const sourceDebitParts: RationalAmount[] = [];
  const sourceDates: string[] = [];

  for (const canonicalTx of canonical.transactions) {
    const splitsWithPath = canonicalTx.splits.map((split) => ({
      accountPath: split.accountPath,
      normalizedPath: normalizeAccountPath(split.accountPath),
      value: split.value,
      memo: split.memo,
    }));
    const nonzero = splitsWithPath.filter((split) => split.value.num !== 0n);
    if (nonzero.length < 2) {
      throw importError("QuickBooks transaction requires at least two non-zero splits", {
        sourcePosition: canonicalTx.sourcePosition,
      });
    }
    const sum = sumRationals(nonzero.map((split) => split.value));
    if (sum.num !== 0n) {
      throw importError("QuickBooks transaction is unbalanced", {
        sourcePosition: canonicalTx.sourcePosition,
        sum: { num: sum.num.toString(), denom: sum.denom.toString() },
      });
    }
    for (const split of nonzero) {
      if (!allAccountsByPath.has(split.normalizedPath)) {
        throw importError(`QuickBooks transaction references unknown account "${split.accountPath}"`, {
          sourcePosition: canonicalTx.sourcePosition,
          account: split.accountPath,
        });
      }
    }
    for (const split of nonzero) {
      if (split.value.num > 0n) sourceDebitParts.push(split.value);
    }
    sourceDates.push(canonicalTx.postDate);
    const contentFingerprint = transactionContentFingerprint(
      canonicalTx.postDate,
      canonicalTx.num,
      canonicalTx.description,
      nonzero.map((split) => ({ accountPath: split.accountPath, value: split.value })),
    );
    const sourceIdentity = sourceIdentityForTx(canonical, canonicalTx, canonical.migrationSourceId);
    const existing = existingTransactionByIdempotency.get(sourceIdentity);
    if (existing) {
      const provenance = existingProvenance.get(`${companyId}:${bookId}:transaction:${String(existing.id)}`);
      const previousFingerprint =
        provenance?.sourceRecordFingerprint ?? fingerprintFromExistingTransaction(existing);
      if (previousFingerprint !== contentFingerprint) {
        throw new AccountingError(
          "E_CONFLICT",
          `QuickBooks source identity "${sourceIdentity}" was already used with different content`,
          {
            reason: "source_identity_content_mismatch",
            sourceRecordPosition: canonicalTx.sourcePosition,
            sourceRecordIdentity: sourceIdentity,
            previousFingerprint,
            incomingFingerprint: contentFingerprint,
            existingTransactionId: String(existing.id),
            suggestedResolution: "Use a new --source-id or reconcile the changed source row before importing.",
          },
        );
      }
      transactionsSkipped += 1;
      skippedDuplicates += 1;
      transactions.push({
        action: "replay",
        id: String(existing.id),
        existingTxId: String(existing.id),
        sourceIdentity,
        idempotencyKey: sourceIdentity,
        contentFingerprint,
        postDate: canonicalTx.postDate,
        num: canonicalTx.num,
        description: canonicalTx.description,
        transactionType: canonicalTx.transactionType,
        partyName: canonicalTx.partyName,
        currencyId: String(existing.currencyId),
        occurrenceIndex: canonicalTx.occurrenceIndex,
        sourcePosition: canonicalTx.sourcePosition,
        splits: [],
        existingSplits: (existing.splits as Array<{ accountId: string; accountPath: string; value: RationalAmount }>).map(
          (split) => ({ accountId: split.accountId, value: split.value }),
        ),
      });
      const matches = existingMatches.get(`${companyId}:${bookId}:${contentFingerprint}`) ?? [];
      if (!matches.some((match) => match.sourceRecordIdentity === sourceIdentity)) {
        const updated = [
          ...matches,
          {
            sourceSystem: provenance?.sourceSystem ?? canonical.sourceSystem,
            sourceFormat: provenance?.sourceFormat ?? canonical.sourceFormat,
            sourceRecordIdentity: sourceIdentity,
            transactionId: String(existing.id),
            importBatchId: provenance?.importBatchId ?? importBatchId,
          },
        ];
        existingMatches.set(`${companyId}:${bookId}:${contentFingerprint}`, updated);
        matchUpdates.set(`${companyId}:${bookId}:${contentFingerprint}`, { matches: updated });
      }
      continue;
    }
    const fingerprintObjId = `${companyId}:${bookId}:${contentFingerprint}`;
    const priorMatches = existingMatches.get(fingerprintObjId) ?? [];
    if (priorMatches.length > 0) {
      const crossFormat = priorMatches.some(
        (match) =>
          String(match.sourceFormat ?? "") !== canonical.sourceFormat ||
          String(match.sourceSystem ?? "") !== canonical.sourceSystem,
      );
      throw new AccountingError(
        "E_CONFLICT",
        "QuickBooks transaction content overlaps a prior committed import batch",
        {
          reason: crossFormat ? "cross_format_overlap" : "ambiguous_content_overlap",
          sourceRecordPosition: canonicalTx.sourcePosition,
          sourceRecordIdentity: sourceIdentity,
          previousFingerprint: contentFingerprint,
          incomingFingerprint: contentFingerprint,
          existingTransactionId: priorMatches[0]?.transactionId ?? null,
          existingMatches: priorMatches,
          incomingIdentity: sourceIdentity,
          suggestedResolution: "Verify source identity or import into a fresh book/source-id.",
        },
      );
    }
    const pending = pendingMatches.get(contentFingerprint) ?? [];
    if (pending.some((match) => match.sourceRecordIdentity === sourceIdentity)) {
      throw new AccountingError(
        "E_CONFLICT",
        `duplicate QuickBooks source identity "${sourceIdentity}" within one import batch`,
        { reason: "duplicate_source_identity", sourceRecordIdentity: sourceIdentity },
      );
    }
    const id = newId();
    const plannedSplits: PlannedSplit[] = nonzero.map((split, lineOrder) => {
      const account = allAccountsByPath.get(split.normalizedPath)!;
      return {
        id: newId(),
        accountId: account.id,
        accountPath: account.fullPath,
        value: split.value,
        memo: split.memo,
        lineOrder,
      };
    });
    const provenance: MigrationProvenance = {
      companyId,
      bookId,
      sourceSystem: canonical.sourceSystem,
      sourceFormat: canonical.sourceFormat,
      migrationSourceId: canonical.migrationSourceId,
      sourceFileHash: canonical.sourceFileHash,
      sourceRecordIdentity: sourceIdentity,
      sourceRecordFingerprint: contentFingerprint,
      importBatchId,
      importTimestamp,
      canonicalizationVersion: CANONICALIZATION_VERSION,
      mappingVersion: MAPPING_VERSION,
      detectedEncoding: canonical.detectedEncoding,
    };
    transactions.push({
      action: "create",
      id,
      sourceIdentity,
      idempotencyKey: sourceIdentity,
      contentFingerprint,
      postDate: canonicalTx.postDate,
      num: canonicalTx.num,
      description: canonicalTx.description,
      transactionType: canonicalTx.transactionType,
      partyName: canonicalTx.partyName,
      currencyId: baseCurrency.id,
      occurrenceIndex: canonicalTx.occurrenceIndex,
      sourcePosition: canonicalTx.sourcePosition,
      splits: plannedSplits,
      provenance,
    });
    transactionsCreated += 1;
    const matchEntry = {
      sourceSystem: canonical.sourceSystem,
      sourceFormat: canonical.sourceFormat,
      sourceRecordIdentity: sourceIdentity,
      transactionId: id,
      importBatchId,
    };
    pending.push(matchEntry);
    pendingMatches.set(contentFingerprint, pending);
  }
  for (const [fingerprint, entries] of pendingMatches) {
    const objId = `${companyId}:${bookId}:${fingerprint}`;
    const prior = existingMatches.get(objId) ?? [];
    const merged = [...prior, ...entries];
    existingMatches.set(objId, merged);
    matchUpdates.set(objId, { matches: merged });
  }

  // Control account sets for subledger linkage.
  const arControlIds = new Set<string>();
  const apControlIds = new Set<string>();
  for (const account of allAccountsByPath.values()) {
    if (account.accountType === "RECEIVABLE") arControlIds.add(account.id);
    if (account.accountType === "PAYABLE") apControlIds.add(account.id);
  }

  interface LookupTransaction {
    id: string;
    num: string | null;
    postDate: string;
    status: string;
    splits: Array<{ accountId: string; value: RationalAmount }>;
  }
  const lookupTransactions: LookupTransaction[] = [];
  for (const existing of existingTransactions) {
    if (String(existing.status) !== "posted") continue;
    lookupTransactions.push({
      id: String(existing.id),
      num: existing.num == null ? null : String(existing.num),
      postDate: String(existing.postDate),
      status: String(existing.status),
      splits: (existing.splits as Array<{ accountId: string; accountPath: string; value: RationalAmount }>).map(
        (split) => ({ accountId: split.accountId, value: split.value }),
      ),
    });
  }
  for (const planned of transactions) {
    if (planned.action !== "create") continue;
    lookupTransactions.push({
      id: planned.id,
      num: planned.num,
      postDate: planned.postDate,
      status: "posted",
      splits: planned.splits.map((split) => ({ accountId: split.accountId, value: split.value })),
    });
  }

  const documents: PlannedDocument[] = [];
  let invoicesImported = 0;
  let billsImported = 0;
  let creditNotesImported = 0;
  let invoicePaymentsImported = 0;
  let invoicesSkipped = 0;
  let billsSkipped = 0;
  let creditNotesMatched = 0;
  let paymentsMatched = 0;
  const documentRecords: Array<{ canonical: CanonicalDocument; planned: PlannedDocument }> = [];

  const allDocuments = [...canonical.invoices, ...canonical.bills];
  if (hasSubledgerTables && allDocuments.length > 0) {
    const existingInvoiceRows = await tx.query(
      `SELECT * FROM invoices WHERE company_id = ${ph(tx, 1)} AND book_id = ${ph(tx, 2)} ORDER BY id`,
      [companyId, bookId] as never[],
    );
    const existingInvoiceById = new Map<string, Record<string, unknown>>();
    const existingInvoiceByIdempotency = new Map<string, Record<string, unknown>>();
    const existingInvoiceByTypeNumber = new Map<string, Record<string, unknown>>();
    for (const row of existingInvoiceRows) {
      existingInvoiceById.set(String(row.id), row);
      if (row.idempotency_key != null) existingInvoiceByIdempotency.set(String(row.idempotency_key), row);
      existingInvoiceByTypeNumber.set(
        `${String(row.doc_type)}|${String(row.number).trim().toLowerCase()}`,
        row,
      );
    }
    const existingCreditNotes: Array<{ row: Record<string, unknown>; provenance: MigrationProvenance | undefined }> = [];
    for (const row of existingInvoiceRows) {
      if (String(row.doc_type) === "credit_note" || String(row.doc_type) === "bill_credit") {
        existingCreditNotes.push({
          row,
          provenance: existingProvenance.get(
            `${companyId}:${bookId}:${String(row.doc_type)}:${String(row.id)}`,
          ),
        });
      }
    }
    for (const doc of allDocuments) {
      const docType = doc.docType;
      const number = doc.number.trim();
      const idempotencyKey = `qb:${canonical.sourceSystem}:doc:${docType}:${number}`;
      const existing = existingInvoiceByIdempotency.get(idempotencyKey);
      const byNumber = existingInvoiceByTypeNumber.get(`${docType}|${number.toLowerCase()}`);
      if (byNumber && (!existing || String(byNumber.id) !== String(existing.id))) {
        throw new AccountingError(
          "E_CONFLICT",
          `${docType} "${number}" already exists with a different QuickBooks identity`,
          {
            reason: "subledger_identity_conflict",
            docType,
            number,
            existingInvoiceId: String(byNumber.id),
          },
        );
      }
      if (existing) {
        const existingId = String(existing.id);
        const paymentRows = await tx.query(
          `SELECT amount_num, amount_denom FROM invoice_payments WHERE invoice_id = ${ph(tx, 1)} AND company_id = ${ph(tx, 2)} AND book_id = ${ph(tx, 3)}`,
          [existingId, companyId, bookId] as never[],
        );
        let existingPaid: RationalAmount = { num: 0n, denom: 1n };
        for (const row of paymentRows) {
          existingPaid = addRational(existingPaid, {
            num: BigInt(row.amount_num as bigint | number | string),
            denom: BigInt(row.amount_denom as bigint | number | string),
          });
        }
        const linkedCredits = existingCreditNotes.filter((entry) => {
          const provenance = entry.provenance;
          return (
            provenance &&
            String(provenance.parentInvoiceId ?? "") === existingId &&
            String(provenance.parentNumber ?? number) === number
          );
        });
        let existingCredits: RationalAmount = { num: 0n, denom: 1n };
        for (const entry of linkedCredits) {
          existingCredits = addRational(existingCredits, {
            num: BigInt(entry.row.total_num as bigint | number | string),
            denom: BigInt(entry.row.total_denom as bigint | number | string),
          });
        }
        const existingOriginal: RationalAmount = {
          num: BigInt(existing.total_num as bigint | number | string),
          denom: BigInt(existing.total_denom as bigint | number | string),
        };
        const existingRemaining = addRational(
          addRational(existingOriginal, { num: -existingPaid.num, denom: existingPaid.denom }),
          { num: -existingCredits.num, denom: existingCredits.denom },
        );
        const matches =
          rationalEquals(existingOriginal, doc.originalAmount) &&
          rationalEquals(existingPaid, doc.appliedPayments) &&
          rationalEquals(existingCredits, doc.appliedCredits) &&
          rationalEquals(existingRemaining, doc.remainingBalance);
        if (!matches) {
          throw new AccountingError(
            "E_CONFLICT",
            `${docType} "${number}" conflicts with the existing imported subledger document`,
            {
              reason: "subledger_document_conflict",
              docType,
              number,
              existingInvoiceId: existingId,
              existing: {
                originalAmount: rationalKey(existingOriginal),
                appliedPayments: rationalKey(existingPaid),
                appliedCredits: rationalKey(existingCredits),
                remainingBalance: rationalKey(existingRemaining),
              },
              incoming: {
                originalAmount: rationalKey(doc.originalAmount),
                appliedPayments: rationalKey(doc.appliedPayments),
                appliedCredits: rationalKey(doc.appliedCredits),
                remainingBalance: rationalKey(doc.remainingBalance),
              },
            },
          );
        }
        if (docType === "invoice") invoicesSkipped += 1;
        else billsSkipped += 1;
        skippedDuplicates += 0; // duplicate transaction count is tracked separately
        const existingPaymentsCount = paymentRows.length;
        const existingCreditsCount = linkedCredits.length;
        paymentsMatched += doc.appliedPayments.num > 0n ? existingPaymentsCount : 0;
        creditNotesMatched += doc.appliedCredits.num > 0n ? existingCreditsCount : 0;
        const planned: PlannedDocument = {
          action: "replay",
          docType,
          number,
          id: existingId,
          existingId,
          partyName: doc.partyName,
          contactId: String(existing.contact_id),
          contactType: String(existing.contact_type) as "customer" | "vendor",
          issueDate: String(existing.issue_date),
          dueDate: String(existing.due_date),
          currencyId: String(existing.currency_id),
          accountId: "",
          memo: doc.memo,
          subtotal: normalizeRational({
            num: BigInt(existing.subtotal_num as bigint | number | string),
            denom: BigInt(existing.subtotal_denom as bigint | number | string),
          }),
          tax: normalizeRational({
            num: BigInt(existing.tax_num as bigint | number | string),
            denom: BigInt(existing.tax_denom as bigint | number | string),
          }),
          originalAmount: doc.originalAmount,
          appliedPayments: doc.appliedPayments,
          paymentRef: doc.paymentRef,
          appliedCredits: doc.appliedCredits,
          creditRef: doc.creditRef,
          remainingBalance: doc.remainingBalance,
          status: "posted",
          glTxId: String(existing.gl_tx_id ?? ""),
          idempotencyKey,
          createdAt: String(existing.created_at),
          sourceIdentity: idempotencyKey,
          sourceFingerprint: sha256Hex(canonicalJson(doc)),
          sourcePosition: doc.sourcePosition,
          payments: [],
          existingPaymentsMatched: existingPaymentsCount,
          existingCreditNotesMatched: existingCreditsCount,
        };
        documents.push(planned);
        documentRecords.push({ canonical: doc, planned });
        continue;
      }

      // New document: deterministic GL linkage.
      const numberLower = number.toLowerCase();
      const controlIds = docType === "invoice" ? arControlIds : apControlIds;
      const linkedCandidates = lookupTransactions.filter((candidate) => {
        if (candidate.status !== "posted") return false;
        if (!candidate.num || candidate.num.trim().toLowerCase() !== numberLower) return false;
        return candidate.splits.some(
          (split) =>
            controlIds.has(split.accountId) &&
            (docType === "invoice" ? split.value.num > 0n : split.value.num < 0n),
        );
      });
      const uniqueLinked = new Map(linkedCandidates.map((candidate) => [candidate.id, candidate]));
      if (uniqueLinked.size !== 1) {
        throw importError(`${docType} "${number}" could not be linked to a unique posted GL transaction`, {
          reason: "unlinked_subledger_gl_tx",
          docType,
          number,
          candidates: [...uniqueLinked.keys()],
        });
      }
      const linkedTx = [...uniqueLinked.values()][0]!;
      const contactType: "customer" | "vendor" = docType === "invoice" ? "customer" : "vendor";
      const party = partyByKey.get(`${contactType}:${normalizeContactName(doc.partyName)}`);
      if (!party) {
        throw importError(`${docType} "${number}" references unknown ${contactType} "${doc.partyName}"`, {
          reason: "unlinked_subledger_contact",
          docType,
          number,
          partyName: doc.partyName,
        });
      }
      const account = allAccountsByPath.get(normalizeAccountPath(doc.accountPath));
      if (!account) {
        throw importError(`${docType} "${number}" references unknown account "${doc.accountPath}"`, {
          reason: "unlinked_subledger_account",
          docType,
          number,
          accountPath: doc.accountPath,
        });
      }
      const subtotal: RationalAmount = {
        num: doc.originalAmount.num - doc.taxAmount.num,
        denom: doc.originalAmount.denom,
      };
      // Normalize exact subtraction via rational helper for mixed denominators.
      const subtotalExact = addRational(doc.originalAmount, {
        num: -doc.taxAmount.num,
        denom: doc.taxAmount.denom,
      });
      void subtotal;
      const invoiceId = newId();
      const status = doc.status === "open" ? "posted" : doc.status;
      const docFingerprint = sha256Hex(
        canonicalJson({
          docType,
          number,
          partyName: doc.partyName,
          issueDate: doc.issueDate,
          dueDate: doc.dueDate,
          accountPath: doc.accountPath,
          originalAmount: rationalKey(doc.originalAmount),
          taxAmount: rationalKey(doc.taxAmount),
          appliedPayments: rationalKey(doc.appliedPayments),
          appliedCredits: rationalKey(doc.appliedCredits),
          remainingBalance: rationalKey(doc.remainingBalance),
          status: doc.status,
          memo: doc.memo,
        }),
      );
      const docProvenance: MigrationProvenance = {
        companyId,
        bookId,
        sourceSystem: canonical.sourceSystem,
        sourceFormat: canonical.sourceFormat,
        migrationSourceId: canonical.migrationSourceId,
        sourceFileHash: canonical.sourceFileHash,
        sourceRecordIdentity: idempotencyKey,
        sourceRecordFingerprint: docFingerprint,
        importBatchId,
        importTimestamp,
        canonicalizationVersion: CANONICALIZATION_VERSION,
        mappingVersion: MAPPING_VERSION,
        detectedEncoding: canonical.detectedEncoding,
      };
      const plannedPayments: PlannedPayment[] = [];
      if (doc.appliedPayments.num > 0n) {
        const refs = (doc.paymentRef ?? "")
          .split(";")
          .map((ref) => ref.trim())
          .filter(Boolean);
        if (refs.length === 0) {
          throw importError(`${docType} "${number}" requires Payment Ref values`, {
            reason: "unlinked_payment_gl_tx",
          });
        }
        let paymentSum: RationalAmount = { num: 0n, denom: 1n };
        for (const ref of refs) {
          const refLower = ref.toLowerCase();
          const matched = lookupTransactions.filter((candidate) => {
            if (!candidate.num || candidate.num.trim().toLowerCase() !== refLower) return false;
            return candidate.splits.some(
              (split) =>
                controlIds.has(split.accountId) &&
                (docType === "invoice" ? split.value.num < 0n : split.value.num > 0n),
            );
          });
          const uniqueMatched = [...new Map(matched.map((candidate) => [candidate.id, candidate])).values()];
          if (uniqueMatched.length !== 1) {
            throw importError(`${docType} "${number}" payment ref "${ref}" could not be uniquely linked`, {
              reason: "unlinked_payment_gl_tx",
              docType,
              number,
              paymentRef: ref,
            });
          }
          const paymentTx = uniqueMatched[0]!;
          let controlNet: RationalAmount = { num: 0n, denom: 1n };
          for (const split of paymentTx.splits) {
            if (controlIds.has(split.accountId)) controlNet = addRational(controlNet, split.value);
          }
          const magnitude: RationalAmount =
            controlNet.num < 0n
              ? { num: -controlNet.num, denom: controlNet.denom }
              : controlNet;
          if (magnitude.num <= 0n) {
            throw importError(`${docType} "${number}" payment ref "${ref}" has no control-account value`, {
              reason: "unlinked_payment_gl_tx",
            });
          }
          paymentSum = addRational(paymentSum, magnitude);
          const paymentIdentity = `qb:${canonical.sourceSystem}:pay:${docType}:${number}:${paymentTx.id}`;
          const paymentFingerprint = sha256Hex(
            canonicalJson({
              docType,
              number,
              reference: ref,
              glTxId: paymentTx.id,
              amount: rationalKey(magnitude),
            }),
          );
          const paymentProvenance: MigrationProvenance = {
            companyId,
            bookId,
            sourceSystem: canonical.sourceSystem,
            sourceFormat: canonical.sourceFormat,
            migrationSourceId: canonical.migrationSourceId,
            sourceFileHash: canonical.sourceFileHash,
            sourceRecordIdentity: paymentIdentity,
            sourceRecordFingerprint: paymentFingerprint,
            importBatchId,
            importTimestamp,
            canonicalizationVersion: CANONICALIZATION_VERSION,
            mappingVersion: MAPPING_VERSION,
            detectedEncoding: canonical.detectedEncoding,
          };
          plannedPayments.push({
            id: newId(),
            invoiceId,
            paymentDate: paymentTx.postDate,
            amount: magnitude,
            method: "quickbooks_import",
            reference: ref,
            glTxId: paymentTx.id,
            idempotencyKey: paymentIdentity,
            createdAt: importTimestamp,
            sourceIdentity: paymentIdentity,
            sourceFingerprint: paymentFingerprint,
            provenance: paymentProvenance,
          });
        }
        if (!rationalEquals(paymentSum, doc.appliedPayments)) {
          throw importError(`${docType} "${number}" applied payments do not match linked GL payment transactions`, {
            reason: "unlinked_payment_gl_tx",
            expected: rationalKey(doc.appliedPayments),
            actual: rationalKey(paymentSum),
          });
        }
      }
      let creditNote: PlannedCreditNote | undefined;
      if (doc.appliedCredits.num > 0n) {
        const creditRef = (doc.creditRef ?? "").trim();
        if (!creditRef) {
          throw importError(`${docType} "${number}" requires Credit Ref for applied credits`, {
            reason: "unlinked_credit_gl_tx",
          });
        }
        const creditDocType: "credit_note" | "bill_credit" = docType === "invoice" ? "credit_note" : "bill_credit";
        const creditRefLower = creditRef.toLowerCase();
        const matchedCredits = lookupTransactions.filter((candidate) => {
          if (!candidate.num || candidate.num.trim().toLowerCase() !== creditRefLower) return false;
          return candidate.splits.some(
            (split) =>
              controlIds.has(split.accountId) &&
              (creditDocType === "credit_note" ? split.value.num < 0n : split.value.num > 0n),
          );
        });
        const uniqueCredits = [...new Map(matchedCredits.map((candidate) => [candidate.id, candidate])).values()];
        if (uniqueCredits.length !== 1) {
          throw importError(`${docType} "${number}" credit ref "${creditRef}" could not be uniquely linked`, {
            reason: "unlinked_credit_gl_tx",
            creditRef,
          });
        }
        const creditTx = uniqueCredits[0]!;
        let controlNet: RationalAmount = { num: 0n, denom: 1n };
        for (const split of creditTx.splits) {
          if (controlIds.has(split.accountId)) controlNet = addRational(controlNet, split.value);
        }
        const controlMagnitude: RationalAmount =
          controlNet.num < 0n ? { num: -controlNet.num, denom: controlNet.denom } : controlNet;
        if (!rationalEquals(controlMagnitude, doc.appliedCredits)) {
          throw importError(`${docType} "${number}" credit ref "${creditRef}" control amount does not match applied credits`, {
            reason: "ambiguous_credit_memo_splits",
            expected: rationalKey(doc.appliedCredits),
            actual: rationalKey(controlMagnitude),
          });
        }
        let creditTax: RationalAmount = { num: 0n, denom: 1n };
        const remainingSplits: Array<{ accountId: string; magnitude: RationalAmount }> = [];
        for (const split of creditTx.splits) {
          if (controlIds.has(split.accountId)) continue;
          if (split.value.num === 0n) continue;
          const accountInfo = allAccountsById.get(split.accountId);
          const accountType = accountInfo?.accountType ?? "";
          const accountName = accountInfo?.fullPath ?? "";
          const expectedPositive = creditDocType === "credit_note";
          if (expectedPositive ? split.value.num < 0n : split.value.num > 0n) {
            throw importError(`${docType} "${number}" credit memo split has the wrong sign`, {
              reason: "ambiguous_credit_memo_splits",
              accountId: split.accountId,
            });
          }
          const magnitude: RationalAmount = {
            num: split.value.num < 0n ? -split.value.num : split.value.num,
            denom: split.value.denom,
          };
          if (accountType === "LIABILITY" && /tax/i.test(accountName)) {
            creditTax = addRational(creditTax, magnitude);
          } else if (["INCOME", "EXPENSE", "ASSET"].includes(accountType)) {
            remainingSplits.push({ accountId: split.accountId, magnitude });
          } else {
            throw importError(`${docType} "${number}" credit memo has an unsupported non-control split type`, {
              reason: "ambiguous_credit_memo_splits",
              accountId: split.accountId,
              accountType,
            });
          }
        }
        if (remainingSplits.length !== 1) {
          throw importError(`${docType} "${number}" credit memo must have exactly one revenue/expense line`, {
            reason: "ambiguous_credit_memo_splits",
            count: remainingSplits.length,
          });
        }
        const creditSubtotal = remainingSplits[0]!.magnitude;
        if (!rationalEquals(addRational(creditSubtotal, creditTax), doc.appliedCredits)) {
          throw importError(`${docType} "${number}" credit memo subtotal and tax do not equal applied credits`, {
            reason: "ambiguous_credit_memo_splits",
            subtotal: rationalKey(creditSubtotal),
            tax: rationalKey(creditTax),
            expected: rationalKey(doc.appliedCredits),
          });
        }
        const creditIdempotencyKey = `qb:${canonical.sourceSystem}:doc:${creditDocType}:${creditRef}`;
        const existingCredit = existingInvoiceByIdempotency.get(creditIdempotencyKey);
        const existingCreditByNumber = existingInvoiceByTypeNumber.get(
          `${creditDocType}|${creditRef.toLowerCase()}`,
        );
        if (existingCredit || existingCreditByNumber) {
          throw new AccountingError(
            "E_CONFLICT",
            `${creditDocType} "${creditRef}" already exists for a new parent document`,
            { reason: "credit_note_conflict", creditRef, docType, number },
          );
        }
        const creditIdentity = creditIdempotencyKey;
        const creditFingerprint = sha256Hex(
          canonicalJson({
            docType: creditDocType,
            number: creditRef,
            parentDocType: docType,
            parentNumber: number,
            subtotal: rationalKey(creditSubtotal),
            tax: rationalKey(creditTax),
            total: rationalKey(doc.appliedCredits),
            glTxId: creditTx.id,
          }),
        );
        const creditProvenance: MigrationProvenance = {
          companyId,
          bookId,
          sourceSystem: canonical.sourceSystem,
          sourceFormat: canonical.sourceFormat,
          migrationSourceId: canonical.migrationSourceId,
          sourceFileHash: canonical.sourceFileHash,
          sourceRecordIdentity: creditIdentity,
          sourceRecordFingerprint: creditFingerprint,
          importBatchId,
          importTimestamp,
          canonicalizationVersion: CANONICALIZATION_VERSION,
          mappingVersion: MAPPING_VERSION,
          detectedEncoding: canonical.detectedEncoding,
          parentDocType: docType,
          parentNumber: number,
          parentInvoiceId: invoiceId,
          creditRef,
        };
        creditNote = {
          id: newId(),
          docType: creditDocType,
          number: creditRef,
          contactType,
          contactId: party.id,
          issueDate: creditTx.postDate,
          dueDate: creditTx.postDate,
          currencyId: baseCurrency.id,
          memo: `Credit applied to ${number}`,
          subtotal: creditSubtotal,
          tax: creditTax,
          total: doc.appliedCredits,
          glTxId: creditTx.id,
          idempotencyKey: creditIdempotencyKey,
          createdAt: importTimestamp,
          entryAccountId: remainingSplits[0]!.accountId,
          provenance: creditProvenance,
          sourceIdentity: creditIdentity,
          sourceFingerprint: creditFingerprint,
        };
      }
      const planned: PlannedDocument = {
        action: "create",
        docType,
        number,
        id: invoiceId,
        partyName: doc.partyName,
        contactId: party.id,
        contactType,
        issueDate: doc.issueDate,
        dueDate: doc.dueDate,
        currencyId: baseCurrency.id,
        accountId: account.id,
        memo: doc.memo,
        subtotal: subtotalExact,
        tax: doc.taxAmount,
        originalAmount: doc.originalAmount,
        appliedPayments: doc.appliedPayments,
        paymentRef: doc.paymentRef,
        appliedCredits: doc.appliedCredits,
        creditRef: doc.creditRef,
        remainingBalance: doc.remainingBalance,
        status,
        glTxId: linkedTx.id,
        idempotencyKey,
        createdAt: importTimestamp,
        provenance: docProvenance,
        sourceIdentity: idempotencyKey,
        sourceFingerprint: docFingerprint,
        sourcePosition: doc.sourcePosition,
        payments: plannedPayments,
        ...(creditNote ? { creditNote } : {}),
      };
      documents.push(planned);
      documentRecords.push({ canonical: doc, planned });
      if (docType === "invoice") invoicesImported += 1;
      else billsImported += 1;
      if (creditNote) creditNotesImported += 1;
      invoicePaymentsImported += plannedPayments.length;
      void status;
    }
  }

  const provenanceRecords: Array<{ entityKind: string; entityId: string; provenance: MigrationProvenance }> = [];
  for (const account of accounts) {
    if (account.action !== "create") continue;
    provenanceRecords.push({
      entityKind: "account",
      entityId: account.id,
      provenance: {
        companyId,
        bookId,
        sourceSystem: canonical.sourceSystem,
        sourceFormat: canonical.sourceFormat,
        migrationSourceId: canonical.migrationSourceId,
        sourceFileHash: canonical.sourceFileHash,
        sourceRecordIdentity: account.sourceIdentity,
        sourceRecordFingerprint: account.sourceFingerprint,
        importBatchId,
        importTimestamp,
        canonicalizationVersion: CANONICALIZATION_VERSION,
        mappingVersion: MAPPING_VERSION,
        detectedEncoding: canonical.detectedEncoding,
        implicitParent: account.implicit,
      },
    });
  }
  for (const party of [...customers, ...vendors]) {
    if (party.action !== "create") continue;
    provenanceRecords.push({
      entityKind: party.kind,
      entityId: party.id,
      provenance: {
        companyId,
        bookId,
        sourceSystem: canonical.sourceSystem,
        sourceFormat: canonical.sourceFormat,
        migrationSourceId: canonical.migrationSourceId,
        sourceFileHash: canonical.sourceFileHash,
        sourceRecordIdentity: party.sourceIdentity,
        sourceRecordFingerprint: party.sourceFingerprint,
        importBatchId,
        importTimestamp,
        canonicalizationVersion: CANONICALIZATION_VERSION,
        mappingVersion: MAPPING_VERSION,
        detectedEncoding: canonical.detectedEncoding,
      },
    });
  }
  for (const transaction of transactions) {
    if (transaction.action !== "create" || !transaction.provenance) continue;
    provenanceRecords.push({
      entityKind: "transaction",
      entityId: transaction.id,
      provenance: transaction.provenance,
    });
  }
  for (const document of documents) {
    if (document.action !== "create" || !document.provenance) continue;
    provenanceRecords.push({
      entityKind: document.docType,
      entityId: document.id,
      provenance: document.provenance,
    });
    for (const payment of document.payments) {
      provenanceRecords.push({
        entityKind: "invoice_payment",
        entityId: payment.id,
        provenance: payment.provenance,
      });
    }
    if (document.creditNote) {
      provenanceRecords.push({
        entityKind: document.creditNote.docType,
        entityId: document.creditNote.id,
        provenance: document.creditNote.provenance,
      });
    }
  }

  const legacyAdjustments = [...(options.legacyAdjustments ?? [])];
  const legacyAmounts: { ar: RationalAmount; ap: RationalAmount } = {
    ar: { num: 0n, denom: 1n },
    ap: { num: 0n, denom: 1n },
  };
  for (const adjustment of legacyAdjustments) {
    if (adjustment.ledgerSide !== "ar" && adjustment.ledgerSide !== "ap") {
      throw new AccountingError("E_CLI_ARGS", "legacyAdjustments ledgerSide must be ar or ap");
    }
    const amount = parseQbAmount(String(adjustment.amount ?? ""), "legacyAdjustments amount");
    if (amount.num < 0n) throw new AccountingError("E_CLI_ARGS", "legacyAdjustments amount must be non-negative");
    legacyAmounts[adjustment.ledgerSide] = addRational(legacyAmounts[adjustment.ledgerSide], amount);
  }

  let trialBalanceReference: CanonicalTrialBalanceReference | null = canonical.trialBalanceReference;
  let trialBalanceRows: readonly CanonicalTrialBalanceRow[] = canonical.trialBalanceRows;
  if (options.trialBalanceReference) {
    trialBalanceReference = {
      asOfDate: options.trialBalanceReference.asOfDate ?? trialBalanceReference?.asOfDate ?? "",
      accountingBasis:
        options.trialBalanceReference.accountingBasis ?? trialBalanceReference?.accountingBasis ?? "accrual",
      currency: options.trialBalanceReference.currency ?? trialBalanceReference?.currency ?? baseCurrency.mnemonic,
    };
    if (!trialBalanceReference.asOfDate) {
      throw new AccountingError("E_CLI_ARGS", "trialBalanceReference.asOfDate is required when passing trialBalanceReference");
    }
    if (options.trialBalanceReference.rows) {
      trialBalanceRows = options.trialBalanceReference.rows.map((row) => ({
        accountPath: row.accountPath,
        debit:
          typeof row.debit === "string"
            ? parseQbAmount(row.debit, "trialBalanceReference debit")
            : row.debit,
        credit:
          typeof row.credit === "string"
            ? parseQbAmount(row.credit, "trialBalanceReference credit")
            : row.credit,
      }));
    }
  }
  let preExistingActivityThroughAsOf = false;
  if (trialBalanceReference) {
    const preRows = await tx.query(
      `SELECT COUNT(*) AS cnt FROM transactions WHERE company_id = ${ph(tx, 1)} AND book_id = ${ph(tx, 2)} AND status = 'posted' AND post_date <= ${ph(tx, 3)}`,
      [companyId, bookId, trialBalanceReference.asOfDate] as never[],
    );
    preExistingActivityThroughAsOf = Number(preRows[0]?.cnt ?? 0) > 0;
  }

  const parsedCounts: Record<string, number> = {
    accounts: canonical.accounts.length,
    customers: hasSubledgerTables ? customerList.length : 0,
    vendors: hasSubledgerTables ? vendorList.length : 0,
    transactions: canonical.transactions.length,
    invoices: hasSubledgerTables && canonical.sawInvoicesFile ? canonical.invoices.length : 0,
    bills: hasSubledgerTables && canonical.sawBillsFile ? canonical.bills.length : 0,
    creditNotes: hasSubledgerTables
      ? allDocuments.filter((doc) => doc.appliedCredits.num > 0n).length
      : 0,
    payments: hasSubledgerTables
      ? allDocuments.reduce((total, doc) => {
          if (doc.appliedPayments.num <= 0n) return total;
          return total + (doc.paymentRef ?? "").split(";").map((ref) => ref.trim()).filter(Boolean).length;
        }, 0)
      : 0,
  };
  const counts: Record<string, number> = {
    accountsCreated,
    accountsMatched,
    implicitParentAccounts,
    customersCreated,
    customersMatched,
    vendorsCreated,
    vendorsMatched,
    transactionsCreated,
    transactionsSkipped,
    invoicesImported,
    billsImported,
    invoicesSkipped,
    billsSkipped,
    creditNotesImported,
    creditNotesMatched,
    invoicePaymentsImported,
    paymentsMatched,
    skippedDuplicates,
  };
  const sourceDebitVolume = sumRationals(sourceDebitParts);
  const sourceMinPostDate = sourceDates.length > 0 ? [...sourceDates].sort()[0]! : null;
  const sourceMaxPostDate = sourceDates.length > 0 ? [...sourceDates].sort().at(-1)! : null;

  return {
    companyId,
    bookId,
    sourceSystem: canonical.sourceSystem,
    sourceFormat: canonical.sourceFormat,
    sourceFileHash: canonical.sourceFileHash,
    migrationSourceId: canonical.migrationSourceId,
    detectedEncoding: canonical.detectedEncoding,
    importBatchId,
    importTimestamp,
    dryRun,
    planFingerprint,
    dbStateFingerprint,
    baseCurrency,
    hasSubledgerTables,
    warnings,
    source: canonical,
    trialBalanceReference,
    trialBalanceRows,
    requireFullPeriodCoverage: options.requireFullPeriodCoverage === true,
    legacyAdjustments,
    legacyAmounts,
    accounts,
    accountByPath,
    allAccountsByPath,
    allAccountsById,
    customers,
    vendors,
    partyByKey,
    transactions,
    documents,
    matchUpdates,
    provenanceRecords,
    parsedCounts,
    counts,
    sourceDebitVolume,
    sourceMinPostDate,
    sourceMaxPostDate,
    preExistingActivityThroughAsOf,
    sawInvoicesFile: canonical.sawInvoicesFile,
    sawBillsFile: canonical.sawBillsFile,
    trialBalanceState: { asOfDate: trialBalanceReference?.asOfDate ?? null },
  };
}

interface CommitContext {
  plan: MigrationPlan;
  tx: Executor;
}

async function insertAccountRows(tx: Executor, plan: MigrationPlan): Promise<void> {
  for (const account of plan.accounts) {
    if (account.action !== "create") continue;
    const parentId =
      account.segments.length > 1
        ? plan.allAccountsByPath.get(
            normalizeAccountPath(account.segments.slice(0, -1).join(":")),
          )?.id ?? null
        : null;
    await insertRow(tx, "accounts", {
      id: account.id,
      company_id: plan.companyId,
      book_id: plan.bookId,
      code: account.code,
      name: account.leafName,
      account_type: account.accountType,
      commodity_id: plan.baseCurrency.id,
      commodity_scu: 100n,
      non_std_scu: boolValue(tx, false),
      parent_id: parentId,
      description: account.description,
      hidden: boolValue(tx, account.hidden),
      placeholder: boolValue(tx, false),
      normal_balance: account.normalBalance,
      archived: boolValue(tx, false),
      version: 1,
      created_at: plan.importTimestamp,
      updated_at: plan.importTimestamp,
    });
  }
}

async function insertPartyRows(tx: Executor, plan: MigrationPlan): Promise<void> {
  for (const customer of plan.customers) {
    if (customer.action !== "create") continue;
    await insertRow(tx, "customers", {
      id: customer.id,
      company_id: plan.companyId,
      book_id: plan.bookId,
      name: customer.name,
      email: customer.email,
      phone: customer.phone,
      billing_address: customer.address,
      currency_id: plan.baseCurrency.id,
      terms_days: 30,
      tax_id: null,
      status: "active",
      version: 1,
      created_at: plan.importTimestamp,
      updated_at: plan.importTimestamp,
    });
  }
  for (const vendor of plan.vendors) {
    if (vendor.action !== "create") continue;
    await insertRow(tx, "vendors", {
      id: vendor.id,
      company_id: plan.companyId,
      book_id: plan.bookId,
      name: vendor.name,
      email: vendor.email,
      phone: vendor.phone,
      address: vendor.address,
      currency_id: plan.baseCurrency.id,
      terms_days: 30,
      is_1099: boolValue(tx, false),
      tax_id: null,
      default_expense_account_id: null,
      status: "active",
      version: 1,
      created_at: plan.importTimestamp,
      updated_at: plan.importTimestamp,
    });
  }
}

async function insertTransactionRows(tx: Executor, plan: MigrationPlan): Promise<void> {
  for (const transaction of plan.transactions) {
    if (transaction.action !== "create") continue;
    await insertRow(tx, "transactions", {
      id: transaction.id,
      company_id: plan.companyId,
      book_id: plan.bookId,
      currency_id: transaction.currencyId,
      num: transaction.num,
      post_date: transaction.postDate,
      enter_date: plan.importTimestamp,
      description: transaction.description,
      status: "posted",
      idempotency_key: transaction.idempotencyKey,
      reverses_tx_id: null,
      created_by: "quickbooks-import",
      last_edited_by: null,
      approved_by: "quickbooks-import",
      posted_by: "quickbooks-import",
      posted_at: plan.importTimestamp,
      period_id: null,
      version: 1,
      created_at: plan.importTimestamp,
      updated_at: plan.importTimestamp,
    });
    for (const split of transaction.splits) {
      await insertRow(tx, "splits", {
        id: split.id,
        company_id: plan.companyId,
        tx_id: transaction.id,
        account_id: split.accountId,
        memo: split.memo,
        action: null,
        reconcile_state: "n",
        reconcile_date: null,
        value_num: split.value.num,
        value_denom: split.value.denom,
        quantity_num: split.value.num,
        quantity_denom: split.value.denom,
        lot_id: null,
        line_order: split.lineOrder,
      });
    }
  }
}

async function insertSubledgerRows(tx: Executor, plan: MigrationPlan): Promise<void> {
  if (!plan.hasSubledgerTables) return;
  for (const document of plan.documents) {
    if (document.action !== "create") continue;
    await insertRow(tx, "invoices", {
      id: document.id,
      company_id: plan.companyId,
      book_id: plan.bookId,
      doc_type: document.docType,
      number: document.number,
      contact_type: document.contactType,
      contact_id: document.contactId,
      issue_date: document.issueDate,
      due_date: document.dueDate,
      currency_id: document.currencyId,
      memo: document.memo,
      subtotal_num: document.subtotal.num,
      subtotal_denom: document.subtotal.denom,
      tax_num: document.tax.num,
      tax_denom: document.tax.denom,
      total_num: document.originalAmount.num,
      total_denom: document.originalAmount.denom,
      status: document.status,
      gl_tx_id: document.glTxId,
      created_by: "quickbooks-import",
      last_edited_by: null,
      approved_by: "quickbooks-import",
      posted_by: "quickbooks-import",
      posted_at: document.issueDate,
      idempotency_key: document.idempotencyKey,
      version: 1,
      created_at: document.createdAt,
      updated_at: document.createdAt,
    });
    await insertRow(tx, "invoice_entries", {
      id: newId(),
      company_id: plan.companyId,
      invoice_id: document.id,
      line_no: 0,
      description: document.memo || document.number,
      account_id: document.accountId,
      quantity_num: 1n,
      quantity_denom: 1n,
      unit_price_num: document.subtotal.num,
      unit_price_denom: document.subtotal.denom,
      amount_num: document.subtotal.num,
      amount_denom: document.subtotal.denom,
      tax_code: null,
      tax_amount_num: document.tax.num,
      tax_amount_denom: document.tax.denom,
      cost_center_id: null,
      job_id: null,
    });
    for (const payment of document.payments) {
      await insertRow(tx, "invoice_payments", {
        id: payment.id,
        company_id: plan.companyId,
        book_id: plan.bookId,
        invoice_id: payment.invoiceId,
        payment_date: payment.paymentDate,
        amount_num: payment.amount.num,
        amount_denom: payment.amount.denom,
        method: payment.method,
        reference: payment.reference,
        batch_id: null,
        gl_tx_id: payment.glTxId,
        idempotency_key: payment.idempotencyKey,
        created_by: "quickbooks-import",
        created_at: payment.createdAt,
      });
    }
    if (document.creditNote) {
      const credit = document.creditNote;
      await insertRow(tx, "invoices", {
        id: credit.id,
        company_id: plan.companyId,
        book_id: plan.bookId,
        doc_type: credit.docType,
        number: credit.number,
        contact_type: credit.contactType,
        contact_id: credit.contactId,
        issue_date: credit.issueDate,
        due_date: credit.dueDate,
        currency_id: credit.currencyId,
        memo: credit.memo,
        subtotal_num: credit.subtotal.num,
        subtotal_denom: credit.subtotal.denom,
        tax_num: credit.tax.num,
        tax_denom: credit.tax.denom,
        total_num: credit.total.num,
        total_denom: credit.total.denom,
        status: "posted",
        gl_tx_id: credit.glTxId,
        created_by: "quickbooks-import",
        last_edited_by: null,
        approved_by: "quickbooks-import",
        posted_by: "quickbooks-import",
        posted_at: credit.issueDate,
        idempotency_key: credit.idempotencyKey,
        version: 1,
        created_at: credit.createdAt,
        updated_at: credit.createdAt,
      });
      await insertRow(tx, "invoice_entries", {
        id: newId(),
        company_id: plan.companyId,
        invoice_id: credit.id,
        line_no: 0,
        description: credit.memo,
        account_id: credit.entryAccountId,
        quantity_num: 1n,
        quantity_denom: 1n,
        unit_price_num: credit.subtotal.num,
        unit_price_denom: credit.subtotal.denom,
        amount_num: credit.subtotal.num,
        amount_denom: credit.subtotal.denom,
        tax_code: null,
        tax_amount_num: credit.tax.num,
        tax_amount_denom: credit.tax.denom,
        cost_center_id: null,
        job_id: null,
      });
    }
  }
}

async function writeMetadataSlot(
  tx: Executor,
  input: { companyId: string; objType: string; objId: string; slotKey: string; slotType: string; json: unknown },
): Promise<void> {
  const existing = await tx.query(
    `SELECT id FROM metadata_slots WHERE company_id = ${ph(tx, 1)} AND obj_type = ${ph(tx, 2)} AND obj_id = ${ph(tx, 3)} AND slot_key = ${ph(tx, 4)} LIMIT 1`,
    [input.companyId, input.objType, input.objId, input.slotKey] as never[],
  );
  if (existing[0]) {
    await tx.execute(
      `UPDATE metadata_slots SET slot_type = ${ph(tx, 1)}, json_val = ${ph(tx, 2)} WHERE id = ${ph(tx, 3)} AND company_id = ${ph(tx, 4)}`,
      [input.slotType, JSON.stringify(input.json), String(existing[0].id), input.companyId] as never[],
    );
    return;
  }
  await insertRow(tx, "metadata_slots", {
    id: newId(),
    company_id: input.companyId,
    obj_type: input.objType,
    obj_id: input.objId,
    slot_key: input.slotKey,
    slot_type: input.slotType,
    int_val: null,
    num_val: null,
    denom_val: null,
    string_val: null,
    json_val: JSON.stringify(input.json),
    guid_val: null,
  });
}

async function writeProvenanceAndMatches(tx: Executor, plan: MigrationPlan): Promise<void> {
  for (const [objId, update] of plan.matchUpdates) {
    await writeMetadataSlot(tx, {
      companyId: plan.companyId,
      objType: "migration_fingerprint",
      objId,
      slotKey: "migration.matches",
      slotType: "json",
      json: { fingerprint: objId.slice(`${plan.companyId}:${plan.bookId}:`.length), matches: update.matches },
    });
  }
  for (const record of plan.provenanceRecords) {
    await writeMetadataSlot(tx, {
      companyId: plan.companyId,
      objType: "migration_provenance",
      objId: `${plan.companyId}:${plan.bookId}:${record.entityKind}:${record.entityId}`,
      slotKey: "migration.provenance",
      slotType: "json",
      json: record.provenance,
    });
  }
}

function wireRational(value: RationalAmount): { num: string; denom: string } {
  const normalized = normalizeRational(value);
  return { num: normalized.num.toString(), denom: normalized.denom.toString() };
}

function normalizeExact(value: RationalAmount): RationalAmount {
  return normalizeRational(value);
}

async function computeAccountBalancesThrough(
  tx: Executor,
  plan: MigrationPlan,
  asOf: string | null,
): Promise<{
  accounts: Array<{ id: string; code: string | null; fullPath: string; accountType: string; value: RationalAmount }>;
}> {
  const accountRows = await tx.query(
    `SELECT * FROM accounts WHERE company_id = ${ph(tx, 1)} AND book_id = ${ph(tx, 2)} ORDER BY COALESCE(code, ''), name, id`,
    [plan.companyId, plan.bookId] as never[],
  );
  const byId = new Map(accountRows.map((row) => [String(row.id), row]));
  const cache = new Map<string, string>();
  const pathFor = (id: string, guard = new Set<string>()): string => {
    const cached = cache.get(id);
    if (cached !== undefined) return cached;
    if (guard.has(id)) return "";
    guard.add(id);
    const row = byId.get(id);
    if (!row) return "";
    const parentId = row.parent_id == null ? null : String(row.parent_id);
    const parent = parentId ? pathFor(parentId, guard) : "";
    const value = parent ? `${parent}:${String(row.name)}` : String(row.name);
    cache.set(id, value);
    return value;
  };
  const params: unknown[] = [plan.companyId, plan.bookId];
  let sql = `SELECT s.account_id, s.value_num, s.value_denom
    FROM splits s JOIN transactions t ON t.id = s.tx_id
    WHERE t.company_id = ${ph(tx, 1)} AND t.book_id = ${ph(tx, 2)} AND t.status = 'posted'`;
  if (asOf) {
    params.push(asOf);
    sql += ` AND t.post_date <= ${ph(tx, params.length)}`;
  }
  const splitRows = await tx.query(sql, params as never[]);
  const totals = new Map<string, RationalAmount>();
  for (const row of splitRows) {
    const accountId = String(row.account_id);
    const value = normalizeRational({
      num: BigInt(row.value_num as bigint | number | string),
      denom: BigInt(row.value_denom as bigint | number | string),
    });
    totals.set(accountId, addRational(totals.get(accountId) ?? { num: 0n, denom: 1n }, value));
  }
  return {
    accounts: accountRows.map((row) => {
      const id = String(row.id);
      return {
        id,
        code: row.code == null ? null : String(row.code),
        fullPath: pathFor(id) || String(row.name),
        accountType: String(row.account_type),
        value: totals.get(id) ?? { num: 0n, denom: 1n },
      };
    }),
  };
}

async function evaluateReconciliation(tx: Executor, plan: MigrationPlan): Promise<{
  reconciliation: ReconciliationReport;
  trialBalancePreview: TrialBalancePreviewRow[];
  excludedAfterAsOfCount: number;
}> {
  const reconciliation: ReconciliationReport = {
    journalBalance: "PASS",
    trialBalance: "NOT_CHECKED",
    accountsReceivable: "NOT_CHECKED",
    accountsPayable: "NOT_CHECKED",
    sourceCompleteness: "PASS",
  };
  let excludedAfterAsOfCount = 0;
  let preview: TrialBalancePreviewRow[] = [];
  const reference = plan.trialBalanceReference;
  if (reference) {
    if (reference.accountingBasis !== "accrual") {
      throw importError("trial-balance reference must use accrual basis", {
        reason: "trial_balance_reference_mismatch",
        accountingBasis: reference.accountingBasis,
      });
    }
    if (reference.currency.toUpperCase() !== plan.baseCurrency.mnemonic.toUpperCase()) {
      throw importError("trial-balance reference currency does not match book currency", {
        reason: "trial_balance_currency_mismatch",
        expected: plan.baseCurrency.mnemonic,
        actual: reference.currency,
      });
    }
    for (const sourceTx of plan.source.transactions) {
      if (sourceTx.postDate > reference.asOfDate) excludedAfterAsOfCount += 1;
    }
    if (plan.requireFullPeriodCoverage && excludedAfterAsOfCount > 0) {
      throw importError("post-asOfDate transactions are present while requireFullPeriodCoverage is set", {
        reason: "post_as_of_transactions",
        excludedAfterAsOfCount,
        asOfDate: reference.asOfDate,
      });
    }
    const balances = await computeAccountBalancesThrough(tx, plan, reference.asOfDate);
    const expected = new Map<string, { debit: RationalAmount; credit: RationalAmount; expectedValue: RationalAmount }>();
    for (const row of plan.trialBalanceRows) {
      expected.set(normalizeAccountPath(row.accountPath), {
        debit: row.debit,
        credit: row.credit,
        expectedValue: addRational(row.debit, { num: -row.credit.num, denom: row.credit.denom }),
      });
    }
    const mismatches: Array<Record<string, unknown>> = [];
    preview = [];
    const seen = new Set<string>();
    for (const account of balances.accounts) {
      const normalized = normalizeAccountPath(account.fullPath);
      seen.add(normalized);
      const expectedRow = expected.get(normalized);
      const value = account.value;
      const debit = value.num > 0n ? value : { num: 0n, denom: 1n };
      const credit = value.num < 0n ? { num: -value.num, denom: value.denom } : { num: 0n, denom: 1n };
      preview.push({
        accountId: account.id,
        code: account.code,
        fullPath: account.fullPath,
        accountType: account.accountType,
        debit: wireRational(debit),
        credit: wireRational(credit),
        balance: wireRational(value),
      });
      if (!expectedRow) {
        if (value.num !== 0n) {
          mismatches.push({
            account: account.fullPath,
            expected: "0/1",
            actual: rationalKey(value),
            issue: "missing_reference_row",
          });
        }
      } else if (!rationalEquals(value, expectedRow.expectedValue)) {
        mismatches.push({
          account: account.fullPath,
          expected: rationalKey(expectedRow.expectedValue),
          actual: rationalKey(value),
        });
      }
    }
    for (const [accountPath, row] of expected) {
      if (seen.has(accountPath)) continue;
      if (row.expectedValue.num !== 0n) {
        mismatches.push({
          account: accountPath,
          expected: rationalKey(row.expectedValue),
          actual: "0/1",
          issue: "reference_account_not_in_book",
        });
      }
    }
    if (mismatches.length > 0) {
      reconciliation.trialBalance = "FAIL";
      throw importError("QuickBooks trial balance reconciliation failed", {
        level: "trialBalance",
        reconciliation,
        mismatches,
      });
    }
    reconciliation.trialBalance = "PASS";
  }

  const cutoff =
    reference?.asOfDate ??
    plan.sourceMaxPostDate ??
    plan.importTimestamp.slice(0, 10);
  const checkAr = plan.hasSubledgerTables && plan.sawInvoicesFile;
  const checkAp = plan.hasSubledgerTables && plan.sawBillsFile;
  if (checkAr || checkAp) {
    const accounts = await tx.query(
      `SELECT * FROM accounts WHERE company_id = ${ph(tx, 1)} AND book_id = ${ph(tx, 2)}`,
      [plan.companyId, plan.bookId] as never[],
    );
    const accountTypeById = new Map(accounts.map((row) => [String(row.id), String(row.account_type)]));
    const controlQuery = async (type: string): Promise<string[]> =>
      accounts.filter((row) => String(row.account_type) === type).map((row) => String(row.id));
    const glBalanceFor = async (type: string): Promise<RationalAmount> => {
      const ids = await controlQuery(type);
      if (ids.length === 0) return { num: 0n, denom: 1n };
      const marks = ids.map((_, index) => ph(tx, index + 4)).join(", ");
      const rows = await tx.query(
        `SELECT s.value_num, s.value_denom FROM splits s JOIN transactions t ON t.id = s.tx_id
          WHERE t.company_id = ${ph(tx, 1)} AND t.book_id = ${ph(tx, 2)} AND t.status = 'posted' AND t.post_date <= ${ph(tx, 3)}
            AND s.account_id IN (${marks})`,
        [plan.companyId, plan.bookId, cutoff, ...ids] as never[],
      );
      let net: RationalAmount = { num: 0n, denom: 1n };
      for (const row of rows) {
        net = addRational(net, {
          num: BigInt(row.value_num as bigint | number | string),
          denom: BigInt(row.value_denom as bigint | number | string),
        });
      }
      if (type === "PAYABLE") return { num: -net.num, denom: net.denom };
      return net;
    };
    const agingFor = async (docType: "invoice" | "bill"): Promise<RationalAmount> => {
      const creditDocType = docType === "invoice" ? "credit_note" : "bill_credit";
      const rows = await tx.query(
        `SELECT i.* FROM invoices i JOIN transactions t ON t.id = i.gl_tx_id
          WHERE i.company_id = ${ph(tx, 1)} AND i.book_id = ${ph(tx, 2)} AND i.doc_type IN (${ph(tx, 3)}, ${ph(tx, 4)})
            AND i.status IN ('posted', 'paid') AND i.issue_date <= ${ph(tx, 5)}
            AND t.company_id = ${ph(tx, 6)} AND t.book_id = ${ph(tx, 7)} AND t.status = 'posted'`,
        [plan.companyId, plan.bookId, docType, creditDocType, cutoff, plan.companyId, plan.bookId] as never[],
      );
      let totalOutstanding: RationalAmount = { num: 0n, denom: 1n };
      for (const row of rows) {
        const invoiceId = String(row.id);
        const total = normalizeRational({
          num: BigInt(row.total_num as bigint | number | string),
          denom: BigInt(row.total_denom as bigint | number | string),
        });
        const paymentRows = await tx.query(
          `SELECT p.amount_num, p.amount_denom FROM invoice_payments p
             JOIN transactions t ON t.id = p.gl_tx_id AND t.company_id = p.company_id AND t.book_id = p.book_id
            WHERE p.invoice_id = ${ph(tx, 1)} AND p.company_id = ${ph(tx, 2)} AND p.book_id = ${ph(tx, 3)}
              AND p.payment_date <= ${ph(tx, 4)} AND t.status = 'posted'`,
          [invoiceId, plan.companyId, plan.bookId, cutoff] as never[],
        );
        let paid: RationalAmount = { num: 0n, denom: 1n };
        for (const payment of paymentRows) {
          paid = addRational(paid, {
            num: BigInt(payment.amount_num as bigint | number | string),
            denom: BigInt(payment.amount_denom as bigint | number | string),
          });
        }
        const open = addRational(total, { num: -paid.num, denom: paid.denom });
        const isCredit = String(row.doc_type) === creditDocType;
        const outstanding = isCredit ? { num: -open.num, denom: open.denom } : open;
        totalOutstanding = addRational(totalOutstanding, outstanding);
      }
      return totalOutstanding;
    };
    if (checkAr) {
      const gl = await glBalanceFor("RECEIVABLE");
      const aging = await agingFor("invoice");
      const expected = addRational(aging, plan.legacyAmounts.ar);
      if (!rationalEquals(gl, expected)) {
        reconciliation.accountsReceivable = "FAIL";
        throw importError("QuickBooks AR control reconciliation failed", {
          level: "accountsReceivable",
          reconciliation,
          glBalance: rationalKey(gl),
          agingOutstanding: rationalKey(aging),
          legacyAdjustments: rationalKey(plan.legacyAmounts.ar),
        });
      }
      reconciliation.accountsReceivable = "PASS";
    }
    if (checkAp) {
      const gl = await glBalanceFor("PAYABLE");
      const aging = await agingFor("bill");
      const expected = addRational(aging, plan.legacyAmounts.ap);
      if (!rationalEquals(gl, expected)) {
        reconciliation.accountsPayable = "FAIL";
        throw importError("QuickBooks AP control reconciliation failed", {
          level: "accountsPayable",
          reconciliation,
          glBalance: rationalKey(gl),
          agingOutstanding: rationalKey(aging),
          legacyAdjustments: rationalKey(plan.legacyAmounts.ap),
        });
      }
      reconciliation.accountsPayable = "PASS";
    }
  }

  // L4 source completeness.
  const counts = plan.counts;
  const parsed = plan.parsedCounts;
  const sourceChecks: Array<Record<string, unknown>> = [];
  const check = (kind: string, imported: number, matched: number, parsedCount: number): void => {
    if (imported + matched !== parsedCount) {
      sourceChecks.push({ kind, imported, matched, parsed: parsedCount });
    }
  };
  check("accounts", counts.accountsCreated ?? 0, counts.accountsMatched ?? 0, parsed.accounts ?? 0);
  check("customers", counts.customersCreated ?? 0, counts.customersMatched ?? 0, parsed.customers ?? 0);
  check("vendors", counts.vendorsCreated ?? 0, counts.vendorsMatched ?? 0, parsed.vendors ?? 0);
  check("transactions", counts.transactionsCreated ?? 0, counts.transactionsSkipped ?? 0, parsed.transactions ?? 0);
  check("invoices", counts.invoicesImported ?? 0, counts.invoicesSkipped ?? 0, parsed.invoices ?? 0);
  check("bills", counts.billsImported ?? 0, counts.billsSkipped ?? 0, parsed.bills ?? 0);
  check(
    "creditNotes",
    counts.creditNotesImported ?? 0,
    counts.creditNotesMatched ?? 0,
    parsed.creditNotes ?? 0,
  );
  check(
    "payments",
    counts.invoicePaymentsImported ?? 0,
    counts.paymentsMatched ?? 0,
    parsed.payments ?? 0,
  );
  if (sourceChecks.length > 0) {
    reconciliation.sourceCompleteness = "FAIL";
    throw importError("QuickBooks source completeness check failed", {
      level: "sourceCompleteness",
      reconciliation,
      checks: sourceChecks,
    });
  }
  const expectedProvenance =
    (counts.accountsCreated ?? 0) +
    (counts.implicitParentAccounts ?? 0) +
    (counts.customersCreated ?? 0) +
    (counts.vendorsCreated ?? 0) +
    (counts.transactionsCreated ?? 0) +
    (counts.invoicesImported ?? 0) +
    (counts.billsImported ?? 0) +
    (counts.creditNotesImported ?? 0) +
    (counts.invoicePaymentsImported ?? 0);
  const provRows = await tx.query(
    `SELECT json_val FROM metadata_slots WHERE company_id = ${ph(tx, 1)} AND obj_type = 'migration_provenance' AND slot_key = 'migration.provenance' AND obj_id LIKE ${ph(tx, 2)}`,
    [plan.companyId, `${plan.companyId}:${plan.bookId}:%`] as never[],
  );
  let batchProvenanceCount = 0;
  for (const row of provRows) {
    const parsedJson = parseJsonColumn(row.json_val) as { importBatchId?: string } | null;
    if (parsedJson?.importBatchId === plan.importBatchId) batchProvenanceCount += 1;
  }
  if (batchProvenanceCount !== expectedProvenance) {
    reconciliation.sourceCompleteness = "FAIL";
    throw importError("QuickBooks provenance completeness check failed", {
      level: "sourceCompleteness",
      reconciliation,
      expectedProvenance,
      actualProvenance: batchProvenanceCount,
    });
  }
  // Debit volume and date range across created + exact-replayed transactions.
  let persistedDebitVolume: RationalAmount = { num: 0n, denom: 1n };
  const persistedDates: string[] = [];
  for (const transaction of plan.transactions) {
    if (transaction.action === "create") {
      persistedDates.push(transaction.postDate);
      for (const split of transaction.splits) {
        if (split.value.num > 0n) persistedDebitVolume = addRational(persistedDebitVolume, split.value);
      }
    } else if (transaction.existingSplits) {
      persistedDates.push(transaction.postDate);
      for (const split of transaction.existingSplits) {
        if (split.value.num > 0n) persistedDebitVolume = addRational(persistedDebitVolume, split.value);
      }
    }
  }
  const persistedMin = persistedDates.length > 0 ? [...persistedDates].sort()[0]! : null;
  const persistedMax = persistedDates.length > 0 ? [...persistedDates].sort().at(-1)! : null;
  if (
    !rationalEquals(persistedDebitVolume, plan.sourceDebitVolume) ||
    persistedMin !== plan.sourceMinPostDate ||
    persistedMax !== plan.sourceMaxPostDate
  ) {
    reconciliation.sourceCompleteness = "FAIL";
    throw importError("QuickBooks transaction volume/date completeness check failed", {
      level: "sourceCompleteness",
      reconciliation,
      expectedDebitVolume: rationalKey(plan.sourceDebitVolume),
      actualDebitVolume: rationalKey(persistedDebitVolume),
      expectedMin: plan.sourceMinPostDate,
      expectedMax: plan.sourceMaxPostDate,
      actualMin: persistedMin,
      actualMax: persistedMax,
    });
  }
  return { reconciliation, trialBalancePreview: preview, excludedAfterAsOfCount };
}

export async function commitQuickBooksPlan(
  tx: Executor,
  plan: MigrationPlan,
): Promise<QuickBooksImportResult> {
  await insertAccountRows(tx, plan);
  await insertPartyRows(tx, plan);
  await insertTransactionRows(tx, plan);
  await insertSubledgerRows(tx, plan);
  await writeProvenanceAndMatches(tx, plan);
  const { reconciliation, trialBalancePreview, excludedAfterAsOfCount } = await evaluateReconciliation(tx, plan);
  const summary = {
    companyId: plan.companyId,
    bookId: plan.bookId,
    sourceSystem: plan.sourceSystem,
    sourceFormat: plan.sourceFormat,
    sourceFileHash: plan.sourceFileHash,
    migrationSourceId: plan.migrationSourceId,
    detectedEncoding: plan.detectedEncoding,
    importBatchId: plan.importBatchId,
    importTimestamp: plan.importTimestamp,
    planFingerprint: plan.planFingerprint,
    dbStateFingerprint: plan.dbStateFingerprint,
    counts: plan.counts,
    parsedCounts: plan.parsedCounts,
    reconciliation,
    trialBalanceReference: plan.trialBalanceReference,
    legacyAdjustments: plan.legacyAdjustments,
    warnings: plan.warnings,
  };
  await writeMetadataSlot(tx, {
    companyId: plan.companyId,
    objType: "migration_batch",
    objId: `${plan.companyId}:${plan.bookId}:${plan.importBatchId}`,
    slotKey: "migration.summary",
    slotType: "json",
    json: summary,
  });
  if (!plan.dryRun && (await tableExistsCatalog(tx, "audit_events"))) {
    await appendAuditEventInTransaction(tx, {
      companyId: plan.companyId,
      actorRole: "quickbooks-import",
      eventType: "quickbooks.import",
      objType: "migration_batch",
      objId: plan.importBatchId,
      summary: {
        bookId: plan.bookId,
        importBatchId: plan.importBatchId,
        sourceFileHash: plan.sourceFileHash,
        planFingerprint: plan.planFingerprint,
        reconciliation,
        counts: plan.counts,
      },
      occurredAt: plan.importTimestamp,
    });
  }
  const counts = plan.counts;
  return {
    format: plan.sourceFormat,
    sourceSystem: plan.sourceSystem,
    migrationSourceId: plan.migrationSourceId,
    sourceFileHash: plan.sourceFileHash,
    detectedEncoding: plan.detectedEncoding,
    bookId: plan.bookId,
    companyId: plan.companyId,
    dryRun: plan.dryRun,
    planFingerprint: plan.planFingerprint,
    importBatchId: plan.importBatchId,
    accountsCreated: counts.accountsCreated ?? 0,
    accountsMatched: counts.accountsMatched ?? 0,
    implicitParentAccounts: counts.implicitParentAccounts ?? 0,
    customersCreated: counts.customersCreated ?? 0,
    customersMatched: counts.customersMatched ?? 0,
    vendorsCreated: counts.vendorsCreated ?? 0,
    vendorsMatched: counts.vendorsMatched ?? 0,
    transactionsCreated: counts.transactionsCreated ?? 0,
    transactionsSkipped: counts.transactionsSkipped ?? 0,
    invoicesImported: counts.invoicesImported ?? 0,
    billsImported: counts.billsImported ?? 0,
    creditNotesImported: counts.creditNotesImported ?? 0,
    invoicePaymentsImported: counts.invoicePaymentsImported ?? 0,
    skippedDuplicates: counts.skippedDuplicates ?? 0,
    reconciliation,
    trialBalancePreview,
    trialBalanceReference: plan.trialBalanceReference,
    excludedAfterAsOfCount,
    includedPreExistingBookActivity: plan.preExistingActivityThroughAsOf,
    warnings: plan.warnings,
    legacyAdjustments: plan.legacyAdjustments,
    persistedProvenanceCount: plan.provenanceRecords.length,
    counts,
  };
}
