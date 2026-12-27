// SPDX-License-Identifier: MIT
// Stage 0 Flag-OFF zero-byte proof: the esbuild metafile for ui/dist/app.js
// must contain zero inputs from optional workspace packages or ui/src/optional.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");
const METAFILE = resolve(ROOT, "ui", "dist", "app.metafile.json");
const OPTIONAL_UI = resolve(ROOT, "ui", "src", "generated", "optional-ui.ts");

test("Flag-OFF UI build metafile contains zero optional workspace modules", () => {
  assert.ok(existsSync(METAFILE), "run npm run build before the test suite");
  const metafile = JSON.parse(readFileSync(METAFILE, "utf8"));
  const inputs = Object.keys(metafile.inputs ?? {}).map((input) => input.replaceAll("\\", "/"));
  assert.ok(inputs.length > 0);
  const forbidden =
    /(?:^|\/)(?:packages\/(?:inventory|payroll|projects)\/|ui\/src\/optional\/|node_modules\/@shing\.wong\/sure-accounting-(?:inventory|payroll|projects)\/)/;
  assert.deepEqual(
    inputs.filter((input) => forbidden.test(input)),
    [],
    "optional modules leaked into ui/dist/app.js metafile",
  );
});

test("Flag-OFF generated optional UI registry has no optional imports", () => {
  assert.ok(existsSync(OPTIONAL_UI), "run npm run build before the test suite");
  const source = readFileSync(OPTIONAL_UI, "utf8");
  if (/inventory:\s*false/.test(source)) {
    assert.equal(source.includes("../optional/"), false);
    assert.equal(source.includes("sure-accounting-inventory"), false);
    assert.equal(source.includes("sure-accounting-payroll"), false);
    assert.equal(source.includes("sure-accounting-projects"), false);
  }
});
