// SPDX-License-Identifier: MIT
// Zero-I/O AssemblyScript accounting core (Sure ABI v1).
//
// No Node, filesystem, network, clock, environment, or host imports. All
// arithmetic is checked i64 rational (num, denom); there is no floating-point
// operand anywhere in this module.

const ABI_VERSION: i32 = 1;

const I64_MAX: i64 = 0x7fffffffffffffff;
const I64_MIN: i64 = -0x7fffffffffffffff - 1;
const I64_NEG_ONE: i64 = -1;

// Status codes shared with the host wrapper.
const OK: i32 = 0;
const ERR_OVERFLOW: i32 = -1;
const ERR_DENOMINATOR: i32 = -2;
const ERR_DIV_ZERO: i32 = -3;
const ERR_UNBALANCED: i32 = -4;
const ERR_TOO_FEW_SPLITS: i32 = -5;
const ERR_TOO_MANY_SPLITS: i32 = -6;
const ERR_PLACEHOLDER: i32 = -7;
const ERR_UNKNOWN: i32 = -8;

const MAX_INPUT: i32 = 262144; // 256 KiB host staging allocation
const MAX_SPLITS: i32 = 256;
const MAX_GROUPS: i32 = 256;

// ---------------------------------------------------------------------------
// Static buffers (allocated once at module start; never reallocated)
// ---------------------------------------------------------------------------

const inputBuf = new Uint8Array(MAX_INPUT);
const effectBuf = new Uint8Array(256);
let effectLen: i32 = 0;
let effectPending: i32 = 0;

let rNum: i64 = 0;
let rDen: i64 = 1;
let rCmp: i32 = 0;
let tmp: i64 = 0;

let e1N: i64 = 0;
let e1D: i64 = 1;
let e2N: i64 = 0;
let e2D: i64 = 1;

const splitNum = new Int64Array(MAX_SPLITS);
const splitDen = new Int64Array(MAX_SPLITS);
const splitCurrency = new Int32Array(MAX_SPLITS);
const splitTrading = new Int32Array(MAX_SPLITS);
let splitCount: i32 = 0;

const groupCurrency = new Int32Array(MAX_GROUPS);
const groupNum = new Int64Array(MAX_GROUPS);
const groupDen = new Int64Array(MAX_GROUPS);
const groupTrading = new Int32Array(MAX_GROUPS);
let groupCount: i32 = 0;

let sumNum: i64 = 0;
let sumDen: i64 = 1;
let sumCount: i32 = 0;

function __coreAbort(msg: usize, file: usize, line: i32, column: i32): void {
  unreachable();
}

@inline
function memoryBytes(): u64 {
  return <u64>memory.size() * 65536;
}

@inline
function inBounds(ptr: i32, len: i32): bool {
  if (ptr < 0 || len < 0) return false;
  const start: u64 = <u64>ptr;
  return start + <u64>len <= memoryBytes();
}

@inline
function uAbs(value: i64): u64 {
  if (value >= 0) return <u64>value;
  return <u64>0 - <u64>value;
}

function gcdU(a: u64, b: u64): u64 {
  let x = a;
  let y = b;
  while (y != 0) {
    const next = x % y;
    x = y;
    y = next;
  }
  return x == 0 ? 1 : x;
}

function tryAdd(a: i64, b: i64): bool {
  if (b > 0 && a > I64_MAX - b) return false;
  if (b < 0 && a < I64_MIN - b) return false;
  tmp = a + b;
  return true;
}

function trySub(a: i64, b: i64): bool {
  if (b == I64_MIN) {
    if (a >= 0) return false;
    tmp = a - b;
    return true;
  }
  return tryAdd(a, -b);
}

function tryMul(a: i64, b: i64): bool {
  if (a == 0 || b == 0) {
    tmp = 0;
    return true;
  }
  if ((a == I64_NEG_ONE && b == I64_MIN) || (b == I64_NEG_ONE && a == I64_MIN)) {
    return false;
  }
  const product = a * b;
  if (product / a != b) return false;
  tmp = product;
  return true;
}

