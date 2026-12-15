// SPDX-License-Identifier: MIT
// Packaged SEA server cold-start gate (real binary, no deferred scaffold):
// spawn -> core.wasm + SQLite ready + HTTP 200 UI, 5-run median < 300 ms
// (Linux x64) via @shing.wong/sure-wasm-helper/bench-cold.

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { measureColdStart } from "@shing.wong/sure-wasm-helper/bench-cold";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function argValue(name) {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? undefined : process.argv[at + 1];
}

const defaultBinary =
  process.platform === "win32"
    ? resolve(ROOT, "dist", "sure-accounting.exe")
    : resolve(ROOT, "dist", "sure-accounting");
const binary = resolve(argValue("binary") ?? process.env.SURE_ACCOUNTING_SEA_BINARY ?? defaultBinary);
if (!existsSync(binary)) {
  console.error(
    `bench:sea FAILED — packaged SEA binary not found at ${binary}; run npm run package:sea first`,
  );
  process.exit(1);
}
const budgetMs = Number(process.env.SURE_ACCOUNTING_SEA_BUDGET_MS ?? "300");
const work = mkdtempSync(join(tmpdir(), "sure-accounting-sea-bench-"));
try {
  const result = await measureColdStart({
    binary,
    args: ["--no-open", "--port", "0"],
    runs: Number(process.env.SURE_ACCOUNTING_BENCH_RUNS ?? "5"),
    budgetMs,
    timeoutMs: 15000,
    httpPath: argValue("http-path") ?? "/",
    minBodyBytes: Number(argValue("min-body-bytes") ?? "200"),
    env: {
      SURE_ACCOUNTING_DATA_DIR: join(work, "data"),
      SURE_ACCOUNTING_DB_ENGINE: "sqlite",
    },
    cwd: work,
  });
  console.log("packaged SEA server cold start (spawn -> core.wasm + SQLite + HTTP 200 UI)");
  console.log("  run | ms");
  console.log("  ----+--------");
  result.runs.forEach((run, index) => {
    console.log(`  ${String(index + 1).padStart(3)} | ${run.ms.toFixed(1)}`);
  });
  const pass = result.median < budgetMs;
  console.log(
    `  median ${result.median.toFixed(1)} ms · budget < ${budgetMs} ms · ${pass ? "PASS" : "FAIL"}`,
  );
  if (!pass) {
    console.error(`E_COLD_START_BUDGET: median ${result.median.toFixed(1)} ms is not below ${budgetMs} ms`);
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}
