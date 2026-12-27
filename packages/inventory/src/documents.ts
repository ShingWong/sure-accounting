// SPDX-License-Identifier: MIT
// Deterministic sure-document inventory reports: valuation (current and
// historical movement-reconstructed cutoff reconciliation), reorder and
// serialized equipment roster. Query functions are separate from pure render
// functions so the pure render path can be benchmarked well under 10 ms.

import { createHash } from "node:crypto";
import { DocumentError, renderDocument } from "@shing.wong/sure-document";
import { attachReportStylesheet } from "@shing.wong/sure-accounting-reports";
import type { StoreDriver } from "@shing.wong/sure-store";
import { AccountingError } from "./errors.js";
import {
  ZERO,
  add,
  compare,
  div,
  equal,
  formatMoney,
  formatQuantity,
  mul,
  neg,
  parseRat,
  sub,
  wireRat,
  type Rat,
} from "./rational.js";
import {
  assertIsoDate,
  boolParam,
  engineOf,
  ph,
  readBool,
  tableExists,
  toBigInt,
} from "./sql.js";

export type InventoryReportType =
  | "inventory-valuation"
  | "inventory-reorder"
  | "inventory-serials";

export interface InventoryReportCatalogEntry {
  readonly type: InventoryReportType;
  readonly title: string;
  readonly description: string;
  readonly requiresWorm: boolean;
  readonly formats: readonly ["html", "json", "csv"];
}

export const INVENTORY_REPORT_CATALOG: readonly InventoryReportCatalogEntry[] = Object.freeze([
  {
    type: "inventory-valuation",
    title: "Inventory Valuation",
    description:
      "Inventory quantity, exact cost and value by item/location with GL Inventory Asset reconciliation (current or movement-reconstructed historical cutoff).",
    requiresWorm: false,
    formats: ["html", "json", "csv"],
  },
  {
    type: "inventory-reorder",
    title: "Inventory Reorder Report",
    description: "Active items/locations at or below their reorder point with reorder quantities.",
    requiresWorm: false,
    formats: ["html", "json", "csv"],
  },
  {
    type: "inventory-serials",
    title: "Serialized Equipment Roster",
    description: "Serial-number status lifecycle, unit cost, reservations, jobs and invoice links.",
    requiresWorm: false,
    formats: ["html", "json", "csv"],
  },
]);

export function getReportCatalog(): readonly InventoryReportCatalogEntry[] {
  return INVENTORY_REPORT_CATALOG;
}

export interface InventoryReportScope {
  readonly companyId: string;
  readonly bookId: string;
  readonly bookName?: string;
}

export interface InventoryValuationRow {
  readonly itemId: string;
  readonly sku: string;
  readonly itemName: string;
  readonly itemType: string;
  readonly locationId: string;
  readonly locationCode: string;
  readonly locationName: string;
  readonly assetAccountId: string;
  readonly qtyOnHand: { num: string; denom: string };
  readonly qtyReserved: { num: string; denom: string };
  readonly available: { num: string; denom: string };
  readonly unitCost: { num: string; denom: string };
  readonly totalValue: { num: string; denom: string };
  readonly qtyOnHandDisplay: string;
  readonly qtyReservedDisplay: string;
  readonly availableDisplay: string;
  readonly unitCostDisplay: string;
  readonly totalValueDisplay: string;
  readonly totalValueGuard: number;
}

export interface InventoryValuationAccountReconciliation {
  readonly assetAccountId: string;
  readonly accountCode: string | null;
  readonly accountName: string;
  readonly inventoryValue: { num: string; denom: string };
  readonly glBalance: { num: string; denom: string };
  readonly difference: { num: string; denom: string };
  readonly reconciled: boolean;
}

export interface InventoryValuationPayload {
  readonly schema: "sure-accounting-inventory-report/1";
  readonly reportType: "inventory-valuation";
  readonly title: string;
  readonly generatedAt: string;
  readonly scope: InventoryReportScope;
  readonly parameters: Record<string, unknown>;
  readonly basis: "current" | "historical";
  readonly asOf: string | null;
  readonly rows: readonly InventoryValuationRow[];
  readonly accounts: readonly InventoryValuationAccountReconciliation[];
  readonly totals: {
    readonly totalValue: { num: string; denom: string };
    readonly glInventoryAsset: { num: string; denom: string };
    readonly difference: { num: string; denom: string };
    readonly reconciled: boolean;
    readonly rowCount: number;
  };
  readonly guards: readonly string[];
  readonly guardStatus: "passed";
}

export interface InventoryReorderRow {
  readonly itemId: string;
  readonly sku: string;
  readonly itemName: string;
  readonly locationId: string | null;
  readonly locationCode: string | null;
  readonly locationName: string;
  readonly available: { num: string; denom: string };
  readonly reorderPoint: { num: string; denom: string };
  readonly reorderQty: { num: string; denom: string };
  readonly preferredVendorId: string | null;
  readonly availableDisplay: string;
  readonly reorderPointDisplay: string;
  readonly reorderQtyDisplay: string;
  readonly availableGuard: number;
  readonly reorderPointGuard: number;
}

export interface InventoryReorderPayload {
  readonly schema: "sure-accounting-inventory-report/1";
  readonly reportType: "inventory-reorder";
  readonly title: string;
  readonly generatedAt: string;
  readonly scope: InventoryReportScope;
  readonly parameters: Record<string, unknown>;
  readonly rows: readonly InventoryReorderRow[];
  readonly totals: {
    readonly rowCount: number;
    readonly totalReorderQty: { num: string; denom: string };
    readonly totalReorderQtyDisplay: string;
  };
  readonly guards: readonly string[];
  readonly guardStatus: "passed";
}

