// SPDX-License-Identifier: MIT
// Build the server-hosted UI: generate catalog components with sure-factor
// (never hand-edit generated output), compose sure-ui themes, then bundle the
// framework-free client with esbuild. Zero HTML sinks and zero local DOM
// factories: every source file imports h() from sure-ui.

import { cp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { generateClientComponent } from "@shing.wong/sure-factor";
import { convert } from "@shing.wong/sure-factor/serialize";
import { COMPONENTS, MAIL_COMPONENTS, compose } from "@shing.wong/sure-ui/compose";
import { SKIN_MODULES } from "../src/skins/skins/index.ts";
import { skinOverlay } from "../src/skins/engine.ts";
import { buildSchemaInfo } from "@shing.wong/sure-accounting-model";
import { resolveBuildFlags, writeGeneratedArtifacts } from "../../scripts/build-flags.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const UI_ROOT = resolve(here, "..");
const REPO_ROOT = resolve(UI_ROOT, "..");
const DIST = join(UI_ROOT, "dist");
const GENERATED = join(UI_ROOT, "src", "generated");
const require = createRequire(import.meta.url);
const THEMES = ["nord", "forest", "dracula", "dark", "positronic", "vision-system", "vision-atkinson"];
const UI_COMPONENTS = COMPONENTS.filter((name) => !MAIL_COMPONENTS.includes(name));
const GENERATED_COMPONENT_FILES = ["form.ts", "data-table.ts", "tree-table.ts", "split-line-editor.ts", "approval-banner.ts"];

function schemaFor(tableName) {
  const full = buildSchemaInfo({ profile: "all" });
  return {
    tables: full.tables.filter((table) => table.tableName === tableName),
    indexes: [],
  };
}

function storeComponent(name) {
  const storeRoot = dirname(dirname(require.resolve("@shing.wong/sure-store/contracts")));
  const yaml = require("node:fs").readFileSync(join(storeRoot, "components", `${name}.yaml`), "utf8");
  return JSON.parse(convert(yaml, "yaml", "json"));
}

async function generateComponents() {
  await mkdir(GENERATED, { recursive: true });
  for (const file of GENERATED_COMPONENT_FILES) {
    await rm(join(GENERATED, file), { force: true });
  }
  const definitions = [
    { file: "form.ts", table: "accounts", component: "form", exportName: "AccountForm" },
    { file: "data-table.ts", table: "transactions", component: "data-table", exportName: "DataTable" },
    {
      file: "tree-table.ts",
      table: "accounts",
      component: "tree-table",
      exportName: "TreeTable",
      definition: storeComponent("tree-table"),
    },
    {
      file: "split-line-editor.ts",
      table: "splits",
      component: "split-line-editor",
      exportName: "SplitLineEditor",
      definition: storeComponent("split-line-editor"),
    },
    {
      file: "approval-banner.ts",
      table: "transactions",
      component: "approval-banner",
      exportName: "ApprovalBanner",
      definition: storeComponent("approval-banner"),
    },
  ];
  for (const item of definitions) {
    const output = generateClientComponent(schemaFor(item.table), {
      tier: "production",
      component: item.component,
      exportName: item.exportName,
      ...(item.definition ? { componentDefinition: item.definition } : {}),
    });
    const source = `// SPDX-License-Identifier: MIT\n${output.module}\n`;
    await writeFile(join(GENERATED, item.file), source, "utf8");
  }
  return definitions.length;
}

async function main() {
  const flags = resolveBuildFlags();
  const anyOptionalFlags = flags.inventory || flags.payroll || flags.projects || flags.enterpriseDemo || (flags.verticalConfig?.verticals?.length ?? 0) > 0;
  writeGeneratedArtifacts(flags);
  await rm(DIST, { recursive: true, force: true });
  await mkdir(join(DIST, "themes"), { recursive: true });
  await mkdir(join(DIST, "skins"), { recursive: true });
  const generatedCount = await generateComponents();
  const buildResult = await build({
    absWorkingDir: REPO_ROOT,
    entryPoints: [join(UI_ROOT, "src", "main.ts")],
    outfile: join(DIST, "app.js"),
    bundle: true,
    format: "esm",
    platform: "browser",
    target: ["es2022"],
    sourcemap: false,
    minify: true,
    legalComments: "none",
    logLevel: "warning",
    metafile: true,
    define: {
      __SURE_INVENTORY_ENABLED__: flags.inventory ? "true" : "false",
      __SURE_PAYROLL_ENABLED__: flags.payroll ? "true" : "false",
      __SURE_PROJECTS_ENABLED__: flags.projects ? "true" : "false",
      __SURE_ENTERPRISE_DEMO__: flags.enterpriseDemo ? "true" : "false",
    },
  });
  await writeFile(join(DIST, "app.metafile.json"), JSON.stringify(buildResult.metafile, null, 2), "utf8");
  if (
    !flags.inventory &&
    !flags.payroll &&
    !flags.projects &&
    !flags.enterpriseDemo &&
    (flags.verticalConfig?.verticals?.length ?? 0) === 0
  ) {
    const forbidden = /(?:^|\/)(?:packages\/(?:inventory|payroll|projects)\/|ui\/src\/optional\/|ui\/src\/generated\/vertical-modules\/|node_modules\/@shing\.wong\/sure-accounting-(?:inventory|payroll|projects)\/|node_modules\/@example\/dummy-vertical\/)/;
    const leaked = Object.keys(buildResult.metafile.inputs)
      .map((input) => input.replaceAll("\\", "/"))
      .filter((input) => forbidden.test(input) || forbidden.test(relative(REPO_ROOT, resolve(REPO_ROOT, input)).replaceAll("\\", "/")));
    if (leaked.length > 0) {
      throw new Error(`Flag-OFF UI build leaked optional modules into app.js: ${leaked.join(", ")}`);
    }
  }
  if (!anyOptionalFlags) {
    const appBundle = await readFile(join(DIST, "app.js"), "utf8");
    const sentinels = [
      "sa-inv-",
      "sa-prop-",
      "sa-comm-",
      "sa-pay-",
      "sa-se-",
      "example-la-",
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
      "dummy-vertical",
      "Dummy Vertical",
      "vertical-modules",
      "@example/dummy-vertical",
    ];
    const leakedSentinels = sentinels.filter((sentinel) => appBundle.includes(sentinel));
    if (leakedSentinels.length > 0) {
      throw new Error(`Flag-OFF UI bundle leaked optional sentinel strings: ${leakedSentinels.join(", ")}`);
    }
  }
  await cp(join(UI_ROOT, "index.html"), join(DIST, "index.html"));
  const optionalCssPath = join(UI_ROOT, "src", "optional", "optional.css");
  const appCss = await readFile(join(UI_ROOT, "src", "app.css"), "utf8");
  const optionalCss = anyOptionalFlags && existsSync(optionalCssPath) ? await readFile(optionalCssPath, "utf8") : "";
  await writeFile(join(DIST, "app.css"), appCss + (optionalCss ? `\n${optionalCss}` : ""), "utf8");
  for (const theme of THEMES) {
    // Explicit non-mail component list unlocks sure-ui's opt-in shared
    // families (settings, tabs, num, tree-table) plus dialog/modal inside
    // @layer sure.tokens, sure.components, sure.mobile.
    const css = compose({ theme, components: UI_COMPONENTS, mobile: true });
    const comment = `/* SPDX-License-Identifier: MIT — sure-ui ${theme} theme */\n`;
    await writeFile(join(DIST, "themes", `${theme}.css`), comment + css, "utf8");
    if (theme === "nord") await writeFile(join(DIST, "theme.css"), comment + css, "utf8");
  }
  // Platform skins are consumer/unlayered overlays compiled at build time.
  for (const skin of SKIN_MODULES) {
    const comment = `/* SPDX-License-Identifier: MIT — sure-accounting ${skin.id} skin overlay */\n`;
    await writeFile(join(DIST, "skins", `${skin.id}.css`), comment + skinOverlay(skin) + "\n", "utf8");
  }
  const uiPkg = dirname(dirname(require.resolve("@shing.wong/sure-ui")));
  const fonts = join(uiPkg, "fonts");
  if (existsSync(fonts)) await cp(fonts, join(DIST, "fonts"), { recursive: true });
  const app = await stat(join(DIST, "app.js"));
  console.log(`build:ui: ${generatedCount} generated components · ${THEMES.length} themes · ${SKIN_MODULES.length} skins · app.js ${app.size} B`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
