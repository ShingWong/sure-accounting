// SPDX-License-Identifier: MIT
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { mountWasmCore } from "@shing.wong/sure-wasm-helper/wasm-loader";
import { I64_MAX, I64_MIN, normalizeRational } from "@shing.wong/sure-accounting-model";
import {
  CORE_ABI_VERSION,
  CoreError,
  defaultCoreWasmPath,
  loadCore,
  scanCoreImports,
} from "../dist/index.js";
import { assertZeroImports, scanImports } from "../scripts/check-imports.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, "..");
const wasmPath = join(pkg, "dist", "core.wasm");
const wasmBytes = readFileSync(wasmPath);

test("core.wasm is zero-I/O: zero imports and required ABI v1 exports", () => {
  const imports = scanImports(wasmBytes);
  assert.deepEqual(imports, []);
  assert.deepEqual(assertZeroImports(imports), []);
  const module = new WebAssembly.Module(wasmBytes);
  assert.deepEqual(WebAssembly.Module.imports(module), []);
  const exports = WebAssembly.Module.exports(module).map((entry) => entry.name);
  for (const name of [
    "memory",
    "sure_version",
    "sure_abi_version",
    "sure_alloc",
    "sure_init",
    "sure_drain",
    "sure_drain_len",
    "sure_feed",
    "sure_effects",
    "sure_effects_len",
  ]) {
    assert.ok(exports.includes(name), `missing export ${name}`);
  }
  assert.deepEqual(scanCoreImports(wasmBytes), []);
  const core = loadCore(wasmBytes);
  assert.equal(core.abiVersion, CORE_ABI_VERSION);
  assert.equal(core.imports.length, 0);
  assert.equal(core.exports.sure_version(), 1);
  assert.equal(core.exports.sure_alloc(16) > 0, true);
  assert.equal(core.exports.sure_alloc(0), 0);
  assert.equal(core.exports.sure_init(0, 0), 0);
});

test("sure ABI v1 handshake works through sure-wasm-helper mountWasmCore", async () => {
  const seen = [];
  const handle = await mountWasmCore({
    wasmBytes,
    expectedAbi: 1,
    onEffect(effect) {
      seen.push(effect);
      return { acknowledged: true };
    },
  });
  try {
    assert.equal(handle.abiVersion, 1);
    assert.equal(await handle.drive(), 0);
    assert.equal(handle.feed("ping", {}), 0);
    const processed = await handle.drive();
    assert.equal(processed, 1);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].kind, "pong");
    assert.deepEqual(seen[0].data, { version: 1 });
    assert.equal(await handle.drive(), 0);
  } finally {
    handle.close();
  }
});

test("checked i64 rational arithmetic: add/sub/mul/div/normalize/cmp", () => {
  const core = loadCore(wasmBytes);
  assert.deepEqual(core.add({ num: 1n, denom: 2n }, { num: 1n, denom: 3n }), {
    num: 5n,
    denom: 6n,
  });
  assert.deepEqual(core.sub({ num: 1n, denom: 2n }, { num: 1n, denom: 6n }), {
    num: 1n,
    denom: 3n,
  });
  assert.deepEqual(core.mul({ num: 2n, denom: 3n }, { num: 9n, denom: 4n }), {
    num: 3n,
    denom: 2n,
  });
  assert.deepEqual(core.div({ num: 2n, denom: 3n }, { num: 4n, denom: 9n }), {
    num: 3n,
    denom: 2n,
  });
  assert.deepEqual(core.normalize(2n, 4n), { num: 1n, denom: 2n });
  assert.deepEqual(core.normalize(-3n, -6n), { num: 1n, denom: 2n });
  assert.deepEqual(core.normalize(0n, 99n), { num: 0n, denom: 1n });
  assert.equal(core.compare({ num: 1n, denom: 3n }, { num: 1n, denom: 2n }), -1);
  assert.equal(core.compare({ num: 2n, denom: 4n }, { num: 1n, denom: 2n }), 0);
  assert.equal(core.compare({ num: 5n, denom: 2n }, { num: 1n, denom: 2n }), 1);
  assert.equal(core.exports.rat_gcd(12n, 18n), 6n);
  // Exact rational reduction on a value above Number.MAX_SAFE_INTEGER.
  assert.deepEqual(
    core.add(
      { num: 9007199254740993n, denom: 100n },
      { num: -9007199254740993n, denom: 100n },
    ),
    { num: 0n, denom: 1n },
  );
});