export interface InventorySerialRow {
  readonly serialId: string;
  readonly itemId: string;
  readonly sku: string;
  readonly itemName: string;
  readonly serialNumber: string;
  readonly status: "in_stock" | "reserved" | "issued" | "returned";
  readonly locationId: string;
  readonly locationCode: string;
  readonly locationName: string;
  readonly unitCost: { num: string; denom: string };
  readonly unitCostDisplay: string;
  readonly reservedProposalId: string | null;
  readonly jobId: string | null;
  readonly issuedInvoiceId: string | null;
}

export interface InventorySerialsPayload {
  readonly schema: "sure-accounting-inventory-report/1";
  readonly reportType: "inventory-serials";
  readonly title: string;
  readonly generatedAt: string;
  readonly scope: InventoryReportScope;
  readonly parameters: Record<string, unknown>;
  readonly rows: readonly InventorySerialRow[];
  readonly totals: {
    readonly serialCount: number;
    readonly activeSerialCount: number;
    readonly activeSerialCost: { num: string; denom: string };
    readonly activeSerialCostDisplay: string;
    readonly stockCost: { num: string; denom: string };
    readonly stockCostDisplay: string;
    readonly reconciled: boolean;
  };
  readonly guards: readonly string[];
  readonly guardStatus: "passed";
}

export type InventoryReportPayload =
  | InventoryValuationPayload
  | InventoryReorderPayload
  | InventorySerialsPayload;

export type InventoryReportFormat = "html" | "json" | "csv";

export interface InventoryReportArtifact {
  readonly reportType: InventoryReportType;
  readonly format: InventoryReportFormat;
  readonly title: string;
  readonly generatedAt: string;
  readonly scope: InventoryReportScope;
  readonly parameters: Record<string, unknown>;
  readonly columns: ReadonlyArray<{ key: string; label: string; align?: "left" | "right" }>;
  readonly rows: ReadonlyArray<Record<string, string>>;
  readonly totals: Record<string, string>;
  readonly guards: readonly string[];
  readonly guardStatus: "passed";
  readonly html: string;
  readonly json: string;
  readonly csv: string;
  readonly jsonData?: Record<string, unknown>;
  readonly content: string;
  readonly sheetCount: number;
  readonly htmlSha256: string;
  readonly contentSha256: string;
}

function rowString(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}
function rowNullable(value: unknown): string | null {
  return value === null || value === undefined || value === "" ? null : String(value);
}
function rowRat(row: Record<string, unknown>, prefix: string): Rat {
  return parseRat(
    {
      num: toBigInt(row[`${prefix}_num`] ?? "0"),
      denom: toBigInt(row[`${prefix}_denom`] ?? "1"),
    },
    prefix,
  );
}

function generatedAtValue(value: string | undefined): string {
  if (value === undefined || value === "") return new Date().toISOString();
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new AccountingError("E_CLI_ARGS", "generatedAt must be an ISO timestamp");
  return new Date(parsed).toISOString();
}

function titleValue(value: unknown, fallback: string): string {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value !== "string" || value.trim().length === 0 || value.length > 200) {
    throw new AccountingError("E_CLI_ARGS", "title must be 1..200 characters");
  }
  return value.trim();
}

function guardScale(values: readonly Rat[]): { scale: bigint; scaled: (value: Rat) => number } {
  let scale = 1n;
  for (const value of values) {
    const denom = value.denom;
    let a = scale;
    let b = denom;
    while (b !== 0n) {
      const t = a % b;
      a = b;
      b = t;
    }
    const gcd = a < 0n ? -a : a;
    const factor = denom / gcd;
    scale *= factor;
    if (scale > 900719925474000n) {
      scale = 1n;
      break;
    }
  }
  return {
    scale,
    scaled: (value: Rat) => Number((value.num * scale) / value.denom),
  };
}

async function loadBookName(
  driver: StoreDriver,
  scope: { companyId: string; bookId: string },
): Promise<string> {
  const rows = await driver.query(
    `SELECT id, name FROM books WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} LIMIT 1`,
    [scope.bookId, scope.companyId],
  );
  if (!rows[0]) {
    throw new AccountingError(
      "E_COMPANY_NOT_FOUND",
      `book "${scope.bookId}" does not exist in company "${scope.companyId}"`,
    );
  }
  return String(rows[0].name ?? rows[0].id);
}

async function glBalanceThrough(
  driver: StoreDriver,
  scope: { companyId: string; bookId: string },
  accountId: string,
  asOf: string | null,
): Promise<Rat> {
  const params: unknown[] = [scope.companyId, scope.bookId, accountId];
  let sql =
    `SELECT s.value_num, s.value_denom FROM splits s JOIN transactions t ON t.id = s.tx_id ` +
    `WHERE t.status = 'posted' AND t.company_id = ${ph(driver, 1)} AND t.book_id = ${ph(driver, 2)} AND s.account_id = ${ph(driver, 3)}`;
  if (asOf) {
    params.push(asOf);
    sql += ` AND t.post_date <= ${ph(driver, params.length)}`;
  }
  sql += " ORDER BY s.id";
  const rows = await driver.query(sql, params as never[]);
  let total = ZERO;
  for (const row of rows) {
    total = add(total, parseRat({ num: toBigInt(row.value_num), denom: toBigInt(row.value_denom) }, "split"), "GL balance");
  }
  return total;
}

