// SPDX-License-Identifier: MIT
// Perpetual inventory store: exact BigInt WAC + Specific-ID serialized
// equipment, conditional optimistic concurrency, derived idempotency keys,
// perpetual COGS/asset/shrinkage GL postings, cost-preserving transfers and
// the cross-module InventoryPort surface.

import { randomUUID } from "node:crypto";
import type { StoreDriver, StoreTransaction } from "@shing.wong/sure-store";
import { AccountingError } from "./errors.js";
import {
  ONE,
  ZERO,
  abs,
  add,
  compare,
  div,
  equal,
  formatMoney,
  formatQuantity,
  isInteger,
  minRat,
  mul,
  neg,
  parseNonNegativeRat,
  parsePositiveRat,
  parseRat,
  roundHalfEvenCents,
  sub,
  toIntegerBigInt,
  wireRat,
  type Rat,
} from "./rational.js";
import {
  assertIsoDate,
  boolParam,
  engineOf,
  enumValue,
  insertRow,
  isUniqueViolation,
  newId,
  optionalBoolean,
  optionalText,
  ph,
  readBool,
  requiredText,
  tableExists,
  toBigInt,
  type Executor,
} from "./sql.js";

export interface InventoryExecutionContext {
  readonly tx: StoreTransaction;
  readonly companyId: string;
  readonly bookId: string;
  readonly actorId: string | null;
  readonly idempotencyKey?: string;
  readonly operationId: string;
  readonly now: Date;
}

export interface InventoryAccountingStorePort {
  createTransactionInTransaction(
    tx: StoreTransaction,
    input: any,
    options?: { wormSchema?: boolean },
  ): Promise<{ id: string; status: string }>;
  hasWormSchema?: () => Promise<boolean>;
  flushStrictWorm?: (companyId: string, bookId: string) => Promise<void>;
}

export interface InventoryStoreOptions {
  readonly driver: StoreDriver;
  readonly accountingStore?: InventoryAccountingStorePort | null;
  readonly store?: InventoryAccountingStorePort | null;
  readonly wormSchema?: boolean;
}

export interface InventoryMutationOptions {
  readonly wormSchema?: boolean;
}

export interface InventoryScope {
  readonly companyId?: string;
  readonly bookId: string;
}

export interface InventoryLocationRecord {
  readonly id: string;
  readonly companyId: string;
  readonly bookId: string;
  readonly code: string;
  readonly name: string;
  readonly locationType: "warehouse" | "store" | "restaurant" | "truck";
  readonly costCenterId: string | null;
  readonly active: boolean;
  readonly version: number;
}

export interface InventoryItemRecord {
  readonly id: string;
  readonly companyId: string;
  readonly bookId: string;
  readonly sku: string;
  readonly name: string;
  readonly description: string | null;
  readonly itemType: "equipment" | "part" | "retail" | "consumable";
  readonly uom: string;
  readonly costingMethod: "wac" | "specific_id";
  readonly trackSerials: boolean;
  readonly defaultCost: Rat;
  readonly unitPrice: Rat;
  readonly reorderPoint: Rat;
  readonly reorderQty: Rat;
  readonly assetAccountId: string;
  readonly cogsAccountId: string;
  readonly revenueAccountId: string | null;
  readonly preferredVendorId: string | null;
  readonly active: boolean;
  readonly version: number;
}

export interface InventoryStockRecord {
  readonly id: string;
  readonly companyId: string;
  readonly bookId: string;
  readonly itemId: string;
  readonly locationId: string;
  readonly qtyOnHand: Rat;
  readonly qtyReserved: Rat;
  readonly available: Rat;
  readonly totalCost: Rat;
  readonly version: number;
  readonly updatedAt: string;
}

export interface InventorySerialRecord {
  readonly id: string;
  readonly companyId: string;
  readonly bookId: string;
  readonly itemId: string;
  readonly serialNumber: string;
  readonly locationId: string;
  readonly unitCost: Rat;
  readonly status: "in_stock" | "reserved" | "issued" | "returned";
  readonly reservedProposalId: string | null;
  readonly jobId: string | null;
  readonly issuedInvoiceId: string | null;
  readonly version: number;
}

export interface InventoryMovementRecord {
  readonly id: string;
  readonly companyId: string;
  readonly bookId: string;
  readonly movementDate: string;
  readonly movementType:
    | "receipt"
    | "issue"
    | "transfer_out"
    | "transfer_in"
    | "adjustment"
    | "reservation"
    | "release";
  readonly itemId: string;
  readonly locationId: string;
  readonly serialId: string | null;
  readonly qtyDelta: Rat;
  readonly unitCost: Rat;
  readonly totalCost: Rat;
  readonly sourceType: string | null;
  readonly sourceId: string | null;
  readonly jobId: string | null;
  readonly costCenterId: string | null;
  readonly glTxId: string | null;
  readonly idempotencyKey: string | null;
  readonly createdBy: string | null;
  readonly memo: string | null;
  readonly createdAt: string;
}

export interface InventoryCountLineRecord {
  readonly id: string;
  readonly companyId: string;
  readonly countId: string;
  readonly itemId: string;
  readonly expectedQty: Rat;
  readonly countedQty: Rat;
  readonly varianceQty: Rat;
  readonly varianceCost: Rat;
  readonly memo: string | null;
}

export interface InventoryCountRecord {
  readonly id: string;
  readonly companyId: string;
  readonly bookId: string;
  readonly locationId: string;
  readonly countDate: string;
  readonly reason: "cycle_count" | "waste" | "shrinkage" | "damage" | "opening";
  readonly status: "draft" | "approved" | "posted" | "voided";
  readonly varianceCost: Rat;
  readonly expenseAccountId: string;
  readonly glTxId: string | null;
  readonly createdBy: string | null;
  readonly approvedBy: string | null;
  readonly postedBy: string | null;
  readonly memo: string | null;
  readonly version: number;
  readonly lines?: readonly InventoryCountLineRecord[];
}

export interface InventoryGlResult {
  readonly id: string;
  readonly status: string;
}

export interface ReceiveStockInput {
  readonly id?: string;
  readonly companyId?: string;
  readonly bookId?: string;
  readonly itemId: string;
  readonly locationId: string;
  readonly movementDate: string;
  readonly quantity?: unknown;
  readonly unitCost?: unknown;
  readonly offsetAccountId?: string | null;
  readonly serialNumbers?: string | readonly string[] | null;
  readonly memo?: string | null;
  readonly createdBy?: string | null;
}

export interface TransferStockInput {
  readonly companyId?: string;
  readonly bookId?: string;
  readonly itemId: string;
  readonly fromLocationId?: string;
  readonly toLocationId?: string;
  readonly locationId?: string;
  readonly movementDate: string;
  readonly quantity?: unknown;
  readonly serialId?: string | null;
  readonly serialNumber?: string | null;
  readonly memo?: string | null;
}

export interface IssueStockInput {
  readonly companyId?: string;
  readonly bookId?: string;
  readonly itemId: string;
  readonly locationId: string;
  readonly movementDate: string;
  readonly quantity?: unknown;
  readonly serialId?: string | null;
  readonly serialIds?: readonly string[] | null;
  readonly serialNumbers?: string | readonly string[] | null;
  readonly jobId?: string | null;
  readonly costCenterId?: string | null;
  readonly sourceType?: string | null;
  readonly sourceId?: string | null;
  readonly invoiceId?: string | null;
  readonly proposalId?: string | null;
  readonly memo?: string | null;
}

export interface LocationInput {
  readonly id?: string;
  readonly companyId?: string;
  readonly bookId?: string;
  readonly code: string;
  readonly name: string;
  readonly locationType: string;
  readonly costCenterId?: string | null;
  readonly active?: boolean;
}

export interface ItemInput {
  readonly id?: string;
  readonly companyId?: string;
  readonly bookId?: string;
  readonly sku: string;
  readonly name: string;
  readonly description?: string | null;
  readonly itemType: string;
  readonly uom?: string;
  readonly costingMethod?: string;
  readonly trackSerials?: boolean;
  readonly defaultCost?: unknown;
  readonly unitPrice?: unknown;
  readonly reorderPoint?: unknown;
  readonly reorderQty?: unknown;
  readonly assetAccountId: string;
  readonly cogsAccountId: string;
  readonly revenueAccountId?: string | null;
  readonly preferredVendorId?: string | null;
  readonly active?: boolean;
}

export interface CountLineInput {
  readonly itemId: string;
  readonly countedQty?: unknown;
  readonly expectedQty?: unknown;
  readonly memo?: string | null;
}

export interface CreateCountInput {
  readonly id?: string;
  readonly companyId?: string;
  readonly bookId?: string;
  readonly locationId: string;
  readonly countDate: string;
  readonly reason: string;
  readonly expenseAccountId: string;
  readonly memo?: string | null;
  readonly createdBy?: string | null;
  readonly lines?: readonly CountLineInput[];
}

export interface UpdateCountInput {
  readonly companyId?: string;
  readonly bookId?: string;
  readonly id: string;
  readonly expectedVersion?: number;
  readonly locationId?: string;
  readonly countDate?: string;
  readonly reason?: string;
  readonly expenseAccountId?: string;
  readonly memo?: string | null;
  readonly lines?: readonly CountLineInput[];
}

export interface ReservationInput {
  readonly companyId?: string;
  readonly bookId?: string;
  readonly itemId: string;
  readonly locationId: string;
  readonly quantity?: unknown;
  readonly proposalId?: string | null;
  readonly serialId?: string | null;
  readonly serialIds?: readonly string[] | null;
  readonly serialNumbers?: string | readonly string[] | null;
  readonly jobId?: string | null;
  readonly memo?: string | null;
}

export interface IssueForInvoiceOrProjectInput {
  readonly companyId?: string;
  readonly bookId?: string;
  readonly movementDate?: string;
  readonly invoiceId?: string | null;
  readonly jobId?: string | null;
  readonly costCenterId?: string | null;
  readonly proposalId?: string | null;
  readonly locationId?: string;
  readonly itemId?: string;
  readonly quantity?: unknown;
  readonly serialId?: string | null;
  readonly serialIds?: readonly string[] | null;
  readonly serialNumbers?: string | readonly string[] | null;
  readonly memo?: string | null;
  readonly lines?: ReadonlyArray<{
    readonly itemId: string;
    readonly locationId?: string;
    readonly quantity?: unknown;
    readonly serialId?: string | null;
    readonly serialIds?: readonly string[] | null;
    readonly serialNumbers?: string | readonly string[] | null;
    readonly jobId?: string | null;
    readonly costCenterId?: string | null;
    readonly memo?: string | null;
  }>;
}

export interface InventoryPort {
  reserveForProposal(
    ctx: InventoryExecutionContext,
    input: ReservationInput,
    options?: InventoryMutationOptions,
  ): Promise<InventoryOperationResult>;
  releaseReservation(
    ctx: InventoryExecutionContext,
    input: ReservationInput,
    options?: InventoryMutationOptions,
  ): Promise<InventoryOperationResult>;
  issueForInvoiceOrProject(
    ctx: InventoryExecutionContext,
    input: IssueForInvoiceOrProjectInput,
    options?: InventoryMutationOptions,
  ): Promise<InventoryOperationResult>;
  getAvailableStock(
    inputOrCtx: unknown,
    maybeInput?: unknown,
  ): Promise<Rat>;
}

export interface InventoryOperationResult {
  readonly replayed?: boolean;
  readonly movement?: InventoryMovementRecord;
  readonly movements: readonly InventoryMovementRecord[];
  readonly stock?: InventoryStockRecord | null;
  readonly toStock?: InventoryStockRecord | null;
  readonly serials?: readonly InventorySerialRecord[];
  readonly totalCost?: Rat;
  readonly glTransaction?: InventoryGlResult | null;
  readonly count?: InventoryCountRecord;
  readonly lines?: readonly InventoryCountLineRecord[];
}

export function assertInventoryTransactionScoped(tx: unknown): asserts tx is StoreTransaction {
  if (!tx || typeof tx !== "object") {
    throw new AccountingError("E_CLI_ARGS", "inventory mutation requires a transaction-bound ExecutionContext.tx");
  }
  const handle = tx as Record<string, unknown>;
  if (typeof handle.query !== "function" || typeof handle.execute !== "function") {
    throw new AccountingError("E_CLI_ARGS", "ExecutionContext.tx must expose query() and execute()");
  }
  if (
    typeof handle.withTransaction === "function" ||
    typeof handle.schemaVersion === "function" ||
    typeof handle.close === "function"
  ) {
    throw new AccountingError(
      "E_CLI_ARGS",
      "inventory mutation requires a transaction-bound handle, not the root StoreDriver",
    );
  }
}

export function deriveInventoryStepKey(
  baseKey: string | null | undefined,
  step: string,
): string | undefined {
  const base = typeof baseKey === "string" ? baseKey.trim() : "";
  const suffix = String(step ?? "").trim();
  if (!base) return undefined;
  if (!suffix) throw new AccountingError("E_CLI_ARGS", "idempotency step is required");
  return `${base}:${suffix}`;
}

function contextStepKey(ctx: InventoryExecutionContext, step: string): string {
  const base = (ctx.idempotencyKey && ctx.idempotencyKey.trim()) || ctx.operationId;
  const key = deriveInventoryStepKey(base, step);
  if (!key) throw new AccountingError("E_CLI_ARGS", "inventory execution context has no idempotency base");
  return key;
}

function assertContext(ctx: unknown): asserts ctx is InventoryExecutionContext {
  if (!ctx || typeof ctx !== "object") {
    throw new AccountingError("E_CLI_ARGS", "InventoryStore mutation requires an ExecutionContext");
  }
  const record = ctx as Record<string, unknown>;
  assertInventoryTransactionScoped(record.tx);
  if (typeof record.companyId !== "string" || !record.companyId) {
    throw new AccountingError("E_CLI_ARGS", "ExecutionContext.companyId is required");
  }
  if (typeof record.bookId !== "string" || !record.bookId) {
    throw new AccountingError("E_CLI_ARGS", "ExecutionContext.bookId is required");
  }
  if (!(record.now instanceof Date)) {
    throw new AccountingError("E_CLI_ARGS", "ExecutionContext.now must be a Date");
  }
}

function isTransientConflict(error: unknown): boolean {
  if (error instanceof AccountingError) return false;
  if (!error || typeof error !== "object") return false;
  const record = error as { code?: unknown; errcode?: unknown; message?: unknown; cause?: unknown };
  const code = record.code === undefined ? "" : String(record.code);
  if (code.startsWith("E_")) return false;
  if (code === "40001" || code === "40P01" || code.includes("SQLITE_BUSY") || code.includes("SQLITE_LOCKED")) {
    return true;
  }
  const numeric = Number(record.errcode);
  if (numeric === 5 || numeric === 6) return true;
  const message = typeof record.message === "string" ? record.message : "";
  return /SQLITE_BUSY|SQLITE_LOCKED|database (?:table )?is locked|serialization failure|could not serialize access|deadlock detected/i.test(
    message,
  );
}

export async function runInventoryTransaction<T>(
  driver: StoreDriver,
  input: {
    readonly companyId: string;
    readonly bookId: string;
    readonly actorId?: string | null;
    readonly idempotencyKey?: string | null;
    readonly operationId?: string | null;
    readonly now?: Date;
  },
  fn: (ctx: InventoryExecutionContext) => Promise<T>,
): Promise<T> {
  const operationId = input.operationId?.trim() || randomUUID();
  const idempotencyKey = input.idempotencyKey?.trim() || undefined;
  let attempt = 0;
  while (true) {
    attempt += 1;
    try {
      return await driver.withTransaction(async (tx) => {
        assertInventoryTransactionScoped(tx);
        const ctx: InventoryExecutionContext = {
          tx,
          companyId: input.companyId,
          bookId: input.bookId,
          actorId: input.actorId ?? null,
          ...(idempotencyKey ? { idempotencyKey } : {}),
          operationId,
          now: input.now instanceof Date ? input.now : new Date(),
        };
        return fn(ctx);
      });
    } catch (error) {
      if (attempt >= 3 || !isTransientConflict(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10 * attempt));
    }
  }
}

// ------------------------------------------------------------------ helpers

const LOCATION_TYPES = ["warehouse", "store", "restaurant", "truck"] as const;
const ITEM_TYPES = ["equipment", "part", "retail", "consumable"] as const;
const COSTING_METHODS = ["wac", "specific_id"] as const;
const COUNT_REASONS = ["cycle_count", "waste", "shrinkage", "damage", "opening"] as const;
const MOVEMENT_TYPES = [
  "receipt",
  "issue",
  "transfer_out",
  "transfer_in",
  "adjustment",
  "reservation",
  "release",
] as const;

function rowString(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}
function rowNullable(value: unknown): string | null {
  return value === null || value === undefined || value === "" ? null : String(value);
}
function rowRat(row: Record<string, unknown>, prefix: string): Rat {
  return parseRat(
    {
      num: toBigInt(row[`${prefix}_num`] ?? "0", `${prefix}_num`),
      denom: toBigInt(row[`${prefix}_denom`] ?? "1", `${prefix}_denom`),
    },
    prefix,
  );
}
function rowNumber(value: unknown): number {
  return Number(value ?? 0);
}

function mapLocation(row: Record<string, unknown>): InventoryLocationRecord {
  return {
    id: rowString(row.id),
    companyId: rowString(row.company_id),
    bookId: rowString(row.book_id),
    code: rowString(row.code),
    name: rowString(row.name),
    locationType: rowString(row.location_type) as InventoryLocationRecord["locationType"],
    costCenterId: rowNullable(row.cost_center_id),
    active: readBool(row.active),
    version: rowNumber(row.version),
  };
}

function mapItem(row: Record<string, unknown>): InventoryItemRecord {
  return {
    id: rowString(row.id),
    companyId: rowString(row.company_id),
    bookId: rowString(row.book_id),
    sku: rowString(row.sku),
    name: rowString(row.name),
    description: rowNullable(row.description),
    itemType: rowString(row.item_type) as InventoryItemRecord["itemType"],
    uom: rowString(row.uom),
    costingMethod: rowString(row.costing_method) as InventoryItemRecord["costingMethod"],
    trackSerials: readBool(row.track_serials),
    defaultCost: rowRat(row, "default_cost"),
    unitPrice: rowRat(row, "unit_price"),
    reorderPoint: rowRat(row, "reorder_point"),
    reorderQty: rowRat(row, "reorder_qty"),
    assetAccountId: rowString(row.asset_account_id),
    cogsAccountId: rowString(row.cogs_account_id),
    revenueAccountId: rowNullable(row.revenue_account_id),
    preferredVendorId: rowNullable(row.preferred_vendor_id),
    active: readBool(row.active),
    version: rowNumber(row.version),
  };
}

function mapStock(row: Record<string, unknown>): InventoryStockRecord {
  const qtyOnHand = rowRat(row, "qty_on_hand");
  const qtyReserved = rowRat(row, "qty_reserved");
  return {
    id: rowString(row.id),
    companyId: rowString(row.company_id),
    bookId: rowString(row.book_id),
    itemId: rowString(row.item_id),
    locationId: rowString(row.location_id),
    qtyOnHand,
    qtyReserved,
    available: sub(qtyOnHand, qtyReserved),
    totalCost: rowRat(row, "total_cost"),
    version: rowNumber(row.version),
    updatedAt: rowString(row.updated_at),
  };
}

function mapSerial(row: Record<string, unknown>): InventorySerialRecord {
  return {
    id: rowString(row.id),
    companyId: rowString(row.company_id),
    bookId: rowString(row.book_id),
    itemId: rowString(row.item_id),
    serialNumber: rowString(row.serial_number),
    locationId: rowString(row.location_id),
    unitCost: rowRat(row, "unit_cost"),
    status: rowString(row.status) as InventorySerialRecord["status"],
    reservedProposalId: rowNullable(row.reserved_proposal_id),
    jobId: rowNullable(row.job_id),
    issuedInvoiceId: rowNullable(row.issued_invoice_id),
    version: rowNumber(row.version),
  };
}

