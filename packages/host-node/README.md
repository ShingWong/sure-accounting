<!-- SPDX-License-Identifier: MIT -->
# @shing.wong/sure-accounting-host-node

**Status:** Phase 3 implemented.

Host application layer over the zero-I/O core and the published Sure stack
(`@shing.wong/sure-store` 0.6.0, `@shing.wong/sure-state` 0.2.0):

- **Multi-database `StoreDriver` adapters** (`openDriver`, `sqlExecutorFor`,
  `placeholderFor`) for SQLite (`node:sqlite`, default), Turso
  (`@tursodatabase/database/compat`), and PostgreSQL (`pg`). Dialect facts
  (placeholder style, result envelope, transaction statements, schema version
  SQL) are read from the `sure-store` contract. `pg` and Turso are imported
  lazily and verified identical via the SQLite/Turso/PG parity suite.
- **Schema bootstrap** (`applySchema`, `schemaStatus`, `initCoreBook`,
  `initAccountingHost`): default `init` creates exactly the minimal 7-table
  Core GL SQLite profile and seeds the default book + base currency with zero
  multi-company, WORM, backup, MFA/RBAC, or AI ceremony. Advanced modules are
  opt-in via `modules` / `profile`.
- **`AccountingStore`** (`createAccountingStore`): portable parameterized
  repository with exact-rational transaction validation through `core.wasm`,
  placeholder-account guards, and trial-balance aggregation.
- **Lazy opt-in auth, MFA, RBAC/SoD & lease locks** (`createAccountingAuth`,
  `createAccountingLeaseLocks`): `createSimpleAuth`, TOTP MFA with recovery
  codes, declarative hierarchical `createRbacPolicy` with separation-of-duties
  constraints, SQL-persisted sessions, and `LeaseLockManager` with atomic SQL
  leases. `@shing.wong/sure-state` is imported only inside those factories.
- **Pluggable ports + deterministic offline fakes**: `WormArchivePort`
  (`createFakeWormPort`), `MailPort` (`createFakeMailPort`), `BrainPort`
  (`createFakeBrainPort`), `AiProviderPort` (`createFakeAiPort`), plus a lazy
  `importOptionalModule` helper for Phase 5/6 opt-in adapters.

```js
import { initCoreBook, openAccountingHost } from "@shing.wong/sure-accounting-host-node";

const host = await openAccountingHost({ engine: "sqlite", path: "./data/accounting.db" });
const init = await initCoreBook(host.driver); // 7 core tables by default
const trial = await host.store.trialBalance(init.bookId);
await host.close();
```
