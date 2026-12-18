<!-- SPDX-License-Identifier: MIT -->
# @shing.wong/sure-accounting-host-node

**Status:** Release Candidate 4 (`0.1.0-rc.4`, 2026-12-18) — Phase 6B offline flagship implemented plus company list/create, Example Company demo/training (`./demo`), branding (`./branding`), draft update/filter APIs, 39-table/7-module schema (default still 7-table Core GL), and RC2 review remediation (`system_admin`-only global/demo/company/user/assign operations, demo-scope isolation/lifecycle serialization, creator+`last_edited_by` SoD with WORM actor, auth-active CLI session/MFA/RBAC before book lookup, branding/HTTP hardening). Published on npm with the 7 MIT COA templates bundled under `catalog/coa/`.

Host application layer over the zero-I/O core and the published Sure stack
(`@shing.wong/sure-store` ^0.6.1, `@shing.wong/sure-state` 0.2.0,
`@shing.wong/sure-worm` ^0.1.3, `@shing.wong/sure-wasm-helper` ^0.2.1):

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
  templates in `catalog/coa/` (bundled in the published npm package and also
  overridable via `SURE_ACCOUNTING_COA_DIR`) on all three engines.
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
- **Lazy extended accounting modules:**
  - `@shing.wong/sure-accounting-host-node/subledgers`: AR/AP contacts, jobs
    and cost centers; invoices/bills/credit notes with atomic draft →
    approved → posted workflow and immutable posted documents; payment
    application and payment batches; bank statement import/list/rules/match
    and reconciliation sessions; exact-rational FX rates/revaluation/realized
    adjustments/consolidation; budgets/dimensions/variance; recurring
    scheduled journals with idempotent `scheduled_runs`. Legal documents and
    decisions append WORM Tier 2 events (`subledger.*`, `ai.decision_sealed`).
  - `@shing.wong/sure-accounting-host-node/bank-import`: clean-room bounded
    OFX/QFX/QIF/CSV/MT940 statement parsers with exact rational amounts and
    fail-closed `E_BANK_IMPORT_INVALID` validation.
  - `@shing.wong/sure-accounting-host-node/ai-workflows`: optional
    document ingestion (SHA-256 + WORM attachment seal), categorization and
    anomaly proposals with optional `BrainPort`, MFA/RBAC/SoD-gated approval
    (optional bill/invoice creation + GL posting), rejection, invoice email,
    read-only financial Q&A and month-end checklist; lazy
    `@shing.wong/sure-mail-model` adapter and optional `sure-gentic` bridge.
  - `@shing.wong/sure-accounting-host-node/branding`: company branding text/logo
    storage with validation, optimistic versions and inline-SVG-only logos
    sanitized through `@shing.wong/sure-document@^0.3.1` (`sanitizeInlineSvg`,
    32 KiB cap, SHA-256, wordmark fallback, alt/maxHeight/monochrome).
  - `@shing.wong/sure-accounting-host-node/demo`: deterministic optional
    Example Company (`example-company`, `is_demo=true`, `worm_enabled=false`,
    no WORM rows/S3 calls) with guarded create/status/reset/remove, production
    conflict checks and scoped rollback-safe cleanup; plus company list/create
    and draft `PATCH`/filter/pagination APIs.
- **Pluggable ports + deterministic offline fakes**: `WormArchivePort`
  (`createFakeWormPort`), `MailPort` (`createFakeMailPort`), `BrainPort`
  (`createFakeBrainPort`), `AiProviderPort` (`createFakeAiPort`), plus lazy
  `importOptionalModule` and env-gated `sure-mail-model`/`sure-gentic`/
  Positronic adapters. Extend the HTTP host (`./server`) with `/api/customers`,
  `/api/vendors`, `/api/invoices`, `/api/bills`, `/api/payments`,
  `/api/payment-batches`, `/api/bank/*`, `/api/fx/*`, `/api/dimensions/*`,
  `/api/budgets`, `/api/scheduled`, `/api/ai/*` routes using the same
  auth/RBAC/MFA/scope enforcement as GL routes.

```js
import { initCoreBook, openAccountingHost } from "@shing.wong/sure-accounting-host-node";

const host = await openAccountingHost({ engine: "sqlite", path: "./data/accounting.db" });
const init = await initCoreBook(host.driver); // 7 core tables by default
const trial = await host.store.trialBalance(init.bookId);
await host.close();
```
