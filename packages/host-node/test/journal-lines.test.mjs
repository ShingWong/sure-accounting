// SPDX-License-Identifier: MIT
// Journal split-line composer regressions: totals delegate to the generated
// sure-factor splitTotals with allowRationals:true, while product validation
// keeps rejecting malformed, negative, and double-sided lines. Also guards the
// sure-factor menu SVG allowlist hardening via an on-the-fly generated fixture
// (the product build no longer emits an unused menu client module).

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { journalTotals, validateJournalLines } from "../../../ui/src/journal-lines.ts";
import { splitTotals } from "../../../ui/src/generated/split-line-editor.ts";
import { generateClientComponent } from "@shing.wong/sure-factor";
import { buildSchemaInfo } from "@shing.wong/sure-accounting-model";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, "..", "..", "..");
const ACCOUNTS = new Set(["acc-cash", "acc-revenue"]);

function line(debit = "", credit = "", accountId = "acc-cash", memo = "") {
  return { accountId, memo, debit, credit };
}

test("journal-lines: totals delegate to generated splitTotals with exact rationals", () => {
  const decimal = journalTotals([line("10.00"), line("", "10.00", "acc-revenue")], "USD");
  assert.equal(decimal.valid, true);
  assert.equal(decimal.balanced, true);
  assert.equal(decimal.debit, "10.00");
  assert.equal(decimal.credit, "10.00");
  assert.equal(decimal.difference, "0.00");
  assert.equal(decimal.difference.includes("-0.00"), false);

  const thirds = journalTotals(
    [line("1/3"), line("1/3", "", "acc-cash", "second"), line("1/3", "", "acc-cash", "third"), line("", "1.00", "acc-revenue")],
    "USD",
  );
  assert.equal(thirds.valid, true);
  assert.equal(thirds.balanced, true);
  assert.equal(thirds.debit, "1.00");
  assert.equal(thirds.credit, "1.00");
  assert.equal(thirds.difference, "0.00");

  const unbalanced = journalTotals([line("1/3"), line("", "2/3", "acc-revenue")], "USD");
  assert.equal(unbalanced.valid, true);
  assert.equal(unbalanced.balanced, false);
  assert.equal(unbalanced.difference, "-0.33");

  const kwd = journalTotals([line("1.005"), line("", "1.005", "acc-revenue")], "KWD");
  assert.equal(kwd.valid, true);
  assert.equal(kwd.balanced, true);
  assert.equal(kwd.debit, "1.005");

  const overPrecision = journalTotals([line("1.005"), line("", "1.005", "acc-revenue")], "USD");
  assert.equal(overPrecision.valid, false);
  assert.equal(overPrecision.balanced, false);
  assert.match(overPrecision.errors.join("; "), /more than 2 decimal places/);

  const tinyCreditDifference = journalTotals([line("", "1/1000")], "USD");
  assert.equal(tinyCreditDifference.valid, true);
  assert.equal(tinyCreditDifference.balanced, false);
  assert.equal(tinyCreditDifference.difference, "0.00");
  assert.equal(tinyCreditDifference.difference.includes("-0.00"), false);
});

test("journal-lines: malformed and negative rationals are rejected on the generated path", () => {
  const zeroDenom = journalTotals([line("1/0"), line("", "1/0", "acc-revenue")], "USD");
  assert.equal(zeroDenom.valid, false);
  assert.equal(zeroDenom.balanced, false);
  assert.match(zeroDenom.errors.join("; "), /denominator must not be zero/);

  const negativeRational = journalTotals([line("-1/3"), line("", "1/3", "acc-revenue")], "USD");
  assert.equal(negativeRational.valid, false);
  assert.match(negativeRational.errors.join("; "), /negative fractions are not allowed/);

  const directZeroDenom = splitTotals(
    [{ accountCode: "acc-cash", memo: "", debit: "1/0", credit: "" }],
    { currency: "USD", allowRationals: true },
  );
  assert.equal(directZeroDenom.valid, false);
  assert.match(directZeroDenom.errors.join("; "), /denominator must not be zero/);

  const withoutRationals = splitTotals(
    [{ accountCode: "acc-cash", memo: "", debit: "1/3", credit: "" }],
    { currency: "USD" },
  );
  assert.equal(withoutRationals.valid, false);
  assert.match(withoutRationals.errors.join("; "), /invalid characters/);
});