test("zero-denominator, divide-by-zero and i64 overflow fail closed", () => {
  const core = loadCore(wasmBytes);
  const max = 9223372036854775807n;
  const min = -9223372036854775808n;
  assert.throws(
    () => core.normalize(1n, 0n),
    (error) => error instanceof CoreError && error.code === "E_NUMERIC_OVERFLOW" && error.status === -2,
  );
  assert.equal(core.exports.rat_normalize(1n, 0n), -2);
  assert.equal(core.exports.rat_div(1n, 1n, 0n, 1n), -3);
  assert.throws(
    () => core.add({ num: max, denom: 1n }, { num: 1n, denom: 1n }),
    (error) => error instanceof CoreError && error.code === "E_NUMERIC_OVERFLOW",
  );
  assert.throws(
    () => core.mul({ num: max, denom: 1n }, { num: 2n, denom: 1n }),
    (error) => error instanceof CoreError && error.code === "E_NUMERIC_OVERFLOW",
  );
  assert.throws(
    () => core.mul({ num: min, denom: 1n }, { num: -1n, denom: 1n }),
    (error) => error instanceof CoreError && error.code === "E_NUMERIC_OVERFLOW",
  );
  assert.throws(
    () => core.sub({ num: max, denom: 1n }, { num: -1n, denom: 1n }),
    (error) => error instanceof CoreError && error.code === "E_NUMERIC_OVERFLOW",
  );
  assert.equal(core.exports.rat_add(max, 1n, 1n, 1n), -1);
});

test("split validation: zero-sum, minimum splits, multi-currency trading", () => {
  const core = loadCore(wasmBytes);
  assert.equal(
    core.validateSplits([
      { valueNum: 100n, valueDenom: 100n },
      { valueNum: -1n, valueDenom: 1n },
    ]).ok,
    true,
  );
  const balancedFractions = core.validateSplits([
    { valueNum: 1n, valueDenom: 3n },
    { valueNum: -2n, valueDenom: 6n },
  ]);
  assert.equal(balancedFractions.ok, true);

  const unbalanced = core.validateSplits([
    { valueNum: 10n, valueDenom: 1n },
    { valueNum: -9n, valueDenom: 1n },
  ]);
  assert.equal(unbalanced.ok, false);
  assert.equal(unbalanced.status, -4);
  assert.equal(unbalanced.code, "E_UNBALANCED_TX");

  const tooFew = core.validateSplits([{ valueNum: 0n, valueDenom: 1n }]);
  assert.equal(tooFew.ok, false);
  assert.equal(tooFew.status, -5);
  assert.equal(tooFew.code, "E_UNBALANCED_TX");

  const badDenom = core.validateSplits([
    { valueNum: 1n, valueDenom: 0n },
    { valueNum: -1n, valueDenom: 1n },
  ]);
  assert.equal(badDenom.ok, false);
  assert.equal(badDenom.code, "E_NUMERIC_OVERFLOW");

  // Cross-currency cancellation must never be accepted: USD +100 and EUR -100
  // are both independently unbalanced, even with trading validation enabled.
  const multiCurrency = [
    { valueNum: 100n, valueDenom: 1n, currency: 1, trading: true },
    { valueNum: -100n, valueDenom: 1n, currency: 2, trading: true },
  ];
  assert.equal(core.validateSplits(multiCurrency).ok, false);
  const crossCurrencyTrading = core.validateSplits(multiCurrency, { allowTrading: true });
  assert.equal(crossCurrencyTrading.ok, false);
  assert.equal(crossCurrencyTrading.status, -4);
  const noTradingFlag = [
    { valueNum: 100n, valueDenom: 1n, currency: 1 },
    { valueNum: -100n, valueDenom: 1n, currency: 2 },
  ];
  assert.equal(core.validateSplits(noTradingFlag, { allowTrading: true }).ok, false);
  const perCurrencyBalanced = [
    { valueNum: 100n, valueDenom: 1n, currency: 1 },
    { valueNum: -100n, valueDenom: 1n, currency: 1 },
    { valueNum: 50n, valueDenom: 1n, currency: 2 },
    { valueNum: -50n, valueDenom: 1n, currency: 2 },
  ];
  assert.equal(core.validateSplits(perCurrencyBalanced).ok, true);
  // Valid 4-split trading transaction: each currency group independently sums
  // to zero (e.g. USD leg + EUR leg via trading accounts).
  const validTrading = [
    { valueNum: 100n, valueDenom: 1n, currency: 1, trading: true },
    { valueNum: -100n, valueDenom: 1n, currency: 1, trading: true },
    { valueNum: 90n, valueDenom: 1n, currency: 2, trading: true },
    { valueNum: -90n, valueDenom: 1n, currency: 2, trading: true },
  ];
  assert.equal(core.validateSplits(validTrading, { allowTrading: true }).ok, true);
  const oneGroupUnbalanced = [
    { valueNum: 100n, valueDenom: 1n, currency: 1, trading: true },
    { valueNum: -100n, valueDenom: 1n, currency: 1, trading: true },
    { valueNum: 90n, valueDenom: 1n, currency: 2, trading: true },
    { valueNum: -89n, valueDenom: 1n, currency: 2, trading: true },
  ];
  assert.equal(core.validateSplits(oneGroupUnbalanced, { allowTrading: true }).ok, false);
});