export async function buildInventoryValuationPayload(
  driver: StoreDriver,
  input: {
    readonly companyId: string;
    readonly bookId: string;
    readonly asOf?: string | null;
    readonly assetAccountId?: string | null;
    readonly generatedAt?: string;
    readonly title?: string;
  },
): Promise<InventoryValuationPayload> {
  const scope = {
    companyId: input.companyId,
    bookId: input.bookId,
    bookName: await loadBookName(driver, input),
  };
  const asOf = input.asOf !== undefined && input.asOf !== null && input.asOf !== ""
    ? assertIsoDate(input.asOf, "asOf")
    : null;
  const assetFilter = input.assetAccountId ? String(input.assetAccountId).trim() : null;
  const generatedAt = generatedAtValue(input.generatedAt);
  const itemRows = await driver.query(
    `SELECT id, sku, name, item_type, asset_account_id, track_serials FROM inventory_items WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} ORDER BY sku, id`,
    [input.companyId, input.bookId],
  );
  const itemById = new Map<string, { sku: string; name: string; itemType: string; assetAccountId: string }>();
  for (const row of itemRows) {
    itemById.set(String(row.id), {
      sku: String(row.sku),
      name: String(row.name),
      itemType: String(row.item_type),
      assetAccountId: String(row.asset_account_id),
    });
  }
  interface RawValuationRow {
    itemId: string;
    locationId: string;
    locationCode: string;
    locationName: string;
    qtyOnHand: Rat;
    qtyReserved: Rat;
    totalCost: Rat;
  }
  const rawRows: RawValuationRow[] = [];
  if (asOf === null) {
    const rows = await driver.query(
      `SELECT s.item_id, s.location_id, s.qty_on_hand_num, s.qty_on_hand_denom, s.qty_reserved_num, s.qty_reserved_denom, ` +
        `s.total_cost_num, s.total_cost_denom, l.code AS location_code, l.name AS location_name ` +
        `FROM inventory_stock s JOIN inventory_locations l ON l.id = s.location_id ` +
        `WHERE s.company_id = ${ph(driver, 1)} AND s.book_id = ${ph(driver, 2)} ORDER BY s.item_id, l.code, s.id`,
      [input.companyId, input.bookId],
    );
    for (const row of rows) {
      rawRows.push({
        itemId: String(row.item_id),
        locationId: String(row.location_id),
        locationCode: String(row.location_code),
        locationName: String(row.location_name),
        qtyOnHand: rowRat(row, "qty_on_hand"),
        qtyReserved: rowRat(row, "qty_reserved"),
        totalCost: rowRat(row, "total_cost"),
      });
    }
  } else {
    const rows = await driver.query(
      `SELECT m.item_id, m.location_id, m.qty_delta_num, m.qty_delta_denom, m.total_cost_num, m.total_cost_denom, ` +
        `l.code AS location_code, l.name AS location_name FROM inventory_movements m ` +
        `JOIN inventory_locations l ON l.id = m.location_id ` +
        `WHERE m.company_id = ${ph(driver, 1)} AND m.book_id = ${ph(driver, 2)} AND m.movement_date <= ${ph(driver, 3)} ` +
        `ORDER BY m.item_id, m.location_id, m.movement_date, m.id`,
      [input.companyId, input.bookId, asOf],
    );
    const grouped = new Map<string, RawValuationRow>();
    for (const row of rows) {
      const itemId = String(row.item_id);
      const locationId = String(row.location_id);
      const key = `${itemId}\u0000${locationId}`;
      const entry = grouped.get(key) ?? {
        itemId,
        locationId,
        locationCode: String(row.location_code),
        locationName: String(row.location_name),
        qtyOnHand: ZERO,
        qtyReserved: ZERO,
        totalCost: ZERO,
      };
      entry.qtyOnHand = add(entry.qtyOnHand, rowRat(row, "qty_delta"), "historical qty");
      entry.totalCost = add(entry.totalCost, rowRat(row, "total_cost"), "historical cost");
      grouped.set(key, entry);
    }
    for (const entry of grouped.values()) {
      if (entry.qtyOnHand.num !== 0n || entry.totalCost.num !== 0n) rawRows.push(entry);
    }
  }
  const filtered = rawRows.filter((entry) => {
    const item = itemById.get(entry.itemId);
    return item && (!assetFilter || item.assetAccountId === assetFilter);
  });
  const guardValues: Rat[] = [];
  for (const entry of filtered) {
    const item = itemById.get(entry.itemId)!;
    guardValues.push(entry.totalCost);
    guardValues.push(entry.qtyOnHand);
    guardValues.push(entry.totalCost);
  }
  const accountTotals = new Map<string, Rat>();
  const accountIds = new Set<string>();
  for (const item of itemById.values()) {
    if (!assetFilter || item.assetAccountId === assetFilter) accountIds.add(item.assetAccountId);
  }
  for (const entry of filtered) {
    const item = itemById.get(entry.itemId)!;
    accountTotals.set(
      item.assetAccountId,
      add(accountTotals.get(item.assetAccountId) ?? ZERO, entry.totalCost, "account valuation"),
    );
  }
  const accounts: InventoryValuationAccountReconciliation[] = [];
  for (const accountId of [...accountIds].sort()) {
    const accountRows = await driver.query(
      `SELECT id, code, name FROM accounts WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} AND book_id = ${ph(driver, 3)} LIMIT 1`,
      [accountId, input.companyId, input.bookId],
    );
    const account = accountRows[0];
    const inventoryValue = accountTotals.get(accountId) ?? ZERO;
    const glBalance = await glBalanceThrough(driver, scope, accountId, asOf);
    const difference = sub(inventoryValue, glBalance, "valuation difference");
    accounts.push({
      assetAccountId: accountId,
      accountCode: account ? rowNullable(account.code) : null,
      accountName: account ? rowString(account.name) : accountId,
      inventoryValue: wireRat(inventoryValue),
      glBalance: wireRat(glBalance),
      difference: wireRat(difference),
      reconciled: equal(inventoryValue, glBalance),
    });
    guardValues.push(inventoryValue, glBalance);
  }
  const scaler = guardScale(guardValues);
  const assetNameById = new Map(accounts.map((account) => [account.assetAccountId, account]));
  const rows: InventoryValuationRow[] = filtered.map((entry) => {
    const item = itemById.get(entry.itemId)!;
    const available = sub(entry.qtyOnHand, entry.qtyReserved, "available");
    const unitCost = entry.qtyOnHand.num === 0n ? ZERO : div(entry.totalCost, entry.qtyOnHand, "valuation unit cost");
    return {
      itemId: entry.itemId,
      sku: item.sku,
      itemName: item.name,
      itemType: item.itemType,
      locationId: entry.locationId,
      locationCode: entry.locationCode,
      locationName: entry.locationName,
      assetAccountId: item.assetAccountId,
      qtyOnHand: wireRat(entry.qtyOnHand),
      qtyReserved: wireRat(entry.qtyReserved),
      available: wireRat(available),
      unitCost: wireRat(unitCost),
      totalValue: wireRat(entry.totalCost),
      qtyOnHandDisplay: formatQuantity(entry.qtyOnHand),
      qtyReservedDisplay: formatQuantity(entry.qtyReserved),
      availableDisplay: formatQuantity(available),
      unitCostDisplay: formatMoney(unitCost),
      totalValueDisplay: formatMoney(entry.totalCost),
      totalValueGuard: scaler.scaled(entry.totalCost),
    };
  });
  const totalValue = rows.reduce((sum, row) => add(sum, parseRat(row.totalValue, "totalValue"), "total value"), ZERO);
  const glTotal = accounts.reduce((sum, account) => add(sum, parseRat(account.glBalance, "glBalance"), "GL total"), ZERO);
  const difference = sub(totalValue, glTotal, "total difference");
  const reconciled = accounts.every((account) => account.reconciled) && equal(totalValue, glTotal);
  const guards = [
    "sum(rows.totalValueGuard) == totals.glInventoryAssetGuard",
    "totals.differenceGuard == 0",
  ];
  if (!reconciled) {
    throw new AccountingError(
      "E_REPORT_GUARD",
      "inventory valuation does not reconcile to the GL Inventory Asset balance",
      {
        totalValue: wireRat(totalValue),
        glInventoryAsset: wireRat(glTotal),
        difference: wireRat(difference),
        accounts,
      },
    );
  }
  void assetNameById;
  return {
    schema: "sure-accounting-inventory-report/1",
    reportType: "inventory-valuation",
    title: titleValue(input.title, "Inventory Valuation"),
    generatedAt,
    scope,
    parameters: {
      asOf,
      ...(assetFilter ? { assetAccountId: assetFilter } : {}),
      basis: asOf ? "historical_movements" : "current_stock",
    },
    basis: asOf ? "historical" : "current",
    asOf,
    rows,
    accounts,
    totals: {
      totalValue: wireRat(totalValue),
      glInventoryAsset: wireRat(glTotal),
      difference: wireRat(difference),
      reconciled,
      rowCount: rows.length,
    },
    guards,
    guardStatus: "passed",
  };
}

