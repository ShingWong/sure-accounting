<!-- SPDX-License-Identifier: MIT -->
# @shing.wong/sure-accounting-core

**Status:** Release Candidate 3 (`0.1.0-rc.3`, 2026-12-17) — Phase 3 implemented and RC2 review remediation included; published on npm.

Zero-I/O AssemblyScript core compiled to `dist/core.wasm` (Sure ABI v1). The
module imports **zero host functions** — enforced at build time by the binary
import-section scanner and at test time by both the scanner and
`WebAssembly.Module.imports`.

## Sure ABI v1 exports

| Export | Signature | Meaning |
| --- | --- | --- |
| `sure_version` | `() -> i32` | ABI version (`1`) |
| `sure_abi_version` | `() -> i32` | Alias used by `@shing.wong/sure-wasm-helper/wasm-loader` |
| `sure_alloc` | `(len: i32) -> i32` | Allocate host write region in module memory |
| `sure_init` | `(ptr: i32, len: i32) -> i32` | Initialise/reset state; `0` = ok |
| `sure_drain` | `() -> i32` | Pointer to pending UTF-8 JSON effect array |
| `sure_drain_len` | `() -> i32` | Effect byte length; `0` = idle |
| `sure_effects` / `sure_effects_len` | pointers/length aliases | Compatibility with `sureAbi` loader |
| `sure_feed` | `(kindPtr, kindLen, dataPtr, dataLen) -> i32` | Deliver feedback |

The `ping` feed kind emits `[{"kind":"pong","data":{"version":1},"id":1}]`, so
the `mountWasmCore()` drive/feed handshake is verified end to end.

## Accounting exports

- Checked `i64` rational arithmetic: `rat_normalize`, `rat_add`, `rat_sub`,
  `rat_mul`, `rat_div`, `rat_cmp`, `rat_gcd`, plus result getters
  `rat_num`, `rat_den`, `rat_cmp_result`. Denominators are positive after
  reduction; zero denominator, divide-by-zero, and signed 64-bit overflow fail
  closed with distinct status codes.
- Split validation: `acct_splits_reset`, `acct_splits_add`,
  `acct_splits_validate(allowTrading)` — minimum two splits, exact zero-sum
  conservation, and per-currency balanced/trading-account rules.
- Account rules: `acct_normal_balance_credit`, `acct_signed_balance`,
  `acct_placeholder_allows_split`.
- Exact accumulation: `acct_sum_reset`, `acct_sum_add`, `acct_sum_num`,
  `acct_sum_den`, `acct_sum_count`.

No floating-point operand exists in the AssemblyScript source. The JS wrapper
(`loadCore`, `scanCoreImports`) exposes typed helpers that translate negative
status codes into stable `E_NUMERIC_OVERFLOW`, `E_UNBALANCED_TX`,
`E_PLACEHOLDER_ACCOUNT`, and `E_WASM_ABI_MISMATCH` errors.

```js
import { loadCore } from "@shing.wong/sure-accounting-core";

const core = loadCore();
core.add({ num: 1n, denom: 2n }, { num: 1n, denom: 3n }); // { num: 5n, denom: 6n }
core.validateSplits([
  { valueNum: 100n, valueDenom: 100n },
  { valueNum: -1n, valueDenom: 1n },
]); // { ok: true, status: 0 }
```
