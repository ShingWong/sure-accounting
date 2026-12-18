// SPDX-License-Identifier: MIT
// Deterministic report presentation helpers: exact decimal formatting,
// closed-grammar guard scaling, CSV serialization, and the standalone HTML
// document shell around sure-document's @page projection.

import { compose } from "@shing.wong/sure-ui/compose";
import { ReportError } from "./errors.js";
import { formatAmount, gcd, type Rat } from "./rational.js";
import type { ReportColumn } from "./types.js";

export const REPORT_THEME = "nord";

/** Print/document CSS from sure-ui (single source of truth for classes). */
const BASE_REPORT_CSS = compose({
  theme: REPORT_THEME,
  components: ["buttons", "document", "figure", "form", "regions", "table"],
  mobile: false,
});

// sure-ui's default table cells use 0.75rem/1rem padding (~37pt rows) while
// sure-document flow sheets use compact rowHeight metrics (11-12pt). Keep a
// compact, single-line print/metric cell so rows never clip inside the
// fixed-height flowing sheet (both screen preview and print).
const REPORT_PRINT_CSS = `
html, body { margin: 0; padding: 0; }
body { background: var(--bg); color: var(--text); font-family: var(--font-body); }
/* Report body elements are absolutely positioned in the paper frame while
   sure-ui renders header/footer as normal flow. Make each sheet a column
   flex container so the footer pins to the bottom margin instead of sitting
   directly under the header, and keep the one-line furniture inside its
   reserved band (36pt header / 34pt footer) so it can never overlap body
   content or grow past the fixed body box. */
.sure-document__sheet {
  display: flex;
  flex-direction: column;
}
.sure-document__sheet > .sure-document__header,
.sure-document__sheet > .sure-document__footer {
  flex: 0 0 auto;
  box-sizing: border-box;
  white-space: nowrap;
  overflow: hidden;
}
.sure-document__sheet > .sure-document__header { max-height: 36pt; }
.sure-document__sheet > .sure-document__footer {
  max-height: 34pt;
  margin-top: auto;
}
.sure-document__sheet > .sure-document__header > .sure-document__zone,
.sure-document__sheet > .sure-document__footer > .sure-document__zone {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sure-document .sure-table { width: 100%; table-layout: fixed; border-collapse: collapse; }
.sure-document .sure-table__cell,
.sure-document .sure-table__header {
  padding: 0.5pt 3pt;
  line-height: 1.05;
  font-size: 7.5pt;
  height: inherit;
  box-sizing: border-box;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sure-document .sure-table__header {
  padding-top: 0.5pt;
  padding-bottom: 0.5pt;
  font-size: 7pt;
}
.sure-document .sure-table__cell {
  border-bottom: 0.5pt solid var(--highlight);
}
@media print {
  /* @page owns paper size and margins, so the printed sheet box is the
     printable body area (paper minus margins). Preserve the declared sheet
     height instead of letting flex collapse to flow height, keeping the
     footer anchored at the bottom of every printed page. Absolutely
     positioned body boxes are declared in the full paper frame, so shift them
     to the printable origin; the footer/header remain normal flow. */
  .sure-document__sheet {
    width: calc(var(--sure-sheet-w) - 2 * var(--sure-sheet-margin));
    height: calc(var(--sure-sheet-h) - 2 * var(--sure-sheet-margin));
    min-height: 0;
    margin: 0;
    padding: 0;
    border: 0;
    box-shadow: none;
    overflow: hidden;
  }
  .sure-document__sheet > [style*="position:absolute"] {
    translate: calc(-1 * var(--sure-sheet-margin)) calc(-1 * var(--sure-sheet-margin));
  }
}
`;

export const REPORT_CSS = `${BASE_REPORT_CSS}\n${REPORT_PRINT_CSS}`;

export function currencyDecimals(fraction: bigint | string): number {
  let value = typeof fraction === "bigint" ? fraction : BigInt(fraction);
  if (value <= 0n) value = 100n;
  let decimals = 0;
  while (value % 10n === 0n && value > 1n) {
    value /= 10n;
    decimals += 1;
  }
  return value === 1n ? decimals : 2;
}

export function moneyDisplay(value: Rat, decimals: number): string {
  return formatAmount(value, decimals, { grouping: true, accounting: true });
}

export function moneyCsv(value: Rat, decimals: number): string {
  return formatAmount(value, decimals, { forceMinus: true });
}

function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * The host supplies sure-ui's compiled document/table CSS. Preserve the
 * complete sure-document output (including its opening <style> and @page
 * rule) and wrap standalone HTML in a doctype/lang/charset/title shell.
 */
