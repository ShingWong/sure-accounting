// SPDX-License-Identifier: MIT
// Unit coverage for the Skin × Layout × Theme foundation:
//   1. all four compiled /skins/*.css overlays exist, have SPDX headers and
//      carry zero @layer blocks (consumer CSS stays unlayered);
//   2. every composed sure-ui theme (/themes/*.css) keeps the three-layer
//      model and stripLayers() purity with the explicit non-mail component
//      list (settings/tabs/num/tree-table/dialog/modal active);
//   3. skin overlays never leak into the layered base;
//   4. preference resolution honours URL params → localStorage → defaults and
//      explicit layouts pin the device.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  LAYER_DECL,
  stripLayers,
  compose,
  COMPONENTS,
  MAIL_COMPONENTS,
} from "@shing.wong/sure-ui/compose";
import {
  SKINS,
  SKIN_IDS,
  SKIN_MODULES,
  UI_COMPONENTS,
  skinOverlay,
  composeSkin,
  renderSkin,
  resolvePreferences,
  resolveDevice,
  THEMES,
  DEFAULT_SKIN_ID,
  DEFAULT_LAYOUT,
  DEFAULT_THEME,
  STORAGE_KEYS,
} from "../src/skins/index.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const DIST = resolve(HERE, "..", "dist");
const EXPECTED_SKINS = ["classic", "macos", "windows", "linux"];
const EXPECTED_THEMES = [
  "positronic",
  "nord",
  "forest",
  "dracula",
  "dark",
  "vision-system",
  "vision-atkinson",
];

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function assertBalancedBraces(css, label) {
  const clean = stripComments(css);
  let depth = 0;
  for (const ch of clean) {
    if (ch === "{") depth += 1;
    else if (ch === "}") depth -= 1;
    if (depth < 0) assert.fail(`${label}: unexpected closing brace`);
  }
  assert.equal(depth, 0, `${label}: unbalanced braces`);
}

function withoutLeadComment(css) {
  return css.replace(/^\s*\/\*[\s\S]*?\*\/\s*/, "");
}

