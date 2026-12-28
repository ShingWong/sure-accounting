// SPDX-License-Identifier: MIT
// Package the real single-file SEA server with @shing.wong/sure-wasm-helper's
// packager: bundled CLI/server + core.wasm + built UI assets. Linux x64 is the
// hard-gated target; on Windows the same script produces sure-accounting.exe.

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { packageApp } from "@shing.wong/sure-wasm-helper/packager";
import { resolveBuildFlags } from "./build-flags.mjs";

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
const coaDir = resolve(ROOT, "catalog", "coa");
for (const [label, path] of [
  ["CLI dist", resolve(ROOT, "packages", "cli", "dist", "index.js")],
  ["UI dist index.html", resolve(uiDir, "index.html")],
  ["core.wasm", core],
  ["COA catalog", coaDir],
]) {
  if (!existsSync(path)) {
    console.error(`package:sea missing ${label}: ${path}; run npm run build first`);
    process.exit(1);
  }
}
const coaFiles = readdirSync(coaDir)
  .filter((name) => name.endsWith(".json"))
  .sort();
if (coaFiles.length === 0) {
  console.error(`package:sea missing COA templates in ${coaDir}`);
  process.exit(1);
}
const coaAssets = Object.fromEntries(
  coaFiles.map((name) => [`coa/${name}`, join(coaDir, name)]),
);

const out =
  argValue("out") ??
  resolve(ROOT, "dist", process.platform === "win32" ? "sure-accounting.exe" : "sure-accounting");

const SEA_EXTERNAL = ["pg", "@tursodatabase/database", "@tursodatabase/database/compat"];
const flags = resolveBuildFlags();
const verticalCount = flags.verticalConfig?.verticals?.length ?? 0;
const anyOptional = flags.inventory || flags.payroll || flags.projects || flags.enterpriseDemo || verticalCount > 0;
const analysis = await build({
  absWorkingDir: ROOT,
  entryPoints: [entry],
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
  target: "node22",
  external: SEA_EXTERNAL,
  metafile: true,
  logLevel: "silent",
  define: { "import.meta.url": "__seaImportMetaUrl" },
});
const seaMetafilePath = resolve(ROOT, "dist", "sea.metafile.json");
mkdirSync(resolve(ROOT, "dist"), { recursive: true });
writeFileSync(seaMetafilePath, `${JSON.stringify(analysis.metafile, null, 2)}\n`, "utf8");
const seaInputs = Object.keys(analysis.metafile.inputs).map((input) => input.replaceAll("\\", "/"));
const forbidden = /(?:^|\/)(?:packages\/(?:inventory|payroll|projects)\/|ui\/src\/optional\/|node_modules\/@shing\.wong\/sure-accounting-(?:inventory|payroll|projects)\/|packages\/host-node\/src\/generated\/vertical-modules\/|node_modules\/@example\/dummy-vertical\/)/;
if (!anyOptional) {
  const leaked = seaInputs.filter((input) => forbidden.test(input));
  if (leaked.length > 0) {
    console.error(`package:sea Flag-OFF metafile proof FAILED — optional modules in bundle: ${leaked.join(", ")}`);
    process.exit(1);
  }
  console.log(`package:sea metafile proof ok — ${seaInputs.length} inputs, 0 optional modules (${seaMetafilePath})`);
} else {
  console.log(`package:sea metafile (Flag-ON) — ${seaInputs.length} inputs (${seaMetafilePath})`);
}
const SEA_OPTIONAL_SENTINELS = [
  "@shing.wong/sure-accounting-inventory",
  "@shing.wong/sure-accounting-payroll",
  "@shing.wong/sure-accounting-projects",
  "demo-la-suite",
  "example-la-",
  "sa-inv-",
  "sa-prop-",
  "sa-comm-",
  "sa-pay-",
  "sa-se-",
  "sa-mod-inventory",
  "sa-demo-clerk-notice",
  "data-demo-open",
  "inventory-items",
  "inventory-movements",
  "inventory-counts",
  "project-te",
  "payroll-runs",
  "payroll-employees",
  "payroll-settings",
  "self-employed-tax",
  "optional-forms",
  "packages/inventory/",
  "packages/payroll/",
  "packages/projects/",
  "ui/src/optional/",
  "vertical-modules/",
  "@example/dummy-vertical",
  "Dummy Vertical",
];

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
      ...coaAssets,
    },
    external: SEA_EXTERNAL,
    log: (message) => console.log(message),
  });
  console.log(`package:sea ok ${result.out} (${(result.size / 1024 / 1024).toFixed(1)} MB, ui-${result.stamp})`);
  if (!anyOptional) {
    const binaryBytes = readFileSync(result.out);
    const leakedSentinels = SEA_OPTIONAL_SENTINELS.filter((sentinel) =>
      binaryBytes.includes(Buffer.from(sentinel, "utf8")),
    );
    if (leakedSentinels.length > 0) {
      console.error(`package:sea Flag-OFF binary sentinel proof FAILED — leaked: ${leakedSentinels.join(", ")}`);
      process.exit(1);
    }
    console.log(
      `package:sea binary zero-byte proof ok — 0/${SEA_OPTIONAL_SENTINELS.length} optional sentinels in ${result.out}`,
    );
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
