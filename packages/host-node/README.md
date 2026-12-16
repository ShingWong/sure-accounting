<!-- SPDX-License-Identifier: MIT -->
# @shing.wong/sure-accounting-host-node

**Status:** Phase 5 implemented, verified and review-remediated (GL backend + COA + lazy GnuCash bridge + Web host + lazy WORM/epoch backups).

Host application layer over the zero-I/O core and the published Sure stack
(`@shing.wong/sure-store` ^0.6.1, `@shing.wong/sure-state` 0.2.0,
`@shing.wong/sure-worm` ^0.1.2, `@shing.wong/sure-wasm-helper` ^0.2.1):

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
  placeholder/archived-account guards, account CRUD/archive, journal
  draft/approve/post/reverse/void lifecycle (immutability, `reverses_tx_id`
  links, idempotency-key deduplication incl. concurrent retries), accounting
  period open/soft-close/hard-close enforcement (`E_PERIOD_CLOSED`), exact
  register running balances, and zero-sum trial-balance reports.
- **MIT COA catalog** (`listCoaTemplates`, `getCoaTemplate`,
  `applyCoaTemplate`): validates and atomically applies the 7 clean-room
  templates in `catalog/coa/` on all three engines.
- **Lazy clean-room GnuCash bridge** exported only at
  `@shing.wong/sure-accounting-host-node/gnucash` (`exportGnuCashFile`,
  `importGnuCashFile`, `parseGnuCashXml`/`serializeGnuCashXml`,
  `readGnuCashSqlite`/`writeGnuCashSqlite`): XML and SQLite accounts,
  commodities, transactions/splits, prices, reversal links and GUID/slot
  mapping; imported via dynamic import only when a `gnucash.*` verb runs.
- **Lazy opt-in auth, MFA, RBAC/SoD & lease locks** (`createAccountingAuth`,
  `createAccountingLeaseLocks`): durable SQL `users`/`user_mfa` persistence
  with async scrypt hashes, AES-256-GCM-encrypted TOTP secrets
  (`SURE_ACCOUNTING_MFA_KEY`), single-use recovery codes, declarative
  hierarchical `createRbacPolicy` with separation-of-duties constraints,
  SQL-persisted sessions with revocation/status revalidation,
  `companies.mfa_policy` enforcement, and `LeaseLockManager` with atomic SQL
  leases. `@shing.wong/sure-state` is imported only inside those factories.
- **Web host** (`@shing.wong/sure-accounting-host-node/server`):
  `startAccountingServer` serves the built UI + JSON API + same-origin
  WebSocket push through `@shing.wong/sure-wasm-helper`'s single-port loopback
  host with CSRF/Origin guards, HttpOnly sessions, scoped company/book
  isolation, 409 conflict resync and lazy GnuCash import/export routes. See
  `docs/WEB-UI.md`.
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
