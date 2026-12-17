// SPDX-License-Identifier: MIT
// Branded invoice document tests: deterministic golden HTML/JSON, inline SVG
// logo with wordmark fallback, no external resources, and fail-closed
// closed-grammar E_GUARD checks before output.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { renderInvoiceDocumentPayload, REPORT_PARTS } from "../dist/index.js";

const HERE = resolve(fileURLToPath(new URL(".", import.meta.url)));
const fixture = JSON.parse(readFileSync(join(HERE, "fixtures", "invoice-document.json"), "utf8"));
const golden = JSON.parse(readFileSync(join(HERE, "goldens", "invoice-document.golden.json"), "utf8"));

function sha(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function clone() {
  return JSON.parse(JSON.stringify(fixture.payload));
}

test("branded invoice document: deterministic golden HTML/JSON with inline SVG logo and no external resources", () => {
  assert.ok(REPORT_PARTS.invoice, "generated sure-factor invoice document part is missing");
  assert.ok(REPORT_PARTS.invoice.GUARDS.length >= 3);
  const first = renderInvoiceDocumentPayload(clone(), { format: "html" });
  const second = renderInvoiceDocumentPayload(clone(), { format: "html" });
  const firstJson = renderInvoiceDocumentPayload(clone(), { format: "json" });
  const secondJson = renderInvoiceDocumentPayload(clone(), { format: "json" });
  assert.equal(first.html, second.html);
  assert.equal(firstJson.json, secondJson.json);
  assert.equal(first.html, golden.html);
  assert.equal(firstJson.json, golden.json);
  assert.equal(first.htmlSha256, golden.htmlSha256);
  assert.equal(firstJson.contentSha256, golden.jsonSha256);
  assert.equal(sha(first.html), golden.htmlSha256);
  assert.equal(sha(firstJson.json), golden.jsonSha256);
  assert.equal(first.guardStatus, "passed");
  assert.equal(firstJson.guardStatus, "passed");
  assert.equal(first.sheetCount, golden.sheetCount);
  assert.deepEqual(first.guards, golden.guards);
  assert.ok(first.guards.includes("totals.tax_guard == sum(rows.taxGuard)"));
  assert.match(first.html, /^<!doctype html>/);
  assert.match(first.html, /@page \{ size: 612pt 792pt; margin: 36pt 36pt 36pt 36pt; \}/);
  assert.match(first.html, /<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(first.html, /Example Company \(Demo &amp; Training\)/);
  assert.match(first.html, /Balance Due/);
  assert.match(first.html, /1,237\.00/);
  assert.doesNotMatch(first.html, /<img\b/i);
  assert.doesNotMatch(first.html, /<link\b/i);
  assert.doesNotMatch(first.html, /<script\b/i);
  assert.doesNotMatch(first.html, /@import/i);
  assert.doesNotMatch(first.html, /\bsrc\s*=\s*["'](?:https?:|data:|file:|javascript:)/i);
  assert.doesNotMatch(first.html, /url\(\s*["']?https?:/i);
  assert.equal(first.htmlSha256, first.contentSha256);
  assert.equal(first.json, "");
  assert.equal(firstJson.html, "");
  const parsed = JSON.parse(firstJson.json);
  assert.equal(parsed.schema, "sure-accounting-invoice-document/1");
  assert.equal(parsed.reportType, "invoice");
  assert.deepEqual(parsed.totals, fixture.payload.totals);
  assert.equal(parsed.displayRows.length, fixture.payload.lines.length);
});

test("invoice document: cleared/missing logo renders the wordmark fallback, never an image", () => {
  const payload = clone();
  payload.branding.logoSvg = null;
  payload.branding.logoSha256 = null;
  payload.branding.logoAlt = null;
  const artifact = renderInvoiceDocumentPayload(payload, { format: "html" });
  assert.equal(artifact.guardStatus, "passed");
  assert.match(artifact.html, /Example Company/);
  assert.doesNotMatch(artifact.html, /<svg\b/i);
  assert.doesNotMatch(artifact.html, /<img\b/i);
  // Empty/effectively empty SVG also falls back to the wordmark.
  payload.branding.logoSvg = "<svg xmlns=\"http://www.w3.org/2000/svg\"><g></g></svg>";
  const empty = renderInvoiceDocumentPayload(payload, { format: "html" });
  assert.match(empty.html, /Example Company/);
  assert.doesNotMatch(empty.html, /<img\b/i);
});

test("invoice document: malicious layouts/logos and tampered totals fail closed before output", () => {
  const malicious = clone();
  malicious.branding.logoSvg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
  assert.throws(
    () => renderInvoiceDocumentPayload(malicious, { format: "html" }),
    (error) => error.code === "E_REPORT_GUARD" && error.details?.documentCode === "E_SVG",
  );
  const remote = clone();
  remote.branding.logoSvg = '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.example/logo.png"/></svg>';
  assert.throws(
    () => renderInvoiceDocumentPayload(remote, { format: "html" }),
    (error) => error.details?.documentCode === "E_SVG",
  );
  const mutations = [
    (p) => { p.totals.subtotal = { num: "1699", denom: "1" }; },
    (p) => { p.totals.total = { num: "1738", denom: "1" }; },
    (p) => { p.totals.balanceDue = { num: "1238", denom: "1" }; },
    (p) => { p.lines[0].amount = { num: "1249", denom: "1" }; },
  ];
  for (const mutate of mutations) {
    for (const format of ["html", "json"]) {
      const payload = clone();
      mutate(payload);
      assert.throws(
        () => renderInvoiceDocumentPayload(payload, { format }),
        (error) => error.code === "E_REPORT_GUARD" && error.guardCode === "E_GUARD" && error.details?.guard === "E_GUARD",
        `tampered invoice must fail closed (${format})`,
      );
    }
  }
  assert.throws(
    () => renderInvoiceDocumentPayload(clone(), { format: "csv" }),
    (error) => error.code === "E_CLI_ARGS",
  );
});

test("invoice document: tax guards, exact BigInt checks, coprime denominators and empty lines fail closed as ReportError", () => {
  assert.ok(REPORT_PARTS.invoice.GUARDS.includes("totals.tax_guard == sum(rows.taxGuard)"));
  const tamperedTax = clone();
  tamperedTax.lines[0].taxAmount = { num: "999", denom: "1" };
  for (const format of ["html", "json"]) {
    assert.throws(
      () => renderInvoiceDocumentPayload(tamperedTax, { format }),
      (error) => error.name === "ReportError" && error.code === "E_REPORT_GUARD",
    );
  }
  const coprime = clone();
  coprime.lines = [{
    lineNo: 0,
    description: "Coprime line",
    quantity: { num: "1", denom: "1" },
    unitPrice: { num: "1", denom: "1000000007" },
    amount: { num: "1", denom: "1000000007" },
    taxCode: null,
    taxAmount: { num: "0", denom: "1" },
  }];
  coprime.totals = {
    subtotal: { num: "1", denom: "1000000007" },
    tax: { num: "0", denom: "1" },
    total: { num: "1", denom: "1000000007" },
    paid: { num: "0", denom: "1" },
    balanceDue: { num: "1", denom: "1000000007" },
  };
  assert.equal(renderInvoiceDocumentPayload(coprime, { format: "html" }).guardStatus, "passed");
  const coprimeTampered = structuredClone(coprime);
  coprimeTampered.totals.total = { num: "1", denom: "1000000009" };
  coprimeTampered.totals.balanceDue = { num: "1", denom: "1000000009" };
  assert.throws(
    () => renderInvoiceDocumentPayload(coprimeTampered, { format: "html" }),
    (error) => error.name === "ReportError" && error.code === "E_REPORT_GUARD",
  );
  const empty = clone();
  empty.lines = [];
  empty.totals = {
    subtotal: { num: "0", denom: "1" },
    tax: { num: "0", denom: "1" },
    total: { num: "0", denom: "1" },
    paid: { num: "0", denom: "1" },
    balanceDue: { num: "0", denom: "1" },
  };
  assert.throws(
    () => renderInvoiceDocumentPayload(empty, { format: "html" }),
    (error) => error.name === "ReportError" && error.code === "E_REPORT_GUARD",
  );
});

test("invoice document: credit notes and voided documents use correct labels/signs and multi-page summaries stay clean", () => {
  const credit = clone();
  credit.documentType = "credit_note";
  credit.documentTitle = "Credit Note";
  const creditDoc = renderInvoiceDocumentPayload(credit, { format: "html" });
  assert.match(creditDoc.html, /Credit Total/);
  assert.match(creditDoc.html, /Credit Remaining/);
  assert.doesNotMatch(creditDoc.html, /Balance Due/);
  assert.match(creditDoc.html, /-1,737\.00/);
  const voided = clone();
  voided.status = "voided";
  const voidedDoc = renderInvoiceDocumentPayload(voided, { format: "html" });
  assert.match(voidedDoc.html, /voided/i);
  assert.match(voidedDoc.html, /0\.00/);
  assert.match(voidedDoc.html, /VOIDED/);

  const doc = clone();
  doc.lines = Array.from({ length: 40 }, (_, index) => ({
    lineNo: index,
    description: `Line ${index + 1}`,
    quantity: { num: "3", denom: "2" },
    unitPrice: { num: "25", denom: "1" },
    amount: { num: "75", denom: "2" },
    taxCode: null,
    taxAmount: { num: "0", denom: "1" },
  }));
  doc.totals = {
    subtotal: { num: "1500", denom: "1" },
    tax: { num: "0", denom: "1" },
    total: { num: "1500", denom: "1" },
    paid: { num: "0", denom: "1" },
    balanceDue: { num: "1500", denom: "1" },
  };
  const multi = renderInvoiceDocumentPayload(doc, { format: "html" });
  assert.ok(multi.sheetCount >= 2, `expected multi-page invoice, got ${multi.sheetCount}`);
  const sheets = multi.html.split('<section class="sure-document__sheet"').slice(1);
  assert.equal(sheets.length, multi.sheetCount);
  const first = sheets[0];
  const last = sheets[sheets.length - 1];
  assert.doesNotMatch(first, /Balance Due/);
  assert.match(last, /Balance Due/);
  assert.match(last, /1,500\.00/);
  assert.match(last, />1\.50</);
  // No element is positioned beyond the printable body before the footer area.
  for (const sheet of sheets) {
    for (const match of sheet.matchAll(/top:([0-9.]+)pt/g)) {
      assert.ok(Number(match[1]) <= 690, `element top ${match[1]} overlaps footer area`);
    }
  }
  assert.match(last, /Synthetic demo data — no real transactions or PII\./);
});
