// SPDX-License-Identifier: MIT
// Stage Q-B UI contract for the QuickBooks panel and bank .qbo picker.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");
const SRC = join(ROOT, "ui", "src");
const read = (name) => readFileSync(join(SRC, name), "utf8");

test("Q4: QuickBooks panel uses shared sure-ui/sure-factor primitives and safe DOM APIs", () => {
  const panel = read("quickbooks-panel.ts");
  assert.match(panel, /import \{ h, replaceChildren \} from "@shing\.wong\/sure-ui"/);
  assert.match(panel, /renderForm\(quickbooksExportSpec\(\)/);
  assert.match(panel, /replaceChildren\(/);
  assert.match(panel, /screenHeader\("Ledger", "QuickBooks Import\/Export"\)/);
  assert.match(panel, /renderQuickbooksPanel/);
  for (const sink of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "dangerouslySetInnerHTML"]) {
    assert.equal(panel.includes(sink), false, `quickbooks-panel.ts must not use ${sink}`);
  }
  assert.equal(/\bexport\s+(?:async\s+)?function\s+(?:h|createElement)\b/.test(panel), false);
  assert.equal(panel.includes("document.createElement"), false);
});

test("Q4: QuickBooks panel mirrors RBAC and module gating", () => {
  const panel = read("quickbooks-panel.ts");
  assert.match(panel, /canReportExport\(session\)/);
  assert.match(panel, /canQuickbooksImport\(session\)/);
  assert.match(panel, /session\?\.modules\?\.quickbooks === false/);
  assert.match(panel, /account:manage and journal:post/);
  const helpers = read("helpers.ts");
  assert.match(helpers, /export function canQuickbooksImport\(session: any\): boolean \{\s*return canAccountManage\(session\) && canJournalPost\(session\);/);
  assert.match(helpers, /export function canQuickbooksAccess\(session: any\): boolean \{\s*if \(session\?\.modules\?\.quickbooks === false\) return false;\s*return canReportExport\(session\) \|\| canQuickbooksImport\(session\);/);
  const main = read("main.ts");
  assert.match(main, /canQuickbooksAccess/);
  assert.match(main, /leaf\("quickbooks", "QuickBooks Import\/Export"/);
  assert.match(main, /leaf\("gnucash", "GnuCash Import\/Export"[\s\S]*leaf\("quickbooks", "QuickBooks Import\/Export"/);
  assert.match(main, /case "quickbooks":\s*return canQuickbooksAccess\(data\);/);
  assert.match(main, /case "quickbooks":\s*return quickbooksScreen\(ctx\);/);
  const screens = read("screens.ts");
  assert.match(screens, /export function quickbooksScreen\(ctx: ScreenContext\): ScreenHandle \{\s*return \{ element: renderQuickbooksPanel\(renderForm, ctx\.session\) \};/);
});

test("Q4: QuickBooks panel exposes HTTP-supported formats, Dry Run default, L1-L4 badges and plan-hash commit", () => {
  const panel = read("quickbooks-panel.ts");
  for (const format of [
    "auto",
    "iif",
    "qbo-csv",
    "qbo-zip",
    "qbo-coa",
    "qbo-customers",
    "qbo-vendors",
    "qbo-journal",
    "qbo-invoices",
    "qbo-bills",
    "qbo-trial-balance",
  ]) {
    assert.ok(panel.includes(`"${format}"`), `quickbooks-panel.ts missing import format ${format}`);
  }
  assert.equal(panel.includes('"qbo-dir"'), false, "HTTP file upload panel must not offer server-directory qbo-dir");
  assert.match(panel, /invalidatePendingPlan/);
  assert.match(panel, /dryRun\.checked = true;/);
  assert.match(panel, /" Dry run"/);
  for (const label of ["L1 Journal", "L2 Trial Balance", "L3 AR", "L3 AP", "L4 Completeness"]) {
    assert.ok(panel.includes(`badgeFor("${label}"`), `quickbooks-panel.ts missing badge ${label}`);
  }
  assert.match(panel, /"Confirm & Commit Plan"/);
  assert.match(panel, /headers\["x-quickbooks-plan-hash"\] = planHash;/);
  assert.match(panel, /x-quickbooks-dry-run/);
  assert.match(panel, /x-quickbooks-source-id/);
  assert.match(panel, /x-quickbooks-encoding/);
  const forms = read("forms.ts");
  for (const format of ["qbo-zip", "iif", "qbo-coa", "qbo-invoices", "qbo-bills", "qbo-trial-balance"]) {
    assert.ok(forms.includes(`"${format}"`), `forms.ts quickbooksExportSpec missing ${format}`);
  }
});

test("Q4: bank statement picker includes .qbo", () => {
  const treasury = read("treasury-screens.ts");
  assert.match(treasury, /options: \["csv", "ofx", "qfx", "qbo", "qif", "mt940"\]/);
  assert.match(treasury, /statement\.qbo/);
  assert.match(treasury, /CSV\/OFX\/QFX\/QBO\/QIF\/MT940/);
});

test("Q4: migration guide documents profiles, L1-L4 and ZIP bit-3 fail-closed behavior", () => {
  const guide = readFileSync(join(ROOT, "docs", "QUICKBOOKS-MIGRATION.md"), "utf8");
  for (const needle of [
    "qb_desktop_iif_v1",
    "sure_qbo_archive_v1",
    "qbo_import_csv_v1",
    "journalBalance",
    "trialBalance",
    "accountsReceivable",
    "accountsPayable",
    "sourceCompleteness",
    "bit 3",
    "POST /api/quickbooks/import",
    "GET /api/quickbooks/export",
  ]) {
    assert.ok(guide.includes(needle), `QUICKBOOKS-MIGRATION.md missing ${needle}`);
  }
  const index = readFileSync(join(ROOT, "docs", "index.md"), "utf8");
  assert.match(index, /QUICKBOOKS-MIGRATION\.md/);
  const readme = readFileSync(join(ROOT, "README.md"), "utf8");
  assert.match(readme, /QUICKBOOKS-MIGRATION\.md/);
});