// Normalize into slot 1 (which=1) or slot 2 (which=2), producing a positive
// denominator and reduced numerator/denominator.
function reduceInto(num: i64, den: i64, which: i32): i32 {
  if (den == 0) return ERR_DENOMINATOR;
  let n = num;
  let d = den;
  if (d < 0) {
    if (n == I64_MIN || d == I64_MIN) return ERR_OVERFLOW;
    n = -n;
    d = -d;
  }
  if (n == 0) {
    if (which == 1) {
      e1N = 0;
      e1D = 1;
    } else {
      e2N = 0;
      e2D = 1;
    }
    return OK;
  }
  const g = gcdU(uAbs(n), <u64>d);
  const gi = <i64>g;
  const rn = n / gi;
  const rd = d / gi;
  if (which == 1) {
    e1N = rn;
    e1D = rd;
  } else {
    e2N = rn;
    e2D = rd;
  }
  return OK;
}

function storeNormalized(num: i64, den: i64): i32 {
  const status = reduceInto(num, den, 1);
  if (status != OK) return status;
  rNum = e1N;
  rDen = e1D;
  return OK;
}

function mulNormalized(n1: i64, d1: i64, n2: i64, d2: i64): i32 {
  const g1 = gcdU(uAbs(n1), <u64>d2);
  const g2 = gcdU(uAbs(n2), <u64>d1);
  if (g1 > <u64>I64_MAX || g2 > <u64>I64_MAX) return ERR_OVERFLOW;
  const g1i = <i64>g1;
  const g2i = <i64>g2;
  const an = n1 / g1i;
  const bd = d2 / g1i;
  const bn = n2 / g2i;
  const ad = d1 / g2i;
  if (!tryMul(an, bn)) return ERR_OVERFLOW;
  const num = tmp;
  if (!tryMul(ad, bd)) return ERR_OVERFLOW;
  const den = tmp;
  return storeNormalized(num, den);
}

// ---------------------------------------------------------------------------
// Rational arithmetic exports
// ---------------------------------------------------------------------------

export function rat_num(): i64 {
  return rNum;
}

export function rat_den(): i64 {
  return rDen;
}

export function rat_cmp_result(): i32 {
  return rCmp;
}

export function rat_gcd(a: i64, b: i64): i64 {
  if (a == I64_MIN || b == I64_MIN) return -1;
  const g = gcdU(uAbs(a), uAbs(b));
  if (g > <u64>I64_MAX) return -1;
  return <i64>g;
}

export function rat_normalize(num: i64, den: i64): i32 {
  return storeNormalized(num, den);
}

export function rat_add(an: i64, ad: i64, bn: i64, bd: i64): i32 {
  let status = reduceInto(an, ad, 1);
  if (status != OK) return status;
  status = reduceInto(bn, bd, 2);
  if (status != OK) return status;
  const g = gcdU(<u64>e1D, <u64>e2D);
  if (g > <u64>I64_MAX) return ERR_OVERFLOW;
  const gi = <i64>g;
  const leftScale = e2D / gi;
  const rightScale = e1D / gi;
  if (!tryMul(e1N, leftScale)) return ERR_OVERFLOW;
  const p1 = tmp;
  if (!tryMul(e2N, rightScale)) return ERR_OVERFLOW;
  const p2 = tmp;
  if (!tryAdd(p1, p2)) return ERR_OVERFLOW;
  const num = tmp;
  if (!tryMul(e1D, leftScale)) return ERR_OVERFLOW;
  const den = tmp;
  return storeNormalized(num, den);
}

export function rat_sub(an: i64, ad: i64, bn: i64, bd: i64): i32 {
  let status = reduceInto(an, ad, 1);
  if (status != OK) return status;
  status = reduceInto(bn, bd, 2);
  if (status != OK) return status;
  const g = gcdU(<u64>e1D, <u64>e2D);
  if (g > <u64>I64_MAX) return ERR_OVERFLOW;
  const gi = <i64>g;
  const leftScale = e2D / gi;
  const rightScale = e1D / gi;
  if (!tryMul(e1N, leftScale)) return ERR_OVERFLOW;
  const p1 = tmp;
  if (!tryMul(e2N, rightScale)) return ERR_OVERFLOW;
  const p2 = tmp;
  if (!trySub(p1, p2)) return ERR_OVERFLOW;
  const num = tmp;
  if (!tryMul(e1D, leftScale)) return ERR_OVERFLOW;
  const den = tmp;
  return storeNormalized(num, den);
}