export async function buildInventoryReorderPayload(
  driver: StoreDriver,
  input: {
    readonly companyId: string;
    readonly bookId: string;
    readonly locationId?: string | null;
    readonly generatedAt?: string;
    readonly title?: string;
  },
): Promise<InventoryReorderPayload> {
  const scope = {
    companyId: input.companyId,
    bookId: input.bookId,
    bookName: await loadBookName(driver, input),
  };
  const generatedAt = generatedAtValue(input.generatedAt);
  const locationFilter = input.locationId ? String(input.locationId).trim() : null;
  const items = await driver.query(
    `SELECT * FROM inventory_items WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND active = ${ph(driver, 3)} ORDER BY sku, id`,
    [input.companyId, input.bookId, boolParam(driver, true)],
  );
  interface ReorderRaw {
    itemId: string;
    sku: string;
    itemName: string;
    locationId: string | null;
    locationCode: string | null;
    locationName: string;
    available: Rat;
    reorderPoint: Rat;
    reorderQty: Rat;
    preferredVendorId: string | null;
  }
  const raw: ReorderRaw[] = [];
  const guardValues: Rat[] = [];
  for (const itemRow of items) {
    const itemId = String(itemRow.id);
    const reorderPoint = rowRat(itemRow, "reorder_point");
    const reorderQty = rowRat(itemRow, "reorder_qty");
    const stockRows = await driver.query(
      `SELECT s.qty_on_hand_num, s.qty_on_hand_denom, s.qty_reserved_num, s.qty_reserved_denom, l.id AS location_id, l.code AS location_code, l.name AS location_name ` +
        `FROM inventory_stock s JOIN inventory_locations l ON l.id = s.location_id ` +
        `WHERE s.item_id = ${ph(driver, 1)} AND s.company_id = ${ph(driver, 2)} AND s.book_id = ${ph(driver, 3)}` +
        (locationFilter ? ` AND s.location_id = ${ph(driver, 4)}` : "") +
        ` ORDER BY l.code, s.id`,
      locationFilter
        ? [itemId, input.companyId, input.bookId, locationFilter]
        : [itemId, input.companyId, input.bookId],
    );
    let foundLocation = false;
    for (const stockRow of stockRows) {
      foundLocation = true;
      const qtyOnHand = rowRat(stockRow, "qty_on_hand");
      const qtyReserved = rowRat(stockRow, "qty_reserved");
      const available = sub(qtyOnHand, qtyReserved, "available");
      if (compare(available, reorderPoint) <= 0) {
        raw.push({
          itemId,
          sku: String(itemRow.sku),
          itemName: String(itemRow.name),
          locationId: String(stockRow.location_id),
          locationCode: rowNullable(stockRow.location_code),
          locationName: rowString(stockRow.location_name),
          available,
          reorderPoint,
          reorderQty,
          preferredVendorId: rowNullable(itemRow.preferred_vendor_id),
        });
        guardValues.push(available, reorderPoint);
      }
    }
    if (!foundLocation && reorderPoint.num > 0n) {
      const available = ZERO;
      raw.push({
        itemId,
        sku: String(itemRow.sku),
        itemName: String(itemRow.name),
        locationId: null,
        locationCode: null,
        locationName: "Unassigned",
        available,
        reorderPoint,
        reorderQty,
        preferredVendorId: rowNullable(itemRow.preferred_vendor_id),
      });
      guardValues.push(available, reorderPoint);
    }
  }
  const scaler = guardScale(guardValues);
  const rows: InventoryReorderRow[] = raw.map((entry) => ({
    itemId: entry.itemId,
    sku: entry.sku,
    itemName: entry.itemName,
    locationId: entry.locationId,
    locationCode: entry.locationCode,
    locationName: entry.locationName,
    available: wireRat(entry.available),
    reorderPoint: wireRat(entry.reorderPoint),
    reorderQty: wireRat(entry.reorderQty),
    preferredVendorId: entry.preferredVendorId,
    availableDisplay: formatQuantity(entry.available),
    reorderPointDisplay: formatQuantity(entry.reorderPoint),
    reorderQtyDisplay: formatQuantity(entry.reorderQty),
    availableGuard: scaler.scaled(entry.available),
    reorderPointGuard: scaler.scaled(entry.reorderPoint),
  }));
  for (const row of rows) {
    if (row.availableGuard > row.reorderPointGuard) {
      throw new AccountingError("E_REPORT_GUARD", "reorder report row is above its reorder point");
    }
  }
  const totalReorderQty = rows.reduce(
    (sum, row) => add(sum, parseRat(row.reorderQty, "reorderQty"), "reorder qty"),
    ZERO,
  );
  const guards = rows.length > 0 ? ["row.availableGuard <= row.reorderPointGuard"] : [];
  return {
    schema: "sure-accounting-inventory-report/1",
    reportType: "inventory-reorder",
    title: titleValue(input.title, "Inventory Reorder Report"),
    generatedAt,
    scope,
    parameters: { ...(locationFilter ? { locationId: locationFilter } : {}) },
    rows,
    totals: {
      rowCount: rows.length,
      totalReorderQty: wireRat(totalReorderQty),
      totalReorderQtyDisplay: formatQuantity(totalReorderQty),
    },
    guards,
    guardStatus: "passed",
  };
}

