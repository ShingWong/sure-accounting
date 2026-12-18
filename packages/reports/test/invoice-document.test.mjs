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

function countOccurrences(haystack, needle) {
  return haystack.split(needle).length - 1;
}

function parseSheetBoxes(html) {
  return html.split('<section class="sure-document__sheet"').slice(1).map((sheet) => {
    const boxes = [];
    const re = /style="position:absolute;left:([0-9.]+)pt;top:([0-9.]+)pt;width:([0-9.]+)pt;height:([0-9.]+)pt;/g;
    let match;
    while ((match = re.exec(sheet)) !== null) {
      boxes.push({
        left: Number(match[1]),
        top: Number(match[2]),
        width: Number(match[3]),
        height: Number(match[4]),
      });
    }
    return { sheet, boxes };
  });
}

function assertBoxesWithinPrintableFrame(parsed) {
  for (const [sheetIndex, { boxes }] of parsed.entries()) {
    assert.ok(boxes.length > 0, `sheet ${sheetIndex + 1} has no absolute body boxes`);
    for (const box of boxes) {
      assert.ok(box.left >= 36 - 1e-6, `sheet ${sheetIndex + 1} box left ${box.left} outside left margin`);
      assert.ok(box.left + box.width <= 576 + 1e-6, `sheet ${sheetIndex + 1} box right ${box.left + box.width} outside body width`);
      assert.ok(box.top >= 72 - 1e-6, `sheet ${sheetIndex + 1} box top ${box.top} intrudes into running header band`);
      assert.ok(box.top <= 700 + 1e-6, `sheet ${sheetIndex + 1} box top ${box.top} reaches footer band`);
      assert.ok(box.top + box.height <= 722 + 1e-6, `sheet ${sheetIndex + 1} box bottom ${box.top + box.height} overlaps footer band`);
    }
    for (let i = 0; i < boxes.length; i += 1) {
      for (let j = i + 1; j < boxes.length; j += 1) {
        const a = boxes[i];
        const b = boxes[j];
        const overlapX = Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left);
        const overlapY = Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top);
        assert.ok(
          overlapX <= 0.01 || overlapY <= 0.01,
          `sheet ${sheetIndex + 1} boxes overlap by ${overlapX.toFixed(1)}x${overlapY.toFixed(1)}pt: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`,
        );
      }
    }
  }
}

function multipagePayload(lineCount = 40) {
  const payload = clone();
  payload.lines = Array.from({ length: lineCount }, (_, index) => ({
    lineNo: index,
    description: `Line ${index + 1}`,
    quantity: { num: "3", denom: "2" },
    unitPrice: { num: "25", denom: "1" },
    amount: { num: "75", denom: "2" },
    taxCode: null,
    taxAmount: { num: "0", denom: "1" },
  }));
  payload.totals = {
    subtotal: { num: String(lineCount * 75 / 2), denom: "1" },
    tax: { num: "0", denom: "1" },
    total: { num: String(lineCount * 75 / 2), denom: "1" },
    paid: { num: "0", denom: "1" },
    balanceDue: { num: String(lineCount * 75 / 2), denom: "1" },
  };
  return payload;
}

