// SPDX-License-Identifier: MIT
// JavaScript host wrapper over the zero-I/O core.wasm. Every operation calls
// the WASM exports directly; there is no floating-point ledger arithmetic and
// the wrapper never executes host imports because the module has none.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  I64_MAX,
  I64_MIN,
  asBigInt,
  type RationalAmount,
} from "@shing.wong/sure-accounting-model";

export const CORE_ABI_VERSION = 1;

export type CoreErrorCode =
  | "E_NUMERIC_OVERFLOW"
  | "E_UNBALANCED_TX"
  | "E_PLACEHOLDER_ACCOUNT"
  | "E_WASM_ABI_MISMATCH";

export class CoreError extends Error {
  readonly code: CoreErrorCode;
  readonly status?: number;

  constructor(code: CoreErrorCode, message: string, status?: number) {
    super(message);
    this.name = "CoreError";
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

export interface SplitInput {
  valueNum: bigint | number | string;
  valueDenom: bigint | number | string;
  currency?: number;
  trading?: boolean;
}

export interface ValidationResult {
  ok: boolean;
  status: number;
  code?: CoreErrorCode | undefined;
  error?: string | undefined;
}

export interface WasmImport {
  module: string;
  name: string;
  kind: string;
}

export interface CoreExports {
  memory: WebAssembly.Memory;
  sure_version(): number;
  sure_abi_version(): number;
  sure_alloc(len: number): number;
  sure_init(ptr: number, len: number): number;
  sure_drain(): number;
  sure_drain_len(): number;
  sure_effects(): number;
  sure_effects_len(): number;
  sure_feed(kindPtr: number, kindLen: number, dataPtr: number, dataLen: number): number;
  rat_num(): bigint;
  rat_den(): bigint;
  rat_cmp_result(): number;
  rat_gcd(a: bigint, b: bigint): bigint;
  rat_normalize(num: bigint, den: bigint): number;
  rat_add(an: bigint, ad: bigint, bn: bigint, bd: bigint): number;
  rat_sub(an: bigint, ad: bigint, bn: bigint, bd: bigint): number;
  rat_mul(an: bigint, ad: bigint, bn: bigint, bd: bigint): number;
  rat_div(an: bigint, ad: bigint, bn: bigint, bd: bigint): number;
  rat_cmp(an: bigint, ad: bigint, bn: bigint, bd: bigint): number;
  acct_splits_reset(): number;
  acct_splits_add(num: bigint, den: bigint, currency: number, trading: number): number;
  acct_splits_count(): number;
  acct_splits_validate(allowTrading: number): number;
  acct_normal_balance_credit(typeCode: number): number;
  acct_signed_balance(typeCode: number, num: bigint, den: bigint): number;
  acct_placeholder_allows_split(placeholder: number): number;
  acct_sum_reset(): number;
  acct_sum_add(num: bigint, den: bigint): number;
  acct_sum_num(): bigint;
  acct_sum_den(): bigint;
  acct_sum_count(): number;
}

export const ACCOUNT_TYPE_CODES: Record<string, number> = {
  ROOT: 0,
  ASSET: 1,
  BANK: 2,
  CASH: 3,
  RECEIVABLE: 4,
  LIABILITY: 5,
  CREDIT: 6,
  PAYABLE: 7,
  EQUITY: 8,
  INCOME: 9,
  EXPENSE: 10,
  TRADING: 11,
};

const STATUS_MESSAGES: Record<number, string> = {
  [-1]: "signed 64-bit rational overflow",
  [-2]: "rational denominator must be non-zero",
  [-3]: "rational division by zero",
  [-4]: "splits do not sum to zero",
  [-5]: "transaction requires at least two splits",
  [-6]: "too many splits or currency groups",
  [-7]: "placeholder account cannot accept direct splits",
  [-8]: "unknown account type",
};

export function statusToCode(status: number): CoreErrorCode | undefined {
  if (status === 0) return undefined;
  if (status === -7) return "E_PLACEHOLDER_ACCOUNT";
  if (status === -4 || status === -5 || status === -6) return "E_UNBALANCED_TX";
  return "E_NUMERIC_OVERFLOW";
}

export function statusMessage(status: number): string {
  return STATUS_MESSAGES[status] ?? `core status ${status}`;
}

function throwOnStatus(status: number, operation: string): void {
  if (status === 0) return;
  throw new CoreError(statusToCode(status) ?? "E_NUMERIC_OVERFLOW", `${operation}: ${statusMessage(status)}`, status);
}

/** Scan a core.wasm binary and prove it imports zero host functions. */
export function scanCoreImports(bytes: Uint8Array | ArrayBuffer): WasmImport[] {
  const source = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const module = new WebAssembly.Module(source as unknown as BufferSource);
  const imports = WebAssembly.Module.imports(module) as unknown as WasmImport[];
  if (imports.length > 0) {
    const names = imports.map((entry) => `${entry.module}.${entry.name}`).join(", ");
    throw new CoreError(
      "E_WASM_ABI_MISMATCH",
      `core.wasm must import zero host functions; found: ${names}`,
    );
  }
  return imports;
}

export function defaultCoreWasmPath(): string {
  const fromEnv = process.env.SURE_APP_CORE_WASM ?? process.env.SURE_ACCOUNTING_CORE_WASM;
  if (typeof fromEnv === "string" && fromEnv.trim().length > 0) return fromEnv;
  return fileURLToPath(new URL("./core.wasm", import.meta.url));
}

export interface LoadedCore {
  readonly abiVersion: number;
  readonly exports: CoreExports;
  readonly imports: WasmImport[];
  instantiate(): void;
  rational(): RationalAmount;
  normalize(num: bigint | number | string, den: bigint | number | string): RationalAmount;
  add(a: RationalAmount, b: RationalAmount): RationalAmount;
  sub(a: RationalAmount, b: RationalAmount): RationalAmount;
  mul(a: RationalAmount, b: RationalAmount): RationalAmount;
  div(a: RationalAmount, b: RationalAmount): RationalAmount;
  compare(a: RationalAmount, b: RationalAmount): -1 | 0 | 1;
  validateSplits(splits: readonly SplitInput[], options?: { allowTrading?: boolean }): ValidationResult;
  normalBalanceCredit(type: string | number): boolean;
  signedBalance(type: string | number, value: RationalAmount): RationalAmount;
  assertPlaceholderAllowsSplit(placeholder: boolean | number): void;
  sum(values: readonly RationalAmount[]): RationalAmount;
  ping(): unknown;
}

export function loadCore(wasmBytes?: Uint8Array): LoadedCore {
  const bytes = wasmBytes ?? new Uint8Array(readFileSync(defaultCoreWasmPath()));
  const imports = scanCoreImports(bytes);
  const module = new WebAssembly.Module(bytes as unknown as BufferSource);
  const instance = new WebAssembly.Instance(module, {});
  const exports = instance.exports as unknown as CoreExports;
  if (typeof exports.sure_version !== "function") {
    throw new CoreError("E_WASM_ABI_MISMATCH", "core.wasm does not export sure_version()");
  }
  const abiVersion = exports.sure_version();
  if (abiVersion !== CORE_ABI_VERSION) {
    throw new CoreError(
      "E_WASM_ABI_MISMATCH",
      `expected core ABI ${CORE_ABI_VERSION}, got ${String(abiVersion)}`,
    );
  }

  const asI64 = (value: bigint | number | string): bigint => {
    let parsed: bigint;
    try {
      parsed = asBigInt(value);
    } catch (error) {
      throw new CoreError(
        "E_NUMERIC_OVERFLOW",
        error instanceof Error ? error.message : String(error),
        -1,
      );
    }
    if (parsed < I64_MIN || parsed > I64_MAX) {
      throw new CoreError(
        "E_NUMERIC_OVERFLOW",
        "E_NUMERIC_OVERFLOW: integer outside signed 64-bit range",
        -1,
      );
    }
    return parsed;
  };
  const readResult = (): RationalAmount => ({ num: exports.rat_num(), denom: exports.rat_den() });
  const normalize = (num: bigint | number | string, den: bigint | number | string): RationalAmount => {
    throwOnStatus(exports.rat_normalize(asI64(num), asI64(den)), "rat_normalize");
    return readResult();
  };
  const binary = (
    op: "rat_add" | "rat_sub" | "rat_mul" | "rat_div",
    a: RationalAmount,
    b: RationalAmount,
  ): RationalAmount => {
    throwOnStatus(
      exports[op](asI64(a.num), asI64(a.denom), asI64(b.num), asI64(b.denom)),
      op,
    );
    return readResult();
  };

  return {
    abiVersion,
    exports,
    imports,
    instantiate() {
      const status = exports.sure_init(0, 0);
      if (status !== 0) {
        throw new CoreError("E_WASM_ABI_MISMATCH", `sure_init returned ${status}`);
      }
    },
    rational: readResult,
    normalize,
    add: (a, b) => binary("rat_add", a, b),
    sub: (a, b) => binary("rat_sub", a, b),
    mul: (a, b) => binary("rat_mul", a, b),
    div: (a, b) => binary("rat_div", a, b),
    compare(a, b) {
      throwOnStatus(
        exports.rat_cmp(asI64(a.num), asI64(a.denom), asI64(b.num), asI64(b.denom)),
        "rat_cmp",
      );
      const result = exports.rat_cmp_result();
      return result < 0 ? -1 : result > 0 ? 1 : 0;
    },
    validateSplits(splits, options = {}) {
      exports.acct_splits_reset();
      for (const split of splits) {
        const valueNum = asI64(split.valueNum);
        const valueDenom = asI64(split.valueDenom);
        if (valueDenom === 0n) {
          return {
            ok: false,
            status: -2,
            code: "E_NUMERIC_OVERFLOW",
            error: statusMessage(-2),
          };
        }
        if (valueDenom < 0n) {
          if (valueNum === I64_MIN || valueDenom === I64_MIN) {
            return {
              ok: false,
              status: -1,
              code: "E_NUMERIC_OVERFLOW",
              error: statusMessage(-1),
            };
          }
          const normalized = exports.acct_splits_add(
            -valueNum,
            -valueDenom,
            split.currency ?? 0,
            split.trading ? 1 : 0,
          );
          if (normalized !== 0) {
            return {
              ok: false,
              status: normalized,
              code: statusToCode(normalized),
              error: statusMessage(normalized),
            };
          }
          continue;
        }
        const status = exports.acct_splits_add(
          valueNum,
          valueDenom,
          split.currency ?? 0,
          split.trading ? 1 : 0,
        );
        if (status !== 0) {
          return {
            ok: false,
            status,
            code: statusToCode(status),
            error: statusMessage(status),
          };
        }
      }
      const status = exports.acct_splits_validate(options.allowTrading ? 1 : 0);
      if (status === 0) return { ok: true, status: 0 };
      return {
        ok: false,
        status,
        code: statusToCode(status),
        error: statusMessage(status),
      };
    },
    normalBalanceCredit(type) {
      const code = typeof type === "number" ? type : ACCOUNT_TYPE_CODES[type];
      if (code === undefined) {
        throw new CoreError("E_NUMERIC_OVERFLOW", `unknown account type: ${String(type)}`, -8);
      }
      const normal = exports.acct_normal_balance_credit(code);
      if (normal < 0) {
        throw new CoreError("E_NUMERIC_OVERFLOW", `unknown account type code: ${code}`, -8);
      }
      return normal === 1;
    },
    signedBalance(type, value) {
      const code = typeof type === "number" ? type : ACCOUNT_TYPE_CODES[type];
      if (code === undefined) {
        throw new CoreError("E_NUMERIC_OVERFLOW", `unknown account type: ${String(type)}`, -8);
      }
      throwOnStatus(
        exports.acct_signed_balance(code, asI64(value.num), asI64(value.denom)),
        "acct_signed_balance",
      );
      return readResult();
    },
    assertPlaceholderAllowsSplit(placeholder) {
      const status = exports.acct_placeholder_allows_split(placeholder ? 1 : 0);
      throwOnStatus(status, "acct_placeholder_allows_split");
    },
    sum(values) {
      exports.acct_sum_reset();
      for (const value of values) {
        throwOnStatus(
          exports.acct_sum_add(asI64(value.num), asI64(value.denom)),
          "acct_sum_add",
        );
      }
      return { num: exports.acct_sum_num(), denom: exports.acct_sum_den() };
    },
    ping() {
      exports.sure_feed(0, 0, 0, 0);
      const result = exports.sure_feed(...writeFeedback(exports, "ping", "{}"));
      if (result !== 0) throw new CoreError("E_WASM_ABI_MISMATCH", "sure_feed failed");
      const len = exports.sure_drain_len();
      if (len === 0) return [];
      const ptr = exports.sure_drain();
      const text = new TextDecoder().decode(
        new Uint8Array(exports.memory.buffer, ptr, len),
      );
      return JSON.parse(text) as unknown;
    },
  };
}

const encoder = new TextEncoder();

function writeFeedback(exports: CoreExports, kind: string, data: string): [number, number, number, number] {
  const kindBytes = encoder.encode(kind);
  const dataBytes = encoder.encode(data);
  const total = kindBytes.length + dataBytes.length;
  const ptr = exports.sure_alloc(total);
  if (!ptr) throw new CoreError("E_WASM_ABI_MISMATCH", "sure_alloc returned 0");
  const view = new Uint8Array(exports.memory.buffer, ptr, total);
  view.set(kindBytes, 0);
  view.set(dataBytes, kindBytes.length);
  return [ptr, kindBytes.length, ptr + kindBytes.length, dataBytes.length];
}