export async function buildInventorySerialsPayload(
  driver: StoreDriver,
  input: {
    readonly companyId: string;
    readonly bookId: string;
    readonly itemId?: string | null;
    readonly locationId?: string | null;
    readonly status?: string | null;
    readonly generatedAt?: string;
    readonly title?: string;
  },
): Promise<InventorySerialsPayload> {
  const scope = {
    companyId: input.companyId,
    bookId: input.bookId,
    bookName: await loadBookName(driver, input),
  };
  const generatedAt = generatedAtValue(input.generatedAt);
  const params: unknown[] = [input.companyId, input.bookId];
  let sql =
    `SELECT s.*, i.sku AS sku, i.name AS item_name, i.track_serials AS track_serials, l.code AS location_code, l.name AS location_name ` +
    `FROM inventory_serials s JOIN inventory_items i ON i.id = s.item_id JOIN inventory_locations l ON l.id = s.location_id ` +
    `WHERE s.company_id = ${ph(driver, 1)} AND s.book_id = ${ph(driver, 2)}`;
  if (input.itemId) {
    params.push(input.itemId);
    sql += ` AND s.item_id = ${ph(driver, params.length)}`;
  }
  if (input.locationId) {
    params.push(input.locationId);
    sql += ` AND s.location_id = ${ph(driver, params.length)}`;
  }
  if (input.status) {
    params.push(input.status);
    sql += ` AND s.status = ${ph(driver, params.length)}`;
  }
  sql += " ORDER BY i.sku, s.serial_number, s.id";
  const serialRows = await driver.query(sql, params as never[]);
  const rows: InventorySerialRow[] = [];
  for (const row of serialRows) {
    const status = String(row.status) as InventorySerialRow["status"];
    const unitCost = rowRat(row, "unit_cost");
    const itemId = String(row.item_id);
    const locationId = String(row.location_id);
    rows.push({
      serialId: String(row.id),
      itemId,
      sku: String(row.sku),
      itemName: String(row.item_name),
      serialNumber: String(row.serial_number),
      status,
      locationId,
      locationCode: rowString(row.location_code),
      locationName: rowString(row.location_name),
      unitCost: wireRat(unitCost),
      unitCostDisplay: formatMoney(unitCost),
      reservedProposalId: rowNullable(row.reserved_proposal_id),
      jobId: rowNullable(row.job_id),
      issuedInvoiceId: rowNullable(row.issued_invoice_id),
    });
  }
  // Serialized invariant: active serials' unit cost equals stock total cost per
  // item/location across the requested item/location scope, independent of any
  // display-only status filter. Returned/issued serials are out of stock.
  const activeParams: unknown[] = [input.companyId, input.bookId, boolParam(driver, true)];
  let activeSql =
    `SELECT s.item_id, s.location_id, s.unit_cost_num, s.unit_cost_denom FROM inventory_serials s ` +
    `JOIN inventory_items i ON i.id = s.item_id WHERE s.company_id = ${ph(driver, 1)} AND s.book_id = ${ph(driver, 2)} ` +
    `AND i.track_serials = ${ph(driver, 3)} AND s.status IN ('in_stock', 'reserved')`;
  if (input.itemId) {
    activeParams.push(input.itemId);
    activeSql += ` AND s.item_id = ${ph(driver, activeParams.length)}`;
  }
  if (input.locationId) {
    activeParams.push(input.locationId);
    activeSql += ` AND s.location_id = ${ph(driver, activeParams.length)}`;
  }
  activeSql += " ORDER BY s.item_id, s.location_id, s.id";
  const activeRows = await driver.query(activeSql, activeParams as never[]);
  const activeCostByKey = new Map<string, Rat>();
  let activeSerialCost = ZERO;
  let activeSerialCount = 0;
  for (const row of activeRows) {
    const key = `${String(row.item_id)}\u0000${String(row.location_id)}`;
    const unitCost = rowRat(row, "unit_cost");
    activeCostByKey.set(key, add(activeCostByKey.get(key) ?? ZERO, unitCost, "active serial cost"));
    activeSerialCost = add(activeSerialCost, unitCost, "active serial total");
    activeSerialCount += 1;
  }
  const stockParams: unknown[] = [input.companyId, input.bookId, boolParam(driver, true)];
  let stockSql =
    `SELECT s.item_id, s.location_id, s.total_cost_num, s.total_cost_denom FROM inventory_stock s ` +
    `JOIN inventory_items i ON i.id = s.item_id WHERE s.company_id = ${ph(driver, 1)} AND s.book_id = ${ph(driver, 2)} ` +
    `AND i.track_serials = ${ph(driver, 3)}`;
  if (input.itemId) {
    stockParams.push(input.itemId);
    stockSql += ` AND s.item_id = ${ph(driver, stockParams.length)}`;
  }
  if (input.locationId) {
    stockParams.push(input.locationId);
    stockSql += ` AND s.location_id = ${ph(driver, stockParams.length)}`;
  }
  const stockRows = await driver.query(stockSql, stockParams as never[]);
  const stockCostByKey = new Map<string, Rat>();
  let stockCost = ZERO;
  for (const row of stockRows) {
    const key = `${String(row.item_id)}\u0000${String(row.location_id)}`;
    const cost = rowRat(row, "total_cost");
    stockCostByKey.set(key, cost);
    stockCost = add(stockCost, cost, "serial stock cost");
  }
  const keys = new Set([...activeCostByKey.keys(), ...stockCostByKey.keys()]);
  for (const key of keys) {
    const left = activeCostByKey.get(key) ?? ZERO;
    const right = stockCostByKey.get(key) ?? ZERO;
    if (!equal(left, right)) {
      throw new AccountingError(
        "E_REPORT_GUARD",
        "serialized inventory cost does not reconcile to stock total cost",
        { left: wireRat(left), right: wireRat(right) },
      );
    }
  }
  return {
    schema: "sure-accounting-inventory-report/1",
    reportType: "inventory-serials",
    title: titleValue(input.title, "Serialized Equipment Roster"),
    generatedAt,
    scope,
    parameters: {
      ...(input.itemId ? { itemId: input.itemId } : {}),
      ...(input.locationId ? { locationId: input.locationId } : {}),
      ...(input.status ? { status: input.status } : {}),
    },
    rows,
    totals: {
      serialCount: rows.length,
      activeSerialCount,
      activeSerialCost: wireRat(activeSerialCost),
      activeSerialCostDisplay: formatMoney(activeSerialCost),
      stockCost: wireRat(stockCost),
      stockCostDisplay: formatMoney(stockCost),
      reconciled: true,
    },
    guards: ["totals.activeSerialCostGuard == totals.stockCostGuard"],
    guardStatus: "passed",
  };
}

