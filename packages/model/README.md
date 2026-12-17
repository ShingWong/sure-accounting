<!-- SPDX-License-Identifier: MIT -->
# @shing.wong/sure-accounting-model

**Status:** Release Candidate 3 (`0.1.0-rc.3`, 2026-12-17) — Phase 3 implemented plus `companies.is_demo`/`company_branding` schema additions and RC2 review remediation included; published on npm.

Storage-agnostic accounting domain contract modeled after `sure-mail-model`:

- **Canonical JSON Schemas v1** for `Company`, `Book`, `Commodity`, `Account`,
  `Transaction`, `Split`, `Lot`, `AccountingPeriod`, `Price`, `MetadataSlot`,
  `User`, `RoleAssignment`, `LeaseLock`, `WormReceipt`, and `AuditEvent`
  (`CANONICAL_SCHEMAS`, `getSchema`, `listSchemas`), mirrored as inspectable
  `schemas/*.schema.json` files with exact-int64 and rational-amount definitions.
- **Exact rational value objects** (`RationalAmount { num: bigint, denom: bigint }`,
  `normalizeRational`, `addRational`, `subRational`, `mulRational`,
  `divRational`, `compareRational`, `rationalToWire`, `rationalFromWire`) with
  checked signed 64-bit bounds.
- **Modular table specs:** minimal default **7-table Core GL** profile
  (`books`, `commodities`, `accounts`, `accounting_periods`, `transactions`,
  `splits`, `metadata_slots`) plus opt-in `multi-company`, `auth`, `worm`,
  `advanced-gl`, `ai`, and `subledgers` modules (39 tables / 7 modules with all
  opt-ins, including `companies.is_demo` and `company_branding`).
- **Deterministic DDL** rendered through `@shing.wong/sure-store` engine
  contracts (`renderSchemaDdl`, `renderDdl`) for SQLite, Turso, and PostgreSQL;
  engine type maps and identifier quoting are read from the contract, not
  hard-coded.
- **`SchemaInfo` / `IndexInfo`** compatible with `@shing.wong/sure-factor`
  (`buildSchemaInfo`, `CORE_SCHEMA_INFO`), built from the same table specs as
  the DDL.

```js
import { CORE_SCHEMA_INFO, renderSchemaDdl, rational } from "@shing.wong/sure-accounting-model";

const core = renderSchemaDdl("sqlite"); // exactly 7 tables + indexes
const all = renderSchemaDdl("postgres", { profile: "all" });
const amount = rational(1250n, 100n); // $12.50 as 25/2
```