function mapMovement(row: Record<string, unknown>): InventoryMovementRecord {
  return {
    id: rowString(row.id),
    companyId: rowString(row.company_id),
    bookId: rowString(row.book_id),
    movementDate: rowString(row.movement_date),
    movementType: rowString(row.movement_type) as InventoryMovementRecord["movementType"],
    itemId: rowString(row.item_id),
    locationId: rowString(row.location_id),
    serialId: rowNullable(row.serial_id),
    qtyDelta: rowRat(row, "qty_delta"),
    unitCost: rowRat(row, "unit_cost"),
    totalCost: rowRat(row, "total_cost"),
    sourceType: rowNullable(row.source_type),
    sourceId: rowNullable(row.source_id),
    jobId: rowNullable(row.job_id),
    costCenterId: rowNullable(row.cost_center_id),
    glTxId: rowNullable(row.gl_tx_id),
    idempotencyKey: rowNullable(row.idempotency_key),
    createdBy: rowNullable(row.created_by),
    memo: rowNullable(row.memo),
    createdAt: rowString(row.created_at),
  };
}

function mapCountLine(row: Record<string, unknown>): InventoryCountLineRecord {
  return {
    id: rowString(row.id),
    companyId: rowString(row.company_id),
    countId: rowString(row.count_id),
    itemId: rowString(row.item_id),
    expectedQty: rowRat(row, "expected_qty"),
    countedQty: rowRat(row, "counted_qty"),
    varianceQty: rowRat(row, "variance_qty"),
    varianceCost: rowRat(row, "variance_cost"),
    memo: rowNullable(row.memo),
  };
}

function mapCount(
  row: Record<string, unknown>,
  lines?: readonly InventoryCountLineRecord[],
): InventoryCountRecord {
  return {
    id: rowString(row.id),
    companyId: rowString(row.company_id),
    bookId: rowString(row.book_id),
    locationId: rowString(row.location_id),
    countDate: rowString(row.count_date),
    reason: rowString(row.reason) as InventoryCountRecord["reason"],
    status: rowString(row.status) as InventoryCountRecord["status"],
    varianceCost: rowRat(row, "variance_cost"),
    expenseAccountId: rowString(row.expense_account_id),
    glTxId: rowNullable(row.gl_tx_id),
    createdBy: rowNullable(row.created_by),
    approvedBy: rowNullable(row.approved_by),
    postedBy: rowNullable(row.posted_by),
    memo: rowNullable(row.memo),
    version: rowNumber(row.version),
    ...(lines ? { lines } : {}),
  };
}

function parseSerialList(value: unknown, label: string): string[] {
  if (value === undefined || value === null) return [];
  let parts: unknown[];
  if (typeof value === "string") {
    parts = value.split(/[\n,]+/).map((part) => part.trim()).filter(Boolean);
  } else if (Array.isArray(value)) {
    parts = value;
  } else {
    throw new AccountingError("E_CLI_ARGS", `${label} must be a string or array of serial numbers`);
  }
  const serials: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    if (typeof part !== "string") throw new AccountingError("E_CLI_ARGS", `${label} entries must be strings`);
    const serial = part.trim();
    if (!serial) continue;
    if (serial.length > 200 || /[\u0000-\u001f\u007f]/.test(serial)) {
      throw new AccountingError("E_CLI_ARGS", `${label} contains an invalid serial number`);
    }
    if (seen.has(serial)) {
      throw new AccountingError("E_INVENTORY_SERIAL_CONFLICT", `duplicate serial number "${serial}" in request`, {
        serialNumber: serial,
      });
    }
    seen.add(serial);
    serials.push(serial);
  }
  return serials;
}

function parseQuantity(value: unknown, label: string): Rat {
  return parsePositiveRat(value, label);
}

function parseMoneyNonNegative(value: unknown, label: string): Rat {
  return parseNonNegativeRat(value, label);
}

function scopeFromInput(
  ctx: InventoryExecutionContext,
  input: { readonly companyId?: string; readonly bookId?: string },
): { companyId: string; bookId: string } {
  const companyId = input.companyId ?? ctx.companyId;
  const bookId = input.bookId ?? ctx.bookId;
  if (companyId !== ctx.companyId || bookId !== ctx.bookId) {
    throw new AccountingError("E_CLI_ARGS", "inventory input scope must match ExecutionContext scope");
  }
  return { companyId, bookId };
}

function readScope(input: InventoryScope): { companyId: string; bookId: string } {
  if (!input || typeof input !== "object") throw new AccountingError("E_CLI_ARGS", "scope is required");
  const bookId = typeof input.bookId === "string" ? input.bookId.trim() : "";
  if (!bookId) throw new AccountingError("E_CLI_ARGS", "bookId is required");
  const companyId = typeof input.companyId === "string" && input.companyId.trim() ? input.companyId.trim() : "default";
  return { companyId, bookId };
}

async function loadBook(
  executor: Executor,
  scope: { companyId: string; bookId: string },
): Promise<void> {
  const rows = await executor.query(
    `SELECT id FROM books WHERE id = ${ph(executor, 1)} AND company_id = ${ph(executor, 2)}`,
    [scope.bookId, scope.companyId],
  );
  if (!rows[0]) {
    throw new AccountingError(
      "E_COMPANY_NOT_FOUND",
      `book "${scope.bookId}" does not exist in company "${scope.companyId}"`,
    );
  }
}

async function loadLocation(
  executor: Executor,
  scope: { companyId: string; bookId: string },
  id: string,
): Promise<InventoryLocationRecord> {
  const locationId = requiredText(id, "locationId", 128);
  const rows = await executor.query(
    `SELECT * FROM inventory_locations WHERE id = ${ph(executor, 1)} AND company_id = ${ph(executor, 2)} AND book_id = ${ph(executor, 3)}`,
    [locationId, scope.companyId, scope.bookId],
  );
  if (!rows[0]) {
    throw new AccountingError("E_INVENTORY_NOT_FOUND", `inventory location "${locationId}" not found`);
  }
  return mapLocation(rows[0]);
}

async function loadItem(
  executor: Executor,
  scope: { companyId: string; bookId: string },
  id: string,
): Promise<InventoryItemRecord> {
  const itemId = requiredText(id, "itemId", 128);
  const rows = await executor.query(
    `SELECT * FROM inventory_items WHERE id = ${ph(executor, 1)} AND company_id = ${ph(executor, 2)} AND book_id = ${ph(executor, 3)}`,
    [itemId, scope.companyId, scope.bookId],
  );
  if (!rows[0]) {
    throw new AccountingError("E_INVENTORY_NOT_FOUND", `inventory item "${itemId}" not found`);
  }
  return mapItem(rows[0]);
}

async function loadAccount(
  executor: Executor,
  scope: { companyId: string; bookId: string },
  accountId: string,
  label: string,
): Promise<Record<string, unknown>> {
  const id = requiredText(accountId, label, 128);
  const rows = await executor.query(
    `SELECT * FROM accounts WHERE id = ${ph(executor, 1)} AND company_id = ${ph(executor, 2)} AND book_id = ${ph(executor, 3)}`,
    [id, scope.companyId, scope.bookId],
  );
  if (!rows[0]) throw new AccountingError("E_ACCOUNT_NOT_FOUND", `${label} "${id}" not found`);
  if (readBool(rows[0].archived)) {
    throw new AccountingError("E_ACCOUNT_ARCHIVED", `${label} "${id}" is archived`);
  }
  return rows[0] as Record<string, unknown>;
}

function assertAccountType(
  ask: string,
  row: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  const type = String(row.account_type ?? "");
  if (!allowed.includes(type)) {
    throw new AccountingError(
      "E_CLI_ARGS",
      `${label} account "${ask}" must be of type ${allowed.join("/")} (got ${type})`,
    );
  }
}

async function validateOptionalReference(
  executor: Executor,
  engineName: string,
  scope: { companyId: string; bookId: string },
  table: string,
  id: string | null | undefined,
  label: string,
): Promise<void> {
  if (id === null || id === undefined || id === "") return;
  if (!(await tableExists(executor, engineName, table, label))) {
    throw new AccountingError("E_SUBLEDGER_NOT_FOUND", `${label} "${id}" requires the ${table} table`);
  }
  const rows = await executor.query(
    `SELECT id FROM "${table}" WHERE id = ${ph(executor, 1)} AND company_id = ${ph(executor, 2)}` +
      (table === "accounts" || table === "cost_centers" || table === "jobs" || table === "vendors" || table === "customers"
        ? ` AND book_id = ${ph(executor, 3)}`
        : ""),
    table === "accounts" || table === "cost_centers" || table === "jobs" || table === "vendors" || table === "customers"
      ? [id, scope.companyId, scope.bookId]
      : [id, scope.companyId],
  );
  if (!rows[0]) {
    throw new AccountingError("E_SUBLEDGER_NOT_FOUND", `${label} "${id}" not found in active company/book`);
  }
}

async function defaultCurrencyId(executor: Executor, companyId: string): Promise<string> {
  const engineName = engineOf(executor);
  let baseCode: string | null = null;
  if (await tableExists(executor, engineName, "companies", "companies")) {
    const rows = await executor.query(
      `SELECT base_currency_code FROM companies WHERE id = ${ph(executor, 1)} LIMIT 1`,
      [companyId],
    );
    if (rows[0]?.base_currency_code) baseCode = String(rows[0].base_currency_code).toUpperCase();
  }
  if (baseCode) {
    const rows = await executor.query(
      `SELECT id FROM commodities WHERE company_id = ${ph(executor, 1)} AND namespace = ${ph(executor, 2)} AND upper(mnemonic) = ${ph(executor, 3)} ORDER BY id LIMIT 1`,
      [companyId, "CURRENCY", baseCode],
    );
    if (rows[0]?.id) return String(rows[0].id);
  }
  const rows = await executor.query(
    `SELECT id FROM commodities WHERE company_id = ${ph(executor, 1)} AND namespace = ${ph(executor, 2)} ORDER BY id LIMIT 1`,
    [companyId, "CURRENCY"],
  );
  if (!rows[0]?.id) {
    throw new AccountingError("E_COMPANY_NOT_FOUND", `no currency commodity exists for company "${companyId}"`);
  }
  return String(rows[0].id);
}

interface MovementPlan {
  readonly step: string;
  readonly fields: {
    readonly movementType: InventoryMovementRecord["movementType"];
    readonly itemId: string;
    readonly locationId: string;
    readonly serialId: string | null;
    readonly qtyDelta: Rat;
    readonly unitCost: Rat;
    readonly totalCost: Rat;
    readonly sourceType: string | null;
    readonly sourceId: string | null;
    readonly jobId: string | null;
    readonly costCenterId: string | null;
    readonly memo: string | null;
    readonly movementDate: string;
  };
}

function idempotencyBase(ctx: InventoryExecutionContext): string {
  const base = (ctx.idempotencyKey && ctx.idempotencyKey.trim()) || ctx.operationId;
  if (!base) throw new AccountingError("E_CLI_ARGS", "inventory execution context has no idempotency base");
  return base;
}

async function existingMovementsForPrefix(
  executor: Executor,
  scope: { companyId: string; bookId: string },
  prefix: string,
): Promise<InventoryMovementRecord[]> {
  const rows = await executor.query(
    `SELECT * FROM inventory_movements WHERE company_id = ${ph(executor, 1)} AND book_id = ${ph(executor, 2)} ` +
      `AND idempotency_key IS NOT NULL AND substr(idempotency_key, 1, ${prefix.length}) = ${ph(executor, 3)} ` +
      `ORDER BY idempotency_key, id LIMIT 1000`,
    [scope.companyId, scope.bookId, prefix],
  );
  return rows.map(mapMovement);
}

async function existingMovementsForOperation(
  executor: Executor,
  scope: { companyId: string; bookId: string },
  ctx: InventoryExecutionContext,
  stepPrefix: string,
): Promise<InventoryMovementRecord[]> {
  const prefix = `${idempotencyBase(ctx)}:${stepPrefix}:`;
  return existingMovementsForPrefix(executor, scope, prefix);
}

interface ReplayExpectation {
  readonly movementType: InventoryMovementRecord["movementType"];
  readonly itemId: string;
  readonly locationId: string;
  readonly serialId?: string | null;
  readonly qtyDelta?: Rat;
  readonly unitCost?: Rat;
  readonly totalCost?: Rat;
  readonly sourceType?: string | null;
  readonly sourceId?: string | null;
  readonly jobId?: string | null;
  readonly costCenterId?: string | null;
  readonly memo?: string | null;
  readonly movementDate?: string;
}

function replayMismatchField(
  row: InventoryMovementRecord,
  expected: ReplayExpectation,
): string | null {
  if (row.movementType !== expected.movementType) return "movementType";
  if (row.itemId !== expected.itemId) return "itemId";
  if (row.locationId !== expected.locationId) return "locationId";
  if (
    expected.serialId !== undefined &&
    (row.serialId ?? null) !== (expected.serialId ?? null)
  ) {
    return "serialId";
  }
  if (expected.qtyDelta !== undefined && !equal(row.qtyDelta, expected.qtyDelta)) return "qtyDelta";
  if (expected.unitCost !== undefined && !equal(row.unitCost, expected.unitCost)) return "unitCost";
  if (expected.totalCost !== undefined && !equal(row.totalCost, expected.totalCost)) return "totalCost";
  if (
    expected.sourceType !== undefined &&
    (row.sourceType ?? null) !== (expected.sourceType ?? null)
  ) {
    return "sourceType";
  }
  if (
    expected.sourceId !== undefined &&
    (row.sourceId ?? null) !== (expected.sourceId ?? null)
  ) {
    return "sourceId";
  }
  if (expected.jobId !== undefined && (row.jobId ?? null) !== (expected.jobId ?? null)) return "jobId";
  if (
    expected.costCenterId !== undefined &&
    (row.costCenterId ?? null) !== (expected.costCenterId ?? null)
  ) {
    return "costCenterId";
  }
  if (expected.memo !== undefined && (row.memo ?? null) !== (expected.memo ?? null)) return "memo";
  if (expected.movementDate !== undefined && row.movementDate !== expected.movementDate) {
    return "movementDate";
  }
  return null;
}

function assertReplayMovementMatches(
  row: InventoryMovementRecord,
  expected: ReplayExpectation,
): void {
  const field = replayMismatchField(row, expected);
  if (field) {
    throw new AccountingError(
      "E_CONFLICT",
      `idempotency key "${row.idempotencyKey ?? ""}" was reused with a different inventory payload (${field})`,
      { idempotencyKey: row.idempotencyKey, field },
    );
  }
}

function orderReplayMovements(
  ctx: InventoryExecutionContext,
  rows: readonly InventoryMovementRecord[],
  expectedSteps: readonly string[],
): InventoryMovementRecord[] {
  const base = idempotencyBase(ctx);
  const expectedKeys = expectedSteps.map((step) => deriveInventoryStepKey(base, step)!);
  if (rows.length !== expectedKeys.length) {
    throw new AccountingError(
      "E_CONFLICT",
      "partial idempotent inventory replay detected",
      { expectedMovements: expectedKeys.length, existingMovements: rows.length },
    );
  }
  const byKey = new Map(rows.map((row) => [row.idempotencyKey ?? "", row]));
  const ordered: InventoryMovementRecord[] = [];
  for (const key of expectedKeys) {
    const row = byKey.get(key);
    if (!row) {
      throw new AccountingError(
        "E_CONFLICT",
        "partial idempotent inventory replay detected",
        { idempotencyKey: key },
      );
    }
    ordered.push(row);
  }
  return ordered;
}

async function assertReplayGlAccount(
  executor: Executor,
  scope: { companyId: string; bookId: string },
  glTxId: string | null,
  accountId: string,
  field: string,
): Promise<void> {
  if (!glTxId) return;
  const rows = await executor.query(
    `SELECT s.account_id FROM splits s JOIN transactions t ON t.id = s.tx_id ` +
      `WHERE s.tx_id = ${ph(executor, 1)} AND t.company_id = ${ph(executor, 2)} AND t.book_id = ${ph(executor, 3)}`,
    [glTxId, scope.companyId, scope.bookId],
  );
  if (!rows.some((row) => rowString(row.account_id) === accountId)) {
    throw new AccountingError(
      "E_CONFLICT",
      `idempotency replay was reused with a different inventory payload (${field})`,
      { field },
    );
  }
}

function replayGlTransaction(
  movements: readonly InventoryMovementRecord[],
): InventoryGlResult | null {
  const glTxId = movements.find((movement) => movement.glTxId)?.glTxId ?? null;
  return glTxId ? { id: glTxId, status: "posted" } : null;
}

async function queryStockRow(
  executor: Executor,
  scope: { companyId: string; bookId: string },
  itemId: string,
  locationId: string,
): Promise<InventoryStockRecord | null> {
  const rows = await executor.query(
    `SELECT * FROM inventory_stock WHERE item_id = ${ph(executor, 1)} AND location_id = ${ph(executor, 2)} ` +
      `AND company_id = ${ph(executor, 3)} AND book_id = ${ph(executor, 4)} LIMIT 1`,
    [itemId, locationId, scope.companyId, scope.bookId],
  );
  return rows[0] ? mapStock(rows[0]) : null;
}

async function loadReplaySerials(
  executor: Executor,
  scope: { companyId: string; bookId: string },
  movements: readonly InventoryMovementRecord[],
): Promise<InventorySerialRecord[]> {
  const serials: InventorySerialRecord[] = [];
  const seen = new Set<string>();
  for (const movement of movements) {
    if (!movement.serialId || seen.has(movement.serialId)) continue;
    seen.add(movement.serialId);
    const rows = await executor.query(
      `SELECT * FROM inventory_serials WHERE id = ${ph(executor, 1)} AND company_id = ${ph(executor, 2)} AND book_id = ${ph(executor, 3)} LIMIT 1`,
      [movement.serialId, scope.companyId, scope.bookId],
    );
    if (rows[0]) serials.push(mapSerial(rows[0]));
  }
  return serials;
}

async function insertMovement(
  executor: Executor,
  ctx: InventoryExecutionContext,
  scope: { companyId: string; bookId: string },
  plan: MovementPlan,
  glTxId: string | null,
): Promise<InventoryMovementRecord> {
  const id = newId();
  const createdAt = ctx.now.toISOString();
  const key = contextStepKey(ctx, plan.step);
  await insertRow(executor, "inventory_movements", {
    id,
    company_id: scope.companyId,
    book_id: scope.bookId,
    movement_date: plan.fields.movementDate,
    movement_type: plan.fields.movementType,
    item_id: plan.fields.itemId,
    location_id: plan.fields.locationId,
    serial_id: plan.fields.serialId,
    qty_delta_num: plan.fields.qtyDelta.num,
    qty_delta_denom: plan.fields.qtyDelta.denom,
    unit_cost_num: plan.fields.unitCost.num,
    unit_cost_denom: plan.fields.unitCost.denom,
    total_cost_num: plan.fields.totalCost.num,
    total_cost_denom: plan.fields.totalCost.denom,
    source_type: plan.fields.sourceType,
    source_id: plan.fields.sourceId,
    job_id: plan.fields.jobId,
    cost_center_id: plan.fields.costCenterId,
    gl_tx_id: glTxId,
    idempotency_key: key,
    created_by: ctx.actorId,
    memo: plan.fields.memo,
    created_at: createdAt,
  });
  const rows = await executor.query(
    `SELECT * FROM inventory_movements WHERE id = ${ph(executor, 1)} AND company_id = ${ph(executor, 2)} AND book_id = ${ph(executor, 3)}`,
    [id, scope.companyId, scope.bookId],
  );
  return mapMovement(rows[0]!);
}