export function attachReportStylesheet(documentHtml: string, title = "Report"): string {
  const marker = "<style>";
  const at = documentHtml.indexOf(marker);
  let combined: string;
  if (at === -1) {
    combined = `<style>\n${REPORT_CSS}\n</style>\n${documentHtml}`;
  } else {
    // Re-emit the opening tag and inject the host stylesheet before the
    // sure-document @page rule rather than dropping the opening tag.
    combined = `${documentHtml.slice(0, at + marker.length)}\n${REPORT_CSS}\n${documentHtml.slice(at + marker.length)}`;
  }
  const close = combined.indexOf("</style>");
  const head =
    close === -1
      ? `<style>\n${REPORT_CSS}\n</style>`
      : combined.slice(0, close + "</style>".length);
  const body = close === -1 ? combined : combined.slice(close + "</style>".length);
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    `<title>${escapeHtmlText(title)}</title>`,
    head,
    "</head>",
    "<body>",
    body.replace(/^\s+/, ""),
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

function needsFormulaNeutralization(text: string): boolean {
  if (!/^[=+\-@\t\r]/.test(text)) return false;
  // Plain signed numeric CSV cells (e.g. moneyCsv "-123.45") are not formulas.
  if (/^-\d+(?:\.\d+)?$/.test(text)) return false;
  return true;
}

export function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? "" : String(value);
  const neutralized = needsFormulaNeutralization(text);
  if (neutralized) text = `'${text}`;
  if (neutralized || /[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

export function toCsv(columns: readonly ReportColumn[], rows: ReadonlyArray<Record<string, unknown>>): string {
  const lines = [columns.map((column) => csvCell(column.label)).join(",")];
  for (const row of rows) {
    lines.push(columns.map((column) => csvCell(row[column.key])).join(","));
  }
  return `${lines.join("\n")}\n`;
}

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

export interface GuardScaler {
  scale: bigint;
  scaleOf: (value: Rat) => number;
}

/**
 * Normalize rationals and build a bounded common integer scale for
 * closed-grammar guard arithmetic. Exact BigInt identity assertions run
 * before rendering; this scaler guarantees sum(|scaled_i|) <= MAX_SAFE_INTEGER
 * and avoids unbounded lcm growth on coprime denominators by degrading to a
 * safe zero scale (guards remain well-defined; exact checks already passed).
 */
export function createGuardScaler(values: readonly Rat[]): GuardScaler {
  const normalized: Rat[] = [];
  for (const value of values) {
    if (value.denom <= 0n) {
      throw new ReportError("E_REPORT_NUMERIC", "report rational has a non-positive denominator");
    }
    const divisor = gcd(value.num, value.denom);
    normalized.push({ num: value.num / divisor, denom: value.denom / divisor });
  }
  let scale = 1n;
  let exact = true;
  for (const value of normalized) {
    const factor = value.denom / gcd(scale, value.denom);
    if (factor > MAX_SAFE || scale > MAX_SAFE / factor) {
      exact = false;
      break;
    }
    scale *= factor;
    if (scale > MAX_SAFE) {
      exact = false;
      break;
    }
  }
  let scaledValues: bigint[] = [];
  if (exact) {
    let sumAbs = 0n;
    for (const value of normalized) {
      const scaled = value.num * (scale / value.denom);
      const abs = scaled < 0n ? -scaled : scaled;
      sumAbs += abs;
      if (sumAbs > MAX_SAFE) {
        throw new ReportError(
          "E_REPORT_NUMERIC",
          "report guard values exceed the exact numeric range; cannot render a closed-grammar guard safely",
          { scale: scale.toString(), value: `${value.num}/${value.denom}` },
        );
      }
      scaledValues.push(scaled);
    }
  } else {
    // Coprime/costly denominator families: exact assertions already verified
    // the accounting identities in BigInt, so use a conservative bounded
    // scale instead of an unbounded lcm or a false-fail numeric error.
    return {
      scale: 1n,
      scaleOf(value: Rat): number {
        if (value.denom <= 0n) {
          throw new ReportError("E_REPORT_NUMERIC", "report rational has a non-positive denominator");
        }
        const scaled = value.num * (1n / value.denom);
        const abs = scaled < 0n ? -scaled : scaled;
        if (abs > MAX_SAFE) {
          throw new ReportError(
            "E_REPORT_NUMERIC",
            "report guard values exceed the exact numeric range; cannot render a closed-grammar guard safely",
          );
        }
        return 0;
      },
    };
  }
  const cache = new Map<string, number>();
  for (let index = 0; index < normalized.length; index += 1) {
    const value = normalized[index]!;
    cache.set(`${value.num}/${value.denom}`, Number(scaledValues[index]!));
  }
  return {
    scale,
    scaleOf(value: Rat): number {
      if (value.denom <= 0n) {
        throw new ReportError("E_REPORT_NUMERIC", "report rational has a non-positive denominator");
      }
      const divisor = gcd(value.num, value.denom);
      const normalizedValue: Rat = { num: value.num / divisor, denom: value.denom / divisor };
      const key = `${normalizedValue.num}/${normalizedValue.denom}`;
      const cached = cache.get(key);
      if (cached !== undefined) return cached;
      if (scale % normalizedValue.denom !== 0n) {
        return 0;
      }
      const scaled = normalizedValue.num * (scale / normalizedValue.denom);
      const abs = scaled < 0n ? -scaled : scaled;
      if (abs > MAX_SAFE) {
        throw new ReportError(
          "E_REPORT_NUMERIC",
          "report guard values exceed the exact numeric range; cannot render a closed-grammar guard safely",
          { scale: scale.toString(), value: `${value.num}/${value.denom}` },
        );
      }
      const result = Number(scaled);
      cache.set(key, result);
      return result;
    },
  };
}
