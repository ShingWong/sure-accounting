// SPDX-License-Identifier: MIT
// Exact BigInt rational helpers for the optional inventory package. No
// floating-point arithmetic is used for money, quantities, rates or costs.

import {
  addRational,
  compareRational,
  divRational,
  mulRational,
  normalizeRational,
  rational,
  subRational,
  type RationalAmount,
} from "@shing.wong/sure-accounting-model";
import { AccountingError } from "./errors.js";

export type Rat = RationalAmount;

export const ZERO: Rat = Object.freeze({ num: 0n, denom: 1n });
export const ONE: Rat = Object.freeze({ num: 1n, denom: 1n });

export type RationalInput =
  | string
  | number
  | bigint
  | { num: bigint | number | string; denom: bigint | number | string }
  | { valueNum: bigint | number | string; valueDenom: bigint | number | string };

function bigintPart(value: unknown, label: string): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new AccountingError("E_CLI_ARGS", `${label} must be an exact safe integer`);
    }
    return BigInt(value);
  }
  if (typeof value === "string") {
    const text = value.trim();
    if (!/^[+-]?\d+$/.test(text)) {
      throw new AccountingError("E_CLI_ARGS", `${label} must be an exact integer string`);
    }
    return BigInt(text);
  }
  throw new AccountingError("E_CLI_ARGS", `${label} must be an exact integer`);
}

function parseDecimalString(text: string, label: string): Rat {
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) {
    throw new AccountingError("E_CLI_ARGS", `${label} must be a decimal or exact rational string`);
  }
  const sign = match[1] === "-" ? -1n : 1n;
  const whole = match[2]!;
  const fraction = match[3] ?? "";
  const digits = `${whole}${fraction}`;
  const denom = 10n ** BigInt(fraction.length);
  return normalizeSafe(rational(sign * BigInt(digits), denom), label);
}

