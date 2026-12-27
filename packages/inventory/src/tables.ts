// SPDX-License-Identifier: MIT
// Seven optional inventory tables. Rendered through the same sure-store
// contracts as the core model (canonical types, inline enum CHECK constraints,
// explicit indexes) and registered via the optional-module build flags.

import type { ColumnSpec, IndexSpec, TableSpec } from "@shing.wong/sure-accounting-model";

const INVENTORY_MODULE = "inventory" as unknown as TableSpec["module"];

const PK = (): ColumnSpec => ({ name: "id", type: "text", primaryKey: true });
const T = (name: string, extra: Partial<ColumnSpec> = {}): ColumnSpec => ({
  name,
  type: "text",
  ...extra,
});
const BIG = (name: string, extra: Partial<ColumnSpec> = {}): ColumnSpec => ({
  name,
  type: "bigint",
  ...extra,
});
const INT = (name: string, extra: Partial<ColumnSpec> = {}): ColumnSpec => ({
  name,
  type: "integer",
  ...extra,
});
const BOOL = (name: string, extra: Partial<ColumnSpec> = {}): ColumnSpec => ({
  name,
  type: "boolean",
  ...extra,
});
const VERSION = (): ColumnSpec => INT("version", { default: 1 });
const TIMESTAMPS = (): ColumnSpec[] => [T("created_at"), T("updated_at")];
const COMPANY = (): ColumnSpec => T("company_id", { default: "default" });
const BOOK = (): ColumnSpec => T("book_id", { references: { table: "books", column: "id" } });

function rationalPair(
  prefix: string,
  options: { numDefault?: number; denomDefault?: number; numCheck?: string; nullable?: boolean } = {},
): ColumnSpec[] {
  const nullable = options.nullable === true;
  return [
    BIG(`${prefix}_num`, {
      ...(nullable ? { nullable: true } : {}),
      ...(options.numDefault !== undefined ? { default: options.numDefault } : {}),
      ...(options.numCheck ? { check: options.numCheck } : {}),
    }),
    BIG(`${prefix}_denom`, {
      ...(nullable ? { nullable: true } : {}),
      ...(options.denomDefault !== undefined
        ? { default: options.denomDefault }
        : nullable
          ? {}
          : { default: 1 }),
      check: `${prefix}_denom > 0`,
    }),
  ];
}

const locations: TableSpec = {
  name: "inventory_locations",
  module: INVENTORY_MODULE,
  description: "Optional inventory stocking locations with optional cost-center dimension.",
  columns: [
    PK(),
    COMPANY(),
    BOOK(),
    T("code"),
    T("name"),
    T("location_type", {
      enumValues: ["warehouse", "store", "restaurant", "truck"],
    }),
    T("cost_center_id", { nullable: true, references: { table: "cost_centers", column: "id" } }),
    BOOL("active", { default: true }),
    VERSION(),
    ...TIMESTAMPS(),
  ],
  indexes: [
    { columns: ["book_id", "code"], unique: true },
    { columns: ["company_id", "active"] },
  ],
};

const items: TableSpec = {
  name: "inventory_items",
  module: INVENTORY_MODULE,
  description: "Optional inventory items with WAC or Specific-ID costing and GL account links.",
  columns: [
    PK(),
    COMPANY(),
    BOOK(),
    T("sku"),
    T("name"),
    T("description", { nullable: true }),
    T("item_type", { enumValues: ["equipment", "part", "retail", "consumable"] }),
    T("uom", { default: "each" }),
    T("costing_method", { enumValues: ["wac", "specific_id"], default: "wac" }),
    BOOL("track_serials", { default: false }),
    ...rationalPair("default_cost", { numDefault: 0, denomDefault: 1 }),
    ...rationalPair("unit_price", { numDefault: 0, denomDefault: 1 }),
    ...rationalPair("reorder_point", { numDefault: 0, denomDefault: 1 }),
    ...rationalPair("reorder_qty", { numDefault: 0, denomDefault: 1 }),
    T("asset_account_id", { references: { table: "accounts", column: "id" } }),
    T("cogs_account_id", { references: { table: "accounts", column: "id" } }),
    T("revenue_account_id", {
      nullable: true,
      references: { table: "accounts", column: "id" },
    }),
    T("preferred_vendor_id", {
      nullable: true,
      references: { table: "vendors", column: "id" },
    }),
    BOOL("active", { default: true }),
    VERSION(),
    ...TIMESTAMPS(),
  ],
  indexes: [
    { columns: ["book_id", "sku"], unique: true },
    { columns: ["company_id", "item_type", "active"] },
  ],
};

const stock: TableSpec = {
  name: "inventory_stock",
  module: INVENTORY_MODULE,
  description: "Materialized per-item/location inventory quantity and exact cost balances.",
  columns: [
    PK(),
    COMPANY(),
    BOOK(),
    T("item_id", { references: { table: "inventory_items", column: "id" } }),
    T("location_id", { references: { table: "inventory_locations", column: "id" } }),
    ...rationalPair("qty_on_hand", { numDefault: 0, denomDefault: 1 }),
    ...rationalPair("qty_reserved", { numDefault: 0, denomDefault: 1 }),
    ...rationalPair("total_cost", { numDefault: 0, denomDefault: 1 }),
    VERSION(),
    T("updated_at"),
  ],
  indexes: [
    { columns: ["item_id", "location_id"], unique: true },
    { columns: ["book_id", "location_id"] },
  ],
};