type ColumnDef = { readonly key: string; readonly label: string; readonly align?: "left" | "right" };

function reportColumns(reportType: InventoryReportType): ColumnDef[] {
  if (reportType === "inventory-valuation") {
    return [
      { key: "sku", label: "SKU" },
      { key: "itemName", label: "Item" },
      { key: "locationCode", label: "Location" },
      { key: "qtyOnHandDisplay", label: "On Hand", align: "right" },
      { key: "qtyReservedDisplay", label: "Reserved", align: "right" },
      { key: "availableDisplay", label: "Available", align: "right" },
      { key: "unitCostDisplay", label: "Unit Cost", align: "right" },
      { key: "totalValueDisplay", label: "Total Value", align: "right" },
    ];
  }
  if (reportType === "inventory-reorder") {
    return [
      { key: "sku", label: "SKU" },
      { key: "itemName", label: "Item" },
      { key: "locationName", label: "Location" },
      { key: "availableDisplay", label: "Available", align: "right" },
      { key: "reorderPointDisplay", label: "Reorder Point", align: "right" },
      { key: "reorderQtyDisplay", label: "Reorder Qty", align: "right" },
    ];
  }
  return [
    { key: "sku", label: "SKU" },
    { key: "itemName", label: "Item" },
    { key: "serialNumber", label: "Serial" },
    { key: "status", label: "Status" },
    { key: "locationCode", label: "Location" },
    { key: "unitCostDisplay", label: "Unit Cost", align: "right" },
    { key: "reservedProposalId", label: "Proposal" },
    { key: "jobId", label: "Job" },
    { key: "issuedInvoiceId", label: "Invoice" },
  ];
}

function pageMetrics() {
  const sheetWidth = 612;
  const sheetHeight = 792;
  const margin = 36;
  const header = 36;
  const footer = 34;
  return {
    x: margin,
    y: margin + header,
    width: sheetWidth - margin * 2,
    height: sheetHeight - margin * 2 - header - footer,
    sheetWidth,
    sheetHeight,
  };
}

function buildLayout(
  title: string,
  generatedAt: string,
  bookName: string,
  subtitle: string,
  summaryLines: readonly string[],
  columns: readonly ColumnDef[],
  guards: readonly string[],
  params: Record<string, unknown>,
): Record<string, unknown> {
  const metrics = pageMetrics();
  const elements: Array<Record<string, unknown>> = [
    {
      kind: "header",
      id: "inventory-report-header",
      repeat: "all",
      zones: { left: title, center: bookName, right: "" },
    },
    {
      kind: "footer",
      id: "inventory-report-footer",
      repeat: "all",
      zones: { left: "", center: `Generated ${generatedAt}`, right: "" },
    },
    {
      kind: "text",
      id: "inventory-report-title",
      x: metrics.x,
      y: metrics.y,
      w: metrics.width,
      h: 18,
      text: title,
      bold: true,
      size: 14,
    },
    {
      kind: "text",
      id: "inventory-report-subtitle",
      x: metrics.x,
      y: metrics.y + 18,
      w: metrics.width,
      h: 12,
      text: subtitle,
      size: 8,
    },
  ];
  let y = metrics.y + 32;
  summaryLines.forEach((line, index) => {
    elements.push({
      kind: "text",
      id: `inventory-report-summary-${index + 1}`,
      x: metrics.x,
      y,
      w: metrics.width,
      h: 11,
      text: line,
      size: 8,
    });
    y += 11;
  });
  elements.push({
    kind: "table",
    id: "inventory-report-table",
    x: metrics.x,
    y: y + 4,
    w: metrics.width,
    h: 100,
    columns: columns.map((column) => ({
      label: column.label,
      field: column.key,
      align: column.align,
    })),
    rows: [],
    repeatHeader: true,
    rowHeight: 12,
  });
  return {
    mode: "flow",
    sheet: {
      size: "letter",
      orientation: "portrait",
      margins: { top: 36, right: 36, bottom: 36, left: 36 },
      header: { height: 36 },
      footer: { height: 34 },
    },
    guards: [...guards],
    bands: [{ id: "inventory-report-body", elements }],
    params,
  };
}