test("TS normalizeRational matches core.wasm on negative-denominator I64_MIN overflow", () => {
  const core = loadCore(wasmBytes);
  const overflowCases = [
    { num: I64_MIN, denom: -1n },
    { num: 1n, denom: I64_MIN },
    { num: -1n, denom: I64_MIN },
    { num: I64_MIN, denom: I64_MIN },
  ];
  for (const value of overflowCases) {
    assert.equal(core.exports.rat_normalize(value.num, value.denom), -1, `wasm status ${value.num}/${value.denom}`);
    assert.throws(
      () => core.normalize(value.num, value.denom),
      (error) => error instanceof CoreError && error.code === "E_NUMERIC_OVERFLOW",
    );
    assert.throws(() => normalizeRational(value), /E_NUMERIC_OVERFLOW/);
  }
  for (const value of [
    { num: 3n, denom: -6n },
    { num: -I64_MAX, denom: -I64_MAX },
    { num: 0n, denom: -5n },
    { num: 7n, denom: 1n },
  ]) {
    assert.deepEqual(normalizeRational(value), core.normalize(value.num, value.denom));
  }
});

test("account sign rules, placeholder guard and exact trial-balance sum", () => {
  const core = loadCore(wasmBytes);
  assert.equal(core.normalBalanceCredit("ASSET"), false);
  assert.equal(core.normalBalanceCredit("EXPENSE"), false);
  assert.equal(core.normalBalanceCredit("LIABILITY"), true);
  assert.equal(core.normalBalanceCredit("EQUITY"), true);
  assert.equal(core.normalBalanceCredit("INCOME"), true);
  assert.deepEqual(core.signedBalance("INCOME", { num: 25n, denom: 100n }), {
    num: -1n,
    denom: 4n,
  });
  assert.deepEqual(core.signedBalance("ASSET", { num: 25n, denom: 100n }), {
    num: 1n,
    denom: 4n,
  });
  core.assertPlaceholderAllowsSplit(false);
  assert.throws(
    () => core.assertPlaceholderAllowsSplit(true),
    (error) => error instanceof CoreError && error.code === "E_PLACEHOLDER_ACCOUNT",
  );
  assert.deepEqual(
    core.sum([
      { num: 1n, denom: 3n },
      { num: 1n, denom: 6n },
      { num: -1n, denom: 2n },
    ]),
    { num: 0n, denom: 1n },
  );
  assert.deepEqual(
    core.sum([
      { num: 9007199254740993n, denom: 100n },
      { num: 1n, denom: 100n },
    ]),
    { num: 4503599627370497n, denom: 50n },
  );
});

test("core AssemblyScript source contains no floating-point ledger math", () => {
  const source = readFileSync(join(pkg, "assembly", "index.ts"), "utf8");
  assert.equal(/\bf64\b/.test(source), false);
  assert.equal(/\bFloat64Array\b/.test(source), false);
  assert.equal(/Math\.(sqrt|pow|sin|cos|log|exp|random)/.test(source), false);
  assert.equal(/declare\s+function\s+abort|@external/.test(source), false);
  assert.match(source, /export function sure_version\(\)/);
  assert.match(source, /export function sure_alloc\(/);
  assert.match(source, /export function sure_init\(/);
  assert.match(source, /export function sure_drain\(/);
  assert.match(source, /export function sure_feed\(/);
});
