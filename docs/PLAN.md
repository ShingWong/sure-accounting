<!-- SPDX-License-Identifier: MIT -->
# Master Build Plan — `sure-accounting`

This document defines the multi-phase build plan, deliverables, dependencies,
and exit gates for `sure-accounting`.

> **Note on phase numbering:** Phases 4 and 6 are split into `4A`/`4B` and
> `6A`/`6B+` to preserve clean delivery boundaries between backend/CLI, UI,
> GL reports, and extended accounting modules.

---

## Phase 1 — Planning, Asset Audit & Project Scaffolding (Complete)

**Goal:** Align architecture, verify Sure-stack asset inventory, establish
licensing boundaries (MIT clean-room vs GnuCash GPL), define Phase 2
foundational gaps, and scaffold `/sure-accounting`.

**Deliverables:**
- Sure stack asset inventory & baseline pins verified against `sure-master`.
- Licensing & clean-room policy documented (`HUB-LIC-001`..`003`): MIT
  clean-room schema/COA catalog + GnuCash importer/exporter rather than copying
  GPL files.
- Complete design documents: `docs/ARCHITECTURE.md`, `docs/SCHEMA-DESIGN.md`,
  `docs/FOUNDATION-GAPS.md`, `docs/ERRORS.md`, `docs/PLAN.md`.
- Repository scaffold: `LICENSE`, `.gitignore`, pinned `.github/workflows/ci-gate.yml`,
  `.security-gate.json`, `.env.example`, `AGENTS.md`, `package.json`,
  `tsconfig.base.json`, workspace package skeletons, and `session-state.md`.

**Exit Gate:**
- Stakeholder sign-off on open design decisions in `session-state.md`.
- Local git repo initialized with clean security gate hygiene (zero secrets,
  private IPs, or local paths).

---

## Phase 2 — Foundational Package Enhancements (Sure Stack + Positronic)

> **Status (2026-12-15): code complete.** Published packages now consumed:
> `sure-store@^0.6.1`, `sure-state@0.2.0`, `sure-ui@0.5.0`,
> `sure-factor@^0.8.3`, `sure-wasm-helper@^0.2.1`, `sure-worm@^0.1.3`, and
> `sure-document@^0.2.2`. Separate `sure-store-driver-*` packages remain
> unpublished; host-node consumes the `sure-store@0.6.x` contract directly.**

**Goal:** Close upstream gaps in foundational packages before product code
works around them (`CC-STACK-001`..`005`). **Binding rule:** enhance upstream
Sure stack packages and Positronic first whenever a capability is reusable; do
not build local workarounds in `sure-accounting`. Full work orders live in
[`docs/FOUNDATION-GAPS.md`](FOUNDATION-GAPS.md).

**Approved Sequencing:** Prioritize **Track A (`sure-store` + `sure-state`)**
first so Phase 3 (schemas, WASM core, backend, CLI) can begin as soon as Track
A lands, while **Track B (`sure-factor` + `sure-ui` + `sure-document` +
`sure-mail` + new `@shing.wong/sure-worm` + `positronic`)** runs in parallel
ahead of Phase 4B / Phase 5 / Phase 6A.

**Workstreams:**
1. **`sure-store` (`0.5.0` → `0.6.0`):**
   - Ship uniform runtime driver adapters (`drivers/node-sqlite`, `drivers/turso`,
     `drivers/pg`) with a shared `StoreDriver` interface (`query`, `execute`,
     `withTransaction`, parameter binding `?`/`$n`, `schemaVersion` runner).
   - Verify exact 64-bit integer (`BIGINT`) and `NUMERIC` round-trips plus
     atomic upsert-based lease lock SQL across SQLite, Turso, and PostgreSQL in
     `verification/live/`.
2. **`sure-state` (`0.1.10` → `0.2.0`):**
   - Pluggable persistent `SessionStore` contract (SQL-backed reference adapter).
   - Scoped hierarchical RBAC policy helpers (`companyId` + `role` + `action` +
     separation-of-duties hook).
   - Optional zero-dependency RFC 6238 TOTP MFA + recovery codes in `SimpleAuth`.
   - Durable `LeaseLock` & `WriteFence` helpers complementing existing
     `stampFor`/`ConflictError` (409).
