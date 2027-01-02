// SPDX-License-Identifier: MIT
// Stage 2 contracts: list-first workbench headers, tabular-nums monetary
// cells, on-demand openFormDialog/openModalDialog adoption, stable "+ New"
// triggers, zero HTML sinks and zero window.confirm.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");
const SRC = join(ROOT, "ui", "src");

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

const read = (name) => readFileSync(join(SRC, name), "utf8");

test("every workbench screen opens with the shared 1-line Section / Title header", () => {
  const helpers = read("helpers.ts");
  assert.match(helpers, /export function screenHeader/);
  assert.match(helpers, /sa-screen-header__section/);
  assert.match(helpers, /sa-screen-header__title/);
  assert.match(helpers, /sa-screen-header__actions/);
  for (const file of [
    "screens.ts",
    "journals-screen.ts",
    "document-workbench.ts",
    "contacts-payments-screens.ts",
    "treasury-screens.ts",
    "gnucash-panel.ts",
    "quickbooks-panel.ts",
    "overview-screen.ts",
  ]) {
    const text = read(file);
    assert.match(text, /screenHeader\(/, `${file} must call screenHeader()`);
  }
  const screens = read("screens.ts");
  for (const title of ["Chart of Accounts", "Account Register", "Trial Balance", "Reports & exports", "Periods & Locks", "WORM & Backups"]) {
    assert.ok(screens.includes(`"${title}"`), `screens.ts missing header title ${title}`);
  }
  assert.ok(read("gnucash-panel.ts").includes("GnuCash Import/Export"));
  assert.ok(read("overview-screen.ts").includes('"Overview"'));
});

test("monetary table cells use .sure-num spans or numCell across workbenches", () => {
  const helpers = read("helpers.ts");
  assert.match(helpers, /export function numCell/);
  assert.match(helpers, /class: "sure-num"/);
  for (const file of [
    "overview-screen.ts",
    "screens.ts",
    "journals-screen.ts",
    "document-workbench.ts",
    "contacts-payments-screens.ts",
    "treasury-screens.ts",
    "journal-lines.ts",
    "document-lines.ts",
  ]) {
    const text = read(file);
    assert.ok(/numCell|sure-num/.test(text), `${file} must apply sure-num to monetary cells`);
  }
  const css = read("app.css");
  assert.match(css, /\.sure-num\s*\{[^}]*font-variant-numeric:\s*tabular-nums/);
  assert.match(css, /\.sa-screen-header/);
});

test("required create/utility forms are opened through shared dialogs with stable triggers", () => {
  const accounts = read("screens.ts");
  assert.match(accounts, /import \{[^}]*openFormDialog[^}]*\} from "\.\/dialogs\.ts"/);
  for (const needle of ['"sa-account-new"', '"sa-coa-apply-open"', '"sa-period-new"', "periodOpenSpec()", "coaApplySpec("]) {
    assert.ok(accounts.includes(needle), `screens.ts missing ${needle}`);
  }
  const contacts = read("contacts-payments-screens.ts");
  assert.match(contacts, /openFormDialog/);
  for (const needle of ['"sa-contact-new"', '"sa-payment-new"', '"+ Record Payment"', '"sa-batch-new"']) {
    assert.ok(contacts.includes(needle), `contacts-payments-screens.ts missing ${needle}`);
  }
  const docs = read("document-workbench.ts");
  assert.match(docs, /openModalDialog/);
  assert.ok(docs.includes('"sa-doc-new"'));
  const journals = read("journals-screen.ts");
  assert.match(journals, /openModalDialog/);
  assert.ok(journals.includes('"sa-journal-new"'));
  const treasury = read("treasury-screens.ts");
  assert.match(treasury, /openFormDialog/);
  assert.match(treasury, /openModalDialog/);
  for (const needle of [
    '"sa-bank-import-new"',
    '"sa-bank-reconcile-open"',
    '"sa-budget-new"',
    '"sa-cost-center-new"',
    '"sa-job-new"',
    '"sa-scheduled-new"',
    '"sa-fx-new"',
  ]) {
    assert.ok(treasury.includes(needle), `treasury-screens.ts missing ${needle}`);
  }
  const settings = read("settings-screen.ts");
  assert.match(settings, /openFormDialog/);
  for (const needle of ['"sa-company-new"', '"sa-user-new"', 'title: "Create company"', 'title: "Create user"']) {
    assert.ok(settings.includes(needle), `settings-screen.ts missing ${needle}`);
  }
});

