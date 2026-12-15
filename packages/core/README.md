<!-- SPDX-License-Identifier: MIT -->
# @shing.wong/sure-accounting-core

**Status:** Phase 1 skeleton (implementation starts in Phase 3).

Zero-I/O AssemblyScript core compiled to `core.wasm` (Sure ABI v1:
`sure_version`, `sure_alloc`, `sure_init`, `sure_drain`, `sure_feed`).

Owns:
- Checked `i64` exact rational arithmetic (`gcd`, add/sub/mul/div, overflow traps).
- Double-entry split balance verification (`SUM(splits) == 0`).
- Multi-currency trading-account balance checks.
- Account-type sign rules & trial-balance aggregation.
- Deterministic canonical JSON serialization for WORM provenance hashing.