3. **`sure-factor` (`0.7.0` → `0.8.0`) & `sure-ui` (`0.4.0` → `0.5.0`):**
   - Accounting field types in `sure-factor/catalog/types/`: `money-minor`,
     `iso-currency`, `account-code`, `fiscal-period`, `journal-ref`.
   - Reusable catalog components in `sure-store/components/` + `sure-factor`:
     `tree-table` (for hierarchical COA), `split-line-editor` (multi-line
     balanced debit/credit grid), `approval-banner`.
   - Shared DOM element factory in `sure-ui` (closes `EXC-UI-001` / `EXC-UI-003`
     and keeps `sure-accounting` UI 100% free of local `h()` factories).
   - Tabular numeric alignment tokens (`font-variant-numeric: tabular-nums`) in
     `sure-ui`.
4. **`sure-document` (`0.1.0` → `0.2.0`):**
   - Multi-page flowing table continuation with repeated column headers and
     carried-forward subtotals (required for multi-page General Ledger detail
     and Trial Balance reports).
   - Currency/accounting negative formatting helpers (e.g. `(1,234.56)`).
5. **`positronic` (enterprise security blockers, optional integration):**
   - Resolve `HUB-SEC-001` (PEEP JWT auth + safe bind/CORS), `HUB-SEC-002`
     (org-scoped verbs), and `HUB-SEC-003` (`capture_user=false` enforcement)
     before multi-user AI memory deployment.
6. **`sure-android-helper` (parallel / non-blocking until Phase 6B+):**
   - Complete physical-arm64 benchmark + signing secrets to unblock `v0.1.0`.

**Exit Gate:**
- All upgraded Sure packages pass their own `npm run verify` / `ci` suites and
  `sure-master`'s `check-stack-reuse.mjs` and `sync-stack-overview.mjs`.

---

## Phase 3 — Canonical Schemas, Core Engine, Multi-DB Backend & CLI Foundation (Implemented — 2026-12-15)

> **Status: complete and verified.** See `session-state.md` for exact test,
> parity and cold-start evidence. Implementation notes:
> - `packages/model`: 15 canonical JSON Schema v1 files + `SchemaInfo` +
>   deterministic DDL from `@shing.wong/sure-store` 0.6.0 contracts; minimal
>   7-table Core GL simple profile plus opt-in modules (50 tables / 7 modules
>   total after Phase 6B).
> - `packages/core`: zero-I/O AssemblyScript `core.wasm` (ABI v1:
>   `sure_version`, `sure_alloc`, `sure_init`, `sure_drain`, `sure_feed`, plus
>   `sure_abi_version`/`sure_effects*` helper aliases), checked `i64` rational
>   arithmetic, split/multi-currency validation, account sign rules and exact
>   sums; zero host imports proven in build + tests.
> - `packages/host-node`: SQLite/Turso/PostgreSQL `StoreDriver` adapters over
>   the measured `sure-store` contract, `AccountingStore`, schema bootstrap,
>   lazy opt-in auth/MFA/RBAC/SoD/lease locks via `sure-state` 0.2.0, pluggable
>   ports + offline fakes. Default `init` is the minimal 7-table Core GL SQLite
>   profile with no ceremony.
> - `packages/cli`: dual human + `--agent` JSON envelope CLI, bundled
>   `SKILL.md` with drift check, `doctor`, `init`, `db migrate`, `db status`,
>   `help.schema`; strict lazy imports verified by an ESM loader-hook test.
> - **Deferred to later phases:** `sure-document@0.2.0` reports (Phase 6A),
>   `sure-worm` PQC/WORM + epoch backups (Phase 5), `sure-mail`/`sure-gentic`/
>   Positronic adapters (Phase 6B+), SEA packaging `< 300 ms` gate (Phase 4B /
>   6B+), and the Phase 4A GL verbs + COA catalog + GnuCash bridge.

**Goal:** Build the storage-agnostic domain model, zero-I/O WASM double-entry
core, multi-database host backend, auth/MFA/lock subsystems, and dual human +
`--agent` CLI harness.

