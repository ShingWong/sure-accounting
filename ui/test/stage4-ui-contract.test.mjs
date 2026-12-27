// SPDX-License-Identifier: MIT
// Stage 4 UI contract tests: all 11 optional screens with stable #sa-* IDs,
// all 17 sure-factor FormSpecs, icons, helper gating matrix, conditional
// payroll roles, settings extensions, zero HTML sinks, token-only optional CSS
// and Flag-OFF tree-shaking / zero-sentinel proofs.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");
const read = (rel) => readFileSync(resolve(ROOT, rel), "utf8");

const OPTIONAL_FILES = [
  "ui/src/optional/index.ts",
  "ui/src/optional/optional-forms.ts",
  "ui/src/optional/optional-screens.ts",
  "ui/src/optional/optional-settings.ts",
];

test("Stage 4 optional UI contains all 11 screens and stable #sa-* IDs", () => {
  const source = read("ui/src/optional/optional-screens.ts") + read("ui/src/optional/optional-settings.ts");
  const screens = [
    "portfolioScreen",
    "inventoryItemsScreen",
    "inventoryMovementsScreen",
    "inventoryCountsScreen",
    "proposalsScreen",
    "projectTeScreen",
    "commissionsScreen",
    "payrollRunsScreen",
    "payrollEmployeesScreen",
    "payrollSettingsScreen",
    "selfEmployedTaxScreen",
  ];
  for (const fn of screens) assert.ok(source.includes(`export function ${fn}`), `missing screen ${fn}`);
  const ids = [
    "sa-portfolio-kpis", "sa-portfolio-table", "data-portfolio-switch",
    "sa-inv-kpis", "sa-inv-new-item", "sa-inv-receive", "sa-inv-transfer",
    "sa-inv-items-table", "sa-inv-item-drawer", "sa-inv-edit-item",
    "sa-inv-movements-table", "sa-inv-serials-table",
    "sa-inv-new-count", "sa-inv-counts-table", "sa-inv-count-sheet",
    "sa-inv-count-approve", "sa-inv-count-post",
    "sa-prop-kpis", "sa-prop-new", "sa-proposals-table", "sa-proposal-sheet",
    "sa-proposal-drawer", "sa-prop-win", "sa-prop-convert", "sa-prop-print",
    "sa-te-kpis", "sa-te-new-time", "sa-te-new-expense", "sa-te-bill-selected",
    "sa-te-time-table", "sa-te-expense-table", "sa-te-margin-table",
    "sa-comm-kpis", "sa-comm-new", "sa-comm-approve-bulk", "sa-comm-table", "sa-comm-drawer",
    "sa-pay-preview-banner", "sa-pay-kpis", "sa-pay-new-run", "sa-pay-runs-table",
    "sa-payroll-sheet", "sa-pay-location-filter", "sa-pay-pull-projects",
    "sa-pay-sheet-grid", "sa-pay-calculate", "sa-pay-approve", "sa-pay-post",
    "sa-pay-reverse", "sa-pay-run-drawer", "sa-pay-nacha-download",
    "sa-pay-register-open", "sa-pay-stub-open",
    "sa-emp-new", "sa-emp-table", "sa-emp-drawer", "sa-emp-add-deduction",
    "sa-pay-schedules-table", "sa-pay-plans-table", "sa-pay-tax-preview",
    "sa-se-kpis", "sa-se-breakdown-table", "sa-se-quarterly-table",
    "sa-se-record-draw", "sa-se-print",
    "sa-mod-inventory", "sa-mod-payroll", "sa-mod-projects", "sa-mod-self-employed",
    "sa-demo-create", "sa-demo-reset", "sa-demo-remove", "data-demo-open", "sa-demo-clerk-notice",
  ];
  for (const id of ids) assert.ok(source.includes(id), `missing optional DOM hook ${id}`);
  // Both payroll statuses are rendered as distinct table cells/badges.
  assert.match(source, /accountingBadge: statusBadge\(/);
  assert.match(source, /paymentBadge: statusBadge\(/);
});

test("Stage 4 optional forms declare all 17 sure-factor FormSpecs and §3.3 fields", () => {
  const source = read("ui/src/optional/optional-forms.ts");
  const ids = [
    "inv-item", "inv-location", "inv-receive", "inv-transfer", "inv-count-meta",
    "proposal-meta", "proposal-win", "proposal-convert", "project-time",
    "project-expense", "commission-manual", "payroll-employee",
    "payroll-emp-deduction", "payroll-schedule", "payroll-plan",
    "payroll-run-new", "se-tax-query",
  ];
  for (const id of ids) assert.ok(source.includes(`id: "${id}"`), `missing FormSpec ${id}`);
  assert.equal((source.match(/id: "(?:inv|proposal|project|commission|payroll|se)-/g) ?? []).length, 17);
  const fields = [
    "sku", "name", "itemType", "uom", "costingMethod", "trackSerials", "defaultCost",
    "unitPrice", "reorderPoint", "reorderQty", "assetAccountId", "cogsAccountId",
    "revenueAccountId", "preferredVendorId", "description", "code", "locationType",
    "costCenterId", "itemId", "locationId", "movementDate", "quantity", "unitCost",
    "offsetAccountId", "serialNumbers", "memo", "fromLocationId", "toLocationId",
    "serialId", "countDate", "reason", "expenseAccountId", "proposalNumber",
    "customerId", "title", "salesEmployeeId", "equipmentCommPct", "serviceCommPct",
    "issueDate", "validUntil", "notes", "createJob", "jobCode", "reserveInventory",
    "dueDate", "includeProposalLines", "includeUnbilledTime", "includeUnbilledExpenses",
    "issueInventory", "accrueCommissions", "jobId", "employeeId", "workDate", "hours",
    "billable", "billRate", "expenseDate", "category", "vendorId", "costAmount",
    "markupPct", "reimbursable", "commissionDate", "commissionType", "basisAmount",
    "ratePct", "empNo", "fullName", "email", "roleTitle", "hireDate", "workState",
    "payType", "flsaExempt", "rate", "filingStatus", "w4Step2Higher",
    "w4Step3Dependents", "w4Step4aOtherIncome", "w4Step4bDeductions",
    "extraWithholding", "laFilingStatus", "commissionPlanPct", "paymentMethod",
    "ssn", "bankRouting", "bankAccount", "bankAccountType", "planId", "mode", "value",
    "active", "frequency", "sutaRatePct", "sutaEffectiveDate", "wagesExpenseAccountId",
    "employerTaxExpenseAccountId", "benefitsExpenseAccountId", "taxLiabilityAccountId",
    "deductionsLiabilityAccountId", "payrollClearingAccountId", "cashAccountId",
    "priorityOrder", "exemptFit", "exemptFica", "exemptLa", "employerMatchPct",
    "employerMatchCapPct", "annualLimit", "liabilityAccountId", "expenseAccountId",
    "scheduleId", "periodStart", "periodEnd", "payDate", "taxYear",
  ];
  for (const name of fields) assert.ok(source.includes(`field("${name}"`), `missing field ${name}`);
  assert.match(source, /ssn.*control: "password"/);
  assert.match(source, /bankRouting.*inputMode: "numeric"/);
  assert.match(source, /bankAccount.*inputMode: "numeric"/);
  assert.match(source, /id: "se-tax-query"[\s\S]*?layout: "inline"/);
});

test("Stage 4 icons, helpers gating matrix and conditional payroll roles", () => {
  const icons = read("ui/src/icons.ts");
  assert.match(icons, /const VIEWBOX = "0 0 24 24"/);
  for (const name of ["portfolio", "inventory", "projects", "payroll"]) {
    assert.ok(icons.includes(`  ${name}: [`), `missing icon ${name}`);
  }
  const helpers = read("ui/src/helpers.ts");
  for (const helper of [
    "canPortfolioRead", "canInventoryRead", "canInventoryManage", "canInventoryAdjust",
    "canProjectRead", "canProjectManage", "canProjectApprove", "canProjectBill",
    "canCommissionRead", "canCommissionApprove", "canPayrollRead", "canPayrollPrepare",
    "canPayrollApprove", "canPayrollPost", "canPayrollExport", "canSelfEmployedRead",
  ]) {
    assert.match(helpers, new RegExp(`export function ${helper}\\(`), `missing helper ${helper}`);
  }
  const forms = read("ui/src/forms.ts");
  assert.match(forms, /__SURE_PAYROLL_ENABLED__/);
  assert.match(forms, /"payroll_clerk"/);
  assert.match(forms, /"payroll_approver"/);
  const settings = read("ui/src/settings-screen.ts");
  assert.match(settings, /optionalRenderSettingsPanel\("modules"/);
  assert.match(settings, /optionalRenderDemoPanel/);
  assert.match(settings, /optionalSettingsLabel/);
  const main = read("ui/src/main.ts");
  for (const hook of ["optionalNavGroups", "optionalQuickNewItems", "optionalCanAccessScreen", "optionalScreen as buildOptionalScreen"]) {
    assert.ok(main.includes(hook), `main.ts missing ${hook}`);
  }
});

test("Stage 4 optional UI has zero innerHTML/window.confirm and token-only CSS", () => {
  const combined = OPTIONAL_FILES.map(read).join("\n");
  assert.equal(/\binnerHTML\b|\bouterHTML\b|\binsertAdjacentHTML\b/.test(combined), false);
  assert.equal(/window\.confirm\s*\(/.test(combined), false);
  assert.equal(/\.style\s*=|["']style["']\s*:/.test(combined), false);
  const css = read("ui/src/optional/optional.css");
  assert.match(css, /var\(--/);
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(css), false, "hex colors are not token-only");
  assert.equal(/\brgba?\(|\bhsla?\(/.test(css), false, "literal colors are not token-only");
});

test("Stage 4 REV-S4-002: Quick New inventory items require manage and Portfolio gating matches nav visibility", () => {
  const source = read("ui/src/optional/index.ts");
  assert.match(source, /canInventoryManage/);
  assert.match(source, /session\.companyModules\?\.inventory && canInventoryManage\(session\)/);
  assert.equal(source.includes("? true\n          : true"), false);
  assert.match(
    source,
    /case "portfolio":\s+return canPortfolioRead\(session\) &&\s+Boolean\(session\.buildFlags\?\.inventory \|\| session\.buildFlags\?\.payroll \|\| session\.buildFlags\?\.projects\) &&\s+\(session\.companies\?\.length \?\? 0\) >= 2;/,
  );
});

test("Stage 4 REV-S4-003: payroll reversal requests post-export confirmation when payment is exported or later", () => {
  const source = read("ui/src/optional/optional-screens.ts");
  assert.match(source, /\["exported", "submitted", "settled"\]\.includes\(paymentStatus\)/);
  assert.match(source, /NACHA has already been exported/);
  assert.match(source, /Linked paid commissions will enter recovery_pending/);
  assert.match(source, /confirmLabel: postExportReversal \? "Confirm post-export reversal" : "Reverse run"/);
  assert.match(source, /body: postExportReversal \? \{ confirmPostExportReversal: true \} : \{\}/);
});

test("Stage 4 generated optional UI and esbuild metafile obey compile flags", () => {
  assert.ok(existsSync(resolve(ROOT, "ui/src/generated/optional-ui.ts")));
  const generated = read("ui/src/generated/optional-ui.ts");
  const metafile = JSON.parse(read("ui/dist/app.metafile.json"));
  const inputs = Object.keys(metafile.inputs ?? {}).map((entry) => entry.replaceAll("\\", "/"));
  const appBundle = read("ui/dist/app.js");
  const compiled = /export const OPTIONAL_UI_COMPILED = true;/.test(generated);
  if (compiled) {
    assert.ok(generated.includes("../optional/index.ts"));
    assert.ok(inputs.some((input) => input.includes("ui/src/optional/index.ts")));
    assert.ok(appBundle.includes("sa-demo-clerk-notice"));
    assert.ok(appBundle.includes("sa-pay-preview-banner"));
    assert.ok(generated.includes("OPTIONAL_SCREEN_IDS_IMPL"));
  } else {
    assert.equal(generated.includes("../optional/"), false);
    assert.equal(generated.includes("sure-accounting-inventory"), false);
    assert.equal(generated.includes("sure-accounting-payroll"), false);
    assert.equal(generated.includes("sure-accounting-projects"), false);
    const forbidden = /(?:^|\/)(?:packages\/(?:inventory|payroll|projects)\/|ui\/src\/optional\/|node_modules\/@shing\.wong\/sure-accounting-(?:inventory|payroll|projects)\/)/;
    assert.deepEqual(inputs.filter((input) => forbidden.test(input)), []);
    for (const sentinel of [
      "sa-inv-", "sa-prop-", "sa-comm-", "sa-pay-", "sa-se-", "example-la-",
      "sa-mod-inventory", "sa-demo-clerk-notice", "data-demo-open",
      "inventory-items", "project-te", "payroll-runs", "self-employed-tax", "optional-forms",
    ]) {
      assert.equal(appBundle.includes(sentinel), false, `Flag-OFF app.js leaked ${sentinel}`);
    }
  }
});
