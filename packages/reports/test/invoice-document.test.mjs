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