**Deliverables:**
- `packages/model`: JSON Schema v1 for `Company`, `Book`, `Commodity`,
  `Account`, `Transaction`, `Split`, `Lot`, `AccountingPeriod`, `Price`,
  `MetadataSlot`, `User`, `RoleAssignment`, `LeaseLock`, `WormReceipt`,
  `AuditEvent`; `SchemaInfo` + deterministic DDL generator via `sure-store`.
- `packages/core`: AssemblyScript zero-I/O WASM core (`core.wasm`, ABI v1)
  implementing exact `i64` rational arithmetic (`gcd`, add/sub/mul/div,
  overflow checks), double-entry zero-sum split validation, multi-currency
  imbalance/trading-account validation, account-type sign rules, and canonical
  hash-envelope serialization.
- `packages/host-node`:
  - `AccountingStore` running identically on SQLite (`node:sqlite`), Turso,
    and PostgreSQL via `sure-store`.
  - Auth service: `sure-state` `SimpleAuth` + persistent sessions + company
    RBAC + optional TOTP MFA + separation-of-duties guard.
  - Concurrency service: Period locks + DB-backed `LeaseLock` with heartbeat &
    expiry + row `version` optimistic fencing (`409 Conflict`).
  - Pluggable port interfaces + deterministic offline fakes: `WormArchivePort`,
    `MailPort`, `BrainPort`, `AiProviderPort`.
- `packages/cli`:
  - `sure-accounting` executable (Node ≥ 22), supporting both human flags and
    `--agent '<json>'` / `--agent -` / `--agent-stdin` envelopes (**Code Mode
    first**: bundled progressive-disclosure `SKILL.md` + plain ESM API +
    `help.schema`; optional thin `mcp` shim strictly opt-in for legacy hosts).
  - **Simple-by-default bootstrap:** `sure-accounting init` creates a minimal
    Core GL SQLite book with zero WORM/backup/multi-company/MFA ceremony;
    advanced modules (`--multi-company`, `--auth`, `--worm`, `--engine pg|turso`)
    are cleanly enabled on demand.
  - Core commands: `doctor`, `init`, `db migrate`, `company create|list|use`,
    `user add|role|mfa-setup|login|logout`, `lock list|release`, `help.schema`.

**Exit Gate:**
- 100% pass on SQLite, Turso, and PostgreSQL parity tests (identical queries
  and exact rational balances across all three engines).
- `--agent` envelope contract tests pass (valid JSON only, secrets rejected in
  argv, deterministic exit codes).
- Zero-I/O check on `core.wasm` (only `env.abort` imported).
- Headless `--agent` CLI cold-start median **`< 150 ms`** (5-run median, lazy
  opt-in imports verified).

---

## Phase 4A — General Ledger (GL) Backend, CLI & Sample COA Catalog

> **Status (2026-12-15): implemented and verified.** GL backend + human/`--agent`
> CLI (`coa`, `account`, `journal`, `register`, `trial-balance`, `period`,
> `gnucash`), 9 MIT COA templates in `catalog/coa/`, clean-room lazy GnuCash
> XML/SQLite bridge, and property/fuzz/3-engine invariant tests are complete.
> See `session-state.md` §7 for exact evidence.

**Goal:** Deliver a complete, production-grade General Ledger usable end-to-end
by both humans and AI agents via CLI and API.

**Deliverables:**
- **Sample Chart of Accounts Catalog (`catalog/coa/`):** MIT-licensed JSON/YAML
  templates with standard account codes, hierarchy, normal balance, and
  placeholder flags:
  1. `us-small-business-gaap` (Service & General Small Business)
  2. `us-saas-tech` (SaaS / Software Company)
  3. `us-retail-inventory` (Retail / COGS & Inventory)
  4. `us-nonprofit-501c3` (Non-Profit / Fund Accounting basics)
  5. `us-freelancer-sole-prop` (Schedule C / Independent Consultant)
  6. `personal-common` (Personal / Household Common Accounts)
  7. `holding-multi-entity` (Holding Company + Intercompany Due-To/Due-From)
  8. `us-premium-finance-gaap` (US Premium Finance — GAAP)
