// SPDX-License-Identifier: MIT
// Exact arbitrary-precision rational helpers for report aggregation and
// deterministic decimal formatting. No floating point is used for ledger
// balances, report totals, CSV cells or exact JSON values.

import { ReportError } from "./errors.js";

export interface Rat {
  num: bigint;
  denom: bigint;
}

export interface RationalWire {
  num: string;
  denom: string;
}

export const ZERO: Rat = { num: 0n, denom: 1n };

function abs(value: bigint): bigint {
  return value < 0n ? -value : value;
}

export function gcd(a: bigint, b: bigint): bigint {
  let x = abs(a);
  let y = abs(b);
  while (y !== 0n) {
    const next = x % y;
    x = y;
    y = next;
  }
  return x === 0n ? 1n : x;
}

export function lcm(a: bigint, b: bigint): bigint {
  if (a === 0n || b === 0n) return 0n;
  return abs((a / gcd(a, b)) * b);
}

export function rat(num: bigint | string | number, denom: bigint | string | number = 1n): Rat {
  let n = typeof num === "bigint" ? num : typeof num === "number" ? BigInt(num) : BigInt(num);
  let d = typeof denom === "bigint" ? denom : typeof denom === "number" ? BigInt(denom) : BigInt(denom);
  if (d === 0n) throw new RangeError("E_NUMERIC_OVERFLOW: zero denominator");
  if (d < 0n) {
    n = -n;
    d = -d;
  }
  if (n === 0n) return ZERO;
  const g = gcd(n, d);
  return { num: n / g, denom: d / g };
}

export function ratFromWire(value: RationalWire): Rat {
  if (
    !value ||
    typeof value !== "object" ||
    typeof value.num !== "string" ||
    typeof value.denom !== "string" ||
    !/^-?\d+$/.test(value.num.trim()) ||
    !/^-?\d+$/.test(value.denom.trim())
  ) {
    throw new ReportError("E_REPORT_NUMERIC", "malformed rational wire value");
  }
  try {
    const parsed = rat(value.num.trim(), value.denom.trim());
    if (parsed.denom <= 0n) {
      throw new ReportError("E_REPORT_NUMERIC", "report rational has a non-positive denominator");
    }
    return parsed;
  } catch (error) {
    if (error instanceof ReportError) throw error;
    throw new ReportError("E_REPORT_NUMERIC", "malformed rational wire value", {
      num: value.num,
      denom: value.denom,
    });
  }
}

export function ratToWire(value: Rat): RationalWire {
  const normalized = rat(value.num, value.denom);
  return { num: normalized.num.toString(), denom: normalized.denom.toString() };
}

export function add(a: Rat, b: Rat): Rat {
  return rat(a.num * b.denom + b.num * a.denom, a.denom * b.denom);
}

export function sub(a: Rat, b: Rat): Rat {
  return add(a, { num: -b.num, denom: b.denom });
}

export function neg(a: Rat): Rat {
  return { num: -a.num, denom: a.denom };
}

export function mul(a: Rat, b: Rat): Rat {
  return rat(a.num * b.num, a.denom * b.denom);
}

export function isZero(value: Rat): boolean {
  return value.num === 0n;
}

export function compare(a: Rat, b: Rat): -1 | 0 | 1 {
  const lhs = a.num * b.denom;
  const rhs = b.num * a.denom;
  return lhs < rhs ? -1 : lhs > rhs ? 1 : 0;
}

export function sum(values: readonly Rat[]): Rat {
  let total = ZERO;
  for (const value of values) total = add(total, value);
  return total;
}

function groupDigits(digits: string): string {
  let out = "";
  for (let index = 0; index < digits.length; index += 1) {
    if (index > 0 && (digits.length - index) % 3 === 0) out += ",";
    out += digits[index];
  }
  return out;
}

export interface FormatAmountOptions {
  grouping?: boolean;
  accounting?: boolean;
  /** Prefix negative sign even when accounting is true (used for CSV). */
  forceMinus?: boolean;
}

/** Deterministically round half-away-from-zero to fixed decimal places. */
export function formatAmount(value: Rat, decimals: number, options: FormatAmountOptions = {}): string {
  const normalized = rat(value.num, value.denom);
  const negative = normalized.num < 0n;
  const magnitude = negative ? -normalized.num : normalized.num;
  const factor = 10n ** BigInt(Math.max(0, decimals));
  const scaled = magnitude * factor;
  let quotient = scaled / normalized.denom;
  const remainder = scaled % normalized.denom;
  if (remainder * 2n >= normalized.denom) quotient += 1n;
  if (quotient === 0n) return decimals > 0 ? `0.${"0".repeat(decimals)}` : "0";
  const digits = quotient.toString().padStart(decimals + 1, "0");
  const wholeRaw = decimals > 0 ? digits.slice(0, -decimals) : digits;
  const fraction = decimals > 0 ? digits.slice(-decimals) : "";
  const whole = options.grouping === true ? groupDigits(wholeRaw) : wholeRaw;
  const body = decimals > 0 ? `${whole}.${fraction}` : whole;
  if (!negative) return body;
  if (options.accounting === true && options.forceMinus !== true) return `(${body})`;
  return `-${body}`;
}

/** Exact decimal string when terminating; otherwise a slash rational label. */
export function formatRationalLabel(value: Rat): string {
  const normalized = rat(value.num, value.denom);
  if (normalized.denom === 1n) return normalized.num.toString();
  return `${normalized.num}/${normalized.denom}`;
}

export function scaleToInteger(value: Rat, scale: bigint): bigint {
  const normalized = rat(value.num, value.denom);
  if (scale % normalized.denom !== 0n) {
    throw new RangeError("scale does not cover denominator");
  }
  return normalized.num * (scale / normalized.denom);
}
