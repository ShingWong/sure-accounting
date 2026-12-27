// SPDX-License-Identifier: MIT
// Root test orchestrator: runs the standard test suites and, when optional
// build flags are enabled, also runs the enabled optional package tests.

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readBuildFlagsSafe } from "./build-flags-internal.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function testFilesIn(relativeDir) {
  const dir = resolve(ROOT, relativeDir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".test.mjs"))
    .sort()
    .map((name) => join(relativeDir, name));
}

const flags = readBuildFlagsSafe();
const dirs = [
  "packages/model/test",
  "packages/core/test",
  "packages/reports/test",
  "packages/host-node/test",
  "packages/cli/test",
  "ui/test",
];
for (const key of ["inventory", "payroll", "projects"]) {
  if (flags[key]) dirs.push(`packages/${key}/test`);
}
const files = dirs.flatMap((dir) => testFilesIn(dir));
if (files.length === 0) {
  console.error("No test files found.");
  process.exit(1);
}
const result = spawnSync(process.execPath, ["--test", ...files], {
  cwd: ROOT,
  stdio: "inherit",
  env: process.env,
});
if (result.error) throw result.error;
if (result.signal) {
  console.error(`Test runner terminated by signal ${result.signal}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
