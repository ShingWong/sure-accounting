// SPDX-License-Identifier: MIT
// Deterministic report presentation helpers: exact decimal formatting,
// closed-grammar guard scaling, CSV serialization, and the standalone HTML
// document shell around sure-document's @page projection.

import { compose } from "@shing.wong/sure-ui/compose";
import { ReportError } from "./errors.js";
import { formatAmount, lcm, type Rat } from "./rational.js";
import type { ReportColumn } from "./types.js";

export const REPORT_THEME = "nord";

/** Print/document CSS from sure-ui (single source of truth for classes). */
export const REPORT_CSS = compose({
  theme: REPORT_THEME,
  components: ["buttons", "document", "figure", "form", "regions", "table"],
  mobile: false,
});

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

/**
 * The host supplies sure-ui's compiled document/table CSS. Inject it into the
 * stylesheet emitted by sure-document (which also owns the @page rule) so the
 * returned HTML stays a pure sure-document projection with no hand-built markup.
 */
export function attachReportStylesheet(documentHtml: string): string {
  const marker = "<style>";
  const at = documentHtml.indexOf(marker);
  if (at === -1) return `<style>${REPORT_CSS}</style>\n${documentHtml}`;
  return `${REPORT_CSS}${documentHtml.slice(at + marker.length)}`;
}

export function csvCell(value: unknown): string {
  const text = value === null || value === undefined ? "" : String(value);
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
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
 * Convert exact rationals into integers on a common scale so closed-grammar
 * guard arithmetic (JavaScript numbers inside sure-document) remains exact.
 * Refuses to guess if any scaled value would lose integer precision.
 */
export function createGuardScaler(values: readonly Rat[]): GuardScaler {
  let scale = 1n;
  for (const value of values) {
    if (value.denom <= 0n) {
      throw new ReportError("E_REPORT_NUMERIC", "report rational has a non-positive denominator");
    }
    scale = lcm(scale, value.denom);
  }
  const cache = new Map<string, number>();
  return {
    scale,
    scaleOf(value: Rat): number {
      const key = `${value.num}/${value.denom}`;
      const cached = cache.get(key);
      if (cached !== undefined) return cached;
      if (scale % value.denom !== 0n) {
        throw new ReportError("E_REPORT_NUMERIC", "guard scale does not cover rational denominator");
      }
      const scaled = value.num * (scale / value.denom);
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
