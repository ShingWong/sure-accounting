// SPDX-License-Identifier: MIT
// Build the raw-binding AssemblyScript core and prove it imports nothing.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertZeroImports, scanImports } from "./check-imports.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, "..");
const root = resolve(pkg, "..", "..");
const require = createRequire(import.meta.url);

function resolveAsc() {
  const candidates = ["assemblyscript/bin/asc.js", "assemblyscript/asc"];
  for (const candidate of candidates) {
    try {
      return require.resolve(candidate);
    } catch {
      // try next spelling
    }
  }
  const paths = [
    join(root, "node_modules", "assemblyscript", "bin", "asc.js"),
    join(pkg, "node_modules", "assemblyscript", "bin", "asc.js"),
  ];
  for (const path of paths) if (existsSync(path)) return path;
  throw new Error("E_IMPORT_FORBIDDEN: assemblyscript is not installed; run npm install");
}

const asc = resolveAsc();
execFileSync(process.execPath, [asc, "assembly/index.ts", "--config", "asconfig.json", "--target", "release"], {
  cwd: pkg,
  stdio: "inherit",
});

const wasmPath = join(pkg, "dist", "core.wasm");
const bytes = readFileSync(wasmPath);
const imports = scanImports(bytes);
assertZeroImports(imports);
console.log(`core.wasm: ${statSync(wasmPath).size} bytes · imports: none (zero-I/O verified)`);
