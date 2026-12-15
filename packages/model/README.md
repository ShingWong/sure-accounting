<!-- SPDX-License-Identifier: MIT -->
# @shing.wong/sure-accounting-model

**Status:** Phase 1 skeleton (implementation starts in Phase 3).

Storage-agnostic accounting domain contract modeled after `sure-mail-model`:
- Canonical JSON Schema v1 definitions for GL, multi-company, auth/MFA, lease
  locks, audit, and WORM receipts.
- `SchemaInfo` + `IndexInfo` compatible with `@shing.wong/sure-factor` and
  `@shing.wong/sure-store`.
- Exact rational numeric value objects (`RationalAmount { num: bigint, denom: bigint }`).
- Clean-room GnuCash XML/SQLite mapping definitions (zero GPL code).
