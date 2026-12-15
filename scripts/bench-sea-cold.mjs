// SPDX-License-Identifier: MIT
// Packaged SEA server cold-start scaffold using @shing.wong/sure-wasm-helper/bench-cold
// (spawn -> HTTP 200 UI + core.wasm + SQLite ready). The 300 ms gate activates
// when SEA packaging lands in Phase 4B/6B+; without a binary this exits 0 with
// an explicit deferred notice so CI can carry the gate from day one.

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertColdStart } from "@shing.wong/sure-wasm-helper/bench-cold";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function argValue(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

const binary = argValue("binary") ?? process.env.SURE_ACCOUNTING_SEA_BINARY ?? "";
if (!binary) {
  console.log(
    `bench:sea deferred — no packaged SEA binary (set SURE_ACCOUNTING_SEA_BINARY or pass --binary; expected ${resolve(ROOT, "dist", "sure-accounting")})`,
  );
  process.exit(0);
}

const budgetMs = Number(process.env.SURE_ACCOUNTING_SEA_BUDGET_MS ?? "300");
try {
  await assertColdStart({
    binary: resolve(binary),
    args: (argValue("args") ?? "--no-open --port 0").split(/\s+/).filter(Boolean),
    runs: Number(process.env.SURE_ACCOUNTING_BENCH_RUNS ?? "5"),
    budgetMs,
    httpPath: argValue("http-path") ?? "/",
    minBodyBytes: Number(argValue("min-body-bytes") ?? "1024"),
    cwd: ROOT,
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
