// SPDX-License-Identifier: MIT
// Static contract checks for the Stage 1 UI shell:
//   - zero window.confirm / synchronous confirmAction in product sources;
//   - shared native <dialog> primitives exported;
//   - main.ts does not import generated renderMenu or sure-ui applyTheme;
//   - strict app CSP in server.ts (report/print CSP untouched).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");

function sourceFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === "generated") continue;
      out.push(...sourceFiles(full));
    } else if (name.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

test("no window.confirm / synchronous confirmAction remains in ui/src", () => {
  for (const file of sourceFiles(join(ROOT, "ui", "src"))) {
    const text = readFileSync(file, "utf8");
    assert.ok(!/window\.confirm\s*\(/.test(text), `${file}: window.confirm found`);
    assert.ok(!/\bconfirmAction\s*\(/.test(text), `${file}: confirmAction found`);
  }
});

test("dialogs.ts exports the shared confirm + form dialog primitives", () => {
  const text = readFileSync(join(ROOT, "ui", "src", "dialogs.ts"), "utf8");
  assert.match(text, /export function openConfirmDialog/);
  assert.match(text, /export function openFormDialog/);
  assert.match(text, /dialog/);
  assert.match(text, /role="alert"|role: "alert"|"role": "alert"/);
});

test("main.ts avoids inline-style theme/menu code paths and builds its own shell", () => {
  const text = readFileSync(join(ROOT, "ui", "src", "main.ts"), "utf8");
  assert.ok(!text.includes("./generated/menu.ts"), "generated renderMenu must not be imported");
  assert.ok(!/\brenderMenu\s*\(/.test(text));
  assert.ok(!/\bapplyTheme\s*\(/.test(text));
  assert.ok(!/\bmountThemeSwitcher\s*\(/.test(text));
  assert.match(text, /openSettingsDialog/);
  assert.match(text, /overviewScreen/);
  assert.match(text, /data-screen/);
  assert.match(text, /Alt\+N/);
  assert.match(text, /Alt\+P/);
  assert.match(text, /Alt\+A/);
  assert.match(text, /Alt\+W/);
});

test("server app shell CSP is strict style-src 'self' with report/print CSP untouched", () => {
  const text = readFileSync(join(ROOT, "packages", "host-node", "src", "server.ts"), "utf8");
  assert.match(
    text,
    /"content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self'; /,
  );
  assert.match(text, /"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox"/);
  // No app-shell CSP still allows unsafe-inline.
  assert.ok(!/default-src 'self';[^"]*style-src 'self' 'unsafe-inline'/.test(text));
});

test("settings modal exposes appearance controls and two-pane sections", () => {
  const text = readFileSync(join(ROOT, "ui", "src", "settings-screen.ts"), "utf8");
  for (const needle of [
    'id: "sa-skin-select"',
    'id: "sa-layout-select"',
    'id: "sure-theme-switcher"',
    "sure-settings",
    "sure-settings__nav",
    "Appearance",
    "Companies",
    "Invoice Branding",
    "Example Company",
    "Security & MFA",
    "Users & Roles",
    "Modules & integrations",
    "passwordChangeSpec",
    "Change password",
    "/api/auth/password",
  ]) {
    assert.ok(text.includes(needle), `settings-screen.ts missing ${needle}`);
  }
  const forms = readFileSync(join(ROOT, "ui", "src", "forms.ts"), "utf8");
  for (const needle of ["passwordChangeSpec", "currentPassword", "newPassword", "confirmPassword"]) {
    assert.ok(forms.includes(needle), `forms.ts missing ${needle}`);
  }
});

test("active company survives reload through localStorage and x-company-id", () => {
  const main = readFileSync(join(ROOT, "ui", "src", "main.ts"), "utf8");
  for (const needle of [
    "sure-accounting-active-company",
    "function rememberActiveCompany",
    "function sessionHeadersForRememberedCompany",
    'headers: sessionHeadersForRememberedCompany()',
    'localStorage.removeItem("sure-accounting-active-company")',
  ]) {
    assert.ok(main.includes(needle), `main.ts missing ${needle}`);
  }
  assert.match(
    main,
    /async function bootstrap\(\): Promise<void> \{[\s\S]*?api<SessionData>\("\/api\/session", \{\s*headers: sessionHeadersForRememberedCompany\(\),\s*\}\)/,
  );
});

test("users & roles UI offers system_admin on create and multi-role checkboxes", () => {
  const forms = readFileSync(join(ROOT, "ui", "src", "forms.ts"), "utf8");
  assert.match(forms, /export const ACCOUNTING_ROLES = \[[\s\S]*?"system_admin"/);
  assert.match(forms, /field\("newRole", "Initial role",[\s\S]*?options: \[\.\.\.ACCOUNTING_ROLES\]/);
  const settings = readFileSync(join(ROOT, "ui", "src", "settings-screen.ts"), "utf8");
  for (const needle of [
    "ACCOUNTING_ROLES.map",
    'type: "checkbox"',
    'body: { roles }',
    "sa-user-roles-save",
    "Select one or more roles for this user.",
  ]) {
    assert.ok(settings.includes(needle), `settings-screen.ts missing ${needle}`);
  }
});

test("ui/src/rational.ts composes on unbounded model helpers without i64 preview overflows", () => {
  const text = readFileSync(join(ROOT, "ui", "src", "rational.ts"), "utf8");
  assert.match(text, /from "@shing\.wong\/sure-accounting-model\/rational"/);
  for (const helper of [
    "normalizeRationalUnbounded",
    "parseRationalUnbounded",
    "addRationalUnbounded",
    "subRationalUnbounded",
    "mulRationalUnbounded",
    "divRationalUnbounded",
    "compareRationalUnbounded",
    "roundHalfAwayFromZeroInteger",
  ]) {
    assert.ok(text.includes(helper), `ui/src/rational.ts missing ${helper}`);
  }
  assert.ok(!/\baddRational\s*\(/.test(text), "ui/src/rational.ts must not use i64-capped addRational");
  assert.ok(!/\bmulRational\s*\(/.test(text), "ui/src/rational.ts must not use i64-capped mulRational");
  assert.ok(!/\bcanonicalRational\s*\(/.test(text), "ui/src/rational.ts must not use i64-capped canonicalRational");
});
