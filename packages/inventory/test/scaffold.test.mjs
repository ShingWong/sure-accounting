// SPDX-License-Identifier: MIT

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  OPTIONAL_MODULE_NAME,
  OPTIONAL_SCHEMA_VERSION,
  getReportCatalog,
  getTableSpecs,
} from "../dist/index.js";

test("inventory package exposes 7 tables, 3 reports and schema version 1", () => {
  assert.equal(OPTIONAL_MODULE_NAME, "inventory");
  assert.equal(OPTIONAL_SCHEMA_VERSION, 1);
  const tables = getTableSpecs();
  assert.deepEqual(
    tables.map((table) => table.name),
    [
      "inventory_locations",
      "inventory_items",
      "inventory_stock",
      "inventory_serials",
      "inventory_movements",
      "inventory_counts",
      "inventory_count_lines",
    ],
  );
  const reports = getReportCatalog();
  assert.deepEqual(
    reports.map((entry) => entry.type),
    ["inventory-valuation", "inventory-reorder", "inventory-serials"],
  );
});