async function updateStockConditional(
  executor: Executor,
  ctx: InventoryExecutionContext,
  scope: { companyId: string; bookId: string },
  stock: InventoryStockRecord,
  next: { qtyOnHand: Rat; qtyReserved: Rat; totalCost: Rat },
): Promise<InventoryStockRecord> {
  if (next.qtyOnHand.num < 0n || next.qtyReserved.num < 0n || compare(next.qtyReserved, next.qtyOnHand) > 0) {
    throw new AccountingError(
      "E_INVENTORY_INSUFFICIENT_STOCK",
      `inventory stock for item "${stock.itemId}" would violate non-negative or reserved-quantity bounds`,
      {
        qtyOnHand: wireRat(next.qtyOnHand),
        qtyReserved: wireRat(next.qtyReserved),
      },
    );
  }
  if (next.totalCost.num < 0n) {
    throw new AccountingError("E_NUMERIC_OVERFLOW", "inventory stock total cost cannot be negative");
  }
  const now = ctx.now.toISOString();
  const result = await executor.execute(
    `UPDATE inventory_stock SET qty_on_hand_num = ${ph(executor, 1)}, qty_on_hand_denom = ${ph(executor, 2)}, ` +
      `qty_reserved_num = ${ph(executor, 3)}, qty_reserved_denom = ${ph(executor, 4)}, ` +
      `total_cost_num = ${ph(executor, 5)}, total_cost_denom = ${ph(executor, 6)}, ` +
      `updated_at = ${ph(executor, 7)}, version = version + 1 ` +
      `WHERE id = ${ph(executor, 8)} AND company_id = ${ph(executor, 9)} AND book_id = ${ph(executor, 10)} AND version = ${ph(executor, 11)}`,
    [
      next.qtyOnHand.num,
      next.qtyOnHand.denom,
      next.qtyReserved.num,
      next.qtyReserved.denom,
      next.totalCost.num,
      next.totalCost.denom,
      now,
      stock.id,
      scope.companyId,
      scope.bookId,
      stock.version,
    ],
  );
  if (result.affectedRows !== 1) {
    throw new AccountingError(
      "E_CONFLICT",
      `inventory stock for item "${stock.itemId}" at location "${stock.locationId}" changed concurrently; re-fetch and retry`,
    );
  }
  return {
    ...stock,
    qtyOnHand: next.qtyOnHand,
    qtyReserved: next.qtyReserved,
    available: sub(next.qtyOnHand, next.qtyReserved),
    totalCost: next.totalCost,
    version: stock.version + 1,
    updatedAt: now,
  };
}

async function getOrCreateStock(
  executor: Executor,
  ctx: InventoryExecutionContext,
  scope: { companyId: string; bookId: string },
  itemId: string,
  locationId: string,
): Promise<InventoryStockRecord> {
  const select = async (): Promise<InventoryStockRecord | null> => {
    const rows = await executor.query(
      `SELECT * FROM inventory_stock WHERE item_id = ${ph(executor, 1)} AND location_id = ${ph(executor, 2)} AND company_id = ${ph(executor, 3)} AND book_id = ${ph(executor, 4)} LIMIT 1`,
      [itemId, locationId, scope.companyId, scope.bookId],
    );
    return rows[0] ? mapStock(rows[0]) : null;
  };
  const existing = await select();
  if (existing) return existing;
  const id = newId();
  const now = ctx.now.toISOString();
  await executor.execute(
    `INSERT INTO inventory_stock (id, company_id, book_id, item_id, location_id, ` +
      `qty_on_hand_num, qty_on_hand_denom, qty_reserved_num, qty_reserved_denom, total_cost_num, total_cost_denom, version, updated_at) ` +
      `VALUES (${Array.from({ length: 13 }, (_, index) => ph(executor, index + 1)).join(", ")}) ` +
      `ON CONFLICT ("item_id", "location_id") DO NOTHING`,
    [
      id,
      scope.companyId,
      scope.bookId,
      itemId,
      locationId,
      0n,
      1n,
      0n,
      1n,
      0n,
      1n,
      1,
      now,
    ],
  );
  const created = await select();
  if (!created) throw new AccountingError("E_CONFLICT", "failed to create inventory stock row");
  return created;
}

async function tagDimensions(
  executor: Executor,
  ctx: InventoryExecutionContext,
  scope: { companyId: string; bookId: string },
  txId: string,
  jobId: string | null | undefined,
  costCenterId: string | null | undefined,
): Promise<void> {
  for (const [slotKey, value] of [
    ["dim.job", jobId ?? null],
    ["dim.cost_center", costCenterId ?? null],
  ] as const) {
    if (!value) continue;
    const existing = await executor.query(
      `SELECT id FROM metadata_slots WHERE obj_type = ${ph(executor, 1)} AND obj_id = ${ph(executor, 2)} AND company_id = ${ph(executor, 3)} AND slot_key = ${ph(executor, 4)}`,
      ["transaction", txId, scope.companyId, slotKey],
    );
    for (const row of existing) {
      await executor.execute(
        `DELETE FROM metadata_slots WHERE id = ${ph(executor, 1)} AND company_id = ${ph(executor, 2)}`,
        [String(row.id), scope.companyId],
      );
    }
    await insertRow(executor, "metadata_slots", {
      id: newId(),
      company_id: scope.companyId,
      obj_type: "transaction",
      obj_id: txId,
      slot_key: slotKey,
      slot_type: "guid",
      int_val: null,
      num_val: null,
      denom_val: null,
      string_val: value,
      json_val: null,
      guid_val: value,
    });
  }
  void ctx;
}

export class InventoryStore implements InventoryPort {
  readonly driver: StoreDriver;
  readonly accountingStore: InventoryAccountingStorePort | null;
  private readonly defaultWormSchema: boolean;

  constructor(optionsOrDriver: InventoryStoreOptions | StoreDriver, maybeStore?: InventoryAccountingStorePort | null) {
    if (optionsOrDriver && typeof optionsOrDriver === "object" && "engineName" in optionsOrDriver) {
      this.driver = optionsOrDriver as StoreDriver;
      this.accountingStore = maybeStore ?? null;
      this.defaultWormSchema = false;
    } else {
      const options = optionsOrDriver as InventoryStoreOptions;
      this.driver = options.driver;
      this.accountingStore = options.accountingStore ?? options.store ?? null;
      this.defaultWormSchema = options.wormSchema === true;
    }
  }

  private mutationOptions(options?: InventoryMutationOptions): { wormSchema: boolean } {
    return { wormSchema: options?.wormSchema ?? this.defaultWormSchema };
  }

  private async postGl(
    ctx: InventoryExecutionContext,
    scope: { companyId: string; bookId: string },
    options: InventoryMutationOptions | undefined,
    input: {
      readonly step: string;
      readonly postDate: string;
      readonly description: string;
      readonly num?: string | null;
      readonly splits: ReadonlyArray<{ readonly accountId: string; readonly value: Rat; readonly memo?: string | null }>;
      readonly jobId?: string | null;
      readonly costCenterId?: string | null;
    },
  ): Promise<InventoryGlResult | null> {
    const nonZero = input.splits.filter((split) => split.value.num !== 0n);
    if (nonZero.length === 0) return null;
    if (!this.accountingStore) {
      throw new AccountingError("E_CLI_ARGS", "AccountingStore is required for inventory GL postings");
    }
    const currencyId = await defaultCurrencyId(ctx.tx, scope.companyId);
    const { wormSchema } = this.mutationOptions(options);
    const transaction = await this.accountingStore.createTransactionInTransaction(
      ctx.tx,
      {
        companyId: scope.companyId,
        bookId: scope.bookId,
        currencyId,
        postDate: input.postDate,
        description: input.description,
        num: input.num ?? null,
        status: "posted",
        idempotencyKey: contextStepKey(ctx, input.step),
        createdBy: ctx.actorId,
        approvedBy: ctx.actorId,
        postedBy: ctx.actorId,
        splits: nonZero.map((split) => ({
          accountId: split.accountId,
          valueNum: split.value.num,
          valueDenom: split.value.denom,
          ...(split.memo ? { memo: split.memo } : {}),
        })),
      },
      { wormSchema },
    );
    if (input.jobId || input.costCenterId) {
      await tagDimensions(ctx.tx, ctx, scope, transaction.id, input.jobId ?? null, input.costCenterId ?? null);
    }
    return { id: transaction.id, status: transaction.status };
  }

  // ------------------------------------------------------------- locations
  async createLocation(
    ctx: InventoryExecutionContext,
    input: LocationInput,
  ): Promise<InventoryLocationRecord> {
    assertContext(ctx);
    const scope = scopeFromInput(ctx, input);
    await loadBook(ctx.tx, scope);
    const id = input.id ? requiredText(input.id, "id", 128) : newId();
    const code = requiredText(input.code, "code", 64);
    const name = requiredText(input.name, "name", 200);
    const locationType = enumValue(input.locationType, LOCATION_TYPES, "locationType");
    const costCenterId = optionalText(input.costCenterId, "costCenterId", 128);
    if (costCenterId) {
      await validateOptionalReference(ctx.tx, engineOf(ctx.tx), scope, "cost_centers", costCenterId, "costCenterId");
    }
    const active = input.active ?? true;
    if (typeof active !== "boolean") throw new AccountingError("E_CLI_ARGS", "active must be a boolean");
    const now = ctx.now.toISOString();
    try {
      await insertRow(ctx.tx, "inventory_locations", {
        id,
        company_id: scope.companyId,
        book_id: scope.bookId,
        code,
        name,
        location_type: locationType,
        cost_center_id: costCenterId,
        active: boolParam(ctx.tx, active),
        version: 1,
        created_at: now,
        updated_at: now,
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AccountingError("E_CONFLICT", `inventory location code "${code}" already exists in the active book`);
      }
      throw error;
    }
    return loadLocation(ctx.tx, scope, id);
  }

  async updateLocation(
    ctx: InventoryExecutionContext,
    input: Partial<LocationInput> & { readonly id: string; readonly expectedVersion?: number },
  ): Promise<InventoryLocationRecord> {
    assertContext(ctx);
    const scope = scopeFromInput(ctx, input);
    const existing = await loadLocation(ctx.tx, scope, requiredText(input.id, "id", 128));
    if (input.expectedVersion !== undefined && input.expectedVersion !== existing.version) {
      throw new AccountingError("E_CONFLICT", "inventory location version mismatch; re-fetch and retry", {
        expectedVersion: input.expectedVersion,
        currentVersion: existing.version,
      });
    }
    if (input.active === false) {
      const stockRows = await ctx.tx.query(
        `SELECT qty_on_hand_num, qty_reserved_num FROM inventory_stock WHERE location_id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)} AND book_id = ${ph(ctx.tx, 3)}`,
        [existing.id, scope.companyId, scope.bookId],
      );
      for (const row of stockRows) {
        if (toBigInt(row.qty_on_hand_num ?? 0) !== 0n || toBigInt(row.qty_reserved_num ?? 0) !== 0n) {
          throw new AccountingError("E_INVENTORY_IMMUTABLE", "cannot archive an inventory location with non-zero stock");
        }
      }
    }
    const code = input.code !== undefined ? requiredText(input.code, "code", 64) : existing.code;
    const name = input.name !== undefined ? requiredText(input.name, "name", 200) : existing.name;
    const locationType =
      input.locationType !== undefined
        ? enumValue(input.locationType, LOCATION_TYPES, "locationType")
        : existing.locationType;
    const costCenterId =
      input.costCenterId !== undefined
        ? optionalText(input.costCenterId, "costCenterId", 128)
        : existing.costCenterId;
    if (costCenterId) {
      await validateOptionalReference(ctx.tx, engineOf(ctx.tx), scope, "cost_centers", costCenterId, "costCenterId");
    }
    const active = input.active !== undefined ? optionalBoolean(input.active, "active")! : existing.active;
    const now = ctx.now.toISOString();
    try {
      const result = await ctx.tx.execute(
        `UPDATE inventory_locations SET code = ${ph(ctx.tx, 1)}, name = ${ph(ctx.tx, 2)}, location_type = ${ph(ctx.tx, 3)}, ` +
          `cost_center_id = ${ph(ctx.tx, 4)}, active = ${ph(ctx.tx, 5)}, updated_at = ${ph(ctx.tx, 6)}, version = version + 1 ` +
          `WHERE id = ${ph(ctx.tx, 7)} AND company_id = ${ph(ctx.tx, 8)} AND book_id = ${ph(ctx.tx, 9)} AND version = ${ph(ctx.tx, 10)}`,
        [code, name, locationType, costCenterId, boolParam(ctx.tx, active), now, existing.id, scope.companyId, scope.bookId, existing.version],
      );
      if (result.affectedRows !== 1) {
        throw new AccountingError("E_CONFLICT", "inventory location changed concurrently; re-fetch and retry");
      }
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AccountingError("E_CONFLICT", `inventory location code "${code}" already exists in the active book`);
      }
      throw error;
    }
    return loadLocation(ctx.tx, scope, existing.id);
  }

  async getLocation(input: { readonly companyId?: string; readonly bookId: string; readonly id: string }): Promise<InventoryLocationRecord> {
    const scope = readScope(input);
    await loadBook(this.driver, scope);
    return loadLocation(this.driver, scope, input.id);
  }

  async listLocations(input: InventoryScope & { readonly active?: boolean }): Promise<InventoryLocationRecord[]> {
    const scope = readScope(input);
    await loadBook(this.driver, scope);
    const params: unknown[] = [scope.companyId, scope.bookId];
    let sql = `SELECT * FROM inventory_locations WHERE company_id = ${ph(this.driver, 1)} AND book_id = ${ph(this.driver, 2)}`;
    if (input.active !== undefined) {
      params.push(boolParam(this.driver, input.active));
      sql += ` AND active = ${ph(this.driver, params.length)}`;
    }
    sql += " ORDER BY code, id";
    const rows = await this.driver.query(sql, params as never[]);
    return rows.map(mapLocation);
  }