test("invoice document: running header renders on every page, page-1 brand block starts at body origin, and notes are not duplicated", () => {
  const single = renderInvoiceDocumentPayload(clone(), { format: "html" });
  assert.equal(single.sheetCount, 1);
  const singleSheets = single.html.split('<section class="sure-document__sheet"').slice(1);
  assert.equal(singleSheets.length, 1);
  const firstSheet = singleSheets[0];
  assert.match(firstSheet, /sure-document__header/, "page 1 must render the running header");
  assert.match(firstSheet, /<div class="sure-document__zone">Invoice<\/div>/);
  assert.match(firstSheet, /sure-document__zone--center">Example Company<\/div>/);
  assert.match(firstSheet, /sure-document__zone--right">INV-1001<\/div>/);
  assert.match(firstSheet, /sure-document__footer/);
  assert.match(firstSheet, /<span class="sure-document__page">Page 1 of 1<\/span>/);
  const footerMarkup = firstSheet.slice(firstSheet.indexOf('<div class="sure-document__footer">'));
  assert.doesNotMatch(footerMarkup, /Synthetic demo data|Net 30|Demo only/, "footer furniture must not duplicate the last-page notes");
  for (const note of [
    fixture.payload.branding.paymentInstructions,
    fixture.payload.branding.invoiceTerms,
    fixture.payload.branding.invoiceFooter,
  ]) {
    assert.equal(countOccurrences(single.html, note), 1, `note should render exactly once: ${note}`);
  }
  const singleParsed = parseSheetBoxes(single.html);
  assertBoxesWithinPrintableFrame(singleParsed);
  assert.equal(singleParsed[0].boxes[0].top, 72, "page-1 brand block must start at the body origin below the running header");

  const multi = renderInvoiceDocumentPayload(multipagePayload(40), { format: "html" });
  assert.equal(multi.sheetCount, 2, "40 compact line items should still fit in two pages");
  const sheets = multi.html.split('<section class="sure-document__sheet"').slice(1);
  assert.equal(sheets.length, 2);
  for (const [index, sheet] of sheets.entries()) {
    assert.match(sheet, /sure-document__header/, `page ${index + 1} must render the running header`);
    assert.match(sheet, /<div class="sure-document__zone">Invoice<\/div>/);
    assert.match(sheet, /sure-document__zone--center">Example Company<\/div>/);
    assert.match(sheet, /sure-document__zone--right">INV-1001<\/div>/);
  }
  assert.match(sheets[0], /Page 1 of 2/);
  assert.match(sheets[1], /Page 2 of 2/);
  for (const note of [
    fixture.payload.branding.paymentInstructions,
    fixture.payload.branding.invoiceTerms,
    fixture.payload.branding.invoiceFooter,
  ]) {
    assert.equal(countOccurrences(multi.html, note), 1, `multi-page note should render exactly once: ${note}`);
  }
  const multiParsed = parseSheetBoxes(multi.html);
  assertBoxesWithinPrintableFrame(multiParsed);
  assert.equal(multiParsed[0].boxes[0].top, 72, "multi-page page 1 brand block must start below the header");
  assert.equal(multiParsed[1].boxes[0].top, 72, "continuation table must start below the header");

  const creditPayload = clone();
  creditPayload.documentType = "credit_note";
  creditPayload.documentTitle = "Credit Note";
  const credit = renderInvoiceDocumentPayload(creditPayload, { format: "html" });
  assertBoxesWithinPrintableFrame(parseSheetBoxes(credit.html));
  assert.match(credit.html, /Credit Total/);
  assert.match(credit.html, /Credit Remaining/);
  assert.match(credit.html, /-1,737\.00/);

  const voidedPayload = clone();
  voidedPayload.status = "voided";
  const voided = renderInvoiceDocumentPayload(voidedPayload, { format: "html" });
  assertBoxesWithinPrintableFrame(parseSheetBoxes(voided.html));
  assert.match(voided.html, /VOIDED/);
  assert.equal(countOccurrences(voided.html, "VOIDED — this document is void and no amount is due."), 1);
  const voidedFooter = voided.html.slice(voided.html.indexOf('<div class="sure-document__footer">'));
  assert.doesNotMatch(voidedFooter, /VOIDED/);
});

test("invoice document: long branding, notes, bill-to fields and wordmark fallback stay legible inside bounds without overlaps", () => {
  const payload = clone();
  payload.branding.displayName =
    "The Extremely Long Example Company Name for International Consulting, Training and Advisory Services";
  payload.branding.legalName =
    "The Extremely Long Example Company Name for International Consulting, Training and Advisory Services Limited Liability Company";
  payload.branding.addressLines = [
    "12345 Very Long Synthetic Boulevard Avenue Suite 9876, Building C, Floor 12",
    "Demo City With A Long Name, ST 00000",
    "Additional Registered Office Line One",
    "Additional Registered Office Line Two",
    "Additional Registered Office Line Three",
    "Additional Registered Office Line Four",
  ];
  const at = String.fromCharCode(64);
  payload.branding.email = ["very.long.billing.department.address", "example.invalid"].join(at);
  payload.branding.phone = "+1-555-0100 extension 12345";
  payload.branding.website = "https://a-long-subdomain-for-demonstration.example.invalid/billing/documents";
  payload.branding.taxId = "00-0000000-EXTENDED-TAX-IDENTIFIER";
  const noteText = (prefix) => `${prefix} ${"detail ".repeat(44)}`.trim().slice(0, 280);
  const paymentNote = noteText("PAYMENT-INSTRUCTIONS:");
  const termsNote = noteText("TERMS-AND-CONDITIONS:");
  const footerNote = noteText("DOCUMENT-FOOTER:");
  payload.branding.paymentInstructions = paymentNote;
  payload.branding.invoiceTerms = termsNote;
  payload.branding.invoiceFooter = footerNote;
  payload.memo =
    "A deliberately long memo line that should wrap across multiple lines without colliding with the table, the bill-to block, or the totals section on the invoice document.";
  payload.billTo.name = "Acme Example LLC With A Very Long Customer Name For Layout Verification";
  payload.billTo.address = "100 Synthetic Way, Building 8, Suite 400, Demo City, ST 00000, United States of America";
  payload.billTo.email = ["very.long.billing.contact.address", "example.invalid"].join(at);

  const withLogo = renderInvoiceDocumentPayload(payload, { format: "html" });
  assert.equal(withLogo.guardStatus, "passed");
  assert.match(withLogo.html, /<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(withLogo.html, /sure-document__zone--center">The Extremely Long Example Company Name/);
  const parsedLogo = parseSheetBoxes(withLogo.html);
  assertBoxesWithinPrintableFrame(parsedLogo);
  for (const note of [paymentNote, termsNote, footerNote]) {
    assert.equal(countOccurrences(withLogo.html, note), 1, "long note should render once and not be duplicated in the footer");
  }
  const logoFooter = withLogo.html.slice(withLogo.html.indexOf('<div class="sure-document__footer">'));
  assert.doesNotMatch(logoFooter, /DOCUMENT-FOOTER|TERMS-AND-CONDITIONS|PAYMENT-INSTRUCTIONS/);

  const noLogoPayload = clone();
  Object.assign(noLogoPayload.branding, payload.branding, { logoSvg: null, logoSha256: null, logoAlt: null });
  noLogoPayload.memo = payload.memo;
  noLogoPayload.billTo = payload.billTo;
  const wordmark = renderInvoiceDocumentPayload(noLogoPayload, { format: "html" });
  assert.equal(wordmark.guardStatus, "passed");
  assert.doesNotMatch(wordmark.html, /<svg\b/i);
  assert.doesNotMatch(wordmark.html, /<img\b/i);
  assert.match(wordmark.html, /The Extremely Long Example Company Name/);
  assertBoxesWithinPrintableFrame(parseSheetBoxes(wordmark.html));
  for (const note of [paymentNote, termsNote, footerNote]) {
    assert.equal(countOccurrences(wordmark.html, note), 1, "long wordmark note should render exactly once");
  }
});
