// SPDX-License-Identifier: MIT
// Report rational adapter: canonical arbitrary-precision math, rounding and
// digit grouping live in @shing.wong/sure-accounting-model. This file keeps
// only ReportError translation and report-specific display formatting.

import {
  absBigInt as canonicalAbsBigInt,
  addRationalUnbounded,
  compareRationalUnbounded,
  divRationalUnbounded,
  gcd as canonicalGcd,
  groupIntegerDigits,
  lcm as canonicalLcm,
  mulRationalUnbounded,
  negRational,
  normalizeRationalUnbounded,
  roundHalfAwayFromZeroInteger,
  subRationalUnbounded,
  type RationalAmount,
} from "@shing.wong/sure-accounting-model";
import { ReportError } from "./errors.js";

export interface Rat extends RationalAmount {}
export interface RationalWire {
  num: string;
  denom: string;
}

export const ZERO: Rat = { num: 0n, denom: 1n };
export const abs = canonicalAbsBigInt;
export const gcd = canonicalGcd;
export const lcm = canonicalLcm;

function normalize(value: Rat): Rat {
  return normalizeRationalUnbounded(value);
}

export function rat(num: bigint | string | number, denom: bigint | string | number = 1n): Rat {
  return normalize({ num: BigInt(num), denom: BigInt(denom) });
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
  const normalized = normalize(value);
  return { num: normalized.num.toString(), denom: normalized.denom.toString() };
}

export function add(a: Rat, b: Rat): Rat {
  return normalize(addRationalUnbounded(a, b));
}

export function sub(a: Rat, b: Rat): Rat {
  return normalize(subRationalUnbounded(a, b));
}

export function neg(a: Rat): Rat {
  return negRational(a);
}

export function mul(a: Rat, b: Rat): Rat {
  return normalize(mulRationalUnbounded(a, b));
}

export function isZero(value: Rat): boolean {
  return value.num === 0n;
}

export function compare(a: Rat, b: Rat): -1 | 0 | 1 {
  return compareRationalUnbounded(a, b);
}

export function sum(values: readonly Rat[]): Rat {
  let total = ZERO;
  for (const value of values) total = add(total, value);
  return total;
}

export interface FormatAmountOptions {
  grouping?: boolean;
  accounting?: boolean;
  /** Prefix negative sign even when accounting is true (used for CSV). */
  forceMinus?: boolean;
}

/** Deterministically round half-away-from-zero to fixed decimal places. */
export function formatAmount(value: Rat, decimals: number, options: FormatAmountOptions = {}): string {
  const normalized = normalize(value);
  const negative = normalized.num < 0n;
  const magnitude = negative ? -normalized.num : normalized.num;
  const factor = 10n ** BigInt(Math.max(0, decimals));
  const quotient = roundHalfAwayFromZeroInteger(magnitude * factor, normalized.denom);
  if (quotient === 0n) return decimals > 0 ? `0.${"0".repeat(decimals)}` : "0";
  const digits = quotient.toString().padStart(decimals + 1, "0");
  const wholeRaw = decimals > 0 ? digits.slice(0, -decimals) : digits;
  const fraction = decimals > 0 ? digits.slice(-decimals) : "";
  const whole = options.grouping === true ? groupIntegerDigits(wholeRaw) : wholeRaw;
  const body = decimals > 0 ? `${whole}.${fraction}` : whole;
  if (!negative) return body;
  if (options.accounting === true && options.forceMinus !== true) return `(${body})`;
  return `-${body}`;
}

/** Exact decimal string when terminating; otherwise a slash rational label. */
export function formatRationalLabel(value: Rat): string {
  const normalized = normalize(value);
  if (normalized.denom === 1n) return normalized.num.toString();
  return `${normalized.num}/${normalized.denom}`;
}

export function scaleToInteger(value: Rat, scale: bigint): bigint {
  const normalized = normalize(value);
  if (scale % normalized.denom !== 0n) {
    throw new RangeError("scale does not cover denominator");
  }
  return normalized.num * (scale / normalized.denom);
}

export { divRationalUnbounded as divideUnbounded };
