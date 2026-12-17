// SPDX-License-Identifier: MIT
// Build the server-hosted UI: generate catalog components with sure-factor
// (never hand-edit generated output), compose sure-ui themes, then bundle the
// framework-free client with esbuild. Zero HTML sinks and zero local DOM
// factories: every source file imports h() from sure-ui.

import { cp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { generateClientComponent } from "@shing.wong/sure-factor";
import { convert } from "@shing.wong/sure-factor/serialize";
import { COMPONENTS, MAIL_COMPONENTS, compose } from "@shing.wong/sure-ui/compose";
import { SKIN_MODULES } from "../src/skins/skins/index.ts";
import { skinOverlay } from "../src/skins/engine.ts";
import { buildSchemaInfo } from "@shing.wong/sure-accounting-model";

const here = dirname(fileURLToPath(import.meta.url));
const UI_ROOT = resolve(here, "..");
const DIST = join(UI_ROOT, "dist");
const GENERATED = join(UI_ROOT, "src", "generated");
const require = createRequire(import.meta.url);
const THEMES = ["nord", "forest", "dracula", "dark", "positronic", "vision-system", "vision-atkinson"];
const UI_COMPONENTS = COMPONENTS.filter((name) => !MAIL_COMPONENTS.includes(name));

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
  await rm(GENERATED, { recursive: true, force: true });
  await mkdir(GENERATED, { recursive: true });
  const definitions = [
    { file: "form.ts", table: "accounts", component: "form", exportName: "AccountForm" },
    { file: "data-table.ts", table: "transactions", component: "data-table", exportName: "DataTable" },
    { file: "menu.ts", table: "accounts", component: "horizontal-icon-menu", exportName: "Menu" },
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
  await rm(DIST, { recursive: true, force: true });
  await mkdir(join(DIST, "themes"), { recursive: true });
  await mkdir(join(DIST, "skins"), { recursive: true });
  const generatedCount = await generateComponents();
  await build({
    absWorkingDir: resolve(UI_ROOT, ".."),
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
  });
  await cp(join(UI_ROOT, "index.html"), join(DIST, "index.html"));
  await cp(join(UI_ROOT, "src", "app.css"), join(DIST, "app.css"));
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