export function rat_mul(an: i64, ad: i64, bn: i64, bd: i64): i32 {
  let status = reduceInto(an, ad, 1);
  if (status != OK) return status;
  status = reduceInto(bn, bd, 2);
  if (status != OK) return status;
  return mulNormalized(e1N, e1D, e2N, e2D);
}

export function rat_div(an: i64, ad: i64, bn: i64, bd: i64): i32 {
  let status = reduceInto(an, ad, 1);
  if (status != OK) return status;
  status = reduceInto(bn, bd, 2);
  if (status != OK) return status;
  if (e2N == 0) return ERR_DIV_ZERO;
  // Reciprocal: e2D / e2N, normalized to a positive denominator.
  let recipN = e2D;
  let recipD = e2N;
  if (recipD < 0) {
    if (recipD == I64_MIN) return ERR_OVERFLOW;
    recipD = -recipD;
    recipN = -recipN;
  }
  return mulNormalized(e1N, e1D, recipN, recipD);
}

export function rat_cmp(an: i64, ad: i64, bn: i64, bd: i64): i32 {
  const status = rat_sub(an, ad, bn, bd);
  if (status != OK) return status;
  rCmp = rNum < 0 ? -1 : rNum > 0 ? 1 : 0;
  return OK;
}

// ---------------------------------------------------------------------------
// Split validation, account sign rules and trial-balance aggregation
// ---------------------------------------------------------------------------

function splitAdd(num: i64, den: i64, currency: i32, trading: i32): i32 {
  if (splitCount >= MAX_SPLITS) return ERR_TOO_MANY_SPLITS;
  if (den == 0) return ERR_DENOMINATOR;
  const index = splitCount;
  splitNum[index] = num;
  splitDen[index] = den;
  splitCurrency[index] = currency;
  splitTrading[index] = trading != 0 ? 1 : 0;
  splitCount += 1;
  return OK;
}

export function acct_splits_reset(): i32 {
  splitCount = 0;
  return OK;
}

export function acct_splits_add(num: i64, den: i64, currency: i32, trading: i32): i32 {
  return splitAdd(num, den, currency, trading);
}

export function acct_splits_count(): i32 {
  return splitCount;
}

export function acct_splits_validate(allowTrading: i32): i32 {
  if (splitCount < 2) return ERR_TOO_FEW_SPLITS;
  groupCount = 0;
  let totalNum: i64 = 0;
  let totalDen: i64 = 1;

  for (let i: i32 = 0; i < splitCount; i += 1) {
    const cur = splitCurrency[i];
    let groupIndex: i32 = -1;
    for (let g: i32 = 0; g < groupCount; g += 1) {
      if (groupCurrency[g] == cur) {
        groupIndex = g;
        break;
      }
    }
    if (groupIndex == -1) {
      if (groupCount >= MAX_GROUPS) return ERR_TOO_MANY_SPLITS;
      groupIndex = groupCount;
      groupCurrency[groupIndex] = cur;
      groupNum[groupIndex] = 0;
      groupDen[groupIndex] = 1;
      groupTrading[groupIndex] = 0;
      groupCount += 1;
    }
    if (splitTrading[i] != 0) groupTrading[groupIndex] = 1;
    let status = rat_add(groupNum[groupIndex], groupDen[groupIndex], splitNum[i], splitDen[i]);
    if (status != OK) return status;
    groupNum[groupIndex] = rNum;
    groupDen[groupIndex] = rDen;

    status = rat_add(totalNum, totalDen, splitNum[i], splitDen[i]);
    if (status != OK) return status;
    totalNum = rNum;
    totalDen = rDen;
  }

  // Double-entry conservation across the whole transaction.
  if (totalNum != 0) return ERR_UNBALANCED;

  // Per-currency groups must balance unless trading-account imbalances are
  // explicitly allowed and the group carries a trading-account split.
  for (let g: i32 = 0; g < groupCount; g += 1) {
    if (groupNum[g] == 0) continue;
    if (allowTrading != 0 && groupTrading[g] != 0) continue;
    return ERR_UNBALANCED;
  }
  return OK;
}