- **GL Backend & CLI verbs:**
  - `coa catalog`, `coa apply <template>`, `account create|list|tree|update|archive`
  - `journal draft|approve|post|reverse|void|list|get` (multi-split,
    multi-currency, attachments by SHA-256, idempotency key)
  - `register <account>` (running balance, filter by date/reconcile status)
  - `trial-balance [--as-of YYYY-MM-DD]` (verified debits == credits)
  - `period list|open|soft-close|hard-close|year-end-close`
  - `gnucash import <file.gnucash|sqlite>` and `gnucash export` (clean-room MIT
    interoperability bridge).

**Exit Gate:**
- Double-entry invariants proved with property/fuzz tests (unbalanced entries
  rejected, closed periods reject backdated posts, reversals link cleanly,
  trial balance always nets to zero).
- All 9 COA templates validate and bootstrap cleanly on all 3 DB engines.
- Agent smoke test: an AI agent initializes a company, applies a COA, posts
  balanced entries, closes a period, and pulls a trial balance purely through
  `--agent`.

---

## Phase 4B — Initial Server-Hosted Web UI (Sure Stack)

> **Status (2026-12-15): implemented and verified; Phase 4B review remediation
> complete.** Server-hosted zero-hydration UI (`ui/`) generated from
> `sure-factor@0.8.1` + `sure-ui@0.5.0`, served with
> `sure-wasm-helper@0.2.0` (`serve` CLI command), durable auth/RBAC/MFA via
> `createAccountingAuth` + `sure-state@0.2.0` (AES-256-GCM TOTP projection,
> session revocation, MFA policies, rate limiting), server-first stores with
> WS push and 409 resync, committed `sure-web-testing` desktop/multi-user/mobile
> E2E matrix (incl. real TOTP + GnuCash import), and packaged SEA cold start
> median well under 300 ms with isolated cache/DB. See `docs/WEB-UI.md` and
> `session-state.md` §8–§9 for exact evidence.

**Goal:** Deliver a clean, server-hosted multi-user Web UI built strictly from
`sure-factor` + `sure-ui` + `sure-state` + `sure-wasm-helper`.

**Deliverables:**
- Host HTTP + WebSocket server built on `@shing.wong/sure-wasm-helper`
  (`createLoopbackHost` for local desktop/SEA mode + configurable server bind
  with TLS reverse-proxy awareness, CSRF/Origin checks, `HttpOnly` cookies).
- **Zero hand-rolled HTML:** every screen and generic control is generated from
  `sure-factor` + `sure-store/components` and styled by `sure-ui` (with zero
  local DOM factories and zero HTML sinks):
  - Auth & optional MFA verification screen + company switcher.
  - Chart of Accounts tree viewer & account CRUD.
  - Balanced Journal Entry composer (live debit/credit balance indicator,
    draft/approval/post workflow).
  - Account Register & Trial Balance view.
  - Accounting Periods & Active Locks inspector.
  - Settings (theme switcher across all 7 `sure-ui` themes, user/role admin,
    WORM/Mail/AI configuration).
- Real-time multi-user sync via `sure-state` (`server-first` strategy,
  WebSocket invalidation push, `409 Conflict` resync banner, active lock
  badges).
- Committed `sure-web-testing` Playwright E2E suite (desktop + mobile viewports).

**Exit Gate:**
- `sure-master/scripts/check-stack-reuse.mjs` reports zero violations and zero
  HTML sinks.
- Multi-user Playwright test verifies concurrent edit conflict handling (409)
  and live WebSocket updates between two browser sessions.
- Packaged server/loopback cold-start gate (`npm run bench:cold` via
  `@shing.wong/sure-wasm-helper/bench-cold`) **`< 300 ms`** 5-run median
  (zero hydration, lazy opt-in modules).

---

## Phase 5 — S3 WORM Archival, Hybrid PQC Provenance & Epoch DB Backups

