// SPDX-License-Identifier: MIT
// Canonical exact rational value objects, parsing, rounding, and fixed-decimal
// formatting. Pure TypeScript + BigInt with zero Node or runtime dependencies.

export interface RationalAmount {
  num: bigint;
  denom: bigint;
}

export interface WireRational {
  num: string;
  denom: string;
}

export type RationalInput =
  | string
  | number
  | bigint
  | { num: bigint | number | string; denom: bigint | number | string }
  | { valueNum: bigint | number | string; valueDenom: bigint | number | string };

export const I64_MIN = -(1n << 63n);
export const I64_MAX = (1n << 63n) - 1n;
export const ZERO: RationalAmount = Object.freeze({ num: 0n, denom: 1n });
export const ONE: RationalAmount = Object.freeze({ num: 1n, denom: 1n });

function cliError(message: string): TypeError {
  return new TypeError(`E_CLI_ARGS: ${message}`);
}

export function asBigInt(value: bigint | number | string): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new RangeError("E_NUMERIC_OVERFLOW: unsafe integer number; pass bigint or decimal string");
    }
    return BigInt(value);
  }
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    return BigInt(value.trim());
  }
  throw new TypeError(`E_NUMERIC_OVERFLOW: not an exact integer: ${String(value)}`);
}

function integerPart(value: unknown, label: string): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw cliError(`${label} must be an exact safe integer`);
    return BigInt(value);
  }
  if (typeof value === "string") {
    const text = value.trim();
    if (!/^[+-]?\d+$/.test(text)) throw cliError(`${label} must be an exact integer string`);
    return BigInt(text);
  }
  throw cliError(`${label} must be an exact integer`);
}

export function assertI64(value: bigint): bigint {
  if (value < I64_MIN || value > I64_MAX) {
    throw new RangeError("E_NUMERIC_OVERFLOW: integer outside signed 64-bit range");
  }
  return value;
}

export function absBigInt(value: bigint): bigint {
  return value < 0n ? -value : value;
}

export function gcd(a: bigint, b: bigint): bigint {
  let x = absBigInt(a);
  let y = absBigInt(b);
  while (y !== 0n) {
    const next = x % y;
    x = y;
    y = next;
  }
  return x === 0n ? 1n : x;
}

export function lcm(a: bigint, b: bigint): bigint {
  if (a === 0n || b === 0n) return 0n;
  return absBigInt((a / gcd(a, b)) * b);
}

export function normalizeRationalUnbounded(value: RationalAmount): RationalAmount {
  let num = value.num;
  let denom = value.denom;
  if (denom === 0n) throw new RangeError("E_NUMERIC_OVERFLOW: zero denominator");
  if (denom < 0n) {
    num = -num;
    denom = -denom;
  }
  if (num === 0n) return { num: 0n, denom: 1n };
  const divisor = gcd(num, denom);
  return { num: num / divisor, denom: denom / divisor };
}

export function rationalUnbounded(
  num: bigint | number | string,
  denom: bigint | number | string = 1n,
): RationalAmount {
  return normalizeRationalUnbounded({ num: asBigInt(num), denom: asBigInt(denom) });
}

export function rational(num: bigint | number | string, denom: bigint | number | string = 1n): RationalAmount {
  return normalizeRational({ num: asBigInt(num), denom: asBigInt(denom) });
}

export function normalizeRational(value: RationalAmount): RationalAmount {
  let num = assertI64(value.num);
  let denom = assertI64(value.denom);
  if (denom === 0n) throw new RangeError("E_NUMERIC_OVERFLOW: zero denominator");
  if (denom < 0n) {
    if (num === I64_MIN || denom === I64_MIN) {
      throw new RangeError("E_NUMERIC_OVERFLOW: signed 64-bit overflow");
    }
    num = -num;
    denom = -denom;
  }
  if (num === 0n) return { num: 0n, denom: 1n };
  const divisor = gcd(num, denom);
  const reducedNum = num / divisor;
  const reducedDenom = denom / divisor;
  return { num: assertI64(reducedNum), denom: assertI64(reducedDenom) };
}

function checked(value: bigint, label: string): bigint {
  if (value < I64_MIN || value > I64_MAX) {
    throw new RangeError(`E_NUMERIC_OVERFLOW: ${label} overflow`);
  }
  return value;
}

export function addRational(a: RationalAmount, b: RationalAmount): RationalAmount {
  const left = normalizeRational(a);
  const right = normalizeRational(b);
  const divisor = gcd(left.denom, right.denom);
  const leftScale = right.denom / divisor;
  const rightScale = left.denom / divisor;
  const num = checked(left.num * leftScale + right.num * rightScale, "rational addition");
  const denom = checked(left.denom * leftScale, "rational denominator");
  return normalizeRational({ num, denom });
}

export function subRational(a: RationalAmount, b: RationalAmount): RationalAmount {
  const right = normalizeRational(b);
  return addRational(a, { num: -right.num, denom: right.denom });
}

