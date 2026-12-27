// SPDX-License-Identifier: MIT
// REV-S2A-004a: 8-table payroll DDL idempotency on SQLite and Turso.

import { test } from "node:test";
import assert from "node:assert/strict";
import { applySchema, initCoreBook } from "../../host-node/dist/index.js";
import { withEngine } from "../../host-node/test/engine-helpers.mjs";
import { getTableSpecs } from "../dist/index.js";

const EXPECTED_TABLES = [
  "payroll_deduction_plans",
  "payroll_employee_deductions",
  "payroll_employees",
  "payroll_locations",
  "payroll_run_lines",
  "payroll_run_tax_lines",
  "payroll_runs",
  "payroll_schedules",
];

test("REV-S2A-004a: 8 payroll tables apply idempotently on SQLite and Turso", async (t) => {
  assert.equal(getTableSpecs().length, 8);
  for (const engine of ["sqlite", "turso"]) {
    await withEngine(engine, t, async (driver) => {
      const companyId = `payroll-ddl-${engine}`;
      await initCoreBook(driver, {
        companyId,
        legalName: `Payroll DDL ${engine}`,
        bookName: `Payroll DDL Book ${engine}`,
        baseCurrency: "USD",
        modules: ["multi-company", "subledgers", "payroll"],
      });
      await applySchema(driver, {
        modules: ["multi-company", "subledgers", "payroll"],
      });
      const rows = await driver.query(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'payroll_%' ORDER BY name`,
      );
      assert.deepEqual(
        rows.map((row) => String(row.name)),
        EXPECTED_TABLES,
        `${engine} payroll tables`,
      );
      // Reapply all optional payroll DDL again: must remain idempotent.
      await applySchema(driver, { modules: ["payroll"] });
      const rowsAfter = await driver.query(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'payroll_%' ORDER BY name`,
      );
      assert.deepEqual(
        rowsAfter.map((row) => String(row.name)),
        EXPECTED_TABLES,
        `${engine} payroll tables after reapply`,
      );
    });
  }
});