> **Status (2026-12-15): implemented, verified and review-remediated.**
> Consumes published `@shing.wong/sure-worm@^0.1.3` (multi-key `verifyKeys`
> keyring + recipient-keyId-scoped chunk dedup) and
> `@shing.wong/sure-wasm-helper@^0.2.1` (minified SEA entry + code cache)
> strictly lazily: minimal 7-table Core GL default boot and `worm_enabled=false`
> companies never import PQC code. Tier 1 + Tier 2 event coverage, per-company
> `strict`/`outbox` modes with atomic crash recovery and the
> `E_WORM_PENDING_BLOCKED` close/year-end/proof/policy gate in all modes,
> transactional multi-currency `period year-end-close`, transactional snapshots
> with per-book anchors, epoch-pinned encrypted chunked backups with offline
> public-key-only host custody and multi-book `worm restore --replay`,
> WORM CLI verbs and RBAC-gated Web UI screens, and offline
> SQLite/Turso/PostgreSQL tests are complete, with all 19 Phase 5 review
> findings `REV-ACC-5-001`..`019` closed. The opt-in live LAN S3 Object Lock
> suite passed against the configured bucket (endpoint/credentials redacted).
> See `session-state.md` §10 for exact evidence.

**Goal:** Integrate the new upstream MIT package **`@shing.wong/sure-worm`**
and live-verify immutable Transaction WORM (Tier 1 + Tier 2), Hybrid PQC
authenticity, and Epoch-Pinned Chunked DB Backups against the configured LAN
S3 WORM buckets.