  // ----------------------------------------------------------------- items
  async createItem(ctx: InventoryExecutionContext, input: ItemInput): Promise<InventoryItemRecord> {
    assertContext(ctx);
    const scope = scopeFromInput(ctx, input);
    await loadBook(ctx.tx, scope);
    const id = input.id ? requiredText(input.id, "id", 128) : newId();
    const sku = requiredText(input.sku, "sku", 80);
    const name = requiredText(input.name, "name", 200);
    const description = optionalText(input.description, "description", 2000);
    const itemType = enumValue(input.itemType, ITEM_TYPES, "itemType");
    const uom = input.uom !== undefined ? requiredText(input.uom, "uom", 32) : "each";
    const trackSerials = input.trackSerials ?? false;
    if (typeof trackSerials !== "boolean") throw new AccountingError("E_CLI_ARGS", "trackSerials must be a boolean");
    const costingMethod = enumValue(
      input.costingMethod ?? (trackSerials ? "specific_id" : "wac"),
      COSTING_METHODS,
      "costingMethod",
    );
    if (trackSerials && costingMethod !== "specific_id") {
      throw new AccountingError("E_CLI_ARGS", "serial-tracked items require costingMethod specific_id");
    }
    const defaultCost = input.defaultCost !== undefined ? parseNonNegativeRat(input.defaultCost, "defaultCost") : ZERO;
    const unitPrice = input.unitPrice !== undefined ? parseNonNegativeRat(input.unitPrice, "unitPrice") : ZERO;
    const reorderPoint = input.reorderPoint !== undefined ? parseNonNegativeRat(input.reorderPoint, "reorderPoint") : ZERO;
    const reorderQty = input.reorderQty !== undefined ? parseNonNegativeRat(input.reorderQty, "reorderQty") : ZERO;
    const assetAccountId = requiredText(input.assetAccountId, "assetAccountId", 128);
    const cogsAccountId = requiredText(input.cogsAccountId, "cogsAccountId", 128);
    const revenueAccountId = optionalText(input.revenueAccountId, "revenueAccountId", 128);
    const preferredVendorId = optionalText(input.preferredVendorId, "preferredVendorId", 128);
    const assetAccount = await loadAccount(ctx.tx, scope, assetAccountId, "assetAccountId");
    assertAccountType(assetAccountId, assetAccount, ["ASSET"], "assetAccountId");
    const cogsAccount = await loadAccount(ctx.tx, scope, cogsAccountId, "cogsAccountId");
    assertAccountType(cogsAccountId, cogsAccount, ["EXPENSE"], "cogsAccountId");
    if (revenueAccountId) {
      const revenueAccount = await loadAccount(ctx.tx, scope, revenueAccountId, "revenueAccountId");
      assertAccountType(revenueAccountId, revenueAccount, ["INCOME"], "revenueAccountId");
    }
    if (preferredVendorId) {
      await validateOptionalReference(ctx.tx, engineOf(ctx.tx), scope, "vendors", preferredVendorId, "preferredVendorId");
    }
    const active = input.active ?? true;
    if (typeof active !== "boolean") throw new AccountingError("E_CLI_ARGS", "active must be a boolean");
    const now = ctx.now.toISOString();
    try {
      await insertRow(ctx.tx, "inventory_items", {
        id,
        company_id: scope.companyId,
        book_id: scope.bookId,
        sku,
        name,
        description,
        item_type: itemType,
        uom,
        costing_method: costingMethod,
        track_serials: boolParam(ctx.tx, trackSerials),
        default_cost_num: defaultCost.num,
        default_cost_denom: defaultCost.denom,
        unit_price_num: unitPrice.num,
        unit_price_denom: unitPrice.denom,
        reorder_point_num: reorderPoint.num,
        reorder_point_denom: reorderPoint.denom,
        reorder_qty_num: reorderQty.num,
        reorder_qty_denom: reorderQty.denom,
        asset_account_id: assetAccountId,
        cogs_account_id: cogsAccountId,
        revenue_account_id: revenueAccountId,
        preferred_vendor_id: preferredVendorId,
        active: boolParam(ctx.tx, active),
        version: 1,
        created_at: now,
        updated_at: now,
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AccountingError("E_CONFLICT", `inventory item SKU "${sku}" already exists in the active book`);
      }
      throw error;
    }
    return loadItem(ctx.tx, scope, id);
  }

  async updateItem(
    ctx: InventoryExecutionContext,
    input: Partial<ItemInput> & { readonly id: string; readonly expectedVersion?: number },
  ): Promise<InventoryItemRecord> {
    assertContext(ctx);
    const scope = scopeFromInput(ctx, input);
    const existing = await loadItem(ctx.tx, scope, requiredText(input.id, "id", 128));
    if (input.expectedVersion !== undefined && input.expectedVersion !== existing.version) {
      throw new AccountingError("E_CONFLICT", "inventory item version mismatch; re-fetch and retry", {
        expectedVersion: input.expectedVersion,
        currentVersion: existing.version,
      });
    }
    const nextActive = input.active !== undefined ? optionalBoolean(input.active, "active")! : existing.active;
    if (existing.active && !nextActive) {
      const stockRows = await ctx.tx.query(
        `SELECT qty_on_hand_num, qty_on_hand_denom, qty_reserved_num, qty_reserved_denom FROM inventory_stock WHERE item_id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)} AND book_id = ${ph(ctx.tx, 3)}`,
        [existing.id, scope.companyId, scope.bookId],
      );
      for (const row of stockRows) {
        if (rowRat(row, "qty_on_hand").num !== 0n || rowRat(row, "qty_reserved").num !== 0n) {
          throw new AccountingError("E_INVENTORY_IMMUTABLE", "cannot archive an inventory item with non-zero stock or reservations");
        }
      }
      if (await tableExists(ctx.tx, engineOf(ctx.tx), "project_proposals", "project_proposals")) {
        if (await tableExists(ctx.tx, engineOf(ctx.tx), "project_proposal_lines", "project_proposal_lines")) {
          const refs = await ctx.tx.query(
            `SELECT p.id FROM project_proposal_lines l JOIN project_proposals p ON p.id = l.proposal_id ` +
              `WHERE l.item_id = ${ph(ctx.tx, 1)} AND p.company_id = ${ph(ctx.tx, 2)} AND p.book_id = ${ph(ctx.tx, 3)} ` +
              `AND p.status IN ('draft', 'sent', 'won') LIMIT 1`,
            [existing.id, scope.companyId, scope.bookId],
          );
          if (refs[0]) {
            throw new AccountingError("E_INVENTORY_IMMUTABLE", "cannot archive an inventory item referenced by an active proposal");
          }
        }
      }
    }
    const sku = input.sku !== undefined ? requiredText(input.sku, "sku", 80) : existing.sku;
    const name = input.name !== undefined ? requiredText(input.name, "name", 200) : existing.name;
    const description = input.description !== undefined ? optionalText(input.description, "description", 2000) : existing.description;
    const itemType = input.itemType !== undefined ? enumValue(input.itemType, ITEM_TYPES, "itemType") : existing.itemType;
    const uom = input.uom !== undefined ? requiredText(input.uom, "uom", 32) : existing.uom;
    const trackSerials = input.trackSerials !== undefined ? optionalBoolean(input.trackSerials, "trackSerials")! : existing.trackSerials;
    const costingMethod =
      input.costingMethod !== undefined
        ? enumValue(input.costingMethod, COSTING_METHODS, "costingMethod")
        : input.trackSerials === true && input.costingMethod === undefined
          ? "specific_id"
          : existing.costingMethod;
    if (trackSerials && costingMethod !== "specific_id") {
      throw new AccountingError("E_CLI_ARGS", "serial-tracked items require costingMethod specific_id");
    }
    const defaultCost = input.defaultCost !== undefined ? parseNonNegativeRat(input.defaultCost, "defaultCost") : existing.defaultCost;
    const unitPrice = input.unitPrice !== undefined ? parseNonNegativeRat(input.unitPrice, "unitPrice") : existing.unitPrice;
    const reorderPoint = input.reorderPoint !== undefined ? parseNonNegativeRat(input.reorderPoint, "reorderPoint") : existing.reorderPoint;
    const reorderQty = input.reorderQty !== undefined ? parseNonNegativeRat(input.reorderQty, "reorderQty") : existing.reorderQty;
    const assetAccountId = input.assetAccountId !== undefined ? requiredText(input.assetAccountId, "assetAccountId", 128) : existing.assetAccountId;
    const cogsAccountId = input.cogsAccountId !== undefined ? requiredText(input.cogsAccountId, "cogsAccountId", 128) : existing.cogsAccountId;
    const revenueAccountId = input.revenueAccountId !== undefined ? optionalText(input.revenueAccountId, "revenueAccountId", 128) : existing.revenueAccountId;
    const preferredVendorId = input.preferredVendorId !== undefined ? optionalText(input.preferredVendorId, "preferredVendorId", 128) : existing.preferredVendorId;
    const protectedChanges: string[] = [];
    if (assetAccountId !== existing.assetAccountId) protectedChanges.push("assetAccountId");
    if (costingMethod !== existing.costingMethod) protectedChanges.push("costingMethod");
    if (trackSerials !== existing.trackSerials) protectedChanges.push("trackSerials");
    if (protectedChanges.length > 0) {
      const movementRows = await ctx.tx.query(
        `SELECT id FROM inventory_movements WHERE item_id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)} AND book_id = ${ph(ctx.tx, 3)} LIMIT 1`,
        [existing.id, scope.companyId, scope.bookId],
      );
      if (movementRows[0]) {
        throw new AccountingError(
          "E_INVENTORY_IMMUTABLE",
          `cannot change ${protectedChanges.join(", ")} on an inventory item with posted movements`,
        );
      }
      const stockRows = await ctx.tx.query(
        `SELECT qty_on_hand_num, qty_on_hand_denom, qty_reserved_num, qty_reserved_denom, total_cost_num, total_cost_denom ` +
          `FROM inventory_stock WHERE item_id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)} AND book_id = ${ph(ctx.tx, 3)}`,
        [existing.id, scope.companyId, scope.bookId],
      );
      for (const row of stockRows) {
        if (
          rowRat(row, "qty_on_hand").num !== 0n ||
          rowRat(row, "qty_reserved").num !== 0n ||
          rowRat(row, "total_cost").num !== 0n
        ) {
          throw new AccountingError(
            "E_INVENTORY_IMMUTABLE",
            `cannot change ${protectedChanges.join(", ")} on an inventory item with non-zero stock`,
          );
        }
      }
      const serialRows = await ctx.tx.query(
        `SELECT id FROM inventory_serials WHERE item_id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)} AND book_id = ${ph(ctx.tx, 3)} LIMIT 1`,
        [existing.id, scope.companyId, scope.bookId],
      );
      if (serialRows[0]) {
        throw new AccountingError(
          "E_INVENTORY_IMMUTABLE",
          `cannot change ${protectedChanges.join(", ")} on an inventory item with serial records`,
        );
      }
    }
    const assetAccount = await loadAccount(ctx.tx, scope, assetAccountId, "assetAccountId");
    assertAccountType(assetAccountId, assetAccount, ["ASSET"], "assetAccountId");
    const cogsAccount = await loadAccount(ctx.tx, scope, cogsAccountId, "cogsAccountId");
    assertAccountType(cogsAccountId, cogsAccount, ["EXPENSE"], "cogsAccountId");
    if (revenueAccountId) {
      const revenueAccount = await loadAccount(ctx.tx, scope, revenueAccountId, "revenueAccountId");
      assertAccountType(revenueAccountId, revenueAccount, ["INCOME"], "revenueAccountId");
    }
    if (preferredVendorId) {
      await validateOptionalReference(ctx.tx, engineOf(ctx.tx), scope, "vendors", preferredVendorId, "preferredVendorId");
    }
    const now = ctx.now.toISOString();
    try {
      const result = await ctx.tx.execute(
        `UPDATE inventory_items SET sku = ${ph(ctx.tx, 1)}, name = ${ph(ctx.tx, 2)}, description = ${ph(ctx.tx, 3)}, ` +
          `item_type = ${ph(ctx.tx, 4)}, uom = ${ph(ctx.tx, 5)}, costing_method = ${ph(ctx.tx, 6)}, ` +
          `track_serials = ${ph(ctx.tx, 7)}, default_cost_num = ${ph(ctx.tx, 8)}, default_cost_denom = ${ph(ctx.tx, 9)}, ` +
          `unit_price_num = ${ph(ctx.tx, 10)}, unit_price_denom = ${ph(ctx.tx, 11)}, ` +
          `reorder_point_num = ${ph(ctx.tx, 12)}, reorder_point_denom = ${ph(ctx.tx, 13)}, ` +
          `reorder_qty_num = ${ph(ctx.tx, 14)}, reorder_qty_denom = ${ph(ctx.tx, 15)}, ` +
          `asset_account_id = ${ph(ctx.tx, 16)}, cogs_account_id = ${ph(ctx.tx, 17)}, revenue_account_id = ${ph(ctx.tx, 18)}, ` +
          `preferred_vendor_id = ${ph(ctx.tx, 19)}, active = ${ph(ctx.tx, 20)}, updated_at = ${ph(ctx.tx, 21)}, version = version + 1 ` +
          `WHERE id = ${ph(ctx.tx, 22)} AND company_id = ${ph(ctx.tx, 23)} AND book_id = ${ph(ctx.tx, 24)} AND version = ${ph(ctx.tx, 25)}`,
        [
          sku,
          name,
          description,
          itemType,
          uom,
          costingMethod,
          boolParam(ctx.tx, trackSerials),
          defaultCost.num,
          defaultCost.denom,
          unitPrice.num,
          unitPrice.denom,
          reorderPoint.num,
          reorderPoint.denom,
          reorderQty.num,
          reorderQty.denom,
          assetAccountId,
          cogsAccountId,
          revenueAccountId,
          preferredVendorId,
          boolParam(ctx.tx, nextActive),
          now,
          existing.id,
          scope.companyId,
          scope.bookId,
          existing.version,
        ],
      );
      if (result.affectedRows !== 1) {
        throw new AccountingError("E_CONFLICT", "inventory item changed concurrently; re-fetch and retry");
      }
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AccountingError("E_CONFLICT", `inventory item SKU "${sku}" already exists in the active book`);
      }
      throw error;
    }
    return loadItem(ctx.tx, scope, existing.id);
  }

  async getItem(input: { readonly companyId?: string; readonly bookId: string; readonly id: string }): Promise<InventoryItemRecord> {
    const scope = readScope(input);
    await loadBook(this.driver, scope);
    return loadItem(this.driver, scope, input.id);
  }

  async listItems(input: InventoryScope & { readonly active?: boolean; readonly itemType?: string }): Promise<InventoryItemRecord[]> {
    const scope = readScope(input);
    await loadBook(this.driver, scope);
    const params: unknown[] = [scope.companyId, scope.bookId];
    let sql = `SELECT * FROM inventory_items WHERE company_id = ${ph(this.driver, 1)} AND book_id = ${ph(this.driver, 2)}`;
    if (input.active !== undefined) {
      params.push(boolParam(this.driver, input.active));
      sql += ` AND active = ${ph(this.driver, params.length)}`;
    }
    if (input.itemType !== undefined) {
      params.push(enumValue(input.itemType, ITEM_TYPES, "itemType"));
      sql += ` AND item_type = ${ph(this.driver, params.length)}`;
    }
    sql += " ORDER BY sku, id";
    const rows = await this.driver.query(sql, params as never[]);
    return rows.map(mapItem);
  }

  // ---------------------------------------------------------- stock & reads
  async listStock(input: InventoryScope & { readonly itemId?: string; readonly locationId?: string }): Promise<InventoryStockRecord[]> {
    const scope = readScope(input);
    await loadBook(this.driver, scope);
    const params: unknown[] = [scope.companyId, scope.bookId];
    let sql = `SELECT * FROM inventory_stock WHERE company_id = ${ph(this.driver, 1)} AND book_id = ${ph(this.driver, 2)}`;
    if (input.itemId) {
      params.push(input.itemId);
      sql += ` AND item_id = ${ph(this.driver, params.length)}`;
    }
    if (input.locationId) {
      params.push(input.locationId);
      sql += ` AND location_id = ${ph(this.driver, params.length)}`;
    }
    sql += " ORDER BY item_id, location_id";
    return (await this.driver.query(sql, params as never[])).map(mapStock);
  }

  async listMovements(
    input: InventoryScope & {
      readonly itemId?: string;
      readonly locationId?: string;
      readonly movementType?: string;
      readonly fromDate?: string;
      readonly toDate?: string;
    },
  ): Promise<InventoryMovementRecord[]> {
    const scope = readScope(input);
    await loadBook(this.driver, scope);
    const params: unknown[] = [scope.companyId, scope.bookId];
    let sql = `SELECT * FROM inventory_movements WHERE company_id = ${ph(this.driver, 1)} AND book_id = ${ph(this.driver, 2)}`;
    for (const [column, value] of [
      ["item_id", input.itemId],
      ["location_id", input.locationId],
      ["movement_type", input.movementType],
    ] as const) {
      if (value !== undefined) {
        params.push(value);
        sql += ` AND ${column} = ${ph(this.driver, params.length)}`;
      }
    }
    if (input.fromDate) {
      params.push(assertIsoDate(input.fromDate, "fromDate"));
      sql += ` AND movement_date >= ${ph(this.driver, params.length)}`;
    }
    if (input.toDate) {
      params.push(assertIsoDate(input.toDate, "toDate"));
      sql += ` AND movement_date <= ${ph(this.driver, params.length)}`;
    }
    sql += " ORDER BY movement_date, created_at, id";
    return (await this.driver.query(sql, params as never[])).map(mapMovement);
  }

  async listSerials(
    input: InventoryScope & {
      readonly itemId?: string;
      readonly locationId?: string;
      readonly status?: string;
      readonly serialNumber?: string;
    },
  ): Promise<InventorySerialRecord[]> {
    const scope = readScope(input);
    await loadBook(this.driver, scope);
    const params: unknown[] = [scope.companyId, scope.bookId];
    let sql = `SELECT * FROM inventory_serials WHERE company_id = ${ph(this.driver, 1)} AND book_id = ${ph(this.driver, 2)}`;
    for (const [column, value] of [
      ["item_id", input.itemId],
      ["location_id", input.locationId],
      ["status", input.status],
      ["serial_number", input.serialNumber],
    ] as const) {
      if (value !== undefined) {
        params.push(value);
        sql += ` AND ${column} = ${ph(this.driver, params.length)}`;
      }
    }
    sql += " ORDER BY item_id, serial_number, id";
    return (await this.driver.query(sql, params as never[])).map(mapSerial);
  }

  // ------------------------------------------------------------ receiveStock
  async receiveStock(
    ctx: InventoryExecutionContext,
    input: ReceiveStockInput,
    options?: InventoryMutationOptions,
  ): Promise<InventoryOperationResult> {
    assertContext(ctx);
    const scope = scopeFromInput(ctx, input);
    const item = await loadItem(ctx.tx, scope, input.itemId);
    const location = await loadLocation(ctx.tx, scope, input.locationId);
    const movementDate = assertIsoDate(input.movementDate, "movementDate");
    const quantity = parseQuantity(input.quantity, "quantity");
    const unitCost = parseMoneyNonNegative(input.unitCost, "unitCost");
    const memo = optionalText(input.memo, "memo", 1000);
    const serialsInput = parseSerialList(input.serialNumbers, "serialNumbers");
    const existingMovements = await existingMovementsForOperation(ctx.tx, scope, ctx, "receipt");
    if (item.trackSerials) {
      const integerQty = toIntegerBigInt(quantity, "quantity");
      if (integerQty <= 0n || integerQty > 100000n) {
        throw new AccountingError("E_CLI_ARGS", "serialized receipt quantity must be a positive integer");
      }
      if (BigInt(serialsInput.length) !== integerQty) {
        if (existingMovements.length > 0) {
          throw new AccountingError(
            "E_CONFLICT",
            "idempotency key was reused with a different inventory payload (serialNumbers)",
            { field: "serialNumbers" },
          );
        }
        throw new AccountingError(
          "E_CLI_ARGS",
          `serial-tracked receipt requires exactly ${integerQty.toString()} serial numbers (got ${serialsInput.length})`,
        );
      }
    } else if (serialsInput.length > 0) {
      if (existingMovements.length > 0) {
        throw new AccountingError(
          "E_CONFLICT",
          "idempotency key was reused with a different inventory payload (serialNumbers)",
          { field: "serialNumbers" },
        );
      }
      throw new AccountingError("E_CLI_ARGS", "serialNumbers supplied for an item that does not track serials");
    }
    const offsetAccountId = optionalText(input.offsetAccountId, "offsetAccountId", 128);
    const totalCost = mul(quantity, unitCost, "receipt total cost");
    const expectedSteps = item.trackSerials
      ? serialsInput.map((serialNumber) => `receipt:${serialNumber}`)
      : ["receipt:0"];
    if (existingMovements.length > 0) {
      const replay = orderReplayMovements(ctx, existingMovements, expectedSteps);
      for (let index = 0; index < replay.length; index += 1) {
        const movement = replay[index]!;
        assertReplayMovementMatches(movement, {
          movementType: "receipt",
          itemId: item.id,
          locationId: location.id,
          ...(item.trackSerials ? {} : { serialId: null }),
          qtyDelta: item.trackSerials ? ONE : quantity,
          unitCost,
          totalCost: item.trackSerials ? unitCost : totalCost,
          sourceType: null,
          sourceId: null,
          jobId: null,
          memo,
          movementDate,
        });
        if (item.trackSerials && !movement.serialId) {
          throw new AccountingError(
            "E_CONFLICT",
            `idempotency key "${movement.idempotencyKey ?? ""}" was reused with a different inventory payload (serialId)`,
            { idempotencyKey: movement.idempotencyKey, field: "serialId" },
          );
        }
      }
      if (offsetAccountId) {
        await assertReplayGlAccount(
          ctx.tx,
          scope,
          replay[0]!.glTxId,
          offsetAccountId,
          "offsetAccountId",
        );
      }
      const replayTotal = replay.reduce(
        (sum, movement) => add(sum, movement.totalCost, "replay receipt total cost"),
        ZERO,
      );
      return {
        replayed: true,
        movement: replay[0]!,
        movements: replay,
        stock: await queryStockRow(ctx.tx, scope, item.id, location.id),
        serials: await loadReplaySerials(ctx.tx, scope, replay),
        totalCost: replayTotal,
        glTransaction: replayGlTransaction(replay),
      };
    }

    let offsetRow: Record<string, unknown>;
    if (offsetAccountId) {
      offsetRow = await loadAccount(ctx.tx, scope, offsetAccountId, "offsetAccountId");
    } else {
      const rows = await ctx.tx.query(
        `SELECT * FROM accounts WHERE company_id = ${ph(ctx.tx, 1)} AND book_id = ${ph(ctx.tx, 2)} AND account_type IN ('LIABILITY', 'PAYABLE', 'EQUITY') ` +
          `AND archived = ${ph(ctx.tx, 3)} AND placeholder = ${ph(ctx.tx, 4)} ` +
          `AND (lower(name) LIKE '%inventory clearing%' OR lower(name) LIKE '%accrued purchases%') ORDER BY code, id LIMIT 1`,
        [scope.companyId, scope.bookId, boolParam(ctx.tx, false), boolParam(ctx.tx, false)],
      );
      if (!rows[0]) {
        throw new AccountingError(
          "E_CLI_ARGS",
          "offsetAccountId is required (no Inventory Clearing / Accrued Purchases account was found)",
        );
      }
      offsetRow = rows[0] as Record<string, unknown>;
    }
    assertAccountType(String(offsetRow.id), offsetRow, ["LIABILITY", "PAYABLE", "EQUITY"], "offsetAccountId");
    const assetRow = await loadAccount(ctx.tx, scope, item.assetAccountId, "assetAccountId");
    assertAccountType(item.assetAccountId, assetRow, ["ASSET"], "assetAccountId");

    interface SerialPlan {
      readonly id: string;
      readonly serialNumber: string;
      readonly existing: InventorySerialRecord | null;
    }
    const serialPlans: SerialPlan[] = [];
    for (const serialNumber of serialsInput) {
      const existingRows = await ctx.tx.query(
        `SELECT * FROM inventory_serials WHERE book_id = ${ph(ctx.tx, 1)} AND item_id = ${ph(ctx.tx, 2)} AND serial_number = ${ph(ctx.tx, 3)} LIMIT 1`,
        [scope.bookId, item.id, serialNumber],
      );
      const existing = existingRows[0] ? mapSerial(existingRows[0]) : null;
      if (existing && existing.status !== "returned") {
        throw new AccountingError(
          "E_INVENTORY_SERIAL_CONFLICT",
          `serial number "${serialNumber}" already exists with status "${existing.status}"`,
          { serialNumber },
        );
      }
      serialPlans.push({ id: existing?.id ?? newId(), serialNumber, existing });
    }
    const movementPlans: MovementPlan[] = item.trackSerials
      ? serialPlans.map((serialPlan, index) => ({
          step: `receipt:${serialPlan.serialNumber}`,
          fields: {
            movementType: "receipt",
            itemId: item.id,
            locationId: location.id,
            serialId: serialPlan.id,
            qtyDelta: ONE,
            unitCost,
            totalCost: unitCost,
            sourceType: null,
            sourceId: null,
            jobId: null,
            costCenterId: location.costCenterId,
            memo,
            movementDate,
          },
        }))
      : [
          {
            step: "receipt:0",
            fields: {
              movementType: "receipt",
              itemId: item.id,
              locationId: location.id,
              serialId: null,
              qtyDelta: quantity,
              unitCost,
              totalCost,
              sourceType: null,
              sourceId: null,
              jobId: null,
              costCenterId: location.costCenterId,
              memo,
              movementDate,
            },
          },
        ];
    const glTransaction = await this.postGl(ctx, scope, options, {
      step: "receipt:gl",
      postDate: movementDate,
      description: `Inventory receipt ${item.sku} × ${formatQuantity(quantity)}`,
      splits: [
        { accountId: item.assetAccountId, value: totalCost, memo: `Receipt ${item.sku}` },
        { accountId: String(offsetRow.id), value: neg(totalCost), memo: `Receipt ${item.sku}` },
      ],
      jobId: null,
      costCenterId: location.costCenterId,
    });

    const now = ctx.now.toISOString();
    const updatedSerials: InventorySerialRecord[] = [];
    for (const serialPlan of serialPlans) {
      if (serialPlan.existing) {
        const result = await ctx.tx.execute(
          `UPDATE inventory_serials SET location_id = ${ph(ctx.tx, 1)}, unit_cost_num = ${ph(ctx.tx, 2)}, unit_cost_denom = ${ph(ctx.tx, 3)}, ` +
            `status = 'in_stock', reserved_proposal_id = NULL, job_id = NULL, issued_invoice_id = NULL, updated_at = ${ph(ctx.tx, 4)}, version = version + 1 ` +
            `WHERE id = ${ph(ctx.tx, 5)} AND company_id = ${ph(ctx.tx, 6)} AND book_id = ${ph(ctx.tx, 7)} AND status = 'returned' AND version = ${ph(ctx.tx, 8)}`,
          [
            location.id,
            unitCost.num,
            unitCost.denom,
            now,
            serialPlan.id,
            scope.companyId,
            scope.bookId,
            serialPlan.existing.version,
          ],
        );
        if (result.affectedRows !== 1) {
          throw new AccountingError("E_INVENTORY_SERIAL_CONFLICT", `serial "${serialPlan.serialNumber}" changed concurrently`);
        }
      } else {
        try {
          await insertRow(ctx.tx, "inventory_serials", {
            id: serialPlan.id,
            company_id: scope.companyId,
            book_id: scope.bookId,
            item_id: item.id,
            serial_number: serialPlan.serialNumber,
            location_id: location.id,
            unit_cost_num: unitCost.num,
            unit_cost_denom: unitCost.denom,
            status: "in_stock",
            reserved_proposal_id: null,
            job_id: null,
            issued_invoice_id: null,
            version: 1,
            created_at: now,
            updated_at: now,
          });
        } catch (error) {
          if (isUniqueViolation(error)) {
            throw new AccountingError("E_INVENTORY_SERIAL_CONFLICT", `serial number "${serialPlan.serialNumber}" already exists`);
          }
          throw error;
        }
      }
      const rows = await ctx.tx.query(
        `SELECT * FROM inventory_serials WHERE id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)} AND book_id = ${ph(ctx.tx, 3)}`,
        [serialPlan.id, scope.companyId, scope.bookId],
      );
      updatedSerials.push(mapSerial(rows[0]!));
    }
    const stockBefore = await getOrCreateStock(ctx.tx, ctx, scope, item.id, location.id);
    const stock = await updateStockConditional(ctx.tx, ctx, scope, stockBefore, {
      qtyOnHand: add(stockBefore.qtyOnHand, quantity, "receipt qty"),
      qtyReserved: stockBefore.qtyReserved,
      totalCost: add(stockBefore.totalCost, totalCost, "receipt cost"),
    });
    const movements: InventoryMovementRecord[] = [];
    for (const plan of movementPlans) {
      movements.push(await insertMovement(ctx.tx, ctx, scope, plan, glTransaction?.id ?? null));
    }
    return {
      replayed: false,
      movement: movements[0]!,
      movements,
      stock,
      serials: updatedSerials,
      totalCost,
      glTransaction,
    };
  }

