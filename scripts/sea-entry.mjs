// SPDX-License-Identifier: MIT
// Entry point for the packaged Node SEA binary. Raw server flags
// (`--no-open --port 0`) are normalised to `serve ...`; no arguments starts
// the loopback host automatically for a double-click/desktop launch.

import { existsSync } from "node:fs";
import { join } from "node:path";

// The packaged prelude extracts embedded assets into SURE_APP_UI_DIR. Point
// sure-store's contract loader at the extracted JSON before any module loads.
if (process.env.SURE_APP_UI_DIR) {
  const contracts = join(process.env.SURE_APP_UI_DIR, "contracts", "engines.json");
  if (existsSync(contracts)) process.env.SURE_STORE_CONTRACTS = contracts;
  const coaDir = join(process.env.SURE_APP_UI_DIR, "coa");
  if (existsSync(coaDir)) process.env.SURE_ACCOUNTING_COA_DIR = coaDir;
}

const SERVER_FLAGS = new Set([
  "--no-open",
  "--port",
  "--host",
  "--db",
  "--engine",
  "--data-dir",
  "--auth",
  "--multi-company",
  "--worm",
  "--advanced-gl",
  "--ai",
  "--subledgers",
  "--ui-dir",
  "--allow-remote",
  "--secure-cookies",
  "--trust-proxy",
  "--profile",
  "--modules",
  "--book-name",
  "--base-currency",
  "--book-id",
  "--company-id",
]);

const raw = process.argv.slice(2);
let args = raw;
if (raw.length === 0) {
  args = ["serve", "--no-open", "--port", "0"];
} else if (raw[0] && SERVER_FLAGS.has(raw[0].split("=")[0])) {
  args = ["serve", ...raw];
}

const run = async () => {
  const { main } = await import("../packages/cli/dist/index.js");
  process.exitCode = await main(args);
};

void run().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
