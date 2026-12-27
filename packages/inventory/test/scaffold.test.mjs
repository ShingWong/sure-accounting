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

test("inventory Stage 0 scaffold exposes the optional package contract", async () => {
  assert.equal(OPTIONAL_MODULE_NAME, "inventory");
  assert.equal(OPTIONAL_SCHEMA_VERSION, 1);
  assert.deepEqual(getTableSpecs(), []);
  assert.deepEqual(getReportCatalog(), []);
  assert.equal(await renderOptionalReport(), null);
  assert.equal(await handleOptionalApiRoute(), false);
});