  // ------------------------------------------------------------ transferStock
  async transferStock(
    ctx: InventoryExecutionContext,
    input: TransferStockInput,
    options?: InventoryMutationOptions,
  ): Promise<InventoryOperationResult> {
    assertContext(ctx);
    const scope = scopeFromInput(ctx, input);
    const item = await loadItem(ctx.tx, scope, input.itemId);
    const fromId = requiredText(input.fromLocationId ?? input.locationId, "fromLocationId", 128);
    const toId = requiredText(input.toLocationId, "toLocationId", 128);
    if (fromId === toId) throw new AccountingError("E_CLI_ARGS", "transfer source and destination locations must differ");
    const fromLocation = await loadLocation(ctx.tx, scope, fromId);
    const toLocation = await loadLocation(ctx.tx, scope, toId);
    const movementDate = assertIsoDate(input.movementDate, "movementDate");
    const quantity = parseQuantity(input.quantity, "quantity");
    const memo = optionalText(input.memo, "memo", 1000);
    let serial: InventorySerialRecord | null = null;
    if (item.trackSerials) {
      const serialKey = input.serialId ?? input.serialNumber;
      if (!serialKey) throw new AccountingError("E_CLI_ARGS", "transfer of a serialized item requires serialId or serialNumber");
      if (!equal(quantity, ONE)) {
        throw new AccountingError("E_CLI_ARGS", "serialized transfers require quantity 1");
      }
      const rows = await ctx.tx.query(
        input.serialId
          ? `SELECT * FROM inventory_serials WHERE id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)} AND book_id = ${ph(ctx.tx, 3)} LIMIT 1`
          : `SELECT * FROM inventory_serials WHERE item_id = ${ph(ctx.tx, 1)} AND serial_number = ${ph(ctx.tx, 2)} AND company_id = ${ph(ctx.tx, 3)} AND book_id = ${ph(ctx.tx, 4)} LIMIT 1`,
        input.serialId
          ? [input.serialId, scope.companyId, scope.bookId]
          : [item.id, String(serialKey), scope.companyId, scope.bookId],
      );
      if (!rows[0]) throw new AccountingError("E_INVENTORY_NOT_FOUND", "inventory serial not found");
      serial = mapSerial(rows[0]);
    } else if (input.serialId || input.serialNumber) {
      throw new AccountingError("E_CLI_ARGS", "serialId/serialNumber supplied for a non-serialized item");
    }
    const existingMovements = await existingMovementsForOperation(ctx.tx, scope, ctx, "transfer");
    if (existingMovements.length > 0) {
      const replay = orderReplayMovements(ctx, existingMovements, ["transfer:out", "transfer:in"]);
      assertReplayMovementMatches(replay[0]!, {
        movementType: "transfer_out",
        itemId: item.id,
        locationId: fromLocation.id,
        serialId: serial?.id ?? null,
        qtyDelta: neg(quantity),
        sourceType: "transfer",
        sourceId: toLocation.id,
        jobId: null,
        memo,
        movementDate,
      });
      assertReplayMovementMatches(replay[1]!, {
        movementType: "transfer_in",
        itemId: item.id,
        locationId: toLocation.id,
        serialId: serial?.id ?? null,
        qtyDelta: quantity,
        sourceType: "transfer",
        sourceId: fromLocation.id,
        jobId: null,
        memo,
        movementDate,
      });
      const incoming = replay.find((movement) => movement.movementType === "transfer_in")!;
      return {
        replayed: true,
        movements: replay,
        stock: await queryStockRow(ctx.tx, scope, item.id, fromLocation.id),
        toStock: await queryStockRow(ctx.tx, scope, item.id, toLocation.id),
        serials: await loadReplaySerials(ctx.tx, scope, replay),
        totalCost: incoming.totalCost,
        glTransaction: replayGlTransaction(replay),
      };
    }
    const fromStock = await getOrCreateStock(ctx.tx, ctx, scope, item.id, fromLocation.id);
    if (compare(quantity, fromStock.available) > 0) {
      throw new AccountingError(
        "E_INVENTORY_INSUFFICIENT_STOCK",
        `insufficient available stock for item "${item.sku}" at "${fromLocation.code}"`,
        { available: wireRat(fromStock.available), requested: wireRat(quantity) },
      );
    }
    let transferCost: Rat;
    if (serial) {
      if (serial.itemId !== item.id || serial.locationId !== fromLocation.id || serial.status !== "in_stock") {
        throw new AccountingError(
          "E_INVENTORY_SERIAL_CONFLICT",
          `serial "${serial.serialNumber}" is not in stock at the source location`,
        );
      }
      transferCost = serial.unitCost;
    } else {
      transferCost = compare(quantity, fromStock.qtyOnHand) === 0
        ? fromStock.totalCost
        : mul(fromStock.totalCost, div(quantity, fromStock.qtyOnHand, "transfer ratio"), "transfer cost");
    }
    const unitCost = div(transferCost, quantity, "transfer unit cost");
    const movementPlans: MovementPlan[] = [
      {
        step: "transfer:out",
        fields: {
          movementType: "transfer_out",
          itemId: item.id,
          locationId: fromLocation.id,
          serialId: serial?.id ?? null,
          qtyDelta: neg(quantity),
          unitCost,
          totalCost: neg(transferCost),
          sourceType: "transfer",
          sourceId: toLocation.id,
          jobId: null,
          costCenterId: fromLocation.costCenterId,
          memo,
          movementDate,
        },
      },
      {
        step: "transfer:in",
        fields: {
          movementType: "transfer_in",
          itemId: item.id,
          locationId: toLocation.id,
          serialId: serial?.id ?? null,
          qtyDelta: quantity,
          unitCost,
          totalCost: transferCost,
          sourceType: "transfer",
          sourceId: fromLocation.id,
          jobId: null,
          costCenterId: toLocation.costCenterId,
          memo,
          movementDate,
        },
      },
    ];
    if (serial) {
      const result = await ctx.tx.execute(
        `UPDATE inventory_serials SET location_id = ${ph(ctx.tx, 1)}, updated_at = ${ph(ctx.tx, 2)}, version = version + 1 ` +
          `WHERE id = ${ph(ctx.tx, 3)} AND company_id = ${ph(ctx.tx, 4)} AND book_id = ${ph(ctx.tx, 5)} AND status = 'in_stock' AND version = ${ph(ctx.tx, 6)}`,
        [toLocation.id, ctx.now.toISOString(), serial.id, scope.companyId, scope.bookId, serial.version],
      );
      if (result.affectedRows !== 1) {
        throw new AccountingError("E_INVENTORY_SERIAL_CONFLICT", `serial "${serial.serialNumber}" changed concurrently`);
      }
    }
    const fromUpdated = await updateStockConditional(ctx.tx, ctx, scope, fromStock, {
      qtyOnHand: sub(fromStock.qtyOnHand, quantity, "transfer from qty"),
      qtyReserved: fromStock.qtyReserved,
      totalCost: sub(fromStock.totalCost, transferCost, "transfer from cost"),
    });
    const toBefore = await getOrCreateStock(ctx.tx, ctx, scope, item.id, toLocation.id);
    const toUpdated = await updateStockConditional(ctx.tx, ctx, scope, toBefore, {
      qtyOnHand: add(toBefore.qtyOnHand, quantity, "transfer to qty"),
      qtyReserved: toBefore.qtyReserved,
      totalCost: add(toBefore.totalCost, transferCost, "transfer to cost"),
    });
    const movements: InventoryMovementRecord[] = [];
    for (const plan of movementPlans) {
      movements.push(await insertMovement(ctx.tx, ctx, scope, plan, null));
    }
    void options;
    return {
      replayed: false,
      movement: movements[0]!,
      movements,
      stock: fromUpdated,
      toStock: toUpdated,
      serials: serial
        ? [
            mapSerial(
              (
                await ctx.tx.query(
                  `SELECT * FROM inventory_serials WHERE id = ${ph(ctx.tx, 1)}`,
                  [serial.id],
                )
              )[0]!,
            ),
          ]
        : [],
      totalCost: transferCost,
      glTransaction: null,
    };
  }

  // --------------------------------------------------------------- issueStock
  private async issueSingle(
    ctx: InventoryExecutionContext,
    scope: { companyId: string; bookId: string },
    input: IssueStockInput,
    options: InventoryMutationOptions | undefined,
    stepPrefix: string,
    allowReserved: boolean,
  ): Promise<InventoryOperationResult> {
    const item = await loadItem(ctx.tx, scope, input.itemId);
    const location = await loadLocation(ctx.tx, scope, input.locationId);
    const movementDate = assertIsoDate(input.movementDate ?? ctx.now.toISOString().slice(0, 10), "movementDate");
    const quantity = parseQuantity(input.quantity, "quantity");
    const memo = optionalText(input.memo, "memo", 1000);
    const jobId = optionalText(input.jobId, "jobId", 128);
    const costCenterId = optionalText(input.costCenterId, "costCenterId", 128) ?? location.costCenterId;
    const sourceType = optionalText(input.sourceType, "sourceType", 64) ?? (input.invoiceId ? "invoice" : input.proposalId ? "project_proposal" : null);
    const sourceId = optionalText(input.sourceId, "sourceId", 128) ?? input.invoiceId ?? input.proposalId ?? null;
    const serialInputs = [
      ...(input.serialId ? [input.serialId] : []),
      ...(Array.isArray(input.serialIds) ? input.serialIds : []),
    ];
    const serialNumbers = parseSerialList(input.serialNumbers, "serialNumbers");
    const existingMovements = await existingMovementsForOperation(ctx.tx, scope, ctx, stepPrefix);
    let serials: InventorySerialRecord[] = [];
    if (item.trackSerials) {
      if (serialInputs.length > 0 && serialNumbers.length > 0) {
        if (existingMovements.length > 0) {
          throw new AccountingError(
            "E_CONFLICT",
            "idempotency key was reused with a different inventory payload (serial references)",
            { field: "serial references" },
          );
        }
        throw new AccountingError("E_CLI_ARGS", "provide serialIds or serialNumbers, not both");
      }
      const count = serialInputs.length > 0 ? serialInputs.length : serialNumbers.length;
      const integerQty = toIntegerBigInt(quantity, "quantity");
      if (integerQty <= 0n || BigInt(count) !== integerQty) {
        if (existingMovements.length > 0) {
          throw new AccountingError(
            "E_CONFLICT",
            "idempotency key was reused with a different inventory payload (quantity)",
            { field: "quantity" },
          );
        }
        throw new AccountingError(
          "E_CLI_ARGS",
          `serialized issue requires exactly ${integerQty.toString()} serial references (got ${count})`,
        );
      }
      for (const serialId of serialInputs) {
        const rows = await ctx.tx.query(
          `SELECT * FROM inventory_serials WHERE id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)} AND book_id = ${ph(ctx.tx, 3)} LIMIT 1`,
          [serialId, scope.companyId, scope.bookId],
        );
        if (!rows[0]) throw new AccountingError("E_INVENTORY_NOT_FOUND", `inventory serial "${serialId}" not found`);
        serials.push(mapSerial(rows[0]));
      }
      for (const serialNumber of serialNumbers) {
        const rows = await ctx.tx.query(
          `SELECT * FROM inventory_serials WHERE item_id = ${ph(ctx.tx, 1)} AND serial_number = ${ph(ctx.tx, 2)} AND company_id = ${ph(ctx.tx, 3)} AND book_id = ${ph(ctx.tx, 4)} LIMIT 1`,
          [item.id, serialNumber, scope.companyId, scope.bookId],
        );
        if (!rows[0]) throw new AccountingError("E_INVENTORY_NOT_FOUND", `inventory serial "${serialNumber}" not found`);
        serials.push(mapSerial(rows[0]));
      }
      const seen = new Set<string>();
      for (const serial of serials) {
        if (seen.has(serial.id)) throw new AccountingError("E_INVENTORY_SERIAL_CONFLICT", "duplicate serial reference in issue");
        seen.add(serial.id);
      }
    } else if (serialInputs.length > 0 || serialNumbers.length > 0) {
      if (existingMovements.length > 0) {
        throw new AccountingError(
          "E_CONFLICT",
          "idempotency key was reused with a different inventory payload (serial references)",
          { field: "serial references" },
        );
      }
      throw new AccountingError("E_CLI_ARGS", "serial references supplied for a non-serialized item");
    }
    const expectedSteps = item.trackSerials
      ? serials.map((serial) => `${stepPrefix}:${serial.serialNumber}`)
      : [`${stepPrefix}:0`];
    if (existingMovements.length > 0) {
      const replay = orderReplayMovements(ctx, existingMovements, expectedSteps);
      for (let index = 0; index < replay.length; index += 1) {
        const movement = replay[index]!;
        assertReplayMovementMatches(movement, {
          movementType: "issue",
          itemId: item.id,
          locationId: location.id,
          serialId: item.trackSerials ? serials[index]!.id : null,
          qtyDelta: item.trackSerials ? neg(ONE) : neg(quantity),
          sourceType,
          sourceId,
          jobId,
          costCenterId,
          memo,
          movementDate,
        });
      }
      const replayTotal = replay.reduce(
        (sum, movement) => add(sum, abs(movement.totalCost), "replay issue total cost"),
        ZERO,
      );
      return {
        replayed: true,
        movement: replay[0]!,
        movements: replay,
        stock: await queryStockRow(ctx.tx, scope, item.id, location.id),
        serials: await loadReplaySerials(ctx.tx, scope, replay),
        totalCost: replayTotal,
        glTransaction: replayGlTransaction(replay),
      };
    }
    if (jobId) await validateOptionalReference(ctx.tx, engineOf(ctx.tx), scope, "jobs", jobId, "jobId");
    if (costCenterId) {
      await validateOptionalReference(ctx.tx, engineOf(ctx.tx), scope, "cost_centers", costCenterId, "costCenterId");
    }
    const stock = await getOrCreateStock(ctx.tx, ctx, scope, item.id, location.id);
    if (item.trackSerials) {
      for (const serial of serials) {
        if (serial.itemId !== item.id || serial.locationId !== location.id) {
          throw new AccountingError(
            "E_INVENTORY_SERIAL_CONFLICT",
            `serial "${serial.serialNumber}" is not for this item/location`,
          );
        }
        const ownsReservation =
          serial.reservedProposalId === null ||
          (!!input.proposalId && serial.reservedProposalId === input.proposalId);
        const reservedAllowed =
          serial.status === "reserved" &&
          ownsReservation &&
          (allowReserved || (!!input.proposalId && serial.reservedProposalId === input.proposalId));
        if (serial.status !== "in_stock" && !reservedAllowed) {
          throw new AccountingError(
            "E_INVENTORY_SERIAL_CONFLICT",
            `serial "${serial.serialNumber}" is not available for issue (status: ${serial.status})`,
          );
        }
      }
    }
    const reservedConsumed = item.trackSerials
      ? serials.reduce(
          (sum, serial) =>
            serial.status === "reserved" ? add(sum, ONE, "issue reserved serial count") : sum,
          ZERO,
        )
      : input.proposalId && stock.qtyReserved.num > 0n
        ? minRat(quantity, stock.qtyReserved)
        : ZERO;
    const availableRequest = add(stock.available, reservedConsumed, "available plus reserved");
    if (compare(quantity, availableRequest) > 0) {
      throw new AccountingError(
        "E_INVENTORY_INSUFFICIENT_STOCK",
        `insufficient inventory stock for item "${item.sku}" at location "${location.code}"`,
        { available: wireRat(stock.available), requested: wireRat(quantity) },
      );
    }
    let issueCost: Rat;
    if (item.trackSerials) {
      issueCost = serials.reduce((total, serial) => add(total, serial.unitCost, "serial issue cost"), ZERO);
    } else if (compare(quantity, stock.qtyOnHand) === 0) {
      issueCost = stock.totalCost;
    } else {
      if (stock.qtyOnHand.num <= 0n) {
        throw new AccountingError("E_INVENTORY_INSUFFICIENT_STOCK", "no stock on hand to issue");
      }
      issueCost = roundHalfEvenCents(
        mul(quantity, div(stock.totalCost, stock.qtyOnHand, "WAC unit cost"), "WAC issue cost"),
      );
    }
    const newQty = sub(stock.qtyOnHand, quantity, "issue qty");
    const newReserved = sub(stock.qtyReserved, reservedConsumed, "issue reserved");
    const newTotal = sub(stock.totalCost, issueCost, "issue cost");
    if (newQty.num < 0n || newReserved.num < 0n) {
      throw new AccountingError("E_INVENTORY_INSUFFICIENT_STOCK", "issue would make stock negative");
    }
    if (newTotal.num < 0n) {
      throw new AccountingError("E_NUMERIC_OVERFLOW", "issue cost exceeds stock total cost");
    }
    const movementPlans: MovementPlan[] = item.trackSerials
      ? serials.map((serial) => ({
          step: `${stepPrefix}:${serial.serialNumber}`,
          fields: {
            movementType: "issue",
            itemId: item.id,
            locationId: location.id,
            serialId: serial.id,
            qtyDelta: neg(ONE),
            unitCost: serial.unitCost,
            totalCost: neg(serial.unitCost),
            sourceType,
            sourceId,
            jobId,
            costCenterId,
            memo,
            movementDate,
          },
        }))
      : [
          {
            step: `${stepPrefix}:0`,
            fields: {
              movementType: "issue",
              itemId: item.id,
              locationId: location.id,
              serialId: null,
              qtyDelta: neg(quantity),
              unitCost: quantity.num === 0n ? ZERO : div(issueCost, quantity, "issue unit cost"),
              totalCost: neg(issueCost),
              sourceType,
              sourceId,
              jobId,
              costCenterId,
              memo,
              movementDate,
            },
          },
        ];
    const glTransaction = await this.postGl(ctx, scope, options, {
      step: `${stepPrefix}:gl`,
      postDate: movementDate,
      description: `Inventory issue ${item.sku} × ${formatQuantity(quantity)}`,
      num: sourceId,
      splits: [
        { accountId: item.cogsAccountId, value: issueCost, memo: `COGS ${item.sku}` },
        { accountId: item.assetAccountId, value: neg(issueCost), memo: `Issue ${item.sku}` },
      ],
      jobId,
      costCenterId,
    });
    const updatedSerials: InventorySerialRecord[] = [];
    if (item.trackSerials) {
      const now = ctx.now.toISOString();
      for (const serial of serials) {
        const result = await ctx.tx.execute(
          `UPDATE inventory_serials SET status = 'issued', reserved_proposal_id = NULL, job_id = ${ph(ctx.tx, 1)}, ` +
            `issued_invoice_id = ${ph(ctx.tx, 2)}, updated_at = ${ph(ctx.tx, 3)}, version = version + 1 ` +
            `WHERE id = ${ph(ctx.tx, 4)} AND company_id = ${ph(ctx.tx, 5)} AND book_id = ${ph(ctx.tx, 6)} AND status = ${ph(ctx.tx, 7)} AND version = ${ph(ctx.tx, 8)}`,
          [
            jobId,
            input.invoiceId ?? null,
            now,
            serial.id,
            scope.companyId,
            scope.bookId,
            serial.status,
            serial.version,
          ],
        );
        if (result.affectedRows !== 1) {
          throw new AccountingError(
            "E_INVENTORY_SERIAL_CONFLICT",
            `serial "${serial.serialNumber}" changed concurrently or is no longer available`,
          );
        }
        const rows = await ctx.tx.query(
          `SELECT * FROM inventory_serials WHERE id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)} AND book_id = ${ph(ctx.tx, 3)}`,
          [serial.id, scope.companyId, scope.bookId],
        );
        updatedSerials.push(mapSerial(rows[0]!));
      }
    }
    const stockUpdated = await updateStockConditional(ctx.tx, ctx, scope, stock, {
      qtyOnHand: newQty,
      qtyReserved: newReserved,
      totalCost: newTotal,
    });
    const movements: InventoryMovementRecord[] = [];
    for (const plan of movementPlans) {
      movements.push(await insertMovement(ctx.tx, ctx, scope, plan, glTransaction?.id ?? null));
    }
    return {
      replayed: false,
      movement: movements[0]!,
      movements,
      stock: stockUpdated,
      serials: updatedSerials,
      totalCost: issueCost,
      glTransaction,
    };
  }