test("registry: four platform skins in the documented order with full specs", () => {
  assert.deepEqual([...SKIN_IDS], EXPECTED_SKINS);
  assert.deepEqual(SKIN_MODULES.map((s) => s.id), EXPECTED_SKINS);
  assert.equal(SKINS.length, 4);
  assert.equal(DEFAULT_SKIN_ID, "classic");
  for (const skin of SKINS) {
    assert.equal(typeof skin.name, "string");
    assert.ok(skin.name.length > 0);
    for (const field of ["layout", "componentOverrides", "tokens", "dark", "mobile"]) {
      assert.equal(typeof skin[field], "string", `${skin.id}: ${field}`);
      assert.ok(skin[field].trim().length > 0, `${skin.id}: ${field} must not be empty`);
    }
    // Skins never own layered sure-ui CSS.
    assert.ok(!skinOverlay(skin).includes("@layer"), `${skin.id}: overlay must stay unlayered`);
    // Consumer foreground/background colors flow from sure-ui tokens.
    assert.match(skinOverlay(skin), /var\(--(?:bg|surface|text|muted|border|accent|error|warning|success|field|highlight|primary|on-accent)/);
  }
});

test("compiled skins: dist/skins/*.css exist, compile cleanly and stay unlayered", () => {
  assert.deepEqual([...THEMES].sort(), [...EXPECTED_THEMES].sort());
  for (const skin of SKIN_MODULES) {
    const file = join(DIST, "skins", `${skin.id}.css`);
    assert.ok(existsSync(file), `missing compiled skin ${file}; run npm run build`);
    const css = readFileSync(file, "utf8");
    assert.ok(css.startsWith("/* SPDX-License-Identifier: MIT"), `${skin.id}: SPDX header`);
    assert.ok(!/@layer\b/.test(stripComments(css)), `${skin.id}: skin CSS must not contain @layer`);
    assertBalancedBraces(css, `skin ${skin.id}`);
    assert.equal(withoutLeadComment(css).trim(), `${skinOverlay(skin).trim()}\n`.trim());
  }
});

test("production UI index links /skins/classic.css after /app.css and /theme.css", () => {
  const html = readFileSync(join(DIST, "index.html"), "utf8");
  assert.match(html, /id="sure-theme-link"[^>]*href="\/theme\.css"/);
  assert.match(html, /id="sure-skin-link"[^>]*href="\/skins\/classic\.css"/);
  assert.ok(html.indexOf('href="/app.css"') < html.indexOf('href="/skins/classic.css"'));
  assert.ok(!/style=/.test(html), "index.html must not rely on inline styles");
});

test("sure-ui composed themes: explicit non-mail components + three-layer integrity", () => {
  const expectedComponents = COMPONENTS.filter((name) => !MAIL_COMPONENTS.includes(name));
  assert.deepEqual([...UI_COMPONENTS], expectedComponents);
  // Shared opt-in families and modal/dialog blocks are unlocked.
  for (const name of ["settings", "tabs", "num", "tree-table", "dialog", "modal"]) {
    assert.ok(UI_COMPONENTS.includes(name), `missing ${name}`);
  }
  for (const theme of EXPECTED_THEMES) {
    const file = join(DIST, "themes", `${theme}.css`);
    assert.ok(existsSync(file), `missing compiled theme ${file}`);
    const css = readFileSync(file, "utf8");
    assert.ok(css.startsWith("/* SPDX-License-Identifier: MIT"), `${theme}: SPDX header`);
    const body = withoutLeadComment(css);
    assert.ok(body.startsWith(LAYER_DECL), `${theme}: missing layer declaration`);
    for (const layer of ["sure.tokens", "sure.components", "sure.mobile"]) {
      assert.ok(body.includes(`@layer ${layer} {`), `${theme}: missing ${layer}`);
    }
    assertBalancedBraces(body, `theme ${theme}`);
    for (const selector of [".sure-dialog", ".sure-settings", ".sure-tabs", ".sure-tree-table", ".sure-num"]) {
      assert.ok(body.includes(selector), `${theme}: missing ${selector}`);
    }
    const expected = compose({ theme, components: expectedComponents, mobile: true });
    assert.equal(stripLayers(body), stripLayers(expected), `${theme}: stripLayers purity`);
    assert.equal(body, expected, `${theme}: composed output matches explicit build inputs`);
    // Skin bytes never leak into any layered theme.
    for (const skin of SKIN_MODULES) {
      assert.ok(!body.includes(`/* sure-accounting ${skin.id}`));
      assert.ok(!body.includes("--sa-header-h: 44px"));
    }
  }
  // /theme.css is the default nord stylesheet byte-for-byte.
  const nord = readFileSync(join(DIST, "themes", "nord.css"), "utf8");
  assert.equal(readFileSync(join(DIST, "theme.css"), "utf8"), nord);
});

test("composeSkin: layered base is byte-identical across skins; overlay holds only consumer CSS", () => {
  const canonical = compose({ theme: "nord", components: UI_COMPONENTS, mobile: true });
  for (const skin of SKINS) {
    const { base, overlay } = composeSkin(skin);
    assert.equal(base, canonical, `${skin.id}: base varies between skins`);
    assert.equal(stripLayers(base), stripLayers(canonical));
    assert.equal(overlay, skinOverlay(skin));
    assert.equal(renderSkin(skin), `${base}\n${overlay}`);
    assert.ok(!overlay.includes("@layer"));
    assert.ok(!base.includes(skin.layout), `${skin.id}: overlay bytes leaked into base`);
  }
});

test("preferences: URL params override localStorage and fall back to defaults", () => {
  const storage = { value: new Map(), getItem(k) { return this.value.get(k) ?? null; }, setItem(k, v) { this.value.set(k, String(v)); } };
  storage.setItem(STORAGE_KEYS.skin, "windows");
  storage.setItem(STORAGE_KEYS.layout, "tablet");
  storage.setItem(STORAGE_KEYS.theme, "dracula");
  assert.deepEqual(resolvePreferences("", storage), { skin: "windows", layout: "tablet", theme: "dracula" });
  assert.deepEqual(resolvePreferences("?skin=macos&layout=phone&theme=positronic", storage), {
    skin: "macos",
    layout: "phone",
    theme: "positronic",
  });
  // Invalid values are ignored, never applied.
  assert.deepEqual(resolvePreferences("?skin=nope&layout=wat&theme=neon", storage), {
    skin: "windows",
    layout: "tablet",
    theme: "dracula",
  });
  assert.deepEqual(resolvePreferences("", null), {
    skin: DEFAULT_SKIN_ID,
    layout: DEFAULT_LAYOUT,
    theme: DEFAULT_THEME,
  });
});

test("layout resolution: auto adapts to viewport, explicit pins the device", () => {
  assert.equal(resolveDevice("auto", 1280), "desktop");
  assert.equal(resolveDevice("auto", 768), "tablet");
  assert.equal(resolveDevice("auto", 390), "phone");
  assert.equal(resolveDevice("desktop", 390), "desktop");
  assert.equal(resolveDevice("tablet", 1280), "tablet");
  assert.equal(resolveDevice("phone", 1280), "phone");
});

test("skins: accessible font overrides, dracula dark parity and dark scrim/phone settings contracts", () => {
  for (const skin of SKIN_MODULES) {
    const overlay = skinOverlay(skin);
    for (const declaration of ["--font-body:", "--font-mono:"]) {
      if (!overlay.includes(declaration)) continue;
      const scoped = new RegExp(
        `:root:not\\(\\[data-theme="vision-atkinson"\\]\\):not\\(\\[data-theme="vision-system"\\]\\)\\s*\\{[^}]*${declaration}`,
      );
      assert.match(overlay, scoped, `${skin.id}: ${declaration} must defer to vision accessibility themes`);
    }
    assert.match(
      overlay,
      /:root\[data-theme="dracula"\]/,
      `${skin.id}: dark overrides must cover dracula as well as dark`,
    );
  }
  const appCss = readFileSync(resolve(HERE, "..", "src", "app.css"), "utf8");
  assert.match(appCss, /:root\[data-theme="dark"\], :root\[data-theme="dracula"\]\s*\{\s*--sa-scrim:\s*var\(--bg\);/);
  assert.match(appCss, /dialog\.sure-dialog::backdrop\s*\{[^}]*var\(--sa-scrim\)/);
  assert.match(appCss, /html\[data-layout="auto"\]:not\(\[data-device="phone"\]\) dialog\.sure-dialog\.sure-settings/);
  assert.match(appCss, /html\[data-device="phone"\] dialog\.sure-dialog\.sure-settings\s*\{[^}]*width:\s*100vw/);
});


test("sidebar and drawer nav chrome stays scoped to .sa-nav so the toolbar Quick New menu is not forced open", () => {
  const appCss = readFileSync(resolve(HERE, "..", "src", "app.css"), "utf8");
  const sources = [
    ["app.css", appCss],
    ...SKIN_MODULES.map((skin) => [skin.id, skinOverlay(skin)]),
  ];
  let checked = 0;
  for (const [label, css] of sources) {
    const clean = stripComments(css);
    for (const match of clean.matchAll(/([^{}]+)\{/g)) {
      const selector = match[1].trim();
      if (!(selector.includes('data-nav-mode="sidebar"') || selector.includes('data-nav-mode="drawer"'))) continue;
      if (!/\.sa-menu(?![a-z-])/.test(selector)) continue;
      checked += 1;
      assert.match(
        selector,
        /\.sa-nav\s+\.sa-menu/,
        `${label}: sidebar/drawer nav selector must scope .sa-menu under .sa-nav: ${selector}`,
      );
    }
  }
  assert.ok(checked > 0, "expected sidebar/drawer .sa-menu selectors to be checked");
});

test("phone banner stacking never shares display:none with the sticky bottom bar", () => {
  const appCss = stripComments(readFileSync(resolve(HERE, "..", "src", "app.css"), "utf8"));
  assert.match(
    appCss,
    /html\[data-device="phone"\] \.sa-banner-stack \.sa-banner\s*\{\s*margin:\s*0\.5rem 0\.75rem 0;\s*\}/,
    "phone banner rule must keep its own positive spacing rule",
  );
  let checked = 0;
  for (const match of appCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = match[1].trim();
    const body = match[2];
    if (!selector.includes(".sa-banner-stack .sa-banner")) continue;
    checked += 1;
    assert.ok(
      !selector.includes(".sa-bottom-bar"),
      `banner selector must not share a rule with .sa-bottom-bar: ${selector}`,
    );
    assert.ok(
      !/display\s*:\s*none/.test(body),
      `banner rule must never set display:none: ${selector} { ${body.trim()} }`,
    );
  }
  assert.ok(checked > 0, "expected at least one .sa-banner-stack .sa-banner rule");
  assert.match(appCss, /\.sure-query-bar:empty\s*\{\s*display:\s*none;\s*\}/);
  assert.match(appCss, /html\[data-device="phone"\] dialog\.sure-dialog\.sure-drawer\s*\{[^}]*border-left:\s*0;[^}]*border-top:\s*1px solid var\(--border\);/);
});

test("dropdown menu dividers span the column menu instead of inheriting the 1px vertical width", () => {
  const appCss = stripComments(readFileSync(resolve(HERE, "..", "src", "app.css"), "utf8"));
  const rule = appCss.match(/\.sa-menu__panel \.sure-menu__divider\s*\{([^}]*)\}/);
  assert.ok(rule, "missing scoped dropdown menu divider rule");
  assert.match(rule[1], /width:\s*auto;/);
  assert.match(rule[1], /height:\s*1px;/);
  assert.match(rule[1], /align-self:\s*stretch;/);
  assert.match(rule[1], /flex:\s*0 0 auto;/);
});

test("desktop header reserves separate grid cells for centered meta and right toolbar", () => {
  const appCss = stripComments(readFileSync(resolve(HERE, "..", "src", "app.css"), "utf8"));
  assert.match(
    appCss,
    /\.sa-header__center \{[^}]*min-width:\s*0;\s*max-width:\s*100%;/,
    "header meta must be shrinkable inside its grid cell",
  );
  for (const skin of SKIN_MODULES.filter((entry) => entry.id !== "classic")) {
    const css = stripComments(skinOverlay(skin));
    const shell = css.match(/html\[data-nav-mode="sidebar"\] \.sa-shell \{[\s\S]*?\}/);
    assert.ok(shell, `${skin.id}: missing sidebar shell grid`);
    assert.match(
      shell[0],
      /grid-template-columns:\s*var\(--sa-sidebar-w, 220px\) minmax\(0, 1fr\) auto;/,
      `${skin.id}: top row needs a separate action column`,
    );
    assert.match(
      shell[0],
      /grid-template-areas:\s*"brand top actions" "banner banner banner" "nav main main";/,
      `${skin.id}: centered meta and actions must not share a grid cell`,
    );
    const center = css.match(/html\[data-nav-mode="sidebar"\] \.sa-header__center \{[^}]*\}/);
    assert.ok(center, `${skin.id}: missing sidebar center meta rule`);
    assert.match(center[0], /grid-area:\s*top;/);
    assert.match(center[0], /margin-left:\s*0;/);
    assert.match(center[0], /max-width:\s*100%;/);
    const end = css.match(/html\[data-nav-mode="sidebar"\] \.sa-header__end \{[^}]*\}/);
    assert.ok(end, `${skin.id}: missing sidebar toolbar rule`);
    assert.match(end[0], /grid-area:\s*actions;/);
    const after = css.match(/html\[data-nav-mode="sidebar"\] \.sa-header::after \{[^}]*\}/);
    assert.ok(after, `${skin.id}: missing sidebar header background rule`);
    assert.match(after[0], /grid-column:\s*2 \/ -1;/);
  }
});

test("compiled themes include sure-ui 0.6.0 query-bar/sheet opt-in families", () => {
  assert.ok(UI_COMPONENTS.includes("query-bar"));
  assert.ok(UI_COMPONENTS.includes("sheet"));
  const expected = [
    ".sure-query-bar",
    ".sure-form--inline",
    ".sure-pills",
    ".sure-money-bar",
    ".sure-form--grid",
    ".sure-sheet",
    ".sure-drawer",
  ];
  for (const theme of THEMES) {
    const css = readFileSync(join(DIST, "themes", `${theme}.css`), "utf8");
    for (const selector of expected) {
      assert.ok(css.includes(selector), `${theme}: compiled theme missing ${selector}`);
    }
  }
});
