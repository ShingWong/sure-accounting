// SPDX-License-Identifier: MIT
// Package the real single-file SEA server with @shing.wong/sure-wasm-helper's
// packager: bundled CLI/server + core.wasm + built UI assets. Linux x64 is the
// hard-gated target; on Windows the same script produces sure-accounting.exe.

import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { packageApp } from "@shing.wong/sure-wasm-helper/packager";

const require = createRequire(import.meta.url);

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function argValue(name) {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? undefined : process.argv[at + 1];
}

const target = argValue("target") ?? `${process.platform}-${process.arch}`;
const requestedPlatform = target.split("-")[0];
if (requestedPlatform !== process.platform) {
  console.error(
    `package:sea targets the host platform (${process.platform}-${process.arch}); ` +
      `run this script on ${requestedPlatform} to package ${target}`,
  );
  process.exit(1);
}

const entry = resolve(ROOT, "scripts", "sea-entry.mjs");
const uiDir = resolve(argValue("ui-dir") ?? resolve(ROOT, "ui", "dist"));
const core = resolve(ROOT, "packages", "core", "dist", "core.wasm");
for (const [label, path] of [
  ["CLI dist", resolve(ROOT, "packages", "cli", "dist", "index.js")],
  ["UI dist index.html", resolve(uiDir, "index.html")],
  ["core.wasm", core],
]) {
  if (!existsSync(path)) {
    console.error(`package:sea missing ${label}: ${path}; run npm run build first`);
    process.exit(1);
  }
}

const out =
  argValue("out") ??
  resolve(ROOT, "dist", process.platform === "win32" ? "sure-accounting.exe" : "sure-accounting");

try {
  const result = await packageApp({
    app: "sure-accounting",
    entry,
    uiDir,
    core,
    out,
    noArgsArgs: ["serve", "--no-open", "--port", "0"],
    defaultUiPort: 8788,
    assets: {
      "contracts/engines.json": require.resolve("@shing.wong/sure-store/contracts"),
    },
    external: ["pg", "@tursodatabase/database", "@tursodatabase/database/compat"],
    log: (message) => console.log(message),
  });
  console.log(`package:sea ok ${result.out} (${(result.size / 1024 / 1024).toFixed(1)} MB, ui-${result.stamp})`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
