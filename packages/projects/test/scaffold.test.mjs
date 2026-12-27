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

test("projects package exposes the Stage 3 optional contract, 5 tables and 3 reports", async () => {
  assert.equal(OPTIONAL_MODULE_NAME, "projects");
  assert.equal(OPTIONAL_SCHEMA_VERSION, 1);
  assert.deepEqual(
    getTableSpecs().map((table) => table.name),
    [
      "project_proposals",
      "project_proposal_lines",
      "project_time_entries",
      "project_expenses",
      "sales_commissions",
    ],
  );
  assert.deepEqual(
    getReportCatalog().map((entry) => entry.type),
    ["proposal-quote", "project-profitability", "commission-statement"],
  );
  assert.equal(await renderOptionalReport("not-a-report", {}, {}), null);
  assert.equal(
    await handleOptionalApiRoute({
      method: "GET",
      path: "/api/not-projects",
      url: new URL("http://x"),
      scope: { companyId: "c", bookId: "b", roles: [] },
      companyModules: { inventory: false, payroll: false, projects: false, selfEmployedTax: false },
    }),
    false,
  );
});