**Deliverables:**
- Consume **`@shing.wong/sure-worm`** (`WO-2.8`):
  - Crypto-agile **Hybrid `Ed25519 + ML-DSA-65`** (FIPS 204) `signatures[]` +
    SHA-256 hash chain + S3 Object Lock (`x-amz-checksum-sha256`,
    `If-None-Match: *`, `COMPLIANCE`/`GOVERNANCE`, `retain-until`).
  - **Tier 1 + Tier 2 Event Scope:** `tx.posted`, `tx.voided`, `period.*`,
    content-addressed `attachment.sealed`, plus `account.mutated`,
    `coa.applied`, subledger legal docs, `policy.changed`, `key.rotated`, and
    `ai.decision_sealed`.
  - **Per-Company Configurable `worm_mode` (Decision #4):**
    - `strict` *(server default)*: crash-safe two-phase `posting_pending_worm`
      → S3 Object Lock write → `posted`.
    - `outbox` *(local/offline default)*: ACID DB commit + async flush + hard
      zero-pending gate on `period close` & audit certificates.
  - **Periodic Full + Daily Incremental DB Backups (Ransomware Guard):**
    **Epoch-Pinned Chunked Snapshots** (SQLite/Turso/PostgreSQL) encrypted
    before upload with **AES-256-GCM + Hybrid `X25519 + ML-KEM-768`** (public
    key only on live host), uniform per-epoch `retainUntil`, signed
    chain-anchored manifests, 1-step restore, and `worm replay`.
- CLI & UI verbs: `worm status`, `worm sync`, `worm verify [--s3-only] [--full]`,
  `worm export-proof <tx-guid>`, `worm backup [full|incremental]`,
  `worm restore <manifest-id> [--replay]`.
- Live integration test suite (opt-in via `SURE_ACCOUNTING_WORM_LIVE=1` +
  `SURE_ACCOUNTING_WORM_ENDPOINT`) testing:
  1. Write & verify Object Lock retention headers + both hybrid PQC signatures
     (`Ed25519` + `ML-DSA-65`) on target S3 bucket.
  2. Reject overwrite / delete attempts (proving true WORM immutability).
  3. Crash recovery of `posting_pending_worm` (`strict`) and hard period-close
     blocking (`outbox` with `pending > 0`).
  4. Detect local DB tampering via `worm verify` (both S3-only & DB-vs-S3).
  5. Epoch-pinned full + daily incremental encrypted backup, full wipe
     simulation, restore with offline private key, and `worm replay` of
     post-backup transactions.

**Exit Gate:**
- Offline unit tests (mock S3 + local WORM simulator) 100% green in CI.
- Live integration test run verified green against the configured LAN S3 WORM
  bucket, results recorded in `session-state.md` (with endpoint redacted in
  committed docs).

---

## Phase 6A — General Ledger Reports with `sure-document`

> **Status (2026-12-15): implemented and verified.** `packages/reports` provides
> seven deterministic print-ready reports (Trial Balance unadjusted/adjusted/
> post-closing + comparative, multi-page GL Detail, Income Statement period/
> YTD/comparative, Balance Sheet as-of/comparative, indirect Cash Flows,
> Journal Entry Register & Audit Trail, WORM Provenance Verification
> Certificate) from `sure-factor` document-part YAML definitions and
> `sure-document` flow layouts, with closed-grammar `E_GUARD` guards failing
> closed as `E_REPORT_GUARD`. CLI `report <type> --format html|json|csv --out`
> and Web UI Reports screen/API exports are live, tenant/book scoped and RBAC-
> checked; 100-row Trial Balance / GL Detail renders are gated under 10 ms by
> `npm run bench:reports`. Phase 6A review remediation
> (`REV-ACC-6A-001`..`016`) is complete with regression coverage across
> SQLite/Turso/PostgreSQL, Playwright E2E, SEA smoke and benches. See
> `session-state.md` §12 for exact evidence.

**Goal:** Build deterministic, print-ready financial statements and audit
certificates using `@shing.wong/sure-document` (zero headless browser).

**Deliverables (`packages/reports`):**
- Declarative `sure-document` layouts + `sure-factor` document-part definitions
  with closed-grammar mathematical guards (e.g., `Assets == Liabilities + Equity`,
  `sum(debits) == sum(credits)`):
  1. **Trial Balance** (unadjusted / adjusted / post-closing, comparative)
  2. **General Ledger Detail** (multi-sheet per-account running balances)
  3. **Income Statement (Profit & Loss)** (period, YTD, comparative)
  4. **Balance Sheet (Statement of Financial Position)** (as-of, comparative)
  5. **Statement of Cash Flows** (indirect method MVP)
  6. **Journal Entry Register & Audit Trail**
  7. **WORM Provenance Verification Certificate** (chain root, entry hashes, S3
     retention receipts)
- CLI & Web UI export: `report <type> --format html|json|csv --out <path>`
  (point-accurate `@page` HTML ready for browser print-to-PDF or host spooler).

**Exit Gate:**
- Sub-10 ms deterministic renders (`< 10 ms` 5-run median on 100-row Trial
  Balance / GL Detail) verified via golden snapshot and benchmark gates.
- Every report's closed-grammar accounting equation guard passes on real GL
  fixtures and fails closed with `E_GUARD` on synthetic imbalance fixtures.

---

## Phase 6B+ — Extended Accounting Modules, AI Automation & Multi-Platform Releases

> **Status (2026-12-16): offline flagship implemented and verified; Phase 6B
> review remediation `REV-ACC-6B-001`..`026` COMPLETE, including the
> verification-addendum residual P1s (`REV-ACC-6B-012`/`016`/`017`: exact
> rational tax validation, negative aging credit rows, 1099-vendor-only
> currency detection) and P2 cleanups (see `session-state.md` §15).**
> Delivered: opt-in `subledgers` schema module (16 tables; profile-all now
> **50 tables / 7 modules**, minimal 7-table Core GL default untouched) and
> lazy host modules `./subledgers`, `./bank-import`, `./ai-workflows`; AR/AP
> customers/vendors, invoices/bills/credit notes with SoD approval/posting and
> immutability, payments/payment batches, clean-room OFX/QFX/QIF/CSV/MT940
> bank import + matching + reconciliation sessions, FX rates/revaluation/
> realized/consolidation, budgets/dimensions/variance, scheduled journals with
> idempotent runs, and optional AI document ingestion/approval/categorization/
> anomaly/Q&A/checklist with lazy `sure-mail-model` adapter and WORM Tier 2
> `subledger.*`/`ai.decision_sealed` events. Added 4 `sure-document` reports
> (`ar-aging`, `ap-aging`, `vendor-tax`, `budget-variance`; **11 reports
> total**), 98 CLI commands, Subledgers Web UI screen + HTTP/WS routes with
> auth/RBAC/MFA/tenant scoping, and green Node/SQLite/Turso/PostgreSQL tests
> plus Playwright E2E (25/25), SEA and performance gates (see
> `session-state.md` §13–§14).
>
> **Phase 6B review remediation closed all 26 findings** (`REV-ACC-6B-001`..`026`):
> real MFA attestation for auth-active AI approval; atomic single-transaction
> GL/posting/payment/schedule/WORM operations with optimistic locks and SoD;
> CAS proposal claiming/immutable payloads/`resulting_invoice_id`; safe
> reconciliation `completed` lifecycle; rate-delta FX revaluation and
> consolidation separation; book-scoped `ai_proposals` and tenant-scoped
> `BrainPort`; email header/recipient/file hardening; parser and validation
> bounds; schema upgrade migrations/indexes; report aging/1099/budget-variance
> corrections; CLI 3-word/strict-flag/secret hardening; UI RBAC/module
> gating/409 resync; and expanded server/CLI/host/E2E/SEA regressions.
>
> **Release Candidate 1 (`0.1.0-rc.1`, 2026-12-16):** the owner approved and
> completed the first public MIT publication — all six scoped packages
> (`model`, `core`, `reports`, `host-node`, `cli`, `ui`) published to npm at
> `0.1.0-rc.1`, annotated tag `v0.1.0-rc.1` and GitHub pre-release created,
> and `ShingWong/sure-accounting` made public. Upstream `sure-worm` is consumed
> at `^0.1.3`.
>
> **Release Candidate 2 (`0.1.0-rc.2`, 2026-12-16):** Work Orders A/B/C add
> the optional synthetic Example Company (Demo & Training, `example-company`,
> `us-small-business-gaap`, populated GL/AR/AP/bank/FX/budgets/schedules/AI/
> branding/invoice, no WORM, guarded create/reset/remove, company list/create/
> switch and production-switch docs), custom invoice branding with safe inline
> SVG logos (`@shing.wong/sure-document@^0.3.1` `sanitizeInlineSvg`, 32 KiB,
> SHA-256, wordmark fallback) plus branded invoice/credit-note/bill documents,
> dedicated GL/AR/AP/Planning workbenches with real pickers, exact line
> editors, draft editing, 409 resync, mobile/RBAC, new update/filter APIs,
> 116 CLI commands and a 36-flow Playwright matrix. All six scoped packages
> are published at `0.1.0-rc.2` with annotated tag `v0.1.0-rc.2`, GitHub
> pre-release, and green CI/Security gates; see `session-state.md` §19.
>
> **Release Candidate 3 (`0.1.0-rc.3`, 2026-12-17):** packages the completed
> RC2 review remediation — all 22 `REV-ACC-RC2-001`..`022` findings (security/
> tenant/SoD, invoice/report correctness and multi-page layout, CLI/UI/E2E
> hardening, 37-flow Playwright matrix) — on top of RC2. All six scoped
> packages are published at `0.1.0-rc.3` with annotated tag `v0.1.0-rc.3` and
> GitHub pre-release; the four remediation commits were rewritten once on
> unchanged base `59b066b` to purge test-only literals, and the upstream
> `sure-factor` menu regex follow-up was later fixed upstream in
> `sure-factor@0.8.3` (consumed in Part B, see `session-state.md` §23); see
> `session-state.md` §21.
>
> **Release Candidate 7 (`0.1.0-rc.7`, 2027-01-01):** adds clean-room MIT
> QuickBooks Desktop (`.IIF`), QuickBooks Online (CSV/ZIP/directory), and
> QuickBooks Web Connect (`.qbo`) import/export with L1–L4 reconciliation,
> Bayou Hardware 3-engine synthetic dataset, lazy CLI verbs (118 commands),
> HTTP API, Mode A Web UI panel, universal CLI `--dry-run`, and Vertical Host
> API v1.1.0 (`WO-P0`) on top of RC6. Root and all nine workspace packages are
> versioned at `0.1.0-rc.7`; annotated tag `v0.1.0-rc.7` is pushed to GitHub
> (npm `latest` remains `0.1.0-rc.6` pending npm publish).
>
> **Release Candidate 6 (`0.1.0-rc.6`, 2026-12-27):** packages the post-RC5
> review remediation — canonical model rational parsing/math/rounding and
> formatting, constructive-receipt payroll `taxYear === year(payDate)` guards,
> and 2027 tax-table support with official federal pins and provisional
> Louisiana carryover — on top of RC5. Root and all nine workspace packages
> are versioned at `0.1.0-rc.6`; annotated tag `v0.1.0-rc.6` is pushed to
> GitHub and the six public scoped packages are published on npm at
> `0.1.0-rc.6` (`latest`).
>
> **Release Candidate 5 (`0.1.0-rc.5`, 2026-12-27):** packages the optional
> inventory, Louisiana payroll and projects/proposals/commissions modules,
> the 4-company Louisiana demo suite, tree-shaken optional UI and hardened SEA
> packaging/verification on top of RC4. Root and all nine workspace packages
> are versioned at `0.1.0-rc.5`; annotated tag `v0.1.0-rc.5` is pushed to
> GitHub and npm publication is pending.
>
> **Release Candidate 4 (`0.1.0-rc.4`, 2026-12-18):** packages QuickBooks-grade
> UX Stages 3 & 4 (query bars, money bars, full-canvas `.sure-sheet`
> composers, slide-over `.sure-drawer` details), Stage 3/4 review P0/P1/P2
> fixes and post-review UI polish on top of RC3. Root and all six scoped
> packages are versioned at `0.1.0-rc.4`; npm publication/tag verification is
> pending. See `session-state.md`.
>
> **Still deferred / gated:** live Qwen-VL/Positronic/`sure-gentic` provider
> backends remain env-gated optional adapters (offline deterministic fakes are
> the tested path); Windows SEA binary is scaffolded through the same
> platform-host packager (`npm run package:sea:win` must run on Windows and was
> not executed on Linux CI); Android APK remains blocked by upstream
> `sure-android-helper` release evidence and owner signing secrets (only the
> schema-validated `sure-apk.json` manifest scaffold is present; no APK is
> produced or claimed). The `v1.0.0` stable release, independent security
> audit, and stable tag remain ahead and are not claimed by this RC.

**Goal:** Expand from core GL into a full small/mid-business agentic accounting
suite and ship standalone multi-platform binaries.

**Planned Modules (staged in sub-releases):**
1. **Accounts Receivable (AR) & Invoicing:** Customers, invoices, credit notes,
   payment application, aging reports (`sure-document`), invoice emailing via
   `sure-mail`.
2. **Accounts Payable (AP) & Bills:** Vendors, bills, approval workflows,
   payment batches, aging, vendor 1099/tax summaries, inbound bill ingestion
   via `sure-mail` + `sure-mime`.
3. **Bank & Card Reconciliation:** OFX/QFX/QIF/CSV/MT940 import, rule-based +
   AI-assisted matching, reconciliation sessions with statement lock.
4. **Multi-Currency FX & Revaluation:** Exchange rate feeds (`prices` table),
   realized/unrealized FX gain/loss posting, multi-currency consolidation.
5. **Budgets, Cost Centers & Scheduled Transactions:** Dimensional reporting
   (department/project), budget-vs-actual reports, recurring journal engine.
6. **Optional AI Workflows (`sure-gentic` + Positronic):**
   - Multimodal document ingestion (PDF/image receipts & invoices → structured
     draft bills/journals with source SHA-256 + WORM attachment archival).
   - Auto-categorization & anomaly detection backed by Positronic `BrainPort`
     memory of past approvals and vendor rules.
   - Natural-language financial Q&A and month-end close checklist agent.
7. **Multi-Platform Packaging:**
   - Single-file Node SEA binaries (`linux-x64`, `win32-x64`) via
     `sure-wasm-helper` (`sure-pack`, self-updater, hard **`< 300 ms`**
     cold-start gate).
   - Standalone Android APK via `sure-android-helper` (`sure-apk.json`,
     bundled SQLite, Keystore, `FLAG_SECURE`).
8. **First Stable Release (`v1.0.0`):** Security audit, full E2E matrix,
   documentation freeze, and stable release tag. (Release Candidates 1, 2 and
   3 `0.1.0-rc.1`/`0.1.0-rc.2`/`0.1.0-rc.3` already made the GitHub repository
   public under MIT.)
