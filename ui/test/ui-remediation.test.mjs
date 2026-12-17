// SPDX-License-Identifier: MIT
// Regression contracts for the independent pre-v1.0.0 UI-overhaul review
// (REV-ACC-UI-002..017). Header/CSP HTTP behavior lives in
// packages/host-node/test/web.test.mjs and scripts/smoke-sea.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");
const SRC = join(ROOT, "ui", "src");
const read = (name) => readFileSync(join(SRC, name), "utf8");

function sourceFiles(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === "generated") continue;
      sourceFiles(full, out);
    } else if (name.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

test("REV-ACC-UI-002: AR/AP aging selection preserves outstanding text (no HTMLSpanElement)", () => {
  const text = read("contacts-payments-screens.ts");
  assert.match(text, /outstandingText:\s*outstanding/);
  assert.match(text, /numCell\(row\.outstandingText\)/);
  assert.match(text, /selectedRow\.outstandingText \?\? ""/);
  assert.ok(!text.includes("String(selectedRow.outstanding)"));
});

test("REV-ACC-UI-003: modal composers set busy and payment batches guard double-submit", () => {
  const journals = read("journals-screen.ts");
  assert.match(journals, /state\.controls\.setBusy\(true\)/);
  assert.match(journals, /state\.controls\.setBusy\(false\)/);
  const docs = read("document-workbench.ts");
  assert.match(docs, /local\.controls\.setBusy\(true\)/);
  assert.match(docs, /local\.controls\.setBusy\(false\)/);
  const treasury = read("treasury-screens.ts");
  assert.match(treasury, /state\.controls\.setBusy\(true\)/);
  assert.match(treasury, /state\.controls\.setBusy\(false\)/);
  const contacts = read("contacts-payments-screens.ts");
  assert.match(contacts, /if \(submitting\) return;/);
  assert.match(contacts, /submitting = true;\s*createButton\.disabled = true;\s*controls\.setBusy\(true\);/);
  assert.match(contacts, /controls\.setBusy\(false\)/);
});

test("REV-ACC-UI-004: invoice/bill SoD considers both createdBy and lastEditedBy", () => {
  const docs = read("document-workbench.ts");
  assert.match(docs, /doc\.createdBy && doc\.createdBy === \(ctx\.session\.user\?\.id \?\? ""\)/);
  assert.match(docs, /doc\.lastEditedBy && doc\.lastEditedBy === \(ctx\.session\.user\?\.id \?\? ""\)/);
});

test("REV-ACC-UI-005: Settings has one removable presentation listener and deterministic close", () => {
  const settings = read("settings-screen.ts");
  assert.ok(!settings.includes('window.addEventListener("sa:presentation", syncAppearance)'));
  assert.equal((settings.match(/addEventListener\("sa:presentation"/g) ?? []).length, 1);
  assert.match(settings, /export function closeSettingsDialog\(/);
  assert.match(settings, /activeSettingsFinalize/);
  const main = read("main.ts");
  assert.match(main, /import \{ closeSettingsDialog, openSettingsDialog \} from "\.\/settings-screen\.ts"/);
  assert.match(main, /closeSettingsDialog\(\);/);
  assert.ok(!main.includes("priorSettings.remove();\n\n  navToggleEl"));
});

test("REV-ACC-UI-006: modal <dialog> blocks global shortcuts and menu navigation", () => {
  const main = read("main.ts");
  const escapeAt = main.indexOf('if (event.key === "Escape")');
  const editableAt = main.indexOf("if (isEditableTarget(event.target)) return;");
  assert.ok(escapeAt >= 0 && editableAt > escapeAt);
  const between = main.slice(escapeAt, editableAt);
  assert.match(between, /if \(document\.querySelector\("dialog\[open\]"\)\) return;/);
  assert.ok(between.indexOf('event.key === "Escape"') < between.indexOf('if (document.querySelector("dialog[open]")) return;'));
});

test("REV-ACC-UI-007: api header override + session sequencing + overview pending sequencing", async () => {
  const { api, setActiveScope } = await import("../src/api.ts");
  const originalFetch = globalThis.fetch;
  const captured = [];
  globalThis.fetch = async (_path, init) => {
    captured.push({ ...(init?.headers ?? {}) });
    return new Response(JSON.stringify({ ok: true, data: {} }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  try {
    setActiveScope("company-a", "book-a");
    await api("/api/session", { headers: { "x-company-id": "company-b" } });
    assert.equal(captured.at(-1)["x-company-id"], "company-b");
    assert.equal(captured.at(-1)["x-book-id"], "book-a");
    await api("/api/accounts");
    assert.equal(captured.at(-1)["x-company-id"], "company-a");
  } finally {
    globalThis.fetch = originalFetch;
    setActiveScope(null, null);
  }
  const main = read("main.ts");
  assert.match(main, /let sessionSeq = 0;/);
  assert.match(main, /const seq = \+\+sessionSeq;/);
  assert.match(main, /headers: \{ "x-company-id": companyId \}/);
  assert.ok(!/setActiveScope\(companyId, null\);\s*try \{\s*await refreshSession\(\)/.test(main));
  const overview = read("overview-screen.ts");
  assert.match(overview, /let pendingSeq = 0;/);
  assert.match(overview, /const seq = \+\+pendingSeq;/);
  assert.match(overview, /seq !== pendingSeq/);
});

test("REV-ACC-UI-009: RBAC/module/demo gating across overview, shell, settings, gnucash", () => {
  const overview = read("overview-screen.ts");
  const currencyFn = overview.slice(overview.indexOf("const currencyMeta"), overview.indexOf("const fmt ="));
  assert.match(currencyFn, /if \(!canReportRead\(ctx\.session\)\)/);
  assert.match(currencyFn, /loadCurrencies\(ctx\)/);
  assert.ok(!currencyFn.includes('"/api/reports"'));
  assert.match(overview, /canCustomerManage\(ctx\.session\) && canReportRead\(ctx\.session\)/);
  assert.match(overview, /canVendorManage\(ctx\.session\) && canReportRead\(ctx\.session\)/);

  const main = read("main.ts");
  const reload = main.slice(main.indexOf("async function reloadCoreStores"), main.indexOf("async function enterApp"));
  assert.match(reload, /if \(session && canWormVerify\(session\)\) tasks\.push\(stores\.worm\.fetch/);
  assert.match(main, /canCustomerManage\(data\) && canReportRead\(data\)/);
  assert.match(main, /canVendorManage\(data\) && canReportRead\(data\)/);
  const toolbar = main.slice(main.indexOf("function renderToolbar"), main.indexOf("function renderBottomBar"));
  assert.match(toolbar, /if \(canReportRead\(data\)\)[\s\S]*id: "sa-toolbar-reports"/);
  assert.match(main, /onclick: \(\) => openSettingsModal\("example-company"\)/);

  const settings = read("settings-screen.ts");
  assert.match(settings, /const visibleSections = SETTINGS_SECTIONS\.filter/);
  assert.match(settings, /case "branding":\s*return Boolean\(ctx\.session\.modules\?\.subledgers\) && canReportRead\(ctx\.session\)/);
  assert.match(settings, /case "example-company":\s*return canReportRead\(ctx\.session\) && canDemoRead\(ctx\.session\)/);
  assert.match(settings, /case "security-mfa":\s*return Boolean\(ctx\.session\.authActive\)/);
  assert.match(settings, /case "users-roles":\s*return Boolean\(ctx\.session\.authActive\) && userAdmin/);
  assert.match(settings, /case "modules":\s*return isSystemAdminSession\(ctx\.session\) \|\| canCompanyManage\(ctx\.session\)/);
  assert.match(settings, /for \(const item of visibleSections\)/);
  assert.match(settings, /const ensurePanelData = \(id: string\)/);
  assert.ok(!/const demoHost = h\("div", \{ class: "sa-demo-panel-host" \}, renderDemoPanel\(ctx\)\)/.test(settings));
  assert.ok(!/const brandingHost = h\("div", \{ class: "sa-branding-panel-host" \}, renderBrandingPanel\(ctx\)\)/.test(settings));

  const gnucash = read("gnucash-panel.ts");
  assert.match(gnucash, /canReportExport\(session\)/);
  assert.match(gnucash, /canGnucashImport\(session\)/);
  const demo = read("demo-panel.ts");
  assert.match(demo, /getElementById\("sa-settings-dialog"\)/);
  assert.ok(demo.indexOf('getElementById("sa-settings-dialog")') < demo.indexOf('await ctx.setActiveCompany(String(status!.reservedCompanyId ?? "example-company"))'));
});

test("REV-ACC-UI-010: SKIN_OPTIONS is lightweight and settings does not import compose/skin modules", () => {
  const presentation = read("skins/presentation.ts");
  assert.match(presentation, /export const SKIN_OPTIONS: ReadonlyArray<\{ id: string; name: string \}>/);
  const settings = read("settings-screen.ts");
  assert.match(settings, /import \{ SKIN_OPTIONS, THEMES, getPresentation, setPreference \} from "\.\/skins\/presentation\.ts"/);
  assert.ok(!settings.includes('from "./skins/index.ts"'));
  assert.ok(!/\bSKINS\b/.test(settings));
});

test("REV-ACC-UI-011: journal void routes through native danger confirm dialog", () => {
  const journals = read("journals-screen.ts");
  assert.match(journals, /actionId === "void"\) \{\s*const confirmed = await openConfirmDialog\(\{\s*title: "Void journal\?"/);
  assert.match(journals, /confirmLabel: "Void journal",\s*danger: true/);
});

test("REV-ACC-UI-012: dialogs track activeConfirm and guard requestClose re-entrancy", () => {
  const dialogs = read("dialogs.ts");
  assert.match(dialogs, /let activeConfirm: ActiveModal \| null = null;/);
  assert.match(dialogs, /const currentConfirm = activeConfirm;[\s\S]*currentConfirm\?\.forceClose\(\);/);
  assert.match(dialogs, /const priorConfirm = activeConfirm;[\s\S]*priorConfirm\?\.forceClose\(\);/);
  assert.equal((dialogs.match(/let confirming = false;/g) ?? []).length, 2);
  assert.match(dialogs, /if \(closed \|\| busy \|\| confirming\) return;/);
});

test("REV-ACC-UI-013: payment batch draft state is dialog-scoped and newButton waits for loadAll", () => {
  const contacts = read("contacts-payments-screens.ts");
  const openAt = contacts.indexOf("const openBatchDialog = (): void => {");
  const stateAt = contacts.indexOf("let batchSide:");
  assert.ok(openAt > 0 && stateAt > openAt);
  assert.ok(!/let batchSide:[\s\S]*?const openBatchDialog/.test(contacts.slice(0, openAt)));
  assert.match(contacts, /const newButton = actionButton\("sa-batch-new", "\+ New Payment Batch", openBatchDialog, \{\s*primary: true,\s*disabled: true/);
  assert.match(contacts, /void loadAll\(\)\.finally\(\(\) => \{\s*if \(!disposed\) newButton\.disabled = !manager;/);
});

test("REV-ACC-UI-014: disposed guards, selectBatch staleness and bank account refresh", () => {
  const screens = read("screens.ts");
  const accountsFn = screens.slice(screens.indexOf("export function accountsScreen"), screens.indexOf("export function registerScreen"));
  assert.match(accountsFn, /let disposed = false;\s*ctx\.onCleanup\(\(\) => \{\s*disposed = true;/);
  assert.match(accountsFn, /const coa = await api[\s\S]*if \(disposed\) return;/);
  const journals = read("journals-screen.ts");
  assert.match(journals, /const currencyData = await loadCurrencies\(ctx\);\s*if \(disposed\) return;/);
  assert.match(journals, /await loadList\(\);\s*if \(disposed\) return;/);
  const docs = read("document-workbench.ts");
  assert.match(docs, /await Promise\.all\(\[loadCurrencies\(ctx\), loadContacts\(\), loadDimensions\(\), loadBranding\(\)\]\);\s*if \(disposed\) return;/);
  assert.match(docs, /await loadList\(\);\s*if \(disposed\) return;/);
  const contacts = read("contacts-payments-screens.ts");
  assert.match(contacts, /const loaded = await loadCurrencies\(ctx\);\s*if \(disposed\) return;/);
  assert.match(contacts, /let selectBatchSeq = 0;/);
  assert.match(contacts, /seq !== selectBatchSeq \|\| selectedBatchId !== id/);
  const treasury = read("treasury-screens.ts");
  const bankFn = treasury.slice(treasury.indexOf("export function bankScreen"), treasury.indexOf("// -------------------------------------------------------- budgets/dimensions"));
  assert.match(bankFn, /ctx\.stores\.accounts\.subscribe\(\(\) => \{[\s\S]*renderStatements\(\);[\s\S]*renderDetail\(\);[\s\S]*renderSessionsAndRules\(\);/);
});

test("REV-ACC-UI-016: settings a11y, closed Reports trigger, Alt+P print and E2E dialog overflow", () => {
  const settings = read("settings-screen.ts");
  assert.match(settings, /function restoreFocusTo\(/);
  assert.match(settings, /restoreFocusTo\(previousFocus\)/);
  assert.match(settings, /"aria-orientation": "vertical"/);
  assert.match(settings, /aria-orientation/);
  assert.match(settings, /nav\.addEventListener\("keydown",[\s\S]*ArrowDown[\s\S]*Home[\s\S]*End/);
  assert.match(settings, /button\.tabIndex = selected \? 0 : -1/);
  const main = read("main.ts");
  assert.ok(!main.includes('group.id === "reports" && currentScreen === "reports"'));
  assert.match(main, /function goPrintOrReports\(\): void/);
  assert.match(main, /if \(currentPrintHandler && currentPrintHandler\(\)\) return;/);
  assert.match(main, /goPrintOrReports\(\);/);
  const docs = read("document-workbench.ts");
  assert.match(docs, /return \{ element: root, print: openSelectedPrint \}/);
  const screens = read("screens.ts");
  assert.match(screens, /return \{ element: root, print: openCurrentPrint \}/);
  const e2e = readFileSync(join(ROOT, "e2e", "test_accounting.py"), "utf8");
  assert.match(e2e, /def _no_horizontal_overflow\(page\)[\s\S]*dialog\[open\][\s\S]*\.sure-dialog__body/);
});

test("REV-ACC-UI-017: dead code/docs hygiene and generated menu removal", () => {
  assert.ok(!existsSync(join(SRC, "generated", "menu.ts")), "generated menu.ts must not be emitted");
  const iconsText = read("icons.ts");
  assert.ok(!iconsText.includes("iconHost"));
  const build = readFileSync(join(ROOT, "ui", "scripts", "build.mjs"), "utf8");
  assert.ok(!build.includes('file: "menu.ts"'));
  const all = sourceFiles(SRC).map((file) => [file, readFileSync(file, "utf8")]);
  for (const [file, text] of all) {
    for (const dead of ["badgeTimer", "void section", "void icon", "void reportForm", 'requestFormOpen("trial-balance")', 'requestFormOpen("reports")']) {
      assert.ok(!text.includes(dead), `${file}: dead symbol ${dead}`);
    }
  }
  const appCss = read("app.css");
  for (const deadSelector of [".sa-sr-only", ".sa-icon-host", ".sa-banner--success", ".sa-dialog__body", ".sa-menu__divider", ".sa-menu__panel--wide"]) {
    assert.ok(!appCss.includes(deadSelector), `app.css: dead selector ${deadSelector}`);
  }
  const readme = readFileSync(join(ROOT, "ui", "README.md"), "utf8");
  assert.match(readme, /@shing\.wong\/sure-wasm-helper@\^0\.2\.1/);
  const webUi = readFileSync(join(ROOT, "docs", "WEB-UI.md"), "utf8");
  assert.ok(!webUi.includes("generated menu switch"));
  assert.ok(!webUi.includes("redirects to Accounts on company switch"));
  assert.ok(!webUi.includes("otherwise redirecting to Accounts"));
});

test("REV-ACC-UI-001 residual + micro-hardening: case-insensitive index and company store refresh", () => {
  const main = read("main.ts");
  assert.match(
    main,
    /if \(changedCompany\) \{\s*pushBus\.clearHandlers\(\);\s*stores = createStores\(pushBus\);\s*\}/,
  );
  const journals = read("journals-screen.ts");
  assert.match(journals, /\} catch \(error\) \{\s*if \(disposed\) return;\s*notify\("error", errorWithCode\(error\)\);/);
});
