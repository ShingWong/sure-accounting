// SPDX-License-Identifier: MIT
// Packaged SEA server cold-start gate (real binary, no deferred scaffold):
// spawn -> core.wasm + SQLite ready + HTTP 200 UI, 5-run median < 300 ms
// (Linux x64) via @shing.wong/sure-wasm-helper/bench-cold. Every run gets its
// own isolated cache (XDG_CACHE_HOME / LOCALAPPDATA) and fresh SQLite database
// so host caches never leak and DB initialization is measured consistently.

import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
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
const runs = Number(process.env.SURE_ACCOUNTING_BENCH_RUNS ?? "5");
const work = mkdtempSync(join(tmpdir(), "sure-accounting-sea-bench-"));
try {
  const measured = [];
  for (let index = 0; index < runs; index += 1) {
    const runDir = join(work, `run-${index + 1}`);
    const cacheDir = join(runDir, "cache");
    const dataDir = join(runDir, "data");
    mkdirSync(cacheDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    const result = await measureColdStart({
      binary,
      args: ["--no-open", "--port", "0"],
      runs: 1,
      budgetMs,
      timeoutMs: 15000,
      httpPath: argValue("http-path") ?? "/",
      minBodyBytes: Number(argValue("min-body-bytes") ?? "200"),
      env: {
        SURE_ACCOUNTING_DATA_DIR: dataDir,
        SURE_ACCOUNTING_DB_ENGINE: "sqlite",
        XDG_CACHE_HOME: cacheDir,
        ...(process.platform === "win32" ? { LOCALAPPDATA: cacheDir } : {}),
      },
      cwd: runDir,
    });
    measured.push(result.runs[0]);
  }
  const sorted = measured.map((run) => run.ms).sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  console.log("packaged SEA server cold start (spawn -> core.wasm + SQLite + HTTP 200 UI)");
  console.log("  run | ms");
  console.log("  ----+--------");
  measured.forEach((run, index) => {
    console.log(`  ${String(index + 1).padStart(3)} | ${run.ms.toFixed(1)}`);
  });
  const pass = median < budgetMs;
  console.log(
    `  median ${median.toFixed(1)} ms · budget < ${budgetMs} ms · ${pass ? "PASS" : "FAIL"}`,
  );
  if (!pass) {
    console.error(`E_COLD_START_BUDGET: median ${median.toFixed(1)} ms is not below ${budgetMs} ms`);
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}
