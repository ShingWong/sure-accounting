// SPDX-License-Identifier: MIT
// Exact BigInt rational helpers for client-side validation and previews.
// Parsing, normalization, gcd and rounding compose on the canonical pure-model
// implementation; this module only preserves the legacy {n,d} UI shape and
// bounded wire parsing that returns RAT_ZERO on malformed server data.

import {
  addRationalUnbounded,
  compareRationalUnbounded,
  divRationalUnbounded,
  gcd as canonicalGcd,
  mulRationalUnbounded,
  negRational,
  normalizeRationalUnbounded,
  parseRationalUnbounded,
  roundHalfAwayFromZeroInteger,
  subRationalUnbounded,
  type RationalAmount,
} from "@shing.wong/sure-accounting-model/rational";
import type { RationalWire } from "./helpers.ts";

export interface Rat {
  n: bigint;
  d: bigint;
}

export function rat(n: bigint, d: bigint = 1n): Rat {
  if (d === 0n) throw new Error("rational denominator must not be zero");
  let num = n;
  let den = d;
  if (den < 0n) {
    num = -num;
    den = -den;
  }
  const out = normalizeRationalUnbounded({ num, denom: den });
  return { n: out.num, d: out.denom };
}

function fromAmount(value: RationalAmount): Rat {
  return { n: value.num, d: value.denom };
}

export const RAT_ZERO: Rat = { n: 0n, d: 1n };
export const RAT_ONE: Rat = { n: 1n, d: 1n };

function safeBigInt(text: unknown): bigint | null {
  if (typeof text === "bigint") return text;
  if (typeof text === "number" && Number.isSafeInteger(text)) return BigInt(text);
  const raw = String(text ?? "").trim();
  if (!/^-?\d+$/.test(raw)) return null;
  const digits = raw.startsWith("-") ? raw.slice(1) : raw;
  if (digits.length > 128) return null;
  try {
    return parseRationalUnbounded(raw).num;
  } catch {
    return null;
  }
}

export function ratFromWire(value: RationalWire | { n: bigint; d: bigint } | null | undefined): Rat {
  if (!value || typeof value !== "object") return RAT_ZERO;
  try {
    if ("n" in value && "d" in value) {
      const n = safeBigInt((value as { n: unknown }).n);
      const d = safeBigInt((value as { d: unknown }).d);
      if (n === null || d === null) return RAT_ZERO;
      return rat(n, d);
    }
    const n = safeBigInt((value as RationalWire).num);
    const d = safeBigInt((value as RationalWire).denom);
    if (n === null || d === null) return RAT_ZERO;
    return rat(n, d);
  } catch {
    return RAT_ZERO;
  }
}

export function wireOf(value: Rat): RationalWire {
  const normalized = normalizeRationalUnbounded({ num: value.n, denom: value.d });
  return { num: normalized.num.toString(), denom: normalized.denom.toString() };
}

export function parseDecimal(text: string | number | bigint | null | undefined): Rat | null {
  if (text === null || text === undefined) return RAT_ZERO;
  const raw = typeof text === "string" ? text.trim() : String(text);
  if (raw === "") return RAT_ZERO;
  if (/^[+-]?\d+$/.test(raw)) {
    if (raw.replace(/^[+-]/, "").length > 128) return null;
  } else if (/^[+-]?(?:\d+\.\d*|\.\d+)$/.test(raw)) {
    const unsigned = raw.replace(/^[+-]/, "");
    const [whole, fraction = ""] = unsigned.split(".");
    if ((whole ?? "").length + fraction.length > 128) return null;
  } else {
    const slash = /^([+-]?\d+)\s*\/\s*([+-]?\d+)$/.exec(raw);
    if (!slash) return null;
    if (
      slash[1]!.replace(/^[+-]/, "").length > 128 ||
      slash[2]!.replace(/^[+-]/, "").length > 128
    ) {
      return null;
    }
  }
  try {
    return fromAmount(parseRationalUnbounded(raw));
  } catch {
    return null;
  }
}

export function addRat(left: Rat, right: Rat): Rat {
  return fromAmount(addRationalUnbounded({ num: left.n, denom: left.d }, { num: right.n, denom: right.d }));
}

export function subRat(left: Rat, right: Rat): Rat {
  return fromAmount(subRationalUnbounded({ num: left.n, denom: left.d }, { num: right.n, denom: right.d }));
}

export function mulRat(left: Rat, right: Rat): Rat {
  return fromAmount(mulRationalUnbounded({ num: left.n, denom: left.d }, { num: right.n, denom: right.d }));
}

export function divRat(left: Rat, right: Rat): Rat | null {
  if (right.n === 0n) return null;
  return fromAmount(divRationalUnbounded({ num: left.n, denom: left.d }, { num: right.n, denom: right.d }));
}

export function negRat(value: Rat): Rat {
  return fromAmount(negRational({ num: value.n, denom: value.d }));
}

export function compareRat(left: Rat, right: Rat): number {
  return compareRationalUnbounded({ num: left.n, denom: left.d }, { num: right.n, denom: right.d });
}

export function sumRats(values: readonly Rat[]): Rat {
  return fromAmount(
    values.reduce<RationalAmount>(
      (total, value) => addRationalUnbounded(total, { num: value.n, denom: value.d }),
      { num: 0n, denom: 1n },
    ),
  );
}

export function decimalToWire(text: string | number | bigint | null | undefined): RationalWire | null {
  const parsed = parseDecimal(text);
  return parsed ? wireOf(parsed) : null;
}

export function decimalsForFraction(fraction: string | number | undefined | null): number {
  if (fraction === undefined || fraction === null || fraction === "") return 2;
  let factor: bigint;
  try {
    factor = BigInt(String(fraction).trim());
  } catch {
    return 2;
  }
  if (factor < 1n) return 2;
  let decimals = 0;
  let value = factor;
  while (value > 1n) {
    if (value % 10n !== 0n) return 2;
    value /= 10n;
    decimals += 1;
    if (decimals > 18) return 2;
  }
  return decimals;
}

// Keep legacy exported helper semantics (gcd available to callers/tests).
export function gcdRat(left: bigint, right: bigint): bigint {
  return canonicalGcd(left, right);
}

export function formatRatFixed(value: Rat, decimals = 2): string {
  // Existing UI behavior rounds half-away-from-zero for display previews.
  return (() => {
    const normalized = normalizeRationalUnbounded({ num: value.n, denom: value.d });
    const negative = normalized.num < 0n;
    const magnitude = negative ? -normalized.num : normalized.num;
    const places = Math.max(0, Math.min(18, Math.trunc(decimals)));
    const factor = 10n ** BigInt(places);
    const quotient = roundHalfAwayFromZeroInteger(magnitude * factor, normalized.denom);
    if (quotient === 0n) return places > 0 ? `0.${"0".repeat(places)}` : "0";
    const whole = quotient / factor;
    const frac = quotient % factor;
    const fracText = places > 0 ? `.${frac.toString().padStart(places, "0")}` : "";
    return `${negative ? "-" : ""}${whole.toString()}${fracText}`;
  })();
}

export function formatRat(value: Rat | RationalWire | null | undefined, decimals = 2): string {
  if (!value) return formatRatFixed(RAT_ZERO, decimals);
  return formatRatFixed("n" in value && "d" in value ? value : ratFromWire(value), decimals);
}