export function mulRational(a: RationalAmount, b: RationalAmount): RationalAmount {
  const left = normalizeRational(a);
  const right = normalizeRational(b);
  const g1 = gcd(left.num, right.denom);
  const g2 = gcd(right.num, left.denom);
  const num = checked((left.num / g1) * (right.num / g2), "rational multiplication");
  const denom = checked((left.denom / g2) * (right.denom / g1), "rational denominator");
  return normalizeRational({ num, denom });
}

export function divRational(a: RationalAmount, b: RationalAmount): RationalAmount {
  const right = normalizeRational(b);
  if (right.num === 0n) throw new RangeError("E_NUMERIC_OVERFLOW: division by zero");
  return mulRational(a, { num: right.denom, denom: right.num });
}

export function compareRational(a: RationalAmount, b: RationalAmount): -1 | 0 | 1 {
  const left = normalizeRational(a);
  const right = normalizeRational(b);
  const lhs = left.num * right.denom;
  const rhs = right.num * left.denom;
  return lhs < rhs ? -1 : lhs > rhs ? 1 : 0;
}

export function negRational(value: RationalAmount): RationalAmount {
  return { num: -value.num, denom: value.denom };
}

export function absRational(value: RationalAmount): RationalAmount {
  return value.num < 0n ? negRational(value) : value;
}

export function equalRational(a: RationalAmount, b: RationalAmount): boolean {
  const left = normalizeRational(a);
  const right = normalizeRational(b);
  return left.num === right.num && left.denom === right.denom;
}

export function minRational(a: RationalAmount, b: RationalAmount): RationalAmount {
  return compareRational(a, b) <= 0 ? a : b;
}

export function isIntegerRational(value: RationalAmount): boolean {
  return normalizeRational(value).denom === 1n;
}

export function toIntegerBigInt(value: RationalAmount, label = "value"): bigint {
  const normalized = normalizeRational(value);
  if (normalized.denom !== 1n) throw cliError(`${label} must be an exact integer`);
  return normalized.num;
}

export function addRationalUnbounded(a: RationalAmount, b: RationalAmount): RationalAmount {
  const left = normalizeRationalUnbounded(a);
  const right = normalizeRationalUnbounded(b);
  return normalizeRationalUnbounded({
    num: left.num * right.denom + right.num * left.denom,
    denom: left.denom * right.denom,
  });
}

export function subRationalUnbounded(a: RationalAmount, b: RationalAmount): RationalAmount {
  const right = normalizeRationalUnbounded(b);
  return addRationalUnbounded(a, { num: -right.num, denom: right.denom });
}

export function mulRationalUnbounded(a: RationalAmount, b: RationalAmount): RationalAmount {
  const left = normalizeRationalUnbounded(a);
  const right = normalizeRationalUnbounded(b);
  const g1 = gcd(left.num, right.denom);
  const g2 = gcd(right.num, left.denom);
  return normalizeRationalUnbounded({
    num: (left.num / g1) * (right.num / g2),
    denom: (left.denom / g2) * (right.denom / g1),
  });
}

export function divRationalUnbounded(a: RationalAmount, b: RationalAmount): RationalAmount {
  const right = normalizeRationalUnbounded(b);
  if (right.num === 0n) throw new RangeError("E_NUMERIC_OVERFLOW: division by zero");
  return mulRationalUnbounded(a, { num: right.denom, denom: right.num });
}

export function compareRationalUnbounded(a: RationalAmount, b: RationalAmount): -1 | 0 | 1 {
  const left = normalizeRationalUnbounded(a);
  const right = normalizeRationalUnbounded(b);
  const lhs = left.num * right.denom;
  const rhs = right.num * left.denom;
  return lhs < rhs ? -1 : lhs > rhs ? 1 : 0;
}

function parseToRational(
  value: unknown,
  label: string,
  normalize: (value: RationalAmount) => RationalAmount,
): RationalAmount {
  if (typeof value === "bigint") return normalize({ num: value, denom: 1n });
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw cliError(`${label} must be an exact integer, decimal or rational`);
    return normalize({ num: BigInt(value), denom: 1n });
  }
  if (typeof value === "string") {
    const text = value.trim();
    if (text.length === 0 || text.length > 256) throw cliError(`${label} is missing or too long`);
    const slash = /^([+-]?\d+)\s*\/\s*([+-]?\d+)$/.exec(text);
    if (slash) {
      const denom = BigInt(slash[2]!);
      if (denom === 0n) throw cliError(`${label} denominator must be non-zero`);
      return normalize({ num: BigInt(slash[1]!), denom });
    }
    const decimal = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))$/.exec(text);
    if (!decimal) throw cliError(`${label} must be a decimal or exact rational string`);
    const sign = decimal[1] === "-" ? -1n : 1n;
    const whole = decimal[2] ?? "0";
    const fraction = decimal[2] !== undefined ? (decimal[3] ?? "") : decimal[4]!;
    const digits = `${whole}${fraction}`;
    return normalize({ num: sign * BigInt(digits), denom: 10n ** BigInt(fraction.length) });
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const pair =
      "num" in record && "denom" in record
        ? [record.num, record.denom]
        : "valueNum" in record && "valueDenom" in record
          ? [record.valueNum, record.valueDenom]
          : null;
    if (pair) {
      const num = integerPart(pair[0], `${label}.num`);
      const denom = integerPart(pair[1], `${label}.denom`);
      if (denom === 0n) throw cliError(`${label} denominator must be non-zero`);
      return normalize({ num, denom });
    }
  }
  throw cliError(`${label} must be an exact number, decimal string or rational`);
}

