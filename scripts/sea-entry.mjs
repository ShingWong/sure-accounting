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
}

const raw = process.argv.slice(2);
let args = raw;
if (raw.length === 0) {
  args = ["serve", "--no-open", "--port", "0"];
} else if (
  raw[0].startsWith("-") &&
  !["--help", "-h", "--version", "-v", "-V"].includes(raw[0])
) {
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
