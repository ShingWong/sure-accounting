// SPDX-License-Identifier: MIT
// RC2 CLI tests: demo lifecycle (human + --agent fail-closed), company
// list/create, branding show/set/logo/clear-logo with safe file handling,
// branded invoice report export, draft journal/contact/invoice updates and
// list filters/cursor pagination.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, "..");
const root = resolve(pkg, "..", "..");
const bin = join(pkg, "bin", "sure-accounting.mjs");

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-rc2-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function run(args, options = {}) {
  const result = spawnSync(process.execPath, [bin, ...args], {
    encoding: "utf8",
    input: options.input,
    cwd: root,
    env: {
      ...process.env,
      SURE_ACCOUNTING_DATA_DIR: join(tmpdir(), "sure-accounting-no-data"),
      ...(options.env ?? {}),
    },
    timeout: 120_000,
  });
  return { code: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function agent(envelope) {
  const result = run(["--agent", JSON.stringify(envelope)]);
  const lines = result.stdout.trim().split("\n");
  assert.equal(lines.length, 1, `expected one JSON line, got: ${result.stdout}${result.stderr}`);
  return { result, body: JSON.parse(lines[0]) };
}

test("RC2 CLI: demo lifecycle, branding, companies, invoice report, updates and filters", (t) => {
  const dir = tempDir(t);
  const db = join(dir, "cli.db");
  const asOf = "2026-12-16";

  const statusBefore = agent({ command: "demo.status", args: { db } });
  assert.equal(statusBefore.result.code, 0, statusBefore.result.stderr);
  assert.equal(statusBefore.body.data.status.companyStatus, "absent");

  const createHelp = run(["--agent", JSON.stringify({ command: "demo.create", args: { db, asOf, bogus: true } })]);
  assert.equal(createHelp.code, 2);
  assert.equal(JSON.parse(createHelp.stdout).code, "E_CLI_ARGS");

  const created = run(["demo", "create", "--db", db, "--as-of", asOf]);
  assert.equal(created.code, 0, created.stderr);
  assert.match(created.stdout, /Example Company demo created/);
  assert.match(created.stdout, /reports validated 10/);
  assert.match(created.stdout, /DEMO-INV-1001/);

  const status = agent({ command: "demo.status", args: { db } });
  assert.equal(status.result.code, 0);
  assert.equal(status.body.data.status.companyStatus, "demo");
  assert.equal(status.body.data.status.isDemo, true);
  assert.equal(status.body.data.status.wormEnabled, false);

  const resetNoYes = agent({ command: "demo.reset", args: { db, asOf } });
  assert.equal(resetNoYes.result.code, 2);
  assert.equal(resetNoYes.body.code, "E_CLI_ARGS");
  const resetHumanNoYes = run(["demo", "reset", "--db", db]);
  assert.equal(resetHumanNoYes.code, 2);
  assert.match(resetHumanNoYes.stderr, /--yes/);
  const removeNoYes = agent({ command: "demo.remove", args: { db } });
  assert.equal(removeYesCode(removeNoYes), 2);

  // Company list/create.
  const companyCreate = agent({
    command: "company.create",
    args: { db, id: "cli-co", slug: "cli-co", "legal-name": "CLI Company", "base-currency": "CAD", "fiscal-year-start-month": 5 },
  });
  assert.equal(companyCreate.result.code, 0, companyCreate.result.stdout);
  assert.equal(companyCreate.body.data.company.id, "cli-co");
  assert.equal(companyCreate.body.data.company.fiscalYearStartMonth, 5);
  const companyDup = agent({
    command: "company.create",
    args: { db, id: "cli-co", slug: "cli-co", "legal-name": "Again" },
  });
  assert.equal(companyDup.result.code, 4);
  assert.equal(companyDup.body.code, "E_CONFLICT");
  const companyList = agent({ command: "company.list", args: { db } });
  assert.equal(companyList.result.code, 0);
  const ids = companyList.body.data.companies.map((entry) => entry.id);
  assert.ok(ids.includes("example-company"));
  assert.ok(ids.includes("cli-co"));
  const companyHuman = run(["company", "list", "--db", db]);
  assert.equal(companyHuman.code, 0);
  assert.match(companyHuman.stdout, /example-company .* \(demo\)/);

  // Branding show/set/logo/clear-logo.
  const bshow = agent({ command: "branding.show", args: { db, "company-id": "example-company" } });
  assert.equal(bshow.result.code, 0, bshow.result.stdout);
  assert.equal(bshow.body.data.branding.displayName, "Example Company");
  assert.equal(bshow.body.data.branding.logoSha256.length, 64);
  const version = bshow.body.data.branding.version;
  const bset = agent({
    command: "branding.set",
    args: {
      db,
      "company-id": "example-company",
      "display-name": "Example Company CLI",
      website: "https://example.invalid",
      footer: "CLI footer",
      "invoice-prefix": "CLI-",
      color: "#112233",
      "expected-version": version,
    },
  });
  assert.equal(bset.result.code, 0, bset.result.stdout);
  assert.equal(bset.body.data.branding.displayName, "Example Company CLI");
  assert.equal(bset.body.data.branding.accentColor, "#112233");
  const bsetStale = agent({
    command: "branding.set",
    args: { db, "company-id": "example-company", "display-name": "Stale", "expected-version": version },
  });
  assert.equal(bsetStale.result.code, 4);
  const bsetInvalid = agent({
    command: "branding.set",
    args: { db, "company-id": "example-company", color: "blue" },
  });
  assert.equal(bsetInvalid.result.code, 1);
  assert.equal(bsetInvalid.body.code, "E_BRANDING_INVALID");

  const svgPath = join(dir, "logo.svg");
  writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 40"><rect x="0" y="0" width="12" height="12" fill="#123456"/><text x="16" y="20" font-size="12">CLI Co</text></svg>');
  const logo = agent({
    command: "branding.logo",
    args: { db, "company-id": "example-company", file: svgPath, alt: "CLI Co logo", "max-height": 36, monochrome: true },
  });
  assert.equal(logo.result.code, 0, logo.result.stdout);
  assert.equal(logo.body.data.branding.logoAlt, "CLI Co logo");
  assert.equal(logo.body.data.branding.logoMaxHeightPt, 36);
  assert.match(logo.body.data.branding.logoSvg, /currentColor/);
  const badPath = join(dir, "bad-logo.svg");
  writeFileSync(badPath, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  const badLogo = agent({ command: "branding.logo", args: { db, "company-id": "example-company", file: badPath } });
  assert.equal(badLogo.result.code, 1);
  assert.equal(badLogo.body.code, "E_SVG");
  const bigPath = join(dir, "big-logo.svg");
  writeFileSync(bigPath, `<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/>${" ".repeat(33000)}</svg>`);
  const bigLogo = agent({ command: "branding.logo", args: { db, "company-id": "example-company", file: bigPath } });
  assert.equal(bigLogo.result.code, 1);
  assert.equal(bigLogo.body.code, "E_SVG");
  const clear = agent({ command: "branding.clear-logo", args: { db, "company-id": "example-company" } });
  assert.equal(clear.result.code, 0, clear.result.stdout);
  assert.equal(clear.body.data.branding.logoSvg, null);
  const brandingHuman = run(["branding", "show", "--db", db, "--company-id", "example-company"]);
  assert.equal(brandingHuman.code, 0);
  assert.match(brandingHuman.stdout, /no logo \(wordmark fallback\)/);

  // Branded invoice report export (JSON via agent, HTML via human --out).
  const invoiceJsonPath = join(dir, "invoice.json");
  const invoiceJson = agent({
    command: "report",
    args: { db, "company-id": "example-company", type: "invoice", "invoice-id": "demo-inv-01", format: "json", out: invoiceJsonPath, "generated-at": asOf },
  });
  assert.equal(invoiceJson.result.code, 0, invoiceJson.result.stdout);
  assert.ok(existsSync(invoiceJsonPath));
  const invoiceParsed = JSON.parse(readFileSync(invoiceJsonPath, "utf8"));
  assert.equal(invoiceParsed.schema, "sure-accounting-invoice-document/1");
  assert.equal(invoiceParsed.reportType, "invoice");
  assert.equal(invoiceParsed.guardStatus, "passed");
  assert.match(invoiceJson.body.data.sha256, /^[0-9a-f]{64}$/);
  const invoiceHtmlPath = join(dir, "invoice.html");
  const invoiceHuman = run(["report", "invoice", "--db", db, "--company-id", "example-company", "--invoice-id", "demo-inv-01", "--format", "html", "--out", invoiceHtmlPath, "--generated-at", asOf]);
  assert.equal(invoiceHuman.code, 0, invoiceHuman.stderr);
  assert.match(invoiceHuman.stdout, /report \S+/);
  const html = readFileSync(invoiceHtmlPath, "utf8");
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /Example Company CLI/);
  assert.match(html, /Balance Due/);
  assert.doesNotMatch(html, /<img\b|<script\b|<link\b|@import/i);

  // Draft journal, contact and invoice updates through CLI.
  const jupdate = agent({
    command: "journal.update",
    args: { db, "company-id": "example-company", id: "demo-tx-draft-training", description: "CLI updated draft", "expected-version": 1 },
  });
  assert.equal(jupdate.result.code, 0, jupdate.result.stdout);
  assert.equal(jupdate.body.data.transaction.description, "CLI updated draft");
  assert.equal(jupdate.body.data.transaction.version, 2);
  const jlist = agent({
    command: "journal.list",
    args: { db, "company-id": "example-company", status: "posted", q: "Monthly rent", limit: 2 },
  });
  assert.equal(jlist.result.code, 0, jlist.result.stdout);
  assert.equal(jlist.body.data.count, 2);
  assert.ok(jlist.body.data.nextCursor);

  const cupdate = agent({
    command: "customer.update",
    args: { db, "company-id": "example-company", id: "demo-customer-01", name: "CLI Customer Updated", email: "cli@example.example", "expected-version": 1 },
  });
  assert.equal(cupdate.result.code, 0, cupdate.result.stdout);
  assert.equal(cupdate.body.data.customer.name, "CLI Customer Updated");
  assert.equal(cupdate.body.data.customer.version, 2);
  const clist = agent({
    command: "customer.list",
    args: { db, "company-id": "example-company", q: "cli customer", limit: 1 },
  });
  assert.equal(clist.result.code, 0, clist.result.stdout);
  assert.equal(clist.body.data.count, 1);
  assert.equal(clist.body.data.customers[0].id, "demo-customer-01");

  const vupdate = agent({
    command: "vendor.update",
    args: { db, "company-id": "example-company", id: "demo-vendor-03", name: "CLI Vendor Updated", "expected-version": 1 },
  });
  assert.equal(vupdate.result.code, 0, vupdate.result.stdout);
  assert.equal(vupdate.body.data.vendor.name, "CLI Vendor Updated");

  const iupdate = agent({
    command: "invoice.update",
    args: {
      db,
      "company-id": "example-company",
      id: "demo-inv-draft",
      memo: "CLI invoice update",
      "expected-version": 1,
      lines: [{ account: "4020", description: "CLI line", quantity: "2", unitPrice: "12.50", taxAmount: "2.00" }],
    },
  });
  assert.equal(iupdate.result.code, 0, iupdate.result.stdout);
  assert.equal(iupdate.body.data.invoice.total.num, "27");
  assert.equal(iupdate.body.data.invoice.total.denom, "1");
  assert.equal(iupdate.body.data.invoice.version, 2);
  const ilist = agent({
    command: "invoice.list",
    args: { db, "company-id": "example-company", "doc-type": "invoice", status: "posted", q: "DEMO", limit: 2 },
  });
  assert.equal(ilist.result.code, 0, ilist.result.stdout);
  assert.equal(ilist.body.data.count, 2);
  assert.ok(ilist.body.data.nextCursor);
  const bupdate = agent({
    command: "bill.update",
    args: { db, "company-id": "example-company", id: "demo-bill-draft", memo: "CLI bill update", "expected-version": 1 },
  });
  assert.equal(bupdate.result.code, 0, bupdate.result.stdout);
  assert.equal(bupdate.body.data.invoice.memo, "CLI bill update");

  const payments = agent({ command: "payment.list", args: { db, "company-id": "example-company", limit: 2, q: "DEMO" } });
  assert.equal(payments.result.code, 0, payments.result.stdout);
  assert.equal(payments.body.data.count, 2);
  const batches = agent({ command: "payment-batch.list", args: { db, "company-id": "example-company", status: "posted" } });
  assert.equal(batches.result.code, 0, batches.result.stdout);
  assert.ok(batches.body.data.batches.some((batch) => batch.id === "demo-batch-01"));
  const batchGet = agent({ command: "payment-batch.get", args: { db, "company-id": "example-company", id: "demo-batch-01" } });
  assert.equal(batchGet.result.code, 0, batchGet.result.stdout);
  assert.ok(batchGet.body.data.batch.payments.length >= 1);
  const bankList = agent({ command: "bank.statement.list", args: { db, "company-id": "example-company", account: "1010", status: "imported", limit: 1 } });
  assert.equal(bankList.result.code, 0, bankList.result.stdout);
  assert.equal(bankList.body.data.count, 1);

  // Remove demo with explicit --yes via --agent.
  const removed = agent({ command: "demo.remove", args: { db, yes: true } });
  assert.equal(removed.result.code, 0, removed.result.stdout);
  assert.equal(removed.body.data.removed, true);
  const after = agent({ command: "demo.status", args: { db } });
  assert.equal(after.body.data.status.companyStatus, "absent");
  const companiesAfter = agent({ command: "company.list", args: { db } });
  assert.ok(companiesAfter.body.data.companies.some((entry) => entry.id === "cli-co"));
  assert.ok(!companiesAfter.body.data.companies.some((entry) => entry.id === "example-company"));
});

function removeYesCode(result) {
  return result.result.code;
}
