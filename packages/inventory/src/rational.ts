// SPDX-License-Identifier: MIT
// Exact rational adapter for the optional inventory package. Canonical math,
// parsing, rounding and formatting live in @shing.wong/sure-accounting-model;
// this file only maps errors to the package AccountingError contract.

import {
  ONE as MODEL_ONE, ZERO as MODEL_ZERO, absRational, addRational, ceilCents as canonicalCeilCents,
  compareRational, divRational, equalRational, formatMoney as canonicalFormatMoney,
  formatQuantity as canonicalFormatQuantity, isIntegerRational, minRational, mulRational,
  negRational, parseRational, rationalToWire, roundHalfEvenCents as canonicalRoundHalfEvenCents,
  roundHalfEvenUnits as canonicalRoundHalfEvenUnits, subRational, toIntegerBigInt as canonicalToIntegerBigInt,
  type RationalAmount, type RationalInput as CanonicalRationalInput,
} from "@shing.wong/sure-accounting-model";
import { AccountingError } from "./errors.js";

export type Rat = RationalAmount;
export type RationalInput = CanonicalRationalInput;
export const ZERO: Rat = MODEL_ZERO;
export const ONE: Rat = MODEL_ONE;

function guard<T>(label: string, fn: () => T): T {
  try { return fn(); } catch (error) {
    if (error instanceof AccountingError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    const detail = message.replace(/^E_[A-Z_]+:\s*/, "");
    if (message.startsWith("E_NUMERIC_OVERFLOW")) throw new AccountingError("E_NUMERIC_OVERFLOW", `${label}: ${detail}`);
    throw new AccountingError("E_CLI_ARGS", `${label}: ${detail}`);
  }
}
export function parseRat(value: unknown, label = "value"): Rat { return guard(label, () => parseRational(value, label)); }
export function parsePositiveRat(value: unknown, label: string): Rat {
  const rat = parseRat(value, label); if (rat.num <= 0n) throw new AccountingError("E_CLI_ARGS", `${label} must be positive`); return rat;
}
export function parseNonNegativeRat(value: unknown, label: string): Rat {
  const rat = parseRat(value, label); if (rat.num < 0n) throw new AccountingError("E_CLI_ARGS", `${label} must not be negative`); return rat;
}
export const add = (a: Rat, b: Rat, label = "add"): Rat => guard(label, () => addRational(a, b));
export const sub = (a: Rat, b: Rat, label = "sub"): Rat => guard(label, () => subRational(a, b));
export const mul = (a: Rat, b: Rat, label = "mul"): Rat => guard(label, () => mulRational(a, b));
export const div = (a: Rat, b: Rat, label = "div"): Rat => {
  if (b.num === 0n) throw new AccountingError("E_CLI_ARGS", `${label}: division by zero`);
  return guard(label, () => divRational(a, b));
};
export const neg = negRational;
export const abs = absRational;
export const compare = (a: Rat, b: Rat): -1 | 0 | 1 => guard("compare", () => compareRational(a, b));
export const equal = equalRational;
export const minRat = minRational;
export const isInteger = isIntegerRational;
export const toIntegerBigInt = (a: Rat, label = "value"): bigint => guard(label, () => canonicalToIntegerBigInt(a, label));
export const wireRat = rationalToWire;
export const roundHalfEvenCents = (value: Rat): Rat => guard("roundHalfEvenCents", () => canonicalRoundHalfEvenCents(value));
export const ceilCents = (value: Rat): Rat => guard("ceilCents", () => canonicalCeilCents(value));
export const roundHalfEvenUnits = (value: Rat, decimals: number): Rat => guard("roundHalfEvenUnits", () => canonicalRoundHalfEvenUnits(value, decimals));
export const formatMoney = (value: Rat, decimals = 2): string => guard("formatMoney", () => canonicalFormatMoney(value, decimals));
export const formatQuantity = (value: Rat, maxDecimals = 4): string => guard("formatQuantity", () => canonicalFormatQuantity(value, maxDecimals));