function normalizeSafe(value: Rat, label: string): Rat {
  try {
    return normalizeRational(value);
  } catch (error) {
    throw new AccountingError(
      "E_NUMERIC_OVERFLOW",
      `${label}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function parseRat(value: unknown, label = "value"): Rat {
  try {
    if (typeof value === "bigint") return normalizeSafe(rational(value, 1n), label);
    if (typeof value === "number") {
      if (!Number.isSafeInteger(value)) {
        throw new AccountingError("E_CLI_ARGS", `${label} must be an exact integer, decimal or rational`);
      }
      return normalizeSafe(rational(BigInt(value), 1n), label);
    }
    if (typeof value === "string") {
      const text = value.trim();
      if (text.length === 0 || text.length > 120) {
        throw new AccountingError("E_CLI_ARGS", `${label} is missing or too long`);
      }
      const slash = /^([+-]?\d+)\/([+-]?\d+)$/.exec(text);
      if (slash) {
        const denom = BigInt(slash[2]!);
        if (denom === 0n) {
          throw new AccountingError("E_CLI_ARGS", `${label} denominator must be non-zero`);
        }
        const normalized = normalizeSafe(rational(BigInt(slash[1]!), denom), label);
        if (normalized.denom <= 0n) {
          throw new AccountingError("E_NUMERIC_OVERFLOW", `${label} denominator must be positive`);
        }
        return normalized;
      }
      return parseDecimalString(text, label);
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      if ("num" in record && "denom" in record) {
        const num = bigintPart(record.num, `${label}.num`);
        const denom = bigintPart(record.denom, `${label}.denom`);
        if (denom === 0n) {
          throw new AccountingError("E_CLI_ARGS", `${label} denominator must be non-zero`);
        }
        const normalized = normalizeSafe(rational(num, denom), label);
        if (normalized.denom <= 0n) {
          throw new AccountingError("E_NUMERIC_OVERFLOW", `${label} denominator must be positive`);
        }
        return normalized;
      }
      if ("valueNum" in record && "valueDenom" in record) {
        const num = bigintPart(record.valueNum, `${label}.num`);
        const denom = bigintPart(record.valueDenom, `${label}.denom`);
        if (denom === 0n) {
          throw new AccountingError("E_CLI_ARGS", `${label} denominator must be non-zero`);
        }
        const normalized = normalizeSafe(rational(num, denom), label);
        if (normalized.denom <= 0n) {
          throw new AccountingError("E_NUMERIC_OVERFLOW", `${label} denominator must be positive`);
        }
        return normalized;
      }
    }
  } catch (error) {
    if (error instanceof AccountingError) throw error;
    throw new AccountingError(
      "E_NUMERIC_OVERFLOW",
      `${label}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  throw new AccountingError("E_CLI_ARGS", `${label} must be an exact number, decimal string or rational`);
}

export function parsePositiveRat(value: unknown, label: string): Rat {
  const rat = parseRat(value, label);
  if (rat.num <= 0n) {
    throw new AccountingError("E_CLI_ARGS", `${label} must be positive`);
  }
  return rat;
}

export function parseNonNegativeRat(value: unknown, label: string): Rat {
  const rat = parseRat(value, label);
  if (rat.num < 0n) {
    throw new AccountingError("E_CLI_ARGS", `${label} must not be negative`);
  }
  return rat;
}

function safeOp(label: string, fn: () => Rat): Rat {
  try {
    return normalizeRational(fn());
  } catch (error) {
    throw new AccountingError(
      "E_NUMERIC_OVERFLOW",
      `${label}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function add(a: Rat, b: Rat, label = "add"): Rat {
  return safeOp(label, () => addRational(a, b));
}

export function sub(a: Rat, b: Rat, label = "sub"): Rat {
  return safeOp(label, () => subRational(a, b));
}

export function mul(a: Rat, b: Rat, label = "mul"): Rat {
  return safeOp(label, () => mulRational(a, b));
}

export function div(a: Rat, b: Rat, label = "div"): Rat {
  if (b.num === 0n) throw new AccountingError("E_CLI_ARGS", `${label}: division by zero`);
  return safeOp(label, () => divRational(a, b));
}

export function neg(a: Rat): Rat {
  return { num: -a.num, denom: a.denom };
}

export function abs(a: Rat): Rat {
  return a.num < 0n ? neg(a) : a;
}

export function compare(a: Rat, b: Rat): -1 | 0 | 1 {
  try {
    return compareRational(a, b);
  } catch (error) {
    throw new AccountingError(
      "E_NUMERIC_OVERFLOW",
      `compare: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function equal(a: Rat, b: Rat): boolean {
  return a.num === b.num && a.denom === b.denom;
}

export function minRat(a: Rat, b: Rat): Rat {
  return compare(a, b) <= 0 ? a : b;
}

export function isInteger(a: Rat): boolean {
  return normalizeSafe(a, "integrality").denom === 1n;
}

export function toIntegerBigInt(a: Rat, label = "value"): bigint {
  const normalized = normalizeSafe(a, label);
  if (normalized.denom !== 1n) {
    throw new AccountingError("E_CLI_ARGS", `${label} must be an exact integer`);
  }
  return normalized.num;
}

export function wireRat(value: Rat): { num: string; denom: string } {
  const normalized = normalizeSafe(value, "rational");
  return { num: normalized.num.toString(), denom: normalized.denom.toString() };
}

function roundHalfEvenInteger(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) throw new AccountingError("E_NUMERIC_OVERFLOW", "denominator must be positive");
  const quotient = numerator / denominator;
  const remainder = numerator % denominator;
  const twice = remainder * 2n;
  if (twice > denominator) return quotient + 1n;
  if (twice < denominator) return quotient;
  return quotient % 2n === 0n ? quotient : quotient + 1n;
}

/**
 * Round a rational amount to cents using exact round-half-even. Used for WAC
 * partial-issue cost recognition and display formatting.
 */
export function ceilCents(value: Rat): Rat {
  const normalized = normalizeSafe(value, "ceilCents");
  const scaled = normalized.num * 100n;
  let cents: bigint;
  if (scaled >= 0n) {
    cents = (scaled + normalized.denom - 1n) / normalized.denom;
  } else {
    cents = -((-scaled) / normalized.denom);
  }
  return normalizeSafe(rational(cents, 100n), "ceilCents");
}

export function roundHalfEvenCents(value: Rat): Rat {
  const normalized = normalizeSafe(value, "roundHalfEvenCents");
  const negative = normalized.num < 0n;
  const magnitude = negative ? -normalized.num : normalized.num;
  const cents = roundHalfEvenInteger(magnitude * 100n, normalized.denom);
  return normalizeSafe(rational(negative ? -cents : cents, 100n), "roundHalfEvenCents");
}

export function roundHalfEvenUnits(value: Rat, decimals: number): Rat {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 12) {
    throw new AccountingError("E_CLI_ARGS", "decimals must be an integer between 0 and 12");
  }
  const normalized = normalizeSafe(value, "roundHalfEvenUnits");
  const scale = 10n ** BigInt(decimals);
  const negative = normalized.num < 0n;
  const magnitude = negative ? -normalized.num : normalized.num;
  const units = roundHalfEvenInteger(magnitude * scale, normalized.denom);
  return normalizeSafe(rational(negative ? -units : units, scale), "roundHalfEvenUnits");
}

function fixedUnits(value: Rat, decimals: number): { negative: boolean; magnitude: bigint } {
  const rounded = roundHalfEvenUnits(value, decimals);
  const scale = 10n ** BigInt(decimals);
  const negative = rounded.num < 0n;
  const numerator = (negative ? -rounded.num : rounded.num) * scale;
  return { negative, magnitude: numerator / rounded.denom };
}

export function formatMoney(value: Rat, decimals = 2): string {
  const { negative, magnitude } = fixedUnits(value, decimals);
  const scale = 10n ** BigInt(decimals);
  const whole = magnitude / scale;
  const fraction = decimals > 0 ? String(magnitude % scale).padStart(decimals, "0") : "";
  const major = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${negative ? "-" : ""}${major}${fraction ? `.${fraction}` : ""}`;
}

export function formatQuantity(value: Rat, maxDecimals = 4): string {
  const { negative, magnitude } = fixedUnits(value, maxDecimals);
  const scale = 10n ** BigInt(maxDecimals);
  const whole = magnitude / scale;
  let fraction = maxDecimals > 0 ? String(magnitude % scale).padStart(maxDecimals, "0") : "";
  fraction = fraction.replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole.toString()}${fraction ? `.${fraction}` : ""}`;
}