test("journal-lines: product validation preserves line-level rules", () => {
  assert.deepEqual(validateJournalLines([line("1/3"), line("", "1/3", "acc-revenue")], ACCOUNTS), []);
  assert.deepEqual(validateJournalLines([line("1.005")], ACCOUNTS), []);

  assert.match(
    validateJournalLines([line("1/0")], ACCOUNTS).join("; "),
    /Line 1: debit must be an exact fraction with a non-zero denominator/,
  );
  assert.match(
    validateJournalLines([line("", "1/")], ACCOUNTS).join("; "),
    /Line 1: credit must be an exact fraction with a non-zero denominator/,
  );
  assert.match(validateJournalLines([line("-1/3")], ACCOUNTS).join("; "), /debit must not be negative/);
  assert.match(validateJournalLines([line("", "-1/3")], ACCOUNTS).join("; "), /credit must not be negative/);
  assert.match(validateJournalLines([line("-1.00")], ACCOUNTS).join("; "), /debit must not be negative/);
  assert.match(validateJournalLines([line("", "-1.00")], ACCOUNTS).join("; "), /credit must not be negative/);
  assert.match(validateJournalLines([line("abc")], ACCOUNTS).join("; "), /debit must be an exact decimal/);
  assert.match(validateJournalLines([line("1e3")], ACCOUNTS).join("; "), /debit must be an exact decimal/);
  assert.match(validateJournalLines([line("")], ACCOUNTS).join("; "), /enter a debit or credit amount/);
  assert.match(validateJournalLines([line("1.00", "", "")], ACCOUNTS).join("; "), /choose an account/);
  assert.match(validateJournalLines([line("1.00", "", "missing")], ACCOUNTS).join("; "), /choose an account/);

  const bothSides = validateJournalLines([line("1.00", "1.00")], ACCOUNTS).join("; ");
  assert.match(bothSides, /cannot set both debit and credit/);
  assert.match(bothSides, /from-to must use one side only/);

  const zeroAndNonZero = validateJournalLines([line("0.00", "1.00")], ACCOUNTS).join("; ");
  assert.doesNotMatch(zeroAndNonZero, /cannot set both debit and credit/);
  assert.match(zeroAndNonZero, /from-to must use one side only/);
});

test("journal-lines: source delegates totals without local rational arithmetic", () => {
  const source = readFileSync(resolve(ROOT, "ui", "src", "journal-lines.ts"), "utf8");
  assert.match(source, /export function journalTotals\(/);
  assert.match(source, /splitTotals\(mapped, \{ currency, allowRationals: true \}\)/);
  assert.match(source, /export function validateJournalLines\(/);
  assert.doesNotMatch(source, /parseDecimalToMinor|resolveDecimals|addRat|subRat|formatRatFixed|RAT_ZERO/);
});

test("generated menu fixture: SVG parser hardening allowlists namespace, tags and attributes", () => {
  const full = buildSchemaInfo({ profile: "all" });
  const schema = { tables: full.tables.filter((table) => table.tableName === "accounts"), indexes: [] };
  const output = generateClientComponent(schema, {
    tier: "production",
    component: "horizontal-icon-menu",
    exportName: "Menu",
  });
  const menu = output.module;
  assert.ok(menu.includes("/^\\s*(?:javascript|data|vbscript):/i"));
  assert.ok(!menu.includes("/^s*(?:javascript|data|vbscript):/i"));
  assert.ok(menu.includes("const SVG_NAMESPACE = 'http://www.w3.org/2000/svg'"));
  assert.ok(menu.includes("root.namespaceURI !== SVG_NAMESPACE"));
  assert.ok(menu.includes("node.namespaceURI !== SVG_NAMESPACE"));
  assert.ok(menu.includes("!SVG_ALLOWED_TAGS.has(node.localName)"));
  assert.ok(menu.includes("!SVG_ALLOWED_ATTRIBUTES.has(attr.name)"));
  assert.ok(menu.includes("node.removeAttribute(attr.name)"));
  assert.ok(menu.includes("isUnsafeSvgAttributeValue(attr.value)"));

  const tags = /const SVG_ALLOWED_TAGS = new Set\(\[([^\]]*)\]\)/.exec(menu)?.[1] ?? "";
  for (const allowed of ["svg", "g", "path", "rect", "circle", "title", "desc"]) {
    assert.ok(tags.includes(`'${allowed}'`), `expected SVG tag allowlist to include ${allowed}`);
  }
  for (const blocked of ["style", "use", "image", "script", "foreignObject", "iframe", "a"]) {
    assert.ok(!tags.includes(`'${blocked}'`), `SVG tag allowlist must not include ${blocked}`);
  }

  const attrs = /const SVG_ALLOWED_ATTRIBUTES = new Set\(\[([\s\S]*?)\]\)/.exec(menu)?.[1] ?? "";
  for (const allowed of ["viewBox", "width", "height", "d", "points", "fill", "stroke"]) {
    assert.ok(attrs.includes(`'${allowed}'`), `expected SVG attribute allowlist to include ${allowed}`);
  }
  for (const blocked of ["id", "style", "href", "xlink:href", "onload", "onclick"]) {
    assert.ok(!attrs.includes(`'${blocked}'`), `SVG attribute allowlist must not include ${blocked}`);
  }
  const unsafe = menu.slice(menu.indexOf("function isUnsafeSvgAttributeValue"));
  for (const marker of ["javascript:", "data:", "vbscript:", "url(", "expression(", "@import", ".."]) {
    assert.ok(unsafe.includes(marker), `isUnsafeSvgAttributeValue must reject ${marker}`);
  }
});