const REPORT_CSS = `.sure-document { font-family: Inter, system-ui, -apple-system, "Segoe UI", sans-serif; font-size: 10pt; color: #111; }
.sure-table { width: 100%; border-collapse: collapse; }
.sure-table th, .sure-table td { padding: 2pt 4pt; border-bottom: 0.5pt solid #ccc; vertical-align: top; }
.sure-table th { text-align: left; }
.sure-table td[align="right"], .sure-table th[align="right"] { text-align: right; }`;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function wrapHtml(title: string, bodyHtml: string): string {
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    `<title>${escapeHtml(title)}</title>`,
    `<style>\n${REPORT_CSS}\n</style>`,
    "</head>",
    "<body>",
    bodyHtml,
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(text) && !/^-\d+(?:\.\d+)?$/.test(text)) text = `'${text}`;
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

function toCsv(columns: readonly ColumnDef[], rows: ReadonlyArray<Record<string, unknown>>): string {
  const lines = [columns.map((column) => csvCell(column.label)).join(",")];
  for (const row of rows) lines.push(columns.map((column) => csvCell(row[column.key])).join(","));
  return `${lines.join("\n")}\n`;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function validateFormat(format: string | undefined): InventoryReportFormat {
  const value = (format ?? "html").toLowerCase();
  if (value !== "html" && value !== "json" && value !== "csv") {
    throw new AccountingError("E_CLI_ARGS", "report format must be html, json or csv");
  }
  return value;
}

export function renderInventoryReport(
  payload: InventoryReportPayload,
  options: { readonly format?: string } = {},
): InventoryReportArtifact {
  const format = validateFormat(options.format);
  const columns = reportColumns(payload.reportType);
  let rows: Array<Record<string, unknown>>;
  let totalsDisplay: Record<string, string>;
  let summaryLines: string[];
  let params: Record<string, unknown>;
  let guards: readonly string[];
  if (payload.reportType === "inventory-valuation") {
    rows = payload.rows.map((row) => ({ ...row }));
    totalsDisplay = {
      totalValue: formatMoney(parseRat(payload.totals.totalValue, "totalValue")),
      glInventoryAsset: formatMoney(parseRat(payload.totals.glInventoryAsset, "glInventoryAsset")),
      difference: formatMoney(parseRat(payload.totals.difference, "difference")),
    };
    const guardValues = payload.rows.map((row) => parseRat(row.totalValue, "totalValue"));
    guardValues.push(parseRat(payload.totals.glInventoryAsset, "glInventoryAsset"));
    guardValues.push(parseRat(payload.totals.difference, "difference"));
    const scaler = guardScale(guardValues);
    const totalValueGuard = scaler.scaled(parseRat(payload.totals.totalValue, "totalValue"));
    const glGuard = scaler.scaled(parseRat(payload.totals.glInventoryAsset, "glInventoryAsset"));
    const diffGuard = scaler.scaled(parseRat(payload.totals.difference, "difference"));
    if (totalValueGuard !== glGuard || diffGuard !== 0) {
      throw new AccountingError("E_REPORT_GUARD", "inventory valuation guard failed");
    }
    for (const row of rows) {
      row.totalValueGuard = scaler.scaled(parseRat(row.totalValue, "totalValue"));
    }
    params = {
      generated_at: payload.generatedAt,
      totals: {
        totalValueGuard,
        glInventoryAssetGuard: glGuard,
        differenceGuard: diffGuard,
      },
    };
    summaryLines = [
      `Basis: ${payload.basis}${payload.asOf ? ` as of ${payload.asOf}` : ""} · Rows: ${payload.totals.rowCount}`,
      `Inventory value ${totalsDisplay.totalValue} · GL Inventory Asset ${totalsDisplay.glInventoryAsset} · Difference ${totalsDisplay.difference}`,
    ];
    guards = payload.guards;
  } else if (payload.reportType === "inventory-reorder") {
    rows = payload.rows.map((row) => ({ ...row }));
    const guardValues: Rat[] = [];
    for (const row of payload.rows) {
      guardValues.push(parseRat(row.available, "available"), parseRat(row.reorderPoint, "reorderPoint"));
    }
    const scaler = guardScale(guardValues);
    for (const row of rows) {
      row.availableGuard = scaler.scaled(parseRat(row.available, "available"));
      row.reorderPointGuard = scaler.scaled(parseRat(row.reorderPoint, "reorderPoint"));
    }
    totalsDisplay = {
      rowCount: String(payload.totals.rowCount),
      totalReorderQty: payload.totals.totalReorderQtyDisplay,
    };
    params = { generated_at: payload.generatedAt, totals: { row_count: payload.totals.rowCount } };
    summaryLines = [
      `Items at or below reorder point: ${payload.totals.rowCount}`,
      `Total suggested reorder quantity: ${payload.totals.totalReorderQtyDisplay}`,
    ];
    guards = payload.guards;
  } else {
    rows = payload.rows.map((row) => ({ ...row }));
    const guardValues = [
      parseRat(payload.totals.activeSerialCost, "activeSerialCost"),
      parseRat(payload.totals.stockCost, "stockCost"),
    ];
    const scaler = guardScale(guardValues);
    const activeGuard = scaler.scaled(guardValues[0]!);
    const stockGuard = scaler.scaled(guardValues[1]!);
    if (activeGuard !== stockGuard) {
      throw new AccountingError("E_REPORT_GUARD", "serialized inventory cost guard failed");
    }
    totalsDisplay = {
      serialCount: String(payload.totals.serialCount),
      activeSerialCount: String(payload.totals.activeSerialCount),
      activeSerialCost: payload.totals.activeSerialCostDisplay,
      stockCost: payload.totals.stockCostDisplay,
    };
    params = {
      generated_at: payload.generatedAt,
      totals: { activeSerialCostGuard: activeGuard, stockCostGuard: stockGuard },
    };
    summaryLines = [
      `Serials: ${payload.totals.serialCount} · Active (in stock/reserved): ${payload.totals.activeSerialCount}`,
      `Active serial cost ${payload.totals.activeSerialCostDisplay} · Stock cost ${payload.totals.stockCostDisplay}`,
    ];
    guards = payload.guards;
  }
  const columnsForRender = columns.map((column) => ({ ...column }));
  const displayRows = rows.map((row) => {
    const display: Record<string, string> = {};
    for (const column of columns) display[column.key] = String(row[column.key] ?? "");
    return display;
  });
  const layout = buildLayout(
    payload.title,
    payload.generatedAt,
    payload.scope.bookName ?? payload.scope.bookId,
    payload.reportType.replace("inventory-", "Inventory ").replace(/-/g, " "),
    summaryLines,
    columnsForRender,
    guards,
    params,
  );
  let html = "";
  let sheetCount = 0;
  if (format === "html") {
    try {
      const rendered = renderDocument({ layout, data: { params, rows } });
      html = attachReportStylesheet(rendered.html, payload.title);
      sheetCount = rendered.sheetCount;
    } catch (error) {
      if (error instanceof DocumentError) {
        throw new AccountingError("E_REPORT_GUARD", `sure-document ${error.code}: ${error.message}`);
      }
      throw error;
    }
  }
  const jsonData: Record<string, unknown> = {
    schema: payload.schema,
    reportType: payload.reportType,
    title: payload.title,
    generatedAt: payload.generatedAt,
    scope: payload.scope,
    parameters: payload.parameters,
    ...(payload.reportType === "inventory-valuation"
      ? {
          basis: payload.basis,
          asOf: payload.asOf,
          accounts: payload.accounts,
          rows: payload.rows,
          totals: payload.totals,
        }
      : payload.reportType === "inventory-reorder"
        ? { rows: payload.rows, totals: payload.totals }
        : { rows: payload.rows, totals: payload.totals }),
    columns: columns.map((column) => ({ key: column.key, label: column.label })),
    displayRows,
    totalsDisplay,
    guards: payload.guards,
    guardStatus: "passed",
  };
  const json = `${JSON.stringify(jsonData, null, 2)}\n`;
  const csv = toCsv(columns, displayRows);
  const content = format === "html" ? html : format === "json" ? json : csv;
  return {
    reportType: payload.reportType,
    format,
    title: payload.title,
    generatedAt: payload.generatedAt,
    scope: payload.scope,
    parameters: payload.parameters,
    columns,
    rows: displayRows,
    totals: totalsDisplay,
    guards: payload.guards,
    guardStatus: "passed",
    html,
    json,
    csv,
    jsonData,
    content,
    sheetCount,
    htmlSha256: format === "html" ? sha256(html) : "",
    contentSha256: sha256(content),
  };
}

export function renderInventoryValuation(
  payload: InventoryValuationPayload,
  options: { readonly format?: string } = {},
): InventoryReportArtifact {
  return renderInventoryReport(payload, options);
}

export function renderInventoryReorder(
  payload: InventoryReorderPayload,
  options: { readonly format?: string } = {},
): InventoryReportArtifact {
  return renderInventoryReport(payload, options);
}

export function renderInventorySerials(
  payload: InventorySerialsPayload,
  options: { readonly format?: string } = {},
): InventoryReportArtifact {
  return renderInventoryReport(payload, options);
}

const REPORT_ALIASES: Record<string, InventoryReportType> = {
  valuation: "inventory-valuation",
  "inventory-valuation": "inventory-valuation",
  reorder: "inventory-reorder",
  "inventory-reorder": "inventory-reorder",
  serials: "inventory-serials",
  "inventory-serials": "inventory-serials",
};

export function resolveInventoryReportType(type: string): InventoryReportType | null {
  return REPORT_ALIASES[type.trim()] ?? null;
}

export async function buildInventoryReportPayload(
  driver: StoreDriver,
  reportType: InventoryReportType,
  scope: { companyId: string; bookId: string },
  params: Record<string, unknown> = {},
): Promise<InventoryReportPayload> {
  const asOf = typeof params.asOf === "string" && params.asOf ? params.asOf : typeof params.as_of === "string" && params.as_of ? params.as_of : null;
  const generatedAt = typeof params.generatedAt === "string" ? params.generatedAt : typeof params.generated_at === "string" ? params.generated_at : undefined;
  const title = typeof params.title === "string" ? params.title : undefined;
  if (reportType === "inventory-valuation") {
    return buildInventoryValuationPayload(driver, {
      ...scope,
      ...(asOf ? { asOf } : {}),
      assetAccountId: typeof params.assetAccountId === "string" ? params.assetAccountId : null,
      ...(generatedAt ? { generatedAt } : {}),
      ...(title ? { title } : {}),
    });
  }
  if (reportType === "inventory-reorder") {
    return buildInventoryReorderPayload(driver, {
      ...scope,
      locationId: typeof params.locationId === "string" ? params.locationId : null,
      ...(generatedAt ? { generatedAt } : {}),
      ...(title ? { title } : {}),
    });
  }
  return buildInventorySerialsPayload(driver, {
    ...scope,
    itemId: typeof params.itemId === "string" ? params.itemId : null,
    locationId: typeof params.locationId === "string" ? params.locationId : null,
    status: typeof params.status === "string" ? params.status : null,
    ...(generatedAt ? { generatedAt } : {}),
    ...(title ? { title } : {}),
  });
}