const serials: TableSpec = {
  name: "inventory_serials",
  module: INVENTORY_MODULE,
  description: "Specific-ID serialized equipment lifecycle and external links.",
  columns: [
    PK(),
    COMPANY(),
    BOOK(),
    T("item_id", { references: { table: "inventory_items", column: "id" } }),
    T("serial_number"),
    T("location_id", { references: { table: "inventory_locations", column: "id" } }),
    ...rationalPair("unit_cost"),
    T("status", {
      enumValues: ["in_stock", "reserved", "issued", "returned"],
      default: "in_stock",
    }),
    T("reserved_proposal_id", { nullable: true }),
    T("job_id", { nullable: true, references: { table: "jobs", column: "id" } }),
    T("issued_invoice_id", {
      nullable: true,
      references: { table: "invoices", column: "id" },
    }),
    VERSION(),
    ...TIMESTAMPS(),
  ],
  indexes: [
    { columns: ["book_id", "item_id", "serial_number"], unique: true },
    { columns: ["company_id", "status"] },
    { columns: ["reserved_proposal_id"] },
  ],
};

const movements: TableSpec = {
  name: "inventory_movements",
  module: INVENTORY_MODULE,
  description: "Immutable inventory movement ledger for stock, serials and historical valuation.",
  columns: [
    PK(),
    COMPANY(),
    BOOK(),
    T("movement_date"),
    T("movement_type", {
      enumValues: [
        "receipt",
        "issue",
        "transfer_out",
        "transfer_in",
        "adjustment",
        "reservation",
        "release",
      ],
    }),
    T("item_id", { references: { table: "inventory_items", column: "id" } }),
    T("location_id", { references: { table: "inventory_locations", column: "id" } }),
    T("serial_id", { nullable: true, references: { table: "inventory_serials", column: "id" } }),
    ...rationalPair("qty_delta"),
    ...rationalPair("unit_cost"),
    ...rationalPair("total_cost"),
    T("source_type", { nullable: true }),
    T("source_id", { nullable: true }),
    T("job_id", { nullable: true, references: { table: "jobs", column: "id" } }),
    T("cost_center_id", {
      nullable: true,
      references: { table: "cost_centers", column: "id" },
    }),
    T("gl_tx_id", { nullable: true }),
    T("idempotency_key", { nullable: true }),
    T("created_by", { nullable: true }),
    T("memo", { nullable: true }),
    T("created_at"),
  ],
  indexes: [
    { columns: ["book_id", "movement_date"] },
    { columns: ["item_id", "location_id"] },
    { columns: ["job_id"] },
    {
      columns: ["book_id", "idempotency_key"],
      unique: true,
      where: "idempotency_key IS NOT NULL",
      kind: "partial",
    } satisfies IndexSpec,
  ],
};

const counts: TableSpec = {
  name: "inventory_counts",
  module: INVENTORY_MODULE,
  description: "Cycle count / waste / shrinkage / damage / opening inventory count headers.",
  columns: [
    PK(),
    COMPANY(),
    BOOK(),
    T("location_id", { references: { table: "inventory_locations", column: "id" } }),
    T("count_date"),
    T("reason", {
      enumValues: ["cycle_count", "waste", "shrinkage", "damage", "opening"],
    }),
    T("status", {
      enumValues: ["draft", "approved", "posted", "voided"],
      default: "draft",
    }),
    ...rationalPair("variance_cost", { numDefault: 0, denomDefault: 1 }),
    T("expense_account_id", { references: { table: "accounts", column: "id" } }),
    T("gl_tx_id", { nullable: true }),
    T("created_by", { nullable: true }),
    T("approved_by", { nullable: true }),
    T("posted_by", { nullable: true }),
    T("memo", { nullable: true }),
    VERSION(),
    ...TIMESTAMPS(),
  ],
  indexes: [
    { columns: ["book_id", "status"] },
    { columns: ["location_id", "count_date"] },
  ],
};

const countLines: TableSpec = {
  name: "inventory_count_lines",
  module: INVENTORY_MODULE,
  description: "Per-item expected/counted quantities and variance cost for inventory counts.",
  columns: [
    PK(),
    COMPANY(),
    T("count_id", { references: { table: "inventory_counts", column: "id" } }),
    T("item_id", { references: { table: "inventory_items", column: "id" } }),
    ...rationalPair("expected_qty"),
    ...rationalPair("counted_qty"),
    ...rationalPair("variance_qty"),
    ...rationalPair("variance_cost"),
    T("memo", { nullable: true }),
  ],
  indexes: [{ columns: ["count_id", "item_id"], unique: true }],
};

export const INVENTORY_TABLES: readonly TableSpec[] = Object.freeze([
  locations,
  items,
  stock,
  serials,
  movements,
  counts,
  countLines,
]);

export function getTableSpecs(): readonly TableSpec[] {
  return INVENTORY_TABLES;
}