export function parseRational(value: unknown, label = "value"): RationalAmount {
  return parseToRational(value, label, normalizeRational);
}

export function parseRationalUnbounded(value: unknown, label = "value"): RationalAmount {
  return parseToRational(value, label, normalizeRationalUnbounded);
}

export function rationalToWire(value: RationalAmount): WireRational {
  const normalized = normalizeRational(value);
  return { num: normalized.num.toString(), denom: normalized.denom.toString() };
}

export function rationalFromWire(value: WireRational): RationalAmount {
  if (typeof value?.num !== "string" || typeof value?.denom !== "string") {
    throw new TypeError("rational wire form requires decimal string num and denom");
  }
  return rational(value.num, value.denom);
}

export function roundHalfEvenInteger(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) throw new RangeError("E_NUMERIC_OVERFLOW: denominator must be positive");
  const negative = numerator < 0n;
  const magnitude = negative ? -numerator : numerator;
  const quotient = magnitude / denominator;
  const remainder = magnitude % denominator;
  const twice = remainder * 2n;
  let rounded = quotient;
  if (twice > denominator) rounded = quotient + 1n;
  else if (twice === denominator) rounded = quotient % 2n === 0n ? quotient : quotient + 1n;
  return negative ? -rounded : rounded;
}

export function roundHalfAwayFromZeroInteger(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) throw new RangeError("E_NUMERIC_OVERFLOW: denominator must be positive");
  const negative = numerator < 0n;
  const magnitude = negative ? -numerator : numerator;
  const quotient = magnitude / denominator;
  const remainder = magnitude % denominator;
  const rounded = remainder * 2n >= denominator ? quotient + 1n : quotient;
  return negative ? -rounded : rounded;
}

export function ceilCents(value: RationalAmount): RationalAmount {
  const normalized = normalizeRational(value);
  const scaled = normalized.num * 100n;
  let cents: bigint;
  if (scaled >= 0n) cents = (scaled + normalized.denom - 1n) / normalized.denom;
  else cents = -((-scaled) / normalized.denom);
  return normalizeRational({ num: cents, denom: 100n });
}

export function roundHalfEvenCents(value: RationalAmount): RationalAmount {
  return roundHalfEvenUnits(value, 2);
}

export function roundHalfEvenUnits(value: RationalAmount, decimals: number): RationalAmount {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 12) {
    throw new TypeError("E_CLI_ARGS: decimals must be an integer between 0 and 12");
  }
  const normalized = normalizeRational(value);
  const scale = 10n ** BigInt(decimals);
  const units = roundHalfEvenInteger(normalized.num * scale, normalized.denom);
  return normalizeRational({ num: units, denom: scale });
}

export function fixedDecimalUnits(
  value: RationalAmount,
  decimals: number,
): { negative: boolean; magnitude: bigint } {
  const rounded = roundHalfEvenUnits(value, decimals);
  const scale = 10n ** BigInt(decimals);
  const negative = rounded.num < 0n;
  const magnitude = (negative ? -rounded.num : rounded.num) * scale / rounded.denom;
  return { negative, magnitude };
}

export function groupIntegerDigits(digits: string): string {
  const sign = digits.startsWith("-") ? "-" : "";
  const body = sign ? digits.slice(1) : digits;
  return `${sign}${body.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}`;
}

export function formatMoney(value: RationalAmount, decimals = 2): string {
  const { negative, magnitude } = fixedDecimalUnits(value, decimals);
  const scale = 10n ** BigInt(decimals);
  const whole = magnitude / scale;
  const fraction = decimals > 0 ? String(magnitude % scale).padStart(decimals, "0") : "";
  const major = groupIntegerDigits(whole.toString());
  return `${negative ? "-" : ""}${major}${fraction ? `.${fraction}` : ""}`;
}

export function formatQuantity(value: RationalAmount, maxDecimals = 4): string {
  const { negative, magnitude } = fixedDecimalUnits(value, maxDecimals);
  const scale = 10n ** BigInt(maxDecimals);
  const whole = magnitude / scale;
  let fraction = maxDecimals > 0 ? String(magnitude % scale).padStart(maxDecimals, "0") : "";
  fraction = fraction.replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole.toString()}${fraction ? `.${fraction}` : ""}`;
}