test("no permanent stacked account/contact/journal/invoice/bill create forms remain", () => {
  const accounts = read("screens.ts");
  const accountFn = accounts.slice(accounts.indexOf("export function accountsScreen"), accounts.indexOf("export function registerScreen"));
  assert.ok(!accountFn.includes("section(\"Account editor\""), "accounts editor section must be dialog-only");
  assert.ok(!accountFn.includes("section(\"Sample chart of accounts\""), "COA apply section must be dialog-only");
  const journals = read("journals-screen.ts");
  assert.ok(!journals.includes('section("Journal composer"'), "journal composer must be dialog-only");
  const docs = read("document-workbench.ts");
  assert.ok(!docs.includes("section(`${singular} editor`"), "document editor must be dialog-only");
  const contacts = read("contacts-payments-screens.ts");
  assert.ok(!contacts.includes("section(manage ? `${singular} editor`"), "contact editor must be dialog-only");
});

test("requestFormOpen Quick New kinds are consumed by destination screens", () => {
  const checks = [
    ["screens.ts", 'consumeFormOpen("account")'],
    ["screens.ts", 'consumeFormOpen("period")'],
    ["journals-screen.ts", 'consumeFormOpen("journal")'],
    ["document-workbench.ts", 'consumeFormOpen(isAr ? "invoice" : "bill")'],
    ["contacts-payments-screens.ts", 'consumeFormOpen(kind)'],
    ["contacts-payments-screens.ts", 'consumeFormOpen("ar-payment")'],
    ["contacts-payments-screens.ts", 'consumeFormOpen("payment-batch")'],
    ["treasury-screens.ts", 'consumeFormOpen("bank-import")'],
    ["treasury-screens.ts", 'consumeFormOpen("budget")'],
    ["treasury-screens.ts", 'consumeFormOpen("fx")'],
    ["treasury-screens.ts", 'consumeFormOpen("ai-ingest")'],
  ];
  for (const [file, needle] of checks) {
    assert.ok(read(file).includes(needle), `${file} missing ${needle}`);
  }
  const main = read("main.ts");
  for (const kind of [
    "invoice", "ar-payment", "customer", "bill", "payment-batch", "vendor",
    "journal", "account", "period", "budget", "fx", "bank-import", "ai-ingest",
  ]) {
    assert.ok(main.includes(`kind: "${kind}"`), `main.ts quick-new missing kind ${kind}`);
  }
  // Payment batch creation in paymentBatchesScreen only requires payment:manage.
  assert.ok(!/kind: "payment-batch"[^\n]*canJournalPost|canPaymentManage\(data\) && canJournalPost\(data\)\) \{\s*items\.push\(\{ kind: "payment-batch"/.test(main));
});

test("zero HTML sinks, zero window.confirm and no local DOM factories", () => {
  assert.ok(!existsSync(join(SRC, "h.ts")), "ui/src/h.ts must not exist");
  assert.ok(!existsSync(join(SRC, "dom.ts")), "ui/src/dom.ts must not exist");
  for (const file of sourceFiles(SRC)) {
    const text = readFileSync(file, "utf8");
    const code = text.replace(/\/\/[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
    for (const sink of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "dangerouslySetInnerHTML"]) {
      assert.ok(!code.includes(sink), `${file}: forbidden HTML sink ${sink}`);
    }
    assert.ok(!/window\.confirm\s*\(/.test(code), `${file}: window.confirm found`);
    assert.ok(!/\bconfirmAction\s*\(/.test(code), `${file}: confirmAction found`);
    assert.ok(!/\bexport\s+(?:async\s+)?function\s+(?:h|createElement)\b/.test(code), `${file}: local DOM factory export`);
    assert.ok(!/\bsetAttribute\(\s*["']style["']/.test(code), `${file}: inline style attribute`);
  }
});

test("dialog primitives enforce single active modal, dirty guard and focus restore", () => {
  const dialogs = read("dialogs.ts");
  assert.match(dialogs, /closeOpenFormDialogs/);
  assert.match(dialogs, /openModalDialog/);
  assert.match(dialogs, /Discard unsaved changes\?/);
  assert.match(dialogs, /restoreFocus/);
  assert.match(dialogs, /showModal\(\)/);
  assert.match(dialogs, /role: "alert"/);
});