export function acct_normal_balance_credit(typeCode: i32): i32 {
  switch (typeCode) {
    case 1: // ASSET
    case 2: // BANK
    case 3: // CASH
    case 4: // RECEIVABLE
    case 10: // EXPENSE
    case 11: // TRADING
    case 0: // ROOT
      return 0;
    case 5: // LIABILITY
    case 6: // CREDIT
    case 7: // PAYABLE
    case 8: // EQUITY
    case 9: // INCOME
      return 1;
    default:
      return -1;
  }
}

export function acct_signed_balance(typeCode: i32, num: i64, den: i64): i32 {
  const normal = acct_normal_balance_credit(typeCode);
  if (normal < 0) return ERR_UNKNOWN;
  const status = reduceInto(num, den, 1);
  if (status != OK) return status;
  let signed = e1N;
  const d = e1D;
  if (normal == 1) {
    if (signed != 0) {
      if (signed == I64_MIN) return ERR_OVERFLOW;
      signed = -signed;
    }
  }
  rNum = signed;
  rDen = d;
  return OK;
}

export function acct_placeholder_allows_split(placeholder: i32): i32 {
  return placeholder != 0 ? ERR_PLACEHOLDER : OK;
}

export function acct_sum_reset(): i32 {
  sumNum = 0;
  sumDen = 1;
  sumCount = 0;
  return OK;
}

export function acct_sum_add(num: i64, den: i64): i32 {
  const status = rat_add(sumNum, sumDen, num, den);
  if (status != OK) return status;
  sumNum = rNum;
  sumDen = rDen;
  sumCount += 1;
  return OK;
}

export function acct_sum_num(): i64 {
  return sumNum;
}

export function acct_sum_den(): i64 {
  return sumDen;
}

export function acct_sum_count(): i32 {
  return sumCount;
}

// ---------------------------------------------------------------------------
// Sure ABI v1 handshake
// ---------------------------------------------------------------------------

export function sure_version(): i32 {
  return ABI_VERSION;
}

export function sure_abi_version(): i32 {
  return ABI_VERSION;
}

export function sure_alloc(len: i32): i32 {
  if (len <= 0 || len > MAX_INPUT) return 0;
  return <i32>inputBuf.dataStart;
}

export function sure_init(configPtr: i32, configLen: i32): i32 {
  if (!inBounds(configPtr, configLen)) return -1;
  splitCount = 0;
  groupCount = 0;
  sumNum = 0;
  sumDen = 1;
  sumCount = 0;
  rNum = 0;
  rDen = 1;
  rCmp = 0;
  effectLen = 0;
  effectPending = 0;
  return 0;
}

export function sure_drain(): i32 {
  return <i32>effectBuf.dataStart;
}

export function sure_drain_len(): i32 {
  return effectLen;
}

export function sure_effects(): i32 {
  return <i32>effectBuf.dataStart;
}

export function sure_effects_len(): i32 {
  return effectLen;
}

function writeEffectByte(index: i32, value: i32): void {
  store<u8>(<usize>effectBuf.dataStart + <usize>index, <u8>value);
}

function emitPingEffect(): void {
  // [{"kind":"pong","data":{"version":1},"id":1}]
  const text = "[{\"kind\":\"pong\",\"data\":{\"version\":1},\"id\":1}]";
  const length = text.length;
  if (length > effectBuf.length) return;
  for (let i: i32 = 0; i < length; i += 1) {
    writeEffectByte(i, text.charCodeAt(i));
  }
  effectLen = length;
}

export function sure_feed(kindPtr: i32, kindLen: i32, dataPtr: i32, dataLen: i32): i32 {
  if (!inBounds(kindPtr, kindLen) || !inBounds(dataPtr, dataLen)) return -1;
  if (effectPending != 0) {
    effectPending = 0;
    effectLen = 0;
    return 0;
  }
  if (kindLen == 4) {
    const k0 = load<u8>(<usize>kindPtr);
    const k1 = load<u8>(<usize>kindPtr + 1);
    const k2 = load<u8>(<usize>kindPtr + 2);
    const k3 = load<u8>(<usize>kindPtr + 3);
    if (k0 == 0x70 && k1 == 0x69 && k2 == 0x6e && k3 == 0x67) {
      emitPingEffect();
      effectPending = 1;
    }
  }
  return 0;
}
