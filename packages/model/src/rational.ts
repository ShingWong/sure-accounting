// SPDX-License-Identifier: MIT
// Exact rational value objects and checked i64 helpers for the model layer.
// Ledger math is performed by packages/core (WASM); these helpers define the
// canonical wire shape and provide exact BigInt utilities for hosts and tests.

export interface RationalAmount {
  num: bigint;
  denom: bigint;
}

export const I64_MIN = -(1n << 63n);
export const I64_MAX = (1n << 63n) - 1n;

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

export function rational(num: bigint | number | string, denom: bigint | number | string = 1n): RationalAmount {
  return normalizeRational({ num: asBigInt(num), denom: asBigInt(denom) });
}

export function normalizeRational(value: RationalAmount): RationalAmount {
  let num = assertI64(value.num);
  let denom = assertI64(value.denom);
  if (denom === 0n) throw new RangeError("E_NUMERIC_OVERFLOW: zero denominator");
  if (denom < 0n) {
    assertI64(num === I64_MIN ? I64_MIN : -num);
    const flipped = -num;
    if (flipped < I64_MIN || flipped > I64_MAX) {
      throw new RangeError("E_NUMERIC_OVERFLOW: signed 64-bit overflow");
    }
    num = flipped;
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

export interface WireRational {
  num: string;
  denom: string;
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
