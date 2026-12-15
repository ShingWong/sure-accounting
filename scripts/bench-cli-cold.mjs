// SPDX-License-Identifier: MIT
// Headless --agent CLI cold-start gate: 5-run median spawn -> valid JSON exit
// for `doctor`. Linux x64 budget: < 150 ms (Linux x64, Node >= 22).

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BIN = join(ROOT, "packages", "cli", "bin", "sure-accounting.mjs");
const BUDGET_MS = Number(process.env.SURE_ACCOUNTING_CLI_BUDGET_MS ?? "150");
const RUNS = Number(process.env.SURE_ACCOUNTING_BENCH_RUNS ?? "5");
const ENVELOPE = '{"command":"doctor"}';

const tmp = mkdtempSync(join(tmpdir(), "sure-accounting-bench-"));
const runs = [];
let failure = "";
try {
  for (let index = 0; index < RUNS; index += 1) {
    const started = performance.now();
    const result = spawnSync(process.execPath, [BIN, "--agent", ENVELOPE], {
      encoding: "utf8",
      env: {
        ...process.env,
        SURE_ACCOUNTING_DATA_DIR: join(tmp, "no-data"),
        SURE_ACCOUNTING_DB_ENGINE: "sqlite",
      },
      timeout: 15_000,
    });
    const elapsed = performance.now() - started;
    runs.push(elapsed);
    if (result.status !== 0) {
      failure = `run ${index + 1} exited ${String(result.status)}: ${result.stderr}${result.stdout}`;
      break;
    }
    try {
      const lines = result.stdout.trim().split("\n");
      if (lines.length !== 1) throw new Error(`expected one JSON line, got ${lines.length}`);
      const body = JSON.parse(lines[0]);
      if (body.ok !== true || body.command !== "doctor") throw new Error("unexpected doctor envelope");
    } catch (error) {
      failure = `run ${index + 1} invalid envelope: ${error instanceof Error ? error.message : String(error)}`;
      break;
    }
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

if (failure) {
  console.error(`bench:cold FAILED — ${failure}`);
  process.exit(1);
}

const sorted = [...runs].sort((left, right) => left - right);
const middle = Math.floor(sorted.length / 2);
const median = sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
console.log("headless --agent CLI cold start (doctor)");
console.log("  run | ms");
console.log("  ----+--------");
for (let index = 0; index < runs.length; index += 1) {
  console.log(`  ${String(index + 1).padStart(3)} | ${runs[index].toFixed(1)}`);
}
console.log(
  `  median ${median.toFixed(1)} ms · budget ${BUDGET_MS} ms · ${median <= BUDGET_MS ? "PASS" : "FAIL"}`,
);
if (median > BUDGET_MS) {
  console.error(`E_COLD_START_BUDGET: median ${median.toFixed(1)} ms exceeds ${BUDGET_MS} ms`);
  process.exit(1);
}