  async issueStock(
    ctx: InventoryExecutionContext,
    input: IssueStockInput,
    options?: InventoryMutationOptions,
  ): Promise<InventoryOperationResult> {
    assertContext(ctx);
    const scope = scopeFromInput(ctx, input);
    return this.issueSingle(ctx, scope, input, options, "issue", false);
  }

  async issueForInvoiceOrProject(
    ctx: InventoryExecutionContext,
    input: IssueForInvoiceOrProjectInput,
    options?: InventoryMutationOptions,
  ): Promise<InventoryOperationResult> {
    assertContext(ctx);
    const scope = scopeFromInput(ctx, input);
    const movementDate = input.movementDate ? assertIsoDate(input.movementDate, "movementDate") : ctx.now.toISOString().slice(0, 10);
    const rawLines = input.lines && input.lines.length > 0
      ? input.lines
      : [
          {
            itemId: input.itemId ?? "",
            ...(input.locationId !== undefined ? { locationId: input.locationId } : {}),
            ...(input.quantity !== undefined ? { quantity: input.quantity } : {}),
            ...(input.serialId !== undefined ? { serialId: input.serialId } : {}),
            ...(input.serialIds !== undefined ? { serialIds: input.serialIds } : {}),
            ...(input.serialNumbers !== undefined ? { serialNumbers: input.serialNumbers } : {}),
            ...(input.memo !== undefined ? { memo: input.memo } : {}),
          },
        ];
    const lines = rawLines.map((line) => {
      const record = line as {
        itemId: string;
        locationId?: string;
        quantity?: unknown;
        serialId?: string | null;
        serialIds?: readonly string[] | null;
        serialNumbers?: string | readonly string[] | null;
        jobId?: string | null;
        costCenterId?: string | null;
        memo?: string | null;
      };
      return {
        itemId: record.itemId,
        ...(record.locationId !== undefined ? { locationId: record.locationId } : {}),
        ...(record.quantity !== undefined ? { quantity: record.quantity } : {}),
        ...(record.serialId !== undefined ? { serialId: record.serialId } : {}),
        ...(record.serialIds !== undefined ? { serialIds: record.serialIds } : {}),
        ...(record.serialNumbers !== undefined ? { serialNumbers: record.serialNumbers } : {}),
        jobId: record.jobId ?? input.jobId ?? null,
        costCenterId: record.costCenterId ?? input.costCenterId ?? null,
        ...(record.memo !== undefined ? { memo: record.memo } : {}),
      };
    });
    if (lines.length === 0) throw new AccountingError("E_CLI_ARGS", "at least one inventory issue line is required");
    const umbrellaPrefix = `${idempotencyBase(ctx)}:stock-issue:`;
    const existingUmbrella = await existingMovementsForPrefix(ctx.tx, scope, umbrellaPrefix);
    if (existingUmbrella.length > 0) {
      const indexes = new Set<number>();
      for (const movement of existingUmbrella) {
        const key = movement.idempotencyKey ?? "";
        if (!key.startsWith(umbrellaPrefix)) {
          throw new AccountingError(
            "E_CONFLICT",
            "partial idempotent inventory replay detected",
            { idempotencyKey: key },
          );
        }
        const match = /^(\d+):/.exec(key.slice(umbrellaPrefix.length));
        if (!match) {
          throw new AccountingError(
            "E_CONFLICT",
            "partial idempotent inventory replay detected",
            { idempotencyKey: key },
          );
        }
        const lineIndex = Number(match[1]);
        if (!Number.isSafeInteger(lineIndex) || lineIndex < 0 || lineIndex >= lines.length) {
          throw new AccountingError(
            "E_CONFLICT",
            "idempotency key was reused with a different number of inventory issue lines",
            { lineIndex, lineCount: lines.length },
          );
        }
        indexes.add(lineIndex);
      }
      for (let index = 0; index < lines.length; index += 1) {
        if (!indexes.has(index)) {
          throw new AccountingError(
            "E_CONFLICT",
            "partial idempotent inventory replay detected",
            { missingLine: index, lineCount: lines.length },
          );
        }
      }
    }
    const allMovements: InventoryMovementRecord[] = [];
    const allSerials: InventorySerialRecord[] = [];
    let totalCost = ZERO;
    const glTransactions: InventoryGlResult[] = [];
    let lastStock: InventoryStockRecord | null = null;
    let replayed = true;
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]!;
      if (!line.itemId) throw new AccountingError("E_CLI_ARGS", `lines[${index}].itemId is required`);
      const locationId = line.locationId ?? input.locationId;
      if (!locationId) throw new AccountingError("E_CLI_ARGS", `lines[${index}].locationId is required`);
      const result = await this.issueSingle(
        ctx,
        scope,
        {
          itemId: line.itemId,
          locationId,
          movementDate,
          ...(line.quantity !== undefined ? { quantity: line.quantity } : {}),
          ...(line.serialId !== undefined ? { serialId: line.serialId } : {}),
          ...(line.serialIds !== undefined ? { serialIds: line.serialIds } : {}),
          ...(line.serialNumbers !== undefined ? { serialNumbers: line.serialNumbers } : {}),
          jobId: line.jobId ?? input.jobId ?? null,
          costCenterId: line.costCenterId ?? input.costCenterId ?? null,
          sourceType: input.invoiceId ? "invoice" : input.jobId ? "project" : null,
          sourceId: input.invoiceId ?? input.jobId ?? input.proposalId ?? null,
          invoiceId: input.invoiceId ?? null,
          proposalId: input.proposalId ?? null,
          memo: line.memo ?? input.memo ?? null,
        },
        options,
        `stock-issue:${index}`,
        true,
      );
      if (!result.replayed) replayed = false;
      allMovements.push(...result.movements);
      if (result.serials) allSerials.push(...result.serials);
      totalCost = add(totalCost, result.totalCost ?? ZERO, "aggregate issue cost");
      if (result.glTransaction) glTransactions.push(result.glTransaction);
      if (result.stock) lastStock = result.stock;
    }
    if (existingUmbrella.length > 0 && !replayed) {
      throw new AccountingError(
        "E_CONFLICT",
        "partial idempotent inventory replay detected across inventory issue lines",
      );
    }
    return {
      replayed,
      movement: allMovements[0]!,
      movements: allMovements,
      stock: lastStock,
      serials: allSerials,
      totalCost,
      glTransaction: glTransactions[0] ?? null,
    };
  }

  // -------------------------------------------------------------- reservations
  async reserveForProposal(
    ctx: InventoryExecutionContext,
    input: ReservationInput,
    options?: InventoryMutationOptions,
  ): Promise<InventoryOperationResult> {
    assertContext(ctx);
    const scope = scopeFromInput(ctx, input);
    void options;
    const item = await loadItem(ctx.tx, scope, input.itemId);
    const location = await loadLocation(ctx.tx, scope, input.locationId);
    const quantity = parseQuantity(input.quantity, "quantity");
    const proposalId = optionalText(input.proposalId, "proposalId", 128);
    const jobId = optionalText(input.jobId, "jobId", 128);
    const memo = optionalText(input.memo, "memo", 1000);
    const movementDate = ctx.now.toISOString().slice(0, 10);
    const serialInputs = [
      ...(input.serialId ? [input.serialId] : []),
      ...(Array.isArray(input.serialIds) ? input.serialIds : []),
    ];
    const serialNumbers = parseSerialList(input.serialNumbers, "serialNumbers");
    let serials: InventorySerialRecord[] = [];
    if (item.trackSerials) {
      for (const serialId of serialInputs) {
        const rows = await ctx.tx.query(
          `SELECT * FROM inventory_serials WHERE id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)} AND book_id = ${ph(ctx.tx, 3)} LIMIT 1`,
          [serialId, scope.companyId, scope.bookId],
        );
        if (!rows[0]) throw new AccountingError("E_INVENTORY_NOT_FOUND", `inventory serial "${serialId}" not found`);
        serials.push(mapSerial(rows[0]));
      }
      for (const serialNumber of serialNumbers) {
        const rows = await ctx.tx.query(
          `SELECT * FROM inventory_serials WHERE item_id = ${ph(ctx.tx, 1)} AND serial_number = ${ph(ctx.tx, 2)} AND company_id = ${ph(ctx.tx, 3)} AND book_id = ${ph(ctx.tx, 4)} LIMIT 1`,
          [item.id, serialNumber, scope.companyId, scope.bookId],
        );
        if (!rows[0]) throw new AccountingError("E_INVENTORY_NOT_FOUND", `inventory serial "${serialNumber}" not found`);
        serials.push(mapSerial(rows[0]));
      }
      const seen = new Set<string>();
      for (const serial of serials) {
        if (seen.has(serial.id)) throw new AccountingError("E_INVENTORY_SERIAL_CONFLICT", "duplicate serial reference in reservation");
        seen.add(serial.id);
      }
    }
    const integerQty = item.trackSerials ? toIntegerBigInt(quantity, "quantity") : null;
    const expectedSteps = item.trackSerials
      ? serials.map((serial) => `reserve:${serial.serialNumber}`)
      : [`reserve:${quantity.num.toString()}/${quantity.denom.toString()}:0`];
    const existingMovements = await existingMovementsForOperation(ctx.tx, scope, ctx, "reserve");
    if (existingMovements.length > 0) {
      if (integerQty !== null && BigInt(serials.length) !== integerQty) {
        throw new AccountingError(
          "E_CONFLICT",
          "idempotency key was reused with a different inventory payload (quantity)",
          { field: "quantity" },
        );
      }
      const replay = orderReplayMovements(ctx, existingMovements, expectedSteps);
      for (let index = 0; index < replay.length; index += 1) {
        assertReplayMovementMatches(replay[index]!, {
          movementType: "reservation",
          itemId: item.id,
          locationId: location.id,
          serialId: item.trackSerials ? serials[index]!.id : null,
          qtyDelta: ZERO,
          sourceType: "project_proposal",
          sourceId: proposalId,
          jobId,
          memo,
        });
      }
      return {
        replayed: true,
        movements: replay,
        stock: await queryStockRow(ctx.tx, scope, item.id, location.id),
        serials: await loadReplaySerials(ctx.tx, scope, replay),
        totalCost: ZERO,
        glTransaction: replayGlTransaction(replay),
      };
    }
    if (item.trackSerials) {
      if (integerQty === null || integerQty <= 0n || BigInt(serials.length) !== integerQty) {
        throw new AccountingError(
          "E_CLI_ARGS",
          `reservation requires exactly ${integerQty?.toString() ?? formatQuantity(quantity)} serial references`,
        );
      }
    }
    const stock = await getOrCreateStock(ctx.tx, ctx, scope, item.id, location.id);
    if (compare(quantity, stock.available) > 0) {
      throw new AccountingError(
        "E_INVENTORY_INSUFFICIENT_STOCK",
        `insufficient available stock to reserve for item "${item.sku}"`,
        { available: wireRat(stock.available), requested: wireRat(quantity) },
      );
    }
    if (item.trackSerials) {
      for (const serial of serials) {
        if (serial.itemId !== item.id || serial.locationId !== location.id || serial.status !== "in_stock") {
          throw new AccountingError(
            "E_INVENTORY_SERIAL_CONFLICT",
            `serial "${serial.serialNumber}" is not available for reservation`,
          );
        }
      }
    }
    const movementPlans: MovementPlan[] = item.trackSerials
      ? serials.map((serial) => ({
          step: `reserve:${serial.serialNumber}`,
          fields: {
            movementType: "reservation",
            itemId: item.id,
            locationId: location.id,
            serialId: serial.id,
            qtyDelta: ZERO,
            unitCost: serial.unitCost,
            totalCost: ZERO,
            sourceType: "project_proposal",
            sourceId: proposalId,
            jobId,
            costCenterId: location.costCenterId,
            memo,
            movementDate,
          },
        }))
      : [
          {
            step: `reserve:${quantity.num.toString()}/${quantity.denom.toString()}:0`,
            fields: {
              movementType: "reservation",
              itemId: item.id,
              locationId: location.id,
              serialId: null,
              qtyDelta: ZERO,
              unitCost: ZERO,
              totalCost: ZERO,
              sourceType: "project_proposal",
              sourceId: proposalId,
              jobId,
              costCenterId: location.costCenterId,
              memo,
              movementDate,
            },
          },
        ];
    const updatedSerials: InventorySerialRecord[] = [];
    if (item.trackSerials) {
      const now = ctx.now.toISOString();
      for (const serial of serials) {
        const result = await ctx.tx.execute(
          `UPDATE inventory_serials SET status = 'reserved', reserved_proposal_id = ${ph(ctx.tx, 1)}, job_id = ${ph(ctx.tx, 2)}, ` +
            `updated_at = ${ph(ctx.tx, 3)}, version = version + 1 WHERE id = ${ph(ctx.tx, 4)} AND company_id = ${ph(ctx.tx, 5)} AND book_id = ${ph(ctx.tx, 6)} AND status = 'in_stock' AND version = ${ph(ctx.tx, 7)}`,
          [proposalId, jobId, now, serial.id, scope.companyId, scope.bookId, serial.version],
        );
        if (result.affectedRows !== 1) {
          throw new AccountingError(
            "E_INVENTORY_SERIAL_CONFLICT",
            `serial "${serial.serialNumber}" changed concurrently`,
          );
        }
        const rows = await ctx.tx.query(`SELECT * FROM inventory_serials WHERE id = ${ph(ctx.tx, 1)}`, [serial.id]);
        updatedSerials.push(mapSerial(rows[0]!));
      }
    }
    const stockUpdated = await updateStockConditional(ctx.tx, ctx, scope, stock, {
      qtyOnHand: stock.qtyOnHand,
      qtyReserved: add(stock.qtyReserved, quantity, "reserve qty"),
      totalCost: stock.totalCost,
    });
    const movements: InventoryMovementRecord[] = [];
    for (const plan of movementPlans) movements.push(await insertMovement(ctx.tx, ctx, scope, plan, null));
    return { replayed: false, movements, stock: stockUpdated, serials: updatedSerials, glTransaction: null };
  }

  async releaseReservation(
    ctx: InventoryExecutionContext,
    input: ReservationInput,
    options?: InventoryMutationOptions,
  ): Promise<InventoryOperationResult> {
    assertContext(ctx);
    const scope = scopeFromInput(ctx, input);
    void options;
    const item = await loadItem(ctx.tx, scope, input.itemId);
    const location = await loadLocation(ctx.tx, scope, input.locationId);
    const quantity = parseQuantity(input.quantity, "quantity");
    const proposalId = optionalText(input.proposalId, "proposalId", 128);
    const memo = optionalText(input.memo, "memo", 1000);
    const movementDate = ctx.now.toISOString().slice(0, 10);
    const serialInputs = [
      ...(input.serialId ? [input.serialId] : []),
      ...(Array.isArray(input.serialIds) ? input.serialIds : []),
    ];
    const serialNumbers = parseSerialList(input.serialNumbers, "serialNumbers");
    const explicitSerialRefs = serialInputs.length > 0 || serialNumbers.length > 0;
    let serials: InventorySerialRecord[] = [];
    if (item.trackSerials && explicitSerialRefs) {
      for (const serialId of serialInputs) {
        const rows = await ctx.tx.query(
          `SELECT * FROM inventory_serials WHERE id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)} AND book_id = ${ph(ctx.tx, 3)} LIMIT 1`,
          [serialId, scope.companyId, scope.bookId],
        );
        if (!rows[0]) throw new AccountingError("E_INVENTORY_NOT_FOUND", `inventory serial "${serialId}" not found`);
        serials.push(mapSerial(rows[0]));
      }
      for (const serialNumber of serialNumbers) {
        const rows = await ctx.tx.query(
          `SELECT * FROM inventory_serials WHERE item_id = ${ph(ctx.tx, 1)} AND serial_number = ${ph(ctx.tx, 2)} AND company_id = ${ph(ctx.tx, 3)} AND book_id = ${ph(ctx.tx, 4)} LIMIT 1`,
          [item.id, serialNumber, scope.companyId, scope.bookId],
        );
        if (!rows[0]) throw new AccountingError("E_INVENTORY_NOT_FOUND", `inventory serial "${serialNumber}" not found`);
        serials.push(mapSerial(rows[0]));
      }
      const seen = new Set<string>();
      for (const serial of serials) {
        if (seen.has(serial.id)) throw new AccountingError("E_INVENTORY_SERIAL_CONFLICT", "duplicate serial reference in release");
        seen.add(serial.id);
      }
    }
    const existingMovements = await existingMovementsForOperation(ctx.tx, scope, ctx, "release");
    if (existingMovements.length > 0) {
      let replay: InventoryMovementRecord[];
      if (item.trackSerials) {
        const integerQty = toIntegerBigInt(quantity, "quantity");
        if (explicitSerialRefs) {
          if (BigInt(serials.length) !== integerQty) {
            throw new AccountingError(
              "E_CONFLICT",
              "idempotency key was reused with a different inventory payload (quantity)",
              { field: "quantity" },
            );
          }
          replay = orderReplayMovements(
            ctx,
            existingMovements,
            serials.map((serial) => `release:${serial.serialNumber}`),
          );
          for (let index = 0; index < replay.length; index += 1) {
            assertReplayMovementMatches(replay[index]!, {
              movementType: "release",
              itemId: item.id,
              locationId: location.id,
              serialId: serials[index]!.id,
              qtyDelta: ZERO,
              sourceType: "project_proposal",
              sourceId: proposalId,
              memo,
            });
          }
        } else {
          if (BigInt(existingMovements.length) !== integerQty) {
            throw new AccountingError(
              "E_CONFLICT",
              "idempotency key was reused with a different inventory payload (quantity)",
              { field: "quantity" },
            );
          }
          replay = existingMovements;
          for (const row of replay) {
            if (!row.serialId) {
              throw new AccountingError(
                "E_CONFLICT",
                `idempotency key "${row.idempotencyKey ?? ""}" was reused with a different inventory payload (serialId)`,
                { idempotencyKey: row.idempotencyKey, field: "serialId" },
              );
            }
            assertReplayMovementMatches(row, {
              movementType: "release",
              itemId: item.id,
              locationId: location.id,
              qtyDelta: ZERO,
              sourceType: "project_proposal",
              sourceId: proposalId,
              memo,
            });
          }
        }
      } else {
        replay = orderReplayMovements(ctx, existingMovements, [
          `release:${quantity.num.toString()}/${quantity.denom.toString()}:0`,
        ]);
        assertReplayMovementMatches(replay[0]!, {
          movementType: "release",
          itemId: item.id,
          locationId: location.id,
          serialId: null,
          qtyDelta: ZERO,
          sourceType: "project_proposal",
          sourceId: proposalId,
          memo,
        });
      }
      return {
        replayed: true,
        movements: replay,
        stock: await queryStockRow(ctx.tx, scope, item.id, location.id),
        serials: await loadReplaySerials(ctx.tx, scope, replay),
        totalCost: ZERO,
        glTransaction: replayGlTransaction(replay),
      };
    }

    const stock = await getOrCreateStock(ctx.tx, ctx, scope, item.id, location.id);
    if (compare(quantity, stock.qtyReserved) > 0) {
      throw new AccountingError("E_INVENTORY_INSUFFICIENT_STOCK", "cannot release more stock than is reserved");
    }
    if (item.trackSerials) {
      if (!explicitSerialRefs) {
        const integerQty = toIntegerBigInt(quantity, "quantity");
        const rows = await ctx.tx.query(
          `SELECT * FROM inventory_serials WHERE item_id = ${ph(ctx.tx, 1)} AND location_id = ${ph(ctx.tx, 2)} AND company_id = ${ph(ctx.tx, 3)} AND book_id = ${ph(ctx.tx, 4)} AND status = 'reserved'` +
            (proposalId ? ` AND reserved_proposal_id = ${ph(ctx.tx, 5)}` : "") +
            ` ORDER BY serial_number LIMIT ${integerQty.toString()}`,
          proposalId
            ? [item.id, location.id, scope.companyId, scope.bookId, proposalId]
            : [item.id, location.id, scope.companyId, scope.bookId],
        );
        serials = rows.map(mapSerial);
      }
      if (serials.length !== Number(toIntegerBigInt(quantity, "quantity"))) {
        throw new AccountingError("E_INVENTORY_SERIAL_CONFLICT", "reserved serials do not match the requested release quantity");
      }
      for (const serial of serials) {
        if (
          serial.itemId !== item.id ||
          serial.locationId !== location.id ||
          serial.status !== "reserved" ||
          (proposalId && serial.reservedProposalId !== proposalId)
        ) {
          throw new AccountingError(
            "E_INVENTORY_SERIAL_CONFLICT",
            `serial "${serial.serialNumber}" is not reserved for this release`,
          );
        }
      }
    }
    const movementPlans: MovementPlan[] = item.trackSerials
      ? serials.map((serial) => ({
          step: `release:${serial.serialNumber}`,
          fields: {
            movementType: "release",
            itemId: item.id,
            locationId: location.id,
            serialId: serial.id,
            qtyDelta: ZERO,
            unitCost: serial.unitCost,
            totalCost: ZERO,
            sourceType: "project_proposal",
            sourceId: proposalId,
            jobId: serial.jobId,
            costCenterId: location.costCenterId,
            memo,
            movementDate,
          },
        }))
      : [
          {
            step: `release:${quantity.num.toString()}/${quantity.denom.toString()}:0`,
            fields: {
              movementType: "release",
              itemId: item.id,
              locationId: location.id,
              serialId: null,
              qtyDelta: ZERO,
              unitCost: ZERO,
              totalCost: ZERO,
              sourceType: "project_proposal",
              sourceId: proposalId,
              jobId: null,
              costCenterId: location.costCenterId,
              memo,
              movementDate,
            },
          },
        ];
    const updatedSerials: InventorySerialRecord[] = [];
    if (item.trackSerials) {
      const now = ctx.now.toISOString();
      for (const serial of serials) {
        const result = await ctx.tx.execute(
          `UPDATE inventory_serials SET status = 'in_stock', reserved_proposal_id = NULL, job_id = NULL, updated_at = ${ph(ctx.tx, 1)}, version = version + 1 ` +
            `WHERE id = ${ph(ctx.tx, 2)} AND company_id = ${ph(ctx.tx, 3)} AND book_id = ${ph(ctx.tx, 4)} AND status = 'reserved' AND version = ${ph(ctx.tx, 5)}`,
          [now, serial.id, scope.companyId, scope.bookId, serial.version],
        );
        if (result.affectedRows !== 1) {
          throw new AccountingError("E_INVENTORY_SERIAL_CONFLICT", `serial "${serial.serialNumber}" changed concurrently`);
        }
        const rows = await ctx.tx.query(`SELECT * FROM inventory_serials WHERE id = ${ph(ctx.tx, 1)}`, [serial.id]);
        updatedSerials.push(mapSerial(rows[0]!));
      }
    }
    const stockUpdated = await updateStockConditional(ctx.tx, ctx, scope, stock, {
      qtyOnHand: stock.qtyOnHand,
      qtyReserved: sub(stock.qtyReserved, quantity, "release reserved"),
      totalCost: stock.totalCost,
    });
    const movements: InventoryMovementRecord[] = [];
    for (const plan of movementPlans) movements.push(await insertMovement(ctx.tx, ctx, scope, plan, null));
    return { replayed: false, movements, stock: stockUpdated, serials: updatedSerials, glTransaction: null };
  }

  async getAvailableStock(inputOrCtx: unknown, maybeInput?: unknown): Promise<Rat> {
    let executor: Executor;
    let scope: { companyId: string; bookId: string };
    let itemId: string;
    let locationId: string;
    if (maybeInput !== undefined) {
      assertContext(inputOrCtx);
      const ctx = inputOrCtx;
      if (!maybeInput || typeof maybeInput !== "object" || Array.isArray(maybeInput)) {
        throw new AccountingError("E_CLI_ARGS", "getAvailableStock input must be an object");
      }
      const raw = maybeInput as {
        readonly companyId?: string;
        readonly bookId?: string;
        readonly itemId?: unknown;
        readonly locationId?: unknown;
      };
      scope = scopeFromInput(ctx, raw);
      executor = ctx.tx;
      itemId = requiredText(raw.itemId, "itemId", 128);
      locationId = requiredText(raw.locationId, "locationId", 128);
    } else {
      if (!inputOrCtx || typeof inputOrCtx !== "object" || Array.isArray(inputOrCtx)) {
        throw new AccountingError("E_CLI_ARGS", "getAvailableStock input must be an object");
      }
      const raw = inputOrCtx as {
        readonly companyId?: string;
        readonly bookId: string;
        readonly itemId: string;
        readonly locationId: string;
      };
      scope = readScope(raw);
      executor = this.driver;
      itemId = requiredText(raw.itemId, "itemId", 128);
      locationId = requiredText(raw.locationId, "locationId", 128);
    }
    const rows = await executor.query(
      `SELECT * FROM inventory_stock WHERE item_id = ${ph(executor, 1)} AND location_id = ${ph(executor, 2)} AND company_id = ${ph(executor, 3)} AND book_id = ${ph(executor, 4)} LIMIT 1`,
      [itemId, locationId, scope.companyId, scope.bookId],
    );
    if (!rows[0]) return ZERO;
    return mapStock(rows[0]).available;
  }

  async returnStock(
    ctx: InventoryExecutionContext,
    input: {
      readonly companyId?: string;
      readonly bookId?: string;
      readonly serialId?: string | null;
      readonly serialNumber?: string | null;
      readonly itemId?: string | null;
      readonly locationId?: string | null;
      readonly movementDate?: string;
      readonly offsetAccountId?: string | null;
      readonly memo?: string | null;
    },
    options?: InventoryMutationOptions,
  ): Promise<InventoryOperationResult> {
    assertContext(ctx);
    const scope = scopeFromInput(ctx, input);
    const movementDateInput = input.movementDate
      ? assertIsoDate(input.movementDate, "movementDate")
      : null;
    const movementDate = movementDateInput ?? ctx.now.toISOString().slice(0, 10);
    const params: unknown[] = [scope.companyId, scope.bookId];
    let sql = `SELECT * FROM inventory_serials WHERE company_id = ${ph(ctx.tx, 1)} AND book_id = ${ph(ctx.tx, 2)}`;
    if (input.serialId) {
      params.push(requiredText(input.serialId, "serialId", 128));
      sql += ` AND id = ${ph(ctx.tx, params.length)}`;
    } else if (input.serialNumber) {
      params.push(requiredText(input.serialNumber, "serialNumber", 200));
      sql += ` AND serial_number = ${ph(ctx.tx, params.length)}`;
    } else {
      throw new AccountingError("E_CLI_ARGS", "serialId or serialNumber is required");
    }
    if (input.itemId) {
      params.push(requiredText(input.itemId, "itemId", 128));
      sql += ` AND item_id = ${ph(ctx.tx, params.length)}`;
    }
    const rows = await ctx.tx.query(`${sql} LIMIT 1`, params as never[]);
    if (!rows[0]) throw new AccountingError("E_INVENTORY_NOT_FOUND", "inventory serial not found");
    const serial = mapSerial(rows[0]);
    const memo = optionalText(input.memo, "memo", 1000);
    const offsetIdInput = optionalText(input.offsetAccountId, "offsetAccountId", 128);
    const existingMovements = await existingMovementsForOperation(ctx.tx, scope, ctx, "return");
    if (existingMovements.length > 0) {
      const expectedItemId = input.itemId
        ? requiredText(input.itemId, "itemId", 128)
        : serial.itemId;
      const expectedLocationId = input.locationId
        ? requiredText(input.locationId, "locationId", 128)
        : serial.locationId;
      const replay = orderReplayMovements(ctx, existingMovements, [`return:${serial.serialNumber}`]);
      assertReplayMovementMatches(replay[0]!, {
        movementType: "adjustment",
        itemId: expectedItemId,
        locationId: expectedLocationId,
        serialId: serial.id,
        qtyDelta: neg(ONE),
        sourceType: "serial_return",
        sourceId: serial.id,
        jobId: null,
        memo,
        ...(movementDateInput ? { movementDate: movementDateInput } : {}),
      });
      if (offsetIdInput) {
        await assertReplayGlAccount(
          ctx.tx,
          scope,
          replay[0]!.glTxId,
          offsetIdInput,
          "offsetAccountId",
        );
      }
      return {
        replayed: true,
        movement: replay[0]!,
        movements: replay,
        stock: await queryStockRow(ctx.tx, scope, serial.itemId, serial.locationId),
        serials: await loadReplaySerials(ctx.tx, scope, replay),
        totalCost: abs(replay[0]!.totalCost),
        glTransaction: replayGlTransaction(replay),
      };
    }
    if (input.itemId && requiredText(input.itemId, "itemId", 128) !== serial.itemId) {
      throw new AccountingError("E_INVENTORY_NOT_FOUND", "inventory serial not found");
    }
    if (input.locationId && requiredText(input.locationId, "locationId", 128) !== serial.locationId) {
      throw new AccountingError("E_INVENTORY_NOT_FOUND", "inventory serial not found");
    }
    if (serial.status !== "in_stock" && serial.status !== "reserved") {
      throw new AccountingError(
        "E_INVENTORY_SERIAL_CONFLICT",
        `serial "${serial.serialNumber}" is ${serial.status} and cannot be returned`,
      );
    }
    const item = await loadItem(ctx.tx, scope, serial.itemId);
    const location = await loadLocation(ctx.tx, scope, serial.locationId);
    const offsetId = offsetIdInput ?? item.cogsAccountId;
    const offsetRow = await loadAccount(ctx.tx, scope, offsetId, "offsetAccountId");
    assertAccountType(offsetId, offsetRow, ["EXPENSE", "LIABILITY", "PAYABLE", "EQUITY"], "offsetAccountId");
    const cost = serial.unitCost;
    const stock = await getOrCreateStock(ctx.tx, ctx, scope, item.id, location.id);
    const reservedReduction = serial.status === "reserved" ? ONE : ZERO;
    if (stock.qtyOnHand.num <= 0n || compare(stock.qtyReserved, reservedReduction) < 0) {
      throw new AccountingError("E_INVENTORY_INSUFFICIENT_STOCK", "cannot return a serial with no stock on hand");
    }
    const plan: MovementPlan = {
      step: `return:${serial.serialNumber}`,
      fields: {
        movementType: "adjustment",
        itemId: item.id,
        locationId: location.id,
        serialId: serial.id,
        qtyDelta: neg(ONE),
        unitCost: cost,
        totalCost: neg(cost),
        sourceType: "serial_return",
        sourceId: serial.id,
        jobId: null,
        costCenterId: location.costCenterId,
        memo,
        movementDate,
      },
    };
    const glTransaction = await this.postGl(ctx, scope, options, {
      step: `return:${serial.id}:gl`,
      postDate: movementDate,
      description: `Inventory serial return ${item.sku} ${serial.serialNumber}`,
      num: serial.serialNumber,
      splits: [
        { accountId: offsetId, value: cost, memo: `Return ${serial.serialNumber}` },
        { accountId: item.assetAccountId, value: neg(cost), memo: `Return ${serial.serialNumber}` },
      ],
      jobId: null,
      costCenterId: location.costCenterId,
    });
    const updatedSerial = await ctx.tx.execute(
      `UPDATE inventory_serials SET status = 'returned', reserved_proposal_id = NULL, job_id = NULL, ` +
        `issued_invoice_id = NULL, updated_at = ${ph(ctx.tx, 1)}, version = version + 1 ` +
        `WHERE id = ${ph(ctx.tx, 2)} AND company_id = ${ph(ctx.tx, 3)} AND book_id = ${ph(ctx.tx, 4)} AND status = ${ph(ctx.tx, 5)} AND version = ${ph(ctx.tx, 6)}`,
      [ctx.now.toISOString(), serial.id, scope.companyId, scope.bookId, serial.status, serial.version],
    );
    if (updatedSerial.affectedRows !== 1) {
      throw new AccountingError("E_INVENTORY_SERIAL_CONFLICT", `serial "${serial.serialNumber}" changed concurrently`);
    }
    const updatedStock = await updateStockConditional(ctx.tx, ctx, scope, stock, {
      qtyOnHand: sub(stock.qtyOnHand, ONE, "return qty"),
      qtyReserved: sub(stock.qtyReserved, reservedReduction, "return reserved"),
      totalCost: sub(stock.totalCost, cost, "return cost"),
    });
    const movement = await insertMovement(ctx.tx, ctx, scope, plan, glTransaction?.id ?? null);
    const serialRows = await ctx.tx.query(`SELECT * FROM inventory_serials WHERE id = ${ph(ctx.tx, 1)}`, [serial.id]);
    return {
      replayed: false,
      movement,
      movements: [movement],
      stock: updatedStock,
      serials: [mapSerial(serialRows[0]!)],
      totalCost: cost,
      glTransaction,
    };
  }

  // ---------------------------------------------------------------- counts
  private async computeCountLine(
    ctx: InventoryExecutionContext,
    scope: { companyId: string; bookId: string },
    locationId: string,
    input: CountLineInput,
  ): Promise<{
    item: InventoryItemRecord;
    expectedQty: Rat;
    countedQty: Rat;
    varianceQty: Rat;
    varianceCost: Rat;
    memo: string | null;
  }> {
    const item = await loadItem(ctx.tx, scope, requiredText(input.itemId, "lines.itemId", 128));
    const stockRows = await ctx.tx.query(
      `SELECT * FROM inventory_stock WHERE item_id = ${ph(ctx.tx, 1)} AND location_id = ${ph(ctx.tx, 2)} AND company_id = ${ph(ctx.tx, 3)} AND book_id = ${ph(ctx.tx, 4)} LIMIT 1`,
      [item.id, locationId, scope.companyId, scope.bookId],
    );
    const stock = stockRows[0] ? mapStock(stockRows[0]) : null;
    const expectedQty =
      input.expectedQty !== undefined
        ? parseNonNegativeRat(input.expectedQty, "expectedQty")
        : stock?.qtyOnHand ?? ZERO;
    const countedQty = input.countedQty !== undefined ? parseNonNegativeRat(input.countedQty, "countedQty") : expectedQty;
    const varianceQty = sub(countedQty, expectedQty, "count variance");
    if (item.trackSerials && varianceQty.num !== 0n) {
      throw new AccountingError(
        "E_INVENTORY_IMMUTABLE",
        `serialized item "${item.sku}" cannot have a non-zero inventory count variance`,
      );
    }
    let varianceCost = ZERO;
    if (varianceQty.num !== 0n) {
      if (expectedQty.num > 0n && stock && compare(stock.qtyOnHand, expectedQty) === 0 && countedQty.num === 0n) {
        varianceCost = neg(stock.totalCost);
      } else {
        const unitCost =
          expectedQty.num > 0n && stock && stock.qtyOnHand.num > 0n && compare(stock.qtyOnHand, expectedQty) === 0
            ? div(stock.totalCost, stock.qtyOnHand, "count unit cost")
            : item.defaultCost;
        const raw = mul(varianceQty, unitCost, "count variance cost");
        varianceCost = roundHalfEvenCents(raw);
      }
    }
    return {
      item,
      expectedQty,
      countedQty,
      varianceQty,
      varianceCost,
      memo: optionalText(input.memo, "lines.memo", 500),
    };
  }

  async createCount(ctx: InventoryExecutionContext, input: CreateCountInput): Promise<InventoryCountRecord> {
    assertContext(ctx);
    const scope = scopeFromInput(ctx, input);
    const location = await loadLocation(ctx.tx, scope, input.locationId);
    const countDate = assertIsoDate(input.countDate, "countDate");
    const reason = enumValue(input.reason, COUNT_REASONS, "reason");
    const expenseAccountId = requiredText(input.expenseAccountId, "expenseAccountId", 128);
    const expenseRow = await loadAccount(ctx.tx, scope, expenseAccountId, "expenseAccountId");
    assertAccountType(expenseAccountId, expenseRow, ["EXPENSE"], "expenseAccountId");
    const memo = optionalText(input.memo, "memo", 1000);
    const id = input.id ? requiredText(input.id, "id", 128) : newId();
    const createdBy = optionalText(input.createdBy, "createdBy", 128) ?? ctx.actorId;
    const computedLines: Array<Awaited<ReturnType<InventoryStore["computeCountLine"]>>> = [];
    const seenItems = new Set<string>();
    for (const line of input.lines ?? []) {
      const computed = await this.computeCountLine(ctx, scope, location.id, line);
      if (seenItems.has(computed.item.id)) {
        throw new AccountingError("E_CLI_ARGS", `duplicate count line item "${computed.item.id}"`);
      }
      seenItems.add(computed.item.id);
      computedLines.push(computed);
    }
    const totalVariance = computedLines.reduce((sum, line) => add(sum, line.varianceCost, "count variance"), ZERO);
    const now = ctx.now.toISOString();
    await insertRow(ctx.tx, "inventory_counts", {
      id,
      company_id: scope.companyId,
      book_id: scope.bookId,
      location_id: location.id,
      count_date: countDate,
      reason,
      status: "draft",
      variance_cost_num: totalVariance.num,
      variance_cost_denom: totalVariance.denom,
      expense_account_id: expenseAccountId,
      gl_tx_id: null,
      created_by: createdBy,
      approved_by: null,
      posted_by: null,
      memo,
      version: 1,
      created_at: now,
      updated_at: now,
    });
    for (const line of computedLines) {
      await insertRow(ctx.tx, "inventory_count_lines", {
        id: newId(),
        company_id: scope.companyId,
        count_id: id,
        item_id: line.item.id,
        expected_qty_num: line.expectedQty.num,
        expected_qty_denom: line.expectedQty.denom,
        counted_qty_num: line.countedQty.num,
        counted_qty_denom: line.countedQty.denom,
        variance_qty_num: line.varianceQty.num,
        variance_qty_denom: line.varianceQty.denom,
        variance_cost_num: line.varianceCost.num,
        variance_cost_denom: line.varianceCost.denom,
        memo: line.memo,
      });
    }
    return this.loadCountWithLines(ctx.tx, scope, id);
  }

  private async loadCountWithLines(
    executor: Executor,
    scope: { companyId: string; bookId: string },
    id: string,
  ): Promise<InventoryCountRecord> {
    const rows = await executor.query(
      `SELECT * FROM inventory_counts WHERE id = ${ph(executor, 1)} AND company_id = ${ph(executor, 2)} AND book_id = ${ph(executor, 3)} LIMIT 1`,
      [id, scope.companyId, scope.bookId],
    );
    if (!rows[0]) throw new AccountingError("E_INVENTORY_NOT_FOUND", `inventory count "${id}" not found`);
    const lineRows = await executor.query(
      `SELECT * FROM inventory_count_lines WHERE count_id = ${ph(executor, 1)} AND company_id = ${ph(executor, 2)} ORDER BY item_id, id`,
      [id, scope.companyId],
    );
    return mapCount(rows[0], lineRows.map(mapCountLine));
  }

  async getCount(input: { readonly companyId?: string; readonly bookId: string; readonly id: string }): Promise<InventoryCountRecord> {
    const scope = readScope(input);
    await loadBook(this.driver, scope);
    return this.loadCountWithLines(this.driver, scope, requiredText(input.id, "id", 128));
  }

  async listCounts(input: InventoryScope & { readonly status?: string; readonly locationId?: string }): Promise<InventoryCountRecord[]> {
    const scope = readScope(input);
    await loadBook(this.driver, scope);
    const params: unknown[] = [scope.companyId, scope.bookId];
    let sql = `SELECT * FROM inventory_counts WHERE company_id = ${ph(this.driver, 1)} AND book_id = ${ph(this.driver, 2)}`;
    if (input.status) {
      params.push(enumValue(input.status, ["draft", "approved", "posted", "voided"] as const, "status"));
      sql += ` AND status = ${ph(this.driver, params.length)}`;
    }
    if (input.locationId) {
      params.push(requiredText(input.locationId, "locationId", 128));
      sql += ` AND location_id = ${ph(this.driver, params.length)}`;
    }
    sql += " ORDER BY count_date DESC, created_at DESC, id DESC";
    const rows = await this.driver.query(sql, params as never[]);
    const counts: InventoryCountRecord[] = [];
    for (const row of rows) {
      counts.push(await this.loadCountWithLines(this.driver, scope, rowString(row.id)));
    }
    return counts;
  }

  async updateCount(ctx: InventoryExecutionContext, input: UpdateCountInput): Promise<InventoryCountRecord> {
    assertContext(ctx);
    const scope = scopeFromInput(ctx, input);
    const id = requiredText(input.id, "id", 128);
    const existing = await this.loadCountWithLines(ctx.tx, scope, id);
    if (existing.status !== "draft") {
      throw new AccountingError(
        existing.status === "posted" ? "E_INVENTORY_IMMUTABLE" : "E_CLI_ARGS",
        `inventory count "${id}" is ${existing.status} and cannot be edited`,
      );
    }
    if (input.expectedVersion !== undefined && input.expectedVersion !== existing.version) {
      throw new AccountingError("E_CONFLICT", "inventory count version mismatch; re-fetch and retry", {
        expectedVersion: input.expectedVersion,
        currentVersion: existing.version,
      });
    }
    const locationId = input.locationId !== undefined ? requiredText(input.locationId, "locationId", 128) : existing.locationId;
    const location = await loadLocation(ctx.tx, scope, locationId);
    const countDate = input.countDate !== undefined ? assertIsoDate(input.countDate, "countDate") : existing.countDate;
    const reason = input.reason !== undefined ? enumValue(input.reason, COUNT_REASONS, "reason") : existing.reason;
    const expenseAccountId = input.expenseAccountId !== undefined ? requiredText(input.expenseAccountId, "expenseAccountId", 128) : existing.expenseAccountId;
    const expenseRow = await loadAccount(ctx.tx, scope, expenseAccountId, "expenseAccountId");
    assertAccountType(expenseAccountId, expenseRow, ["EXPENSE"], "expenseAccountId");
    const memo = input.memo !== undefined ? optionalText(input.memo, "memo", 1000) : existing.memo;
    let totalVariance = existing.varianceCost;
    const computedLines: Array<Awaited<ReturnType<InventoryStore["computeCountLine"]>>> = [];
    if (input.lines !== undefined) {
      const seen = new Set<string>();
      for (const line of input.lines) {
        const computed = await this.computeCountLine(ctx, scope, location.id, line);
        if (seen.has(computed.item.id)) throw new AccountingError("E_CLI_ARGS", `duplicate count line item "${computed.item.id}"`);
        seen.add(computed.item.id);
        computedLines.push(computed);
      }
      totalVariance = computedLines.reduce((sum, line) => add(sum, line.varianceCost, "count variance"), ZERO);
    }
    const now = ctx.now.toISOString();
    const result = await ctx.tx.execute(
      `UPDATE inventory_counts SET location_id = ${ph(ctx.tx, 1)}, count_date = ${ph(ctx.tx, 2)}, reason = ${ph(ctx.tx, 3)}, ` +
        `variance_cost_num = ${ph(ctx.tx, 4)}, variance_cost_denom = ${ph(ctx.tx, 5)}, expense_account_id = ${ph(ctx.tx, 6)}, ` +
        `memo = ${ph(ctx.tx, 7)}, updated_at = ${ph(ctx.tx, 8)}, version = version + 1 ` +
        `WHERE id = ${ph(ctx.tx, 9)} AND company_id = ${ph(ctx.tx, 10)} AND book_id = ${ph(ctx.tx, 11)} AND status = 'draft' AND version = ${ph(ctx.tx, 12)}`,
      [
        location.id,
        countDate,
        reason,
        totalVariance.num,
        totalVariance.denom,
        expenseAccountId,
        memo,
        now,
        id,
        scope.companyId,
        scope.bookId,
        existing.version,
      ],
    );
    if (result.affectedRows !== 1) throw new AccountingError("E_CONFLICT", "inventory count changed concurrently");
    if (input.lines !== undefined) {
      await ctx.tx.execute(
        `DELETE FROM inventory_count_lines WHERE count_id = ${ph(ctx.tx, 1)} AND company_id = ${ph(ctx.tx, 2)}`,
        [id, scope.companyId],
      );
      for (const line of computedLines) {
        await insertRow(ctx.tx, "inventory_count_lines", {
          id: newId(),
          company_id: scope.companyId,
          count_id: id,
          item_id: line.item.id,
          expected_qty_num: line.expectedQty.num,
          expected_qty_denom: line.expectedQty.denom,
          counted_qty_num: line.countedQty.num,
          counted_qty_denom: line.countedQty.denom,
          variance_qty_num: line.varianceQty.num,
          variance_qty_denom: line.varianceQty.denom,
          variance_cost_num: line.varianceCost.num,
          variance_cost_denom: line.varianceCost.denom,
          memo: line.memo,
        });
      }
    }
    return this.loadCountWithLines(ctx.tx, scope, id);
  }

  async approveCount(
    ctx: InventoryExecutionContext,
    id: string,
    input: { readonly expectedVersion?: number; readonly approvedBy?: string | null } = {},
  ): Promise<InventoryCountRecord> {
    assertContext(ctx);
    const countId = requiredText(id, "id", 128);
    const scope = { companyId: ctx.companyId, bookId: ctx.bookId };
    const existing = await this.loadCountWithLines(ctx.tx, scope, countId);
    if (existing.status === "posted" || existing.status === "voided") {
      throw new AccountingError(
        existing.status === "posted" ? "E_INVENTORY_IMMUTABLE" : "E_CLI_ARGS",
        `inventory count "${countId}" is ${existing.status}`,
      );
    }
    if (existing.status === "approved") return existing;
    if (existing.status !== "draft") throw new AccountingError("E_CLI_ARGS", `inventory count is ${existing.status}`);
    if (input.expectedVersion !== undefined && input.expectedVersion !== existing.version) {
      throw new AccountingError("E_CONFLICT", "inventory count version mismatch");
    }
    const approvedBy = input.approvedBy ?? existing.approvedBy ?? ctx.actorId;
    const result = await ctx.tx.execute(
      `UPDATE inventory_counts SET status = 'approved', approved_by = ${ph(ctx.tx, 1)}, updated_at = ${ph(ctx.tx, 2)}, version = version + 1 ` +
        `WHERE id = ${ph(ctx.tx, 3)} AND company_id = ${ph(ctx.tx, 4)} AND book_id = ${ph(ctx.tx, 5)} AND status = 'draft' AND version = ${ph(ctx.tx, 6)}`,
      [approvedBy, ctx.now.toISOString(), countId, scope.companyId, scope.bookId, existing.version],
    );
    if (result.affectedRows !== 1) throw new AccountingError("E_CONFLICT", "inventory count changed concurrently");
    return this.loadCountWithLines(ctx.tx, scope, countId);
  }

  async voidCount(
    ctx: InventoryExecutionContext,
    id: string,
    input: { readonly expectedVersion?: number } = {},
  ): Promise<InventoryCountRecord> {
    assertContext(ctx);
    const countId = requiredText(id, "id", 128);
    const scope = { companyId: ctx.companyId, bookId: ctx.bookId };
    const existing = await this.loadCountWithLines(ctx.tx, scope, countId);
    if (existing.status === "posted") {
      throw new AccountingError("E_INVENTORY_IMMUTABLE", "posted inventory count is immutable");
    }
    if (existing.status === "voided") return existing;
    if (input.expectedVersion !== undefined && input.expectedVersion !== existing.version) {
      throw new AccountingError("E_CONFLICT", "inventory count version mismatch");
    }
    const result = await ctx.tx.execute(
      `UPDATE inventory_counts SET status = 'voided', updated_at = ${ph(ctx.tx, 1)}, version = version + 1 ` +
        `WHERE id = ${ph(ctx.tx, 2)} AND company_id = ${ph(ctx.tx, 3)} AND book_id = ${ph(ctx.tx, 4)} AND status IN ('draft', 'approved') AND version = ${ph(ctx.tx, 5)}`,
      [ctx.now.toISOString(), countId, scope.companyId, scope.bookId, existing.version],
    );
    if (result.affectedRows !== 1) throw new AccountingError("E_CONFLICT", "inventory count changed concurrently");
    return this.loadCountWithLines(ctx.tx, scope, countId);
  }

  async postInventoryCount(
    ctx: InventoryExecutionContext,
    countIdInput: string,
    options?: InventoryMutationOptions,
  ): Promise<InventoryOperationResult> {
    assertContext(ctx);
    const countId = requiredText(countIdInput, "id", 128);
    const scope = { companyId: ctx.companyId, bookId: ctx.bookId };
    const existing = await this.loadCountWithLines(ctx.tx, scope, countId);
    if (existing.status === "posted") {
      return {
        replayed: true,
        movements: [],
        count: existing,
        lines: existing.lines ?? [],
        glTransaction: existing.glTxId ? { id: existing.glTxId, status: "posted" } : null,
        totalCost: existing.varianceCost,
      };
    }
    if (existing.status === "voided") throw new AccountingError("E_INVENTORY_IMMUTABLE", "voided inventory count cannot be posted");
    if (existing.status !== "approved") throw new AccountingError("E_CLI_ARGS", "inventory count must be approved before posting");
    const expenseAccount = await loadAccount(ctx.tx, scope, existing.expenseAccountId, "expenseAccountId");
    assertAccountType(existing.expenseAccountId, expenseAccount, ["EXPENSE"], "expenseAccountId");
    const lines = existing.lines ?? [];
    interface PreparedCountLine {
      readonly line: InventoryCountLineRecord;
      readonly item: InventoryItemRecord;
      readonly stock: InventoryStockRecord;
      readonly varianceQty: Rat;
      readonly varianceCost: Rat;
    }
    const prepared: PreparedCountLine[] = [];
    for (const line of lines) {
      const item = await loadItem(ctx.tx, scope, line.itemId);
      if (item.trackSerials && line.varianceQty.num !== 0n) {
        throw new AccountingError(
          "E_INVENTORY_IMMUTABLE",
          `serialized item "${item.sku}" cannot have a non-zero inventory count variance`,
        );
      }
      const stock = await getOrCreateStock(ctx.tx, ctx, scope, item.id, existing.locationId);
      if (!equal(stock.qtyOnHand, line.expectedQty)) {
        throw new AccountingError(
          "E_CONFLICT",
          `stock for item "${item.sku}" changed after inventory count was created`,
          { expectedQty: wireRat(line.expectedQty), currentQty: wireRat(stock.qtyOnHand) },
        );
      }
      const newQty = add(stock.qtyOnHand, line.varianceQty, "count new qty");
      if (newQty.num < 0n) throw new AccountingError("E_INVENTORY_INSUFFICIENT_STOCK", "count variance would make stock negative");
      if (compare(newQty, stock.qtyReserved) < 0) {
        throw new AccountingError(
          "E_INVENTORY_INSUFFICIENT_STOCK",
          `count variance for item "${item.sku}" would reduce stock below reserved quantity`,
          { newQty: wireRat(newQty), qtyReserved: wireRat(stock.qtyReserved) },
        );
      }
      let varianceCost = line.varianceCost;
      if (line.varianceQty.num !== 0n) {
        if (newQty.num === 0n && stock.qtyOnHand.num > 0n) {
          varianceCost = neg(stock.totalCost);
        } else if (stock.qtyOnHand.num > 0n && equal(stock.qtyOnHand, line.expectedQty)) {
          const unitCost = div(stock.totalCost, stock.qtyOnHand, "count post unit cost");
          varianceCost = roundHalfEvenCents(mul(line.varianceQty, unitCost, "count post variance"));
        } else if (stock.qtyOnHand.num === 0n) {
          varianceCost = roundHalfEvenCents(mul(line.varianceQty, item.defaultCost, "count overage cost"));
        }
      } else {
        varianceCost = ZERO;
      }
      prepared.push({ line, item, stock, varianceQty: line.varianceQty, varianceCost });
    }
    const totalVariance = prepared.reduce((sum, entry) => add(sum, entry.varianceCost, "count total variance"), ZERO);
    const assetChanges = new Map<string, Rat>();
    for (const entry of prepared) {
      const current = assetChanges.get(entry.item.assetAccountId) ?? ZERO;
      assetChanges.set(entry.item.assetAccountId, add(current, entry.varianceCost, "count asset change"));
    }
    const splits: Array<{ accountId: string; value: Rat; memo?: string }> = [];
    for (const [accountId, change] of assetChanges) {
      if (change.num === 0n) continue;
      splits.push({ accountId, value: change, memo: `Count ${existing.reason} ${existing.id}` });
      splits.push({ accountId: existing.expenseAccountId, value: neg(change), memo: `Count ${existing.reason} ${existing.id}` });
    }
    const glTransaction = await this.postGl(ctx, scope, options, {
      step: `count:${countId}:gl`,
      postDate: existing.countDate,
      description: `Inventory ${existing.reason} count ${existing.id}`,
      num: existing.id,
      splits,
      jobId: null,
      costCenterId: null,
    });
    const now = ctx.now.toISOString();
    const movements: InventoryMovementRecord[] = [];
    const updatedLines: InventoryCountLineRecord[] = [];
    for (const entry of prepared) {
      const newQty = add(entry.stock.qtyOnHand, entry.varianceQty, "count stock qty");
      const newTotal = newQty.num === 0n ? ZERO : add(entry.stock.totalCost, entry.varianceCost, "count stock cost");
      if (newTotal.num < 0n) throw new AccountingError("E_NUMERIC_OVERFLOW", "count variance cost would make stock cost negative");
      if (entry.varianceQty.num !== 0n) {
        const updatedStock = await updateStockConditional(ctx.tx, ctx, scope, entry.stock, {
          qtyOnHand: newQty,
          qtyReserved: entry.stock.qtyReserved,
          totalCost: newTotal,
        });
        const locationRows = await ctx.tx.query(
          `SELECT * FROM inventory_locations WHERE id = ${ph(ctx.tx, 1)} LIMIT 1`,
          [existing.locationId],
        );
        const costCenterId = locationRows[0] ? rowNullable(locationRows[0].cost_center_id) : null;
        const plan: MovementPlan = {
          step: `count:${countId}:${entry.line.id}`,
          fields: {
            movementType: "adjustment",
            itemId: entry.item.id,
            locationId: existing.locationId,
            serialId: null,
            qtyDelta: entry.varianceQty,
            unitCost: entry.varianceQty.num === 0n ? ZERO : div(entry.varianceCost, entry.varianceQty, "count movement unit cost"),
            totalCost: entry.varianceCost,
            sourceType: "inventory_count",
            sourceId: existing.id,
            jobId: null,
            costCenterId,
            memo: entry.line.memo,
            movementDate: existing.countDate,
          },
        };
        movements.push(await insertMovement(ctx.tx, ctx, scope, plan, glTransaction?.id ?? null));
        void updatedStock;
      }
      const lineUpdate = await ctx.tx.execute(
        `UPDATE inventory_count_lines SET variance_cost_num = ${ph(ctx.tx, 1)}, variance_cost_denom = ${ph(ctx.tx, 2)} WHERE id = ${ph(ctx.tx, 3)} AND company_id = ${ph(ctx.tx, 4)}`,
        [entry.varianceCost.num, entry.varianceCost.denom, entry.line.id, scope.companyId],
      );
      if (lineUpdate.affectedRows !== 1) throw new AccountingError("E_CONFLICT", "inventory count line changed concurrently");
      updatedLines.push({ ...entry.line, varianceCost: entry.varianceCost });
    }
    const update = await ctx.tx.execute(
      `UPDATE inventory_counts SET status = 'posted', variance_cost_num = ${ph(ctx.tx, 1)}, variance_cost_denom = ${ph(ctx.tx, 2)}, ` +
        `gl_tx_id = ${ph(ctx.tx, 3)}, posted_by = ${ph(ctx.tx, 4)}, updated_at = ${ph(ctx.tx, 5)}, version = version + 1 ` +
        `WHERE id = ${ph(ctx.tx, 6)} AND company_id = ${ph(ctx.tx, 7)} AND book_id = ${ph(ctx.tx, 8)} AND status = 'approved' AND version = ${ph(ctx.tx, 9)}`,
      [
        totalVariance.num,
        totalVariance.denom,
        glTransaction?.id ?? null,
        ctx.actorId,
        now,
        countId,
        scope.companyId,
        scope.bookId,
        existing.version,
      ],
    );
    if (update.affectedRows !== 1) throw new AccountingError("E_CONFLICT", "inventory count changed concurrently while posting");
    const count = await this.loadCountWithLines(ctx.tx, scope, countId);
    return {
      replayed: false,
      movements,
      count,
      lines: updatedLines,
      totalCost: totalVariance,
      glTransaction,
    };
  }
}

export function createInventoryStore(options: InventoryStoreOptions): InventoryStore {
  return new InventoryStore(options);
}
