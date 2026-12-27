// SPDX-License-Identifier: MIT

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  OPTIONAL_MODULE_NAME,
  OPTIONAL_SCHEMA_VERSION,
  getReportCatalog,
  getTableSpecs,
  handleOptionalApiRoute,
  renderOptionalReport,
} from "../dist/index.js";

test("payroll package exposes the optional contract and 8 Stage 2A tables", async () => {
  assert.equal(OPTIONAL_MODULE_NAME, "payroll");
  assert.equal(OPTIONAL_SCHEMA_VERSION, 1);
  const tables = getTableSpecs();
  assert.equal(tables.length, 8);
  assert.deepEqual(
    tables.map((table) => table.name),
    [
      "payroll_locations",
      "payroll_employees",
      "payroll_deduction_plans",
      "payroll_employee_deductions",
      "payroll_schedules",
      "payroll_runs",
      "payroll_run_lines",
      "payroll_run_tax_lines",
    ],
  );
  assert.equal(getReportCatalog().length, 4);
  assert.equal(await renderOptionalReport("not-a-report", {}, {}), null);
  assert.equal(await handleOptionalApiRoute({ method: "GET", path: "/api/not-payroll", url: new URL("http://x"), scope: { companyId: "c", bookId: "b", roles: [] }, companyModules: { inventory: false, payroll: false, projects: false, selfEmployedTax: false } }), false);
});
