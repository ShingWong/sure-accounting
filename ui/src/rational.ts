// SPDX-License-Identifier: MIT
// Exact BigInt rational helpers for client-side validation and previews.
// Monetary math never uses floating point; server responses remain the
// authoritative totals and are compared against these exact values.

import type { RationalWire } from "./helpers.ts";

export interface Rat {
  n: bigint;
  d: bigint;
}

function gcd(left: bigint, right: bigint): bigint {
  let a = left < 0n ? -left : left;
  let b = right < 0n ? -right : right;
  while (b !== 0n) {
    const next = a % b;
    a = b;
    b = next;
  }
  return a === 0n ? 1n : a;
}

export function rat(n: bigint, d: bigint = 1n): Rat {
  if (d === 0n) throw new Error("rational denominator must not be zero");
  let num = n;
  let den = d;
  if (den < 0n) {
    num = -num;
    den = -den;
  }
  if (num === 0n) return { n: 0n, d: 1n };
  const divisor = gcd(num, den);
  return { n: num / divisor, d: den / divisor };
}

export const RAT_ZERO: Rat = { n: 0n, d: 1n };
export const RAT_ONE: Rat = { n: 1n, d: 1n };

function safeBigInt(text: unknown, label: string): bigint | null {
  if (typeof text === "bigint") return text;
  if (typeof text === "number" && Number.isSafeInteger(text)) return BigInt(text);
  const raw = String(text ?? "").trim();
  if (!/^-?\d+$/.test(raw)) return null;
  const digits = raw.startsWith("-") ? raw.slice(1) : raw;
  if (digits.length > 128) return null;
  try {
    return BigInt(raw);
  } catch {
    return null;
  }
  void label;
}

export function ratFromWire(value: RationalWire | { n: bigint; d: bigint } | null | undefined): Rat {
  if (!value || typeof value !== "object") return RAT_ZERO;
  try {
    if ("n" in value && "d" in value) {
      const n = safeBigInt((value as { n: unknown }).n, "n");
      const d = safeBigInt((value as { d: unknown }).d, "d");
      if (n === null || d === null) return RAT_ZERO;
      return rat(n, d);
    }
    const n = safeBigInt((value as RationalWire).num, "num");
    const d = safeBigInt((value as RationalWire).denom, "denom");
    if (n === null || d === null) return RAT_ZERO;
    return rat(n, d);
  } catch {
    return RAT_ZERO;
  }
}

export function wireOf(value: Rat): RationalWire {
  const normalized = rat(value.n, value.d);
  return { num: normalized.n.toString(), denom: normalized.d.toString() };
}

export function parseDecimal(text: string | number | bigint | null | undefined): Rat | null {
  if (text === null || text === undefined) return RAT_ZERO;
  const raw = typeof text === "string" ? text.trim() : String(text);
  if (raw === "") return RAT_ZERO;
  if (/^[+-]?\d+$/.test(raw)) {
    if (raw.replace(/^[+-]/, "").length > 128) return null;
    try {
      return rat(BigInt(raw));
    } catch {
      return null;
    }
  }
  if (/^[+-]?(?:\d+\.\d*|\.\d+)$/.test(raw)) {
    const negative = raw.startsWith("-");
    const unsigned = raw.replace(/^[+-]/, "");
    const [whole, fraction = ""] = unsigned.split(".");
    if ((whole ?? "").length + fraction.length > 128) return null;
    const digits = `${whole || "0"}${fraction}`;
    try {
      const num = BigInt(digits);
      const denom = 10n ** BigInt(fraction.length);
      return rat(negative ? -num : num, denom);
    } catch {
      return null;
    }
  }
  const slash = /^([+-]?\d+)\s*\/\s*([+-]?\d+)$/.exec(raw);
  if (slash) {
    if (slash[1]!.replace(/^[+-]/, "").length > 128 || slash[2]!.replace(/^[+-]/, "").length > 128) return null;
    try {
      return rat(BigInt(slash[1]!), BigInt(slash[2]!));
    } catch {
      return null;
    }
  }
  return null;
}

export function addRat(left: Rat, right: Rat): Rat {
  return rat(left.n * right.d + right.n * left.d, left.d * right.d);
}

export function subRat(left: Rat, right: Rat): Rat {
  return rat(left.n * right.d - right.n * left.d, left.d * right.d);
}

export function mulRat(left: Rat, right: Rat): Rat {
  return rat(left.n * right.n, left.d * right.d);
}

export function divRat(left: Rat, right: Rat): Rat | null {
  if (right.n === 0n) return null;
  return rat(left.n * right.d, left.d * right.n);
}

export function negRat(value: Rat): Rat {
  return rat(-value.n, value.d);
}

export function compareRat(left: Rat, right: Rat): number {
  const a = left.n * right.d;
  const b = right.n * left.d;
  return a === b ? 0 : a < b ? -1 : 1;
}

export function sumRats(values: readonly Rat[]): Rat {
  return values.reduce<Rat>((total, value) => addRat(total, value), RAT_ZERO);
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

export function formatRatFixed(value: Rat, decimals = 2): string {
  const normalized = rat(value.n, value.d);
  const negative = normalized.n < 0n;
  const abs = negative ? -normalized.n : normalized.n;
  const places = Math.max(0, Math.min(18, Math.trunc(decimals)));
  const factor = 10n ** BigInt(places);
  const scaled = abs * factor;
  let quotient = scaled / normalized.d;
  const remainder = scaled % normalized.d;
  if (remainder * 2n >= normalized.d) quotient += 1n;
  if (quotient === 0n) return places > 0 ? `0.${"0".repeat(places)}` : "0";
  const whole = quotient / factor;
  const frac = quotient % factor;
  const fracText = places > 0 ? `.${frac.toString().padStart(places, "0")}` : "";
  return `${negative ? "-" : ""}${whole.toString()}${fracText}`;
}

export function formatRat(value: Rat | RationalWire | null | undefined, decimals = 2): string {
  if (!value) return formatRatFixed(RAT_ZERO, decimals);
  return formatRatFixed("n" in value && "d" in value ? value : ratFromWire(value), decimals);
}
