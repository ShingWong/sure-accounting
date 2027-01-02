<!-- SPDX-License-Identifier: MIT -->
# Architecture — `sure-accounting`

## 1. Architectural Overview

`sure-accounting` follows the Sure stack's **headless core + thin ports +
spec-driven UI/documents** pattern established by `sure-mail`,
`sure-mail-model`, and `sure-agent-term`.

```text
┌───────────────────────────────────────────────────────────────────────────┐
│  Clients & Surfaces                                                       │
│  ┌─────────────────────┐  ┌──────────────────────┐  ┌──────────────────┐ │
│  │ CLI (Human + --agent)│  │ Web UI (sure-factor  │  │ Android APK      │ │
│  │ packages/cli         │  │  + sure-ui + state)  │  │ sure-android-hlp │ │
│  └──────────┬──────────┘  └──────────┬───────────┘  └────────┬─────────┘ │
└─────────────┼────────────────────────┼───────────────────────┼───────────┘
              │                        │ HTTP / WS (sure-wasm-helper)
              ▼                        ▼                       ▼
┌───────────────────────────────────────────────────────────────────────────┐
│  Host Application Layer (packages/host-node)                              │
│  ┌──────────────┐ ┌────────────────┐ ┌─────────────────┐ ┌─────────────┐ │
│  │ Auth / RBAC  │ │ Period & Lease │ │ GL / AR / AP    │ │ Reports     │ │
│  │ + Opt. MFA   │ │ Locks + Fence  │ │ Application Svc │ │ sure-doc    │ │
│  │ (sure-state) │ │ (409 Fencing)  │ │                 │ │             │ │
│  └──────┬───────┘ └───────┬────────┘ └────────┬────────┘ └──────┬──────┘ │
│         └─────────────────┴───────────────────┼─────────────────┘        │
│                                               ▼                          │
│                   ┌───────────────────────────────────────┐              │
│                   │ Zero-I/O WASM Core (packages/core)    │              │
│                   │ Exact i64 Rational Math, Double-Entry │              │
│                   │ Validator, Canonical Hash Serializer  │              │
│                   └───────────────────┬───────────────────┘              │
│                                       │                                  │
│  ┌──────────────────┬─────────────────┼─────────────────┬──────────────┐ │
│  │ Storage Port     │ WORM Port (opt) │ Mail Port (opt) │ AI / Brain   │ │
│  │ sure-store       │ S3 Object Lock  │ sure-mail /     │ sure-gentic  │ │
│  │ SQLite/Turso/PG  │ + Hash Chain    │ sure-mime       │ + Positronic │ │
│  └──────────────────┴─────────────────┴─────────────────┴──────────────┘ │
└───────────────────────────────────────────────────────────────────────────┘
```

## 2. Core Principles

0. **Simple by Default, Opt-In Advanced Modules, Code Mode First & Zero Black Boxes:**
   - **Zero-friction default profile (`simple`):** Out of the box, `sure-accounting`
     boots on embedded SQLite with a single default book, **no multi-company**,
     **no WORM**, **no backup scheduling**, **no MFA/RBAC setup**, and **no
     AI/Positronic dependency**. Minimal Core GL tables only (7 tables) — so
     examples, local scripts, and integrations work in seconds.
   - **Strictly opt-in advanced capabilities:** Multi-company tenancy,
     multi-level RBAC/SoD/MFA + lease locks, S3 WORM + Hybrid PQC + Epoch DB
     Backups (`@shing.wong/sure-worm`), PostgreSQL/Turso, `sure-mail`,
     `sure-gentic`, and Positronic are additive, opt-in modules enabled only
     when requested.
   - **Code Mode first (per `sure-master/docs/CODE-MODE-RESEARCH.md`):**
     Agents import plain ESM packages, inspect `SKILL.md` / JSON Schemas, or
     invoke `--agent '<json>'` directly — zero context-draining MCP tool-list
     bloat. A thin opt-in MCP adapter is available only for legacy MCP hosts.
   - **Glass-box transparency:** Schema, SQL (`sure-store`), pure WASM state
     machine (`core.wasm`), event bus/inspector (`sure-state`), UI catalog
     (`sure-factor` + `sure-ui`), and report layouts (`sure-document`) are all
     plain, inspectable data with zero hidden framework black boxes — making
     agentic extension effortless.

1. **Zero-I/O Accounting Core (`packages/core`):**
   - Compiled from AssemblyScript to `core.wasm` (ABI v1: `sure_version`,
     `sure_alloc`, `sure_init`, `sure_drain`, `sure_feed`), hosted via
     `@shing.wong/sure-wasm-helper/wasm-loader`.
   - Owns every accounting invariant: exact rational arithmetic (`num/denom` in
     checked `i64`), split-sum zero verification, multi-currency trading
     balance verification, normal-balance rules, trial-balance aggregation, and
     canonical JSON serialization for provenance hashing.
   - Runs identically in Node SEA, server deployments, browser/OPFS, and
     Android WebView.

2. **Storage-Agnostic Domain Model (`packages/model`):**
   - Mirrors `sure-mail-model`: JSON Schema v1 is the single source of truth
     for record shapes, `SchemaInfo` + `IndexInfo` (compatible with
     `sure-factor@0.8.0`), and repository interfaces.
   - Zero engine-specific SQL inside `packages/model`; concrete DDL and
     parameterized queries are rendered through `@shing.wong/sure-store`
     against SQLite (`node:sqlite`), Turso, and PostgreSQL (`pg`).

3. **Optional Multi-Company Isolation:**
   - Every ledger table carries `company_id`.
   - Single-company mode creates a default company (`default`) and scopes all
     CLI/UI requests automatically — zero multi-tenant friction when disabled.
   - Multi-company mode enforces mandatory `company_id` scoping at the
     repository layer (never resolved by unchecked string name, avoiding
     `HUB-SEC-002`-class bugs), with separate fiscal years, base currencies,
     charts of accounts, period locks, and optional per-company WORM prefixes.

4. **Multi-Level Auth, RBAC & Optional MFA:**
   - Built on `@shing.wong/sure-state`'s `AuthAdapter` / `SimpleAuth`
     (`crypto.scrypt`), upgraded in Phase 2 with:
     - Persistent `SessionStore` backed by `sure-store`.
     - Company-scoped hierarchical RBAC:
       - `system_admin`: instance config, companies, global users, backup/WORM policy.
       - `company_owner`: full company administration, period hard-close, role grants.
       - `controller`: COA edits, approve & post journals, period soft/hard close, reports.
       - `bookkeeper`: create/edit drafts, bank import, reconciliation, post below threshold.
       - `ap_ar_clerk`: invoices, bills, customer/vendor records (module-scoped).
       - `auditor`: read-only access to all ledgers, reports, audit logs, and WORM verification.
       - `agent_scoped`: programmatic token with explicit verb allowlist, dollar cap, and mandatory draft-only mode unless policy overrides.
     - Separation of Duties (SoD): optional company policy prohibiting the same
       actor from both drafting and approving/posting an entry above a threshold.
     - Optional MFA: RFC 6238 TOTP (`node:crypto` HMAC-SHA1/256) + hashed
       single-use recovery codes, configurable per instance/company as
       `off | optional | required-admin | required-all`.

5. **Multi-User Concurrency & Three-Layer Locking:**
   - **Layer 1 — Accounting Period Locks:** `accounting_periods` (`open`,
     `soft_closed`, `hard_closed`). Hard-closed periods reject all postings;
     soft-closed periods allow only `controller`/`company_owner` adjustments.
   - **Layer 2 — Cooperative Lease Locks:** Portable `sure_state_leases`
     table (`lock_key`, `owner_id`, `fence_token`, `acquired_at`, `expires_at`,
     aligned with `sure-state@0.2.0`) acquired atomically via
     `INSERT ... ON CONFLICT DO UPDATE WHERE expires_at <= now` inside a
     database transaction (`BEGIN IMMEDIATE` on SQLite/Turso; `BEGIN` + row
     lock on PostgreSQL). Used for reconciliation sessions, period close,
     batch posting, and COA restructuring.
   - **Layer 3 — Optimistic Row Fencing (`sure-state`):** Every mutable entity
     carries an integer `version` column. Updates verify `version = expected`
     and return `409 Conflict` (`E_CONFLICT`) with current state on mismatch,
     while WebSocket push broadcasts invalidations to connected `server-first`
     stores.

6. **Dual Human + Agent CLI (`packages/cli`):**
   - Exact parity with `sure-agent-term`'s `--agent` contract:
     - `--agent '{"command":"gl.post","args":{...}}'`
     - `--agent -` or `--agent-stdin` (reads envelope from stdin)
     - Any secret field (`password`, `passphrase`, `token`, `secretKey`,
       `totpSecret`, `apiKey`) passed in argv is rejected immediately with
       `E_CLI_AGENT` (exit 2), requiring stdin or env injection.
     - Stdout is strictly one JSON object (`{ ok: true, data, meta }` or
       `{ ok: false, code, error, details }`); no interactive prompts.
     - Machine-readable command catalog via `--agent '{"command":"help.schema"}'`
       so agents discover exact verbs and JSON schemas cheaply.

7. **Optional S3 WORM Archival, Hybrid PQC Provenance & Epoch DB Backups (`@shing.wong/sure-worm`):**
   - Delivered via a reusable upstream MIT package **`@shing.wong/sure-worm`**
     (usable by `sure-accounting`, `sure-mail`, and future Sure apps), built
     with crypto-agility from Day 1 (`@noble/post-quantum` MIT on Node 22 +
     browsers/Android; auto-preferring native `node:crypto` on Node `>=24.7`).
   - **Event Scope (Tier 1 + Tier 2):**
     - *Tier 1 (Core Ledger & Evidence):* `tx.posted`, `tx.voided` (number
       continuity tombstones), `period.soft_closed` / `hard_closed` /
       `reopened` / `year_end_closed` (with trial balance digest), and
       content-addressed `attachment.sealed` blobs (`blobs/sha256/<ab>/<cd>/<sha256>`).
     - *Tier 2 (Control-Plane, Subledger & AI Lineage):* `account.mutated` /
       `coa.applied`, subledger legal documents (Phase 6B implemented:
       invoices/bills/credit notes, payments/batches, bank imports/matches/
       reconciliation sessions, schedule runs), `policy.changed`, `key.rotated`,
       and `ai.decision_sealed` (model, skill version, source attachment SHA-256,
       proposal hash, human edits, MFA-verified approver).
   - **Hybrid PQC Canonical Envelope & Hash Chain:**
     - Deterministic RFC 8785 JCS-style canonical JSON emitted by `core.wasm`
       + SHA-256 hash chain (`seqNo` monotonic per book, matching S3
       `x-amz-checksum-sha256` directly).
     - Signed with **Hybrid `Ed25519 + ML-DSA-65` (FIPS 204)** stored in a
       crypto-agile `signatures[]` array (both signatures must verify):
     ```json
     {
       "envelopeVersion": 1,
       "companyId": "...",
       "bookId": "...",
       "seqNo": 42,
       "eventType": "tx.posted",
       "occurredAt": "2026-12-15T06:00:00.000Z",
       "prevEntryHash": "<64-hex-prev-entry-hash>",
       "provenance": {
         "createdBy": { "userId": "...", "role": "agent_scoped", "authMethod": "api_token" },
         "approvedBy": { "userId": "...", "role": "controller", "authMethod": "session+mfa" },
         "postedBy": { "userId": "...", "role": "controller", "authMethod": "session+mfa" },
         "sourceAttachments": [{ "attachmentId": "...", "sha256": "...", "s3Key": "..." }],
         "aiLineage": null
       },
       "payload": { "...canonical transaction & exact rational splits..." },
       "payloadSha256": "<64-hex>",
       "entryHash": "<64-hex>",
       "signatures": [
         { "alg": "ed25519",   "keyId": "book-k1-ed25519", "sig": "..." },
         { "alg": "ml-dsa-65", "keyId": "book-k1-mldsa65", "sig": "..." }
       ]
     }
     ```
   - **Posting Coupling Policy (Decision #4 — Per-Company Configurable `worm_mode`):**
     - `strict` *(default for server-hosted deployments)*: crash-safe
       two-phase state machine (`posting_pending_worm` → `posted`). DB commits
       the immutable `posting_pending_worm` record with reserved `seqNo` &
       `entryHash`, writes idempotently to S3 Object Lock (`If-None-Match: *`,
       `x-amz-checksum-sha256`, `x-amz-object-lock-mode`, `retain-until`), then
       promotes to `posted`. Eliminates both un-deletable orphan S3 objects and
       unarchived posted rows.
     - `outbox` *(default for local-first / desktop SEA / Android)*: DB commits
       `posted` + `worm_archives(status='pending')` in one ACID tx and flushes
       in `seqNo` order via worker/`worm sync`, with a **hard zero-pending gate**
       that refuses `period close` and audit certificates until `pending == 0`.
   - **Periodic Full + Daily Incremental DB Backups to WORM (Ransomware Guard):**
     - **Epoch-Pinned Chunked Snapshots** across SQLite, Turso, and PostgreSQL:
       periodic full epoch baseline (weekly/monthly) + daily deduplicated chunk
       uploads (`backups/epoch-<YYYY-MM>/chunks/<chunkId>.enc`) where all chunks
       in an epoch share `retainUntil = epochEnd + userRetentionDays` (zero
       cross-epoch retention dependency; every daily manifest is a 1-step full
       restore).
     - Encrypted before upload with **AES-256-GCM** + **Hybrid `X25519 +
       ML-KEM-768` (FIPS 203)** DEK wrapping; live server holds only the
       *public* backup key and least-privilege S3 credentials (no delete or
       governance-bypass).
     - Daily backup manifest is signed with **Hybrid `Ed25519 + ML-DSA-65`**
       and anchored to `wormHeadSeqNo` / `wormHeadHash`, enabling
       `worm restore` + `worm replay` for near-zero RPO disaster recovery.
   - **Verification:** `worm verify` runs both S3-only zero-trust verification
     and DB-vs-S3 reconciliation, verifying contiguous `seqNo`, SHA-256 links,
     both hybrid signatures, referenced attachment blobs, `GetObjectRetention`,
     and monotonic S3 `Last-Modified` timestamps.

8. **Mail Client Integration (`MailPort`):**
   - Decoupled interface with three adapters:
     - `SureMailAdapter`: integrates with `sure-mail` / `sure-mail-model` and
       `sure-wasm-core` (`sure-mime`) for SMTP delivery (invoices, statements,
       approval notifications) and IMAP/store ingestion (pulling PDF/image
       receipts and vendor bills with RFC 5322 headers preserved as provenance).
     - `SmtpImapFallbackAdapter`: lightweight direct host adapter when running
       headless on a server without a desktop `sure-mail` profile.
     - `FakeMailAdapter`: deterministic in-memory mailbox for offline tests.

9. **Optional AI Assistant & Positronic Memory:**
   - **Zero hard coupling:** Core accounting works 100% without LLM keys or
     Positronic.
   - **`sure-gentic` Skills:** Bounded `runToolLoop` with allowlisted tools:
     - `DocumentIngestionSkill` (multimodal receipt/invoice extraction → draft
       entry with confidence score and SHA-256 attachment link).
     - `CategorizationSkill` (COA suggestion based on payee, memo, history).
     - `ReconciliationSkill` (fuzzy matching bank lines to open ledger items).
     - `FinancialQASkill` (read-only structured queries + report explanations).
   - **Positronic (`AccountingBrainPort`):**
     - MIT-clean interface + deterministic `FakeBrainPort` in-repo.
     - Optional runtime HTTP adapter to Positronic PEEP (after `HUB-SEC-001`
       auth lands in Phase 2) — no AGPL code vendored in this MIT repository.

10. **Multi-Platform Delivery & Hard Performance Gates:**
    - **Server-hosted Web App:** Node ≥ 22 + PostgreSQL/Turso/SQLite behind TLS
      — zero client hydration tax (`sure-factor` + `sure-ui`).
    - **Local Desktop Single Binary:** Node SEA via `sure-wasm-helper`
      (`sure-pack`, self-updater, **`< 300 ms`** 5-run median cold-start gate).
    - **Headless `--agent` CLI:** **`< 150 ms`** 5-run median cold-start gate
      (all opt-in modules strictly lazy-imported).
    - **Financial Report Projection (`sure-document`):** **`< 10 ms`** 5-run
      median (100-row Trial Balance, zero headless browser).
    - **Standalone Android APK (Phase 6B+ scaffolding; release blocked):**
      `sure-apk.json` via `sure-android-helper` (`bundled-sqlite`, `keystore`,
      `http`, `updater`, `FLAG_SECURE`); upstream release evidence + owner
      signing secrets remain prerequisites, so no APK is produced yet.

---

## 3. Phase 3 Implementation Notes (2026-12-15)

- **Package boundaries in code:**
  - `packages/model` owns canonical JSON Schemas (`schemas/*.schema.json` +
    `CANONICAL_SCHEMAS`), rational value objects, modular table specs, DDL
    rendering through `@shing.wong/sure-store` 0.6.0, and `SchemaInfo`.
  - `packages/core` owns `assembly/index.ts` → `dist/core.wasm` and a thin JS
    wrapper (`loadCore`, `scanCoreImports`). ABI v1 exports `sure_version`,
    `sure_alloc`, `sure_init`, `sure_drain`, `sure_drain_len`, `sure_feed`
    plus `sure_abi_version` / `sure_effects` / `sure_effects_len` aliases so
    `@shing.wong/sure-wasm-helper/wasm-loader` mounts it unchanged. A local
    `__coreAbort` stub replaces the external `env.abort` import, leaving the
    import section empty (zero host functions).
  - `packages/host-node` owns the contract-derived `StoreDriver` adapters
    (`src/driver.ts`), schema bootstrap (`src/schema.ts`), `AccountingStore`
    (`src/store.ts`), lazy auth/RBAC/MFA (`src/auth.ts`), lazy lease locks
    (`src/locks.ts`), and pluggable ports/fakes (`src/ports.ts`). `node:sqlite`
    is imported only when a SQLite store is opened; `pg` and
    `@tursodatabase/database/compat` are dynamic imports; `@shing.wong/sure-state`
    is imported only inside `createAccountingAuth` / `createAccountingLeaseLocks`.
  - `packages/cli` owns the dual human/`--agent` entrypoint, command catalog,
    bundled `SKILL.md`, and drift/security/bench scripts. `--agent` stdout is
    strictly one JSON object; agent mode never prompts and rejects secret
    fields in argv with `E_CLI_AGENT` (exit 2).
- **Schema profiles:** the default `init` path applies only the 7-table Core GL
  module on SQLite and seeds the default book + base currency. Opt-in modules
  (`multi-company`, `auth`, `worm`, `advanced-gl`, `ai`) are applied
  idempotently through `db migrate` or `init --modules`.
- **Parity:** SQLite, Turso, and PostgreSQL share identical DDL and parameterized
  repository queries; the parity suite checks schema bootstrap, exact 64-bit
  rational balances, placeholder/balance errors, SQL sessions, lease locks,
  RBAC/SoD decisions, and TOTP MFA across all three engines.
- **Hard gates:** `scripts/verify-docs.mjs`, `scripts/verify-skill.mjs`,
  `scripts/security-check.mjs`, `scripts/bench-cli-cold.mjs` (`< 150 ms` 5-run
  median on Linux x64), and `.github/workflows/ci.yml` (PostgreSQL service +
  `SURE_ACCOUNTING_REQUIRE_ALL_ENGINES=1`). `scripts/bench-sea-cold.mjs` is the
  scaffold for the Phase 4B/6B+ `< 300 ms` SEA gate using
  `@shing.wong/sure-wasm-helper/bench-cold`.
- **Upstream versions consumed (all published on npm, no vendored runtime
  code):** `@shing.wong/sure-store` `^0.6.1`, `@shing.wong/sure-state`
  `^0.2.0`, `@shing.wong/sure-ui` `^0.6.0`, `@shing.wong/sure-factor` `^0.8.4`,
  `@shing.wong/sure-wasm-helper` `^0.2.1`, `@shing.wong/sure-worm` `^0.1.3`,
  `@shing.wong/sure-document` `^0.4.0`.

## 4. Phase 4A Implementation Notes (2026-12-15)

- **GL backend (`packages/host-node/src/store.ts`):** extends `AccountingStore`
  with account CRUD/archive, exact multi-currency quantity-group validation in
  `core.wasm`, journal draft/approve/post/reverse/void lifecycle, idempotency
  key replay (sequential and concurrent), period open/soft-close/hard-close
  with `E_PERIOD_CLOSED` rules, register running balances, and zero-sum trial
  balance reports with `--as-of` filtering. SQLite/Turso transactions are
  serialized per connection so concurrent idempotent retries are safe alongside
  `BEGIN IMMEDIATE`/unique-index enforcement; PostgreSQL uses pooled
  single-connection transactions plus unique-violation replay.
- **COA catalog (`packages/host-node/src/coa.ts`, `catalog/coa/`):** 7
  MIT clean-room templates validated and atomically applied; verified on all
  three engines in the Phase 4A test suite.
- **GnuCash bridge (`packages/host-node/src/gnucash/`):** clean-room XML and
  SQLite parser/writer exported only at the lazy subpackage
  `@shing.wong/sure-accounting-host-node/gnucash`; the CLI dynamically imports
  `packages/cli/src/gl.js`, which itself imports the bridge only for
  `gnucash.import` / `gnucash.export`. Default `doctor`/`init`/`db.*` and the
  other GL verbs never load the bridge (`forbid-optin-hooks.mjs` blocks the
  subpath in lazy-import tests).
- **QuickBooks bridge (`packages/host-node/src/quickbooks/`):** clean-room IIF and QBO CSV/ZIP migration engine exported only at the lazy subpackage `@shing.wong/sure-accounting-host-node/quickbooks`; the CLI dynamically imports `packages/cli/src/quickbooks.js` only for `quickbooks.import` / `quickbooks.export`, and the server imports it only inside `POST /api/quickbooks/import` / `GET /api/quickbooks/export`. It implements exact-rational L1–L4 reconciliation, deterministic provenance, compatibility profiles `qb_desktop_iif_v1` / `sure_qbo_archive_v1` / `qbo_import_csv_v1`, bounded ZIP/directory parsing and 16 MiB HTTP upload limits; `.qbo` Web Connect bank feeds are parsed by `bank-import.ts` and persisted with the wire-compatible `ofx` source format. See `docs/QUICKBOOKS-MIGRATION.md`.
- **CLI (`packages/cli`):** `COMMAND_SCHEMA` + bundled `SKILL.md` cover 28
  commands (Phase 3 + GL/COA/GnuCash). Per-command flag allowlists enforce
  fail-closed rejection of unknown flags/keys (including nested split object
  keys), and every new verb supports both human and `--agent` modes with the
  single-JSON-object envelope and stable exit codes. Human multi-word commands
  resolve against dotted catalog keys with documented aliases (e.g.
  `coa seed` -> `coa.apply`).
- **Docs/gates:** `docs/ERRORS.md`, `docs/SCHEMA-DESIGN.md`, and
  `catalog/coa/README.md` record the new codes, invariants, and bridge scope.
  `scripts/verify-skill.mjs` resolves multi-word command examples consistently
  with the CLI. `HEADLESS --agent doctor` remains on the tiny lazy path (budget
  `< 150 ms` 5-run median).


## 5. Phase 4B Implementation Notes (2026-12-15)

- **Server-hosted Web UI (`ui/` + `packages/host-node/src/server.ts`):** a
  zero-hydration plain-DOM application built from `@shing.wong/sure-factor`
  generated components (`form`, `data-table`, `tree-table`,
  `split-line-editor`, `approval-banner`, `menu`) and `@shing.wong/sure-ui`'s
  shared `h()` factory/seven themes. `ui/src/generated/` is generated at build
  time and gitignored; no source file hand-writes HTML or defines a local DOM
  factory. Product-domain components include `ui/src/gnucash-panel.ts` and
  `ui/src/quickbooks-panel.ts` (bridge file selection semantics). See `docs/WEB-UI.md` for the complete
  screen/API/WS contract.
- **Hosting & security:** `sure-accounting serve` (long-running human command;
  `--agent serve` fails with `E_CLI_UNSUPPORTED`) starts
  `@shing.wong/sure-wasm-helper`'s `createLoopbackHost` in single-port mode
  (static UI + `/ws` on the same loopback origin). Loopback binds enforce a
  `Host` allowlist (`127.0.0.1:<port>`, `localhost:<port>`, `[::1]:<port>`;
  403 otherwise, 400 on malformed Host) to block DNS rebinding; `Origin` checks
  never emit wildcard CORS; double-submit CSRF uses `timingSafeEqual` and
  rotates on login/logout/MFA transitions; `HttpOnly; SameSite=Strict` session
  cookies default to `Secure` under `--allow-remote` / `--secure-cookies` and
  when `--trust-proxy` sees `X-Forwarded-Proto: https`. Non-loopback binds
  require `--allow-remote` + active auth and a seeded owner or remote bootstrap
  secret. Every query/mutation resolves `{ companyId, bookId }` from the
  session + headers using indexed `getUser`/`membershipsForUser` lookups, and
  passes explicit scope to the store; WS connections revalidate session/status
  and membership on handshake/broadcast, revoke on lock/disable/logout/role
  change, and never broadcast period events to `agent_scoped`.
- **Auth & durability:** `createAccountingAuth` persists local users in the
  `users` table (async scrypt password hashes + constant-time dummy verify),
  TOTP secrets encrypted with AES-256-GCM (AAD=userId, keyed by
  `SURE_ACCOUNTING_MFA_KEY`, fail-closed, rotation via
  `SURE_ACCOUNTING_MFA_OLD_KEYS`), recovery hashes in `user_mfa`, roles in
  `company_memberships`, and sessions through `sure-state`'s SQL `SessionStore`
  (lock/disable deletes sessions; `getSession` rechecks live user status and
  roles; `confirmMfa`/`disableMfa` revoke sibling sessions). RBAC/SoD decisions
  come from `createRbacPolicy` with live DB role lookup; roster routes are
  company-scoped and protect `system_admin`; `companies.mfa_policy`
  (`required-admin`/`required-all`) is enforced and blocks MFA disable; login
  and MFA verification are rate-limited/locked out. First-run registration is
  atomic (count + user + `company_owner` membership in one transaction, client
  role/company ignored) and remote binds require a bootstrap secret/seed.
  GnuCash import requires `account:manage` + `journal:post` and passes
  `actorRoles`/`actorId` into store posting/period gates.
- **Realtime & conflict resync:** `sure-state` `createEntityStore` runs
  `server-first` with `versioning: true`; a native same-origin WebSocket push
  feeds `applyPushEvent` / reload invalidation. Stale mutations receive HTTP
  409 `E_CONFLICT`, show the persistent conflict banner and resync via
  authoritative `fetch()` (covered by the two-client Playwright test).
- **Packaging & performance:** `scripts/package-sea.mjs` builds the real SEA
  binary with `sure-wasm-helper/packager` (server + `core.wasm` + SQLite +
  built UI + `sure-store` contract JSON + all 7 `catalog/coa/*.json` templates);
  `scripts/sea-entry.mjs` points `SURE_ACCOUNTING_COA_DIR` at the extracted
  catalog. `scripts/bench-sea-cold.mjs` isolates `XDG_CACHE_HOME`/`LOCALAPPDATA`
  and SQLite DB per run; `scripts/smoke-sea.mjs` proves COA GET/apply,
  accounts, UI assets, GnuCash export/import and packaged `coa` CLI work from an
  isolated directory outside the checkout. Schema DDL + version write and seed
  inserts are batched per transaction, keeping packaged cold start under the
  `< 300 ms` gate. `npm run package:sea:win` is the Windows scaffold.
- **E2E & governance:** committed `e2e/` matrix uses `sure-web-testing`
  (pinned `d18a3de`, Playwright `1.58.0`) covering first-run auth/user
  management, COA/tree, account CRUD + dirty-edit preservation + live WS push +
  409 resync/recovery across two clients, journal draft/approve/post/void/reverse
  lifecycle with SoD, exact 1.005 / 3-decimal KWD split arithmetic, register and
  balanced trial balance, periods/locks with real row-status assertions, GnuCash
  export + non-Latin-filename import, real TOTP enroll/confirm/pending-MFA-reload/
  verify/disable, all 7 themes, and a 390x844 mobile viewport. CI runs the same
  matrix alongside the 3-engine parity/regression suite, isolated SEA smoke and
  packed-SEA benchmark.


## 6. Phase 5 Implementation Notes (2026-12-15)

> **Review remediation (2026-12-15):** all Phase 5 findings
> `REV-ACC-5-001`..`019` are closed. Highlights: auth-active multi-company
> global backup/restore and bucket/prefix policy changes require `system_admin`;
> snapshots exclude ephemeral session/lease tables; restore invalidates
> sessions/WS and replays every anchored book; the live host holds only the
> offline-generated backup public key (`worm keygen-backup`), HTTP restore is
> disabled by default (`SURE_ACCOUNTING_ALLOW_HTTP_RESTORE=1` +
> `system_admin` + offline key material); replay upsert placeholders fixed;
> DB-vs-S3 verification covers status/rogue rows/accounts/periods/voids/
> attachments/book head/lots; archive update + strict promotion are atomic and
> mode-robust; close gates run inside the period-close transaction in all modes
> and fail closed; snapshots are transactional with per-book anchors; year-end
> close is atomic/multi-currency/reopen-safe; restore validates identifiers,
> propagates delete errors and enforces byte/chunk caps; key rotation uses the
> `sure-worm@^0.1.3` verifyKeys keyring + recipient-scoped dedup; Tier 2 WORM
> events are transactional and strict attachment promotion waits for sealed
> attachments; HTTP/CLI input bounds and secret redaction hardened; SEA
> packaging consumes `sure-wasm-helper@0.2.1` (`minify` + `useCodeCache`).

- **Lazy sure-worm integration (`packages/host-node/src/worm.ts`):** exported as
  the lazy subpath `@shing.wong/sure-accounting-host-node/worm` and dynamically
  imported only after a company has `worm_enabled=true` and the `worm` schema
  module is installed. Default 7-table Core GL boot and worm-disabled companies
  never load `@shing.wong/sure-worm`/PQC code (loader-hook test proves it).
- **Tier 1 + Tier 2 WORM events:** `tx.posted`, `tx.voided`, `period.opened` /
  `soft_closed` / `hard_closed` / `reopened` / `year_end_closed`, content-
  addressed `attachment.sealed` (`blobs/sha256/<ab>/<cd>/<sha256>`), plus
  `account.mutated`, `coa.applied`, `subledger.*`, `policy.changed`,
  `key.rotated`, and `ai.decision_sealed`. Every entry carries crypto-agile
  `signatures[]` with **both** Ed25519 and ML-DSA-65 and links by SHA-256
  `prevEntryHash`/`entryHash` (canonical `WormEntry` stored in
  `worm_archives.entry_json`; chain head mirrored to `books.worm_seq_no` /
  `worm_head_hash`).
- **Per-company `worm_mode`:** `strict` (server default) commits
  `posting_pending_worm` + reserved seqNo/entryHash in DB, writes the immutable
  S3/mock WORM object (`If-None-Match: *`, checksum, Object Lock retention),
  then promotes to `posted`; interruption is resumed idempotently by
  `worm sync` (including crash-after-put-before-promote). `outbox`
  (local/offline default) commits `posted` + a pending `worm_archives` row in
  the same ACID transaction and flushes in `seqNo` order; `period close`,
  `period year-end-close`, and `worm export-proof` fail closed with
  `E_WORM_PENDING_BLOCKED` while pending > 0.
- **Verification & proofs:** `worm verify` verifies contiguous seqNo, hash
  links, both hybrid signatures, Object Lock retention/Last-Modified ordering,
  and DB-vs-S3 plus live ledger payload equality (detecting local archive or
  transaction tampering); `worm export-proof <tx>` returns signed entry,
  signature, and S3 retention evidence.
- **Epoch-pinned encrypted backups:** `worm backup` snapshots all present
  tables deterministically to canonical bytes and uses sure-worm
  `createBackup` (UTC weekly/monthly epochs; uniform per-epoch `retainUntil`;
  AES-256-GCM content keys wrapped with X25519 + ML-KEM-768; hybrid-signed
  chain-anchored manifests; fixed-size deduplicated chunks). The live host
  needs only `backup-public-key.json`; the secret key stays offline.
  `worm restore <manifest> [--replay]` verifies the manifest signature, chunk
  hashes, and offline decryption, restores all tables (self-referential
  account hierarchy / reversal ordering preserved), and replays verified
  post-snapshot WORM events (`tx.posted`, `tx.voided`, `account.mutated`,
  `coa.applied`, `period.*`, `attachment.sealed`).
- **Period year-end close:** `period.year-end-close` generates a linked
  closing entry zeroing INCOME/EXPENSE balances into Retained Earnings
  (auto-creating `3900 Retained Earnings` when absent), enforces privileged
  role, closed-period, optimistic-version and WORM outbox gate rules, and
  records `period.year_end_closed` provenance with the closing transaction.
- **CLI & Web UI:** `worm status|sync|verify|export-proof|backup|restore` in
  human and `--agent` modes (`COMMAND_SCHEMA` + `SKILL.md` drift-gated); the
  `WORM` Web UI screen uses generated sure-factor forms/tables and
  sure-ui `h()` with no HTML sinks, server-first status fetch, WS `worm`
  reload broadcasts scoped to `worm:verify` roles, and API routes
  `/api/worm/{status,sync,verify,proof,backup,restore,policy}` with
  `worm:verify` / `worm:configure` / `backup:run` RBAC.
- **Guardrail cleanups:** the Phase 4B roster P1 edge case now authorizes
  before target/membership inspection and blocks a single-company owner from
  globally locking/disabling a user with memberships in another company
  (`system_admin` only). `split-line-editor` consumes published
  `@shing.wong/sure-factor@0.8.2` which adds the `submitLabel` override; the
  draft composer label reads "Save draft" from generated output (no
  hand-edited generated files).

## 7. Phase 6A Implementation Notes (2026-12-15)

- **Reports package (`packages/reports`):** consumes
  `@shing.wong/sure-document@^0.2.2` and `@shing.wong/sure-factor@^0.8.2`
  document-part definitions (`catalog/components/*.yaml`). Build-time
  `scripts/generate-parts.mjs` validates every entry with
  `validateDocumentPart`, `unpublishedBlocks` against sure-ui's published
  blocks, and emits `generateReportModule` contracts into gitignored
  `src/generated/` (never hand-edited). `src/views.ts` builds flow-mode
  `sure-document` layouts (letter portrait/landscape, repeated headers/footers,
  `Page N of M` and a flowing paginated table) using each generated document
  part's `GUARDS` as the guard source of truth.
- **Report coverage:** Trial Balance (unadjusted/adjusted/post-closing,
  comparative, exact debit/credit/balance columns), General Ledger Detail
  (multi-sheet pagination with per-account opening/closing and running
  balances), Income Statement (period/YTD/comparative), Balance Sheet (as-of/
  comparative with `Assets == Liabilities + Equity` and row-sum guards),
  Statement of Cash Flows (indirect method MVP reconciling operating,
  investing, financing, beginning and ending cash), Journal Entry Register &
  Audit Trail (lifecycle actors, reversals, attachment digests and WORM links)
  and the WORM Provenance Verification Certificate (genesis/root/head anchor,
  per-entry SHA-256 hashes, hybrid signature algorithm presence, S3 Object Lock
  retention receipts, structural chain checks and optional full
  `wormVerify` callback).
- **Exactness & guards:** all aggregation uses arbitrary-precision BigInt
  rationals (`src/rational.ts`); JSON keeps exact `{num,denom}` strings under
  `exact` / `exactTotals` / `payload`, HTML/JSON display uses accounting
  parentheses and CSV uses plain decimals. Closed-grammar guard numbers are
  scaled to a common integer factor and refuse rendering if the scale would
  exceed safe integer precision (`E_REPORT_NUMERIC`). A failed guard wraps the
  underlying `sure-document` `E_GUARD` as `E_REPORT_GUARD` with
  `guardCode: "E_GUARD"` and `details.guard: "E_GUARD"`; no HTML/JSON/CSV is
  emitted before guards pass. Multi-currency ledgers require an explicit
  `--currency`/`currency` filter (`E_CLI_ARGS` with the detected currency list
  otherwise; no naive cross-currency sums).
- **Scoped queries:** `src/query.ts` filters every SQL statement by both
  `company_id` and `book_id`, resolves the active book inside the requested
  company (`E_COMPANY_NOT_FOUND` on cross-tenant book probes), and derives
  deterministic defaults without consulting the clock. CLI `report` reuses the
  GL auth/RBAC path (`report:read`; `worm:verify` for the WORM certificate) and
  server routes enforce the same plus company/book scope, module visibility
  (`worm-certificate` requires the `worm` schema module) and HTTP download
  headers (`Content-Disposition`, CSP for standalone HTML).
- **CLI & Web UI:** `sure-accounting report <type> --format html|json|csv
  --out <path>` supports human and `--agent` modes, fail-closed unknown
  flags/types, active-DB output-path protection and lazy loading (the `report`
  handler is the only CLI path that imports `sure-accounting-reports` /
  `sure-document`; default boot stays untouched). The Web UI `Reports` screen
  is composed from the generated sure-factor `form`, `data-table` and
  `approval-banner` plus sure-ui `h()`, hides WORM certificates without module/
  role visibility, previews server-scoped JSON results and downloads HTML/CSV/
  JSON or opens the standalone print view.
- **Performance & verification:** `scripts/bench-reports.mjs` (`npm run
  bench:reports`) enforces the 5-run median `< 10 ms` gate for 100-row Trial
  Balance and GL Detail. Golden snapshots cover all seven reports (exact HTML/
  JSON/CSV bytes), synthetic imbalance fixtures fail closed with `E_GUARD`,
  and real SQLite/Turso/PostgreSQL GL fixtures prove guards, tenant/book
  scoping, multi-currency filtering, multi-sheet GL detail and live WORM
  certificate verification/tamper detection.
- **Phase 6A review remediation:** standalone HTML now preserves the
  `<style>`/`@page` suffix and adds doctype/utf-8/title plus compact print cell
  padding with regenerated goldens; WORM certificate fails closed on
  enabled/wiped/unverified/tampered books with complete S3 receipts and
  sanitized errors; trial balance preserves prior-year closes and scopes
  unadjusted exclusions to explicit current adjustment markers; multi-currency
  year-end closes are recognised via idempotency-key union; cash-flow GAAP
  classification and prior-currency detection are corrected; exact BigInt
  identity assertions and bounded guard scaling close float64/coprime DoS
  paths; CSV formula injection is neutralized with plain-decimal moneyCsv;
  report scope query params, CSP/framing headers, CLI `--out` symlink/sidecar/
  atomic guards, strict input limits, single-format materialization and
  auth-active CLI coverage are enforced. See `session-state.md` §12.1.


## 8. Phase 6B Implementation Notes (2026-12-16)

- **Schema modules:** added opt-in `subledgers` (16 tables: customers,
  vendors, jobs, cost_centers, invoices, invoice_entries, payment_batches,
  invoice_payments, bank_statements, bank_statement_lines, bank_rules,
  reconciliation_sessions, budgets, budget_amounts, scheduled_runs) and
  `ai_proposals.created_by`. Profile-all is **50 tables / 7 modules**; the
  default Core GL profile remains exactly 7 tables with zero opt-in modules.
  `scheduled_runs` intentionally has no cross-module FK to `advanced-gl` so
  subledgers applies cleanly without `advanced-gl` on PostgreSQL.
- **Lazy host modules:**
  - `packages/host-node/src/subledgers.ts` (exported as
    `@shing.wong/sure-accounting-host-node/subledgers`) implements contacts,
    dimensions, invoices/bills/credit notes (draft → approved → posted, SoD
    creator/approver checks, immutability, credit notes, idempotency),
    payments/payment batches, bank rules/match/reconciliation sessions,
    exact-rational FX rate feeds/revaluation/realized/consolidation, budgets/
    dimensions/variance and recurring scheduled journals with idempotent runs.
    Every query is company/book scoped; legal documents append WORM Tier 2
    events (`subledger.*`) inside the mutation transaction with strict-mode
    flush.
  - `packages/host-node/src/bank-import.ts` (subpath `./bank-import`) provides
    clean-room bounded OFX/QFX/QIF/CSV/MT940 parsers with exact rational
    amounts and `E_BANK_IMPORT_INVALID` fail-closed validation.
  - `packages/host-node/src/ai-workflows.ts` (subpath `./ai-workflows`) adds
    optional document ingestion (SHA-256 + attachment WORM seal),
    categorization/anomaly proposals with optional `BrainPort`, MFA/RBAC/SoD-
    gated approval (optional bill/invoice creation + GL posting) and
    rejection, invoice email, read-only financial Q&A and month-end checklist.
    `@shing.wong/sure-mail-model` is an optional dependency imported lazily;
    `sure-gentic` and Positronic remain optional/env-gated with deterministic
    offline fakes for CI.
- **Auth/RBAC extensions:** new actions `payment:manage`, `fx:manage`,
  `budget:manage`, `scheduled:manage`, `dimension:manage`, `ai:manage`,
  `ai:read`, `ai:approve`; `ap_ar_clerk` gains payment/AI management,
  `bookkeeper` gains bank/reconciliation/FX/budget/scheduled/dimension
  management, and `controller` gains `ai:approve`. AI approval requires a
  verified MFA session, rejects creator self-approval, and posting requires
  explicit controller/owner/system-admin roles. New errors
  `E_SUBLEDGER_NOT_FOUND`, `E_SUBLEDGER_IMMUTABLE`, `E_FX_RATE_MISSING`,
  `E_BANK_IMPORT_INVALID`, `E_RECONCILIATION_MISMATCH` map to
  `docs/ERRORS.md`.
- **Reports:** added `sure-document`/`sure-factor` document parts and exact
  query builders for `ar-aging`, `ap-aging`, `vendor-tax` and
  `budget-variance` (11 report types total), with fixtures/goldens, guard
  checks, `--budget-id`/`--year` CLI options and HTTP query support; exports
  remain deterministic HTML/JSON/CSV and tenant/book scoped.
- **CLI & UI:** `packages/cli/src/subledgers.ts` adds dual human/`--agent`
  verbs (98 documented commands at Phase 6B; 116 at RC2; 118 at RC7 in `SKILL.md`) lazily
  dispatched by command prefix; `packages/cli/test/forbid-optin-hooks.mjs`
  blocks the new subpaths during default boot. `ui/src/subledgers-screen.ts`
  composed the Phase 6B generated sure-factor form/data-table controls and the
  shared `sure-ui` `h()` for the initial Subledgers screen with WS reloads for
  `subledger`/`ai` events (replaced by the focused RC2 workbenches in §9).
- **Server:** `/api/customers`, `/api/vendors`, `/api/invoices`, `/api/bills`,
  `/api/payments`, `/api/payment-batches`, `/api/bank/*`, `/api/fx/*`,
  `/api/dimensions/*`, `/api/budgets`, `/api/scheduled`, `/api/ai/*` routes
  reuse auth/RBAC/MFA/company+book scoping and broadcast reloads; dynamic
  imports keep default boot and report routes clean. `scripts/sea-entry.mjs`
  accepts `--subledgers`; Windows SEA packaging shares `scripts/package-sea.mjs`
  on a Windows host (`npm run package:sea:win`). Android scaffolding is a
  schema-validated root `sure-apk.json` manifest (keystore/sqlite/http,
  `flagSecure: "sensitive"`, `arm64-v8a`) targeting `sure-apk`; actual APK
  build remains blocked upstream as noted above.
- **Verification:** SQLite/Turso/PostgreSQL suites cover subledger lifecycle,
  SoD/RBAC denial, malformed bank imports, atomic/WORM seals, FX/budget/
  schedule/AI flagship flows, HTTP API routes and all four new reports, plus
  the Phase 6B review regression suites (`phase6b-remediation*.test.mjs`) for
  all 26 findings plus the verification-addendum residual P1/P2 closures
  (rational tax checks, negative aging credit rows, 1099-vendor-only currency
  detection, reconciled-statement guards and payment-form RBAC gating); the
  committed Playwright matrix includes a Phase 6B UI flow across two users
  with real-TOTP AI approval and a dedicated auditor RBAC denial step (25/25
  passing at Phase 6B, extended to 36/36 in RC2 and 37/37 in RC3). See
  `session-state.md` §13–§15 and §17–§21 for exact gates.

## 9. Release Candidate 2 Implementation Notes (2026-12-16)

- **Schema/company foundation:** additive `companies.is_demo` marker (idempotent
  upgrade on SQLite/Turso/PostgreSQL), `company_branding` table inside
  `subledgers` (profile-all **50 tables / 7 modules**, default Core GL still 7),
  production-safe orphaned `books.company_id` backfill, and
  `listCompanies`/`createCompany` helpers plus `GET/POST /api/companies` and
  `company list|create`.
- **Demo/Training module:** lazy `@shing.wong/sure-accounting-host-node/demo`
  seeds the reserved synthetic `example-company` (`us-small-business-gaap`,
  `is_demo=true`, `worm_enabled=false`) from a fixed seed relative to `--as-of`
  with GL/periods, AR/AP, bank, FX, budgets/dimensions/schedules, offline AI
  and clean-room branding/invoice content. Create/reset/remove are
  additive/guarded (`confirm`/`--yes`, production conflict checks, FK-safe
  scoped cleanup, rollback, audit events, auth-active owner/admin checks).
- **Branding and branded invoice documents:** lazy
  `@shing.wong/sure-accounting-host-node/branding` stores validated text,
  numbering/accent fields and a canonical inline SVG logo sanitized by
  `@shing.wong/sure-document@^0.3.1` (`sanitizeInlineSvg`, 32 KiB, SHA-256,
  alt/maxHeight/monochrome, wordmark fallback) exposed via `/api/branding*` and
  `branding.*` CLI. `packages/reports` adds the `invoice` document part/layout
  for invoices/credit notes/bills/bill credits (flowing tables, exact
  `E_GUARD` identities, HTML/JSON goldens, CSP-sandboxed `GET
  /api/invoices/:id/document`, `/api/bills/:id/document`, `/api/reports/invoice`
  and `report invoice --invoice-id`).
- **Data-entry and CLI/API updates:** draft `PATCH` updates for journals,
  contacts and invoices/bills with exact server recomputation and
  `expectedVersion`; list search/filter/cursor pagination across transactions,
  contacts, documents, payments/batches and bank statements;
  `GET /api/bank/sessions`; `journal.update`/`customer.update`/`vendor.update`/
  `invoice.update`/`bill.update` plus list filters bring `SKILL.md` to **116
  commands** (extended to **118** by the RC7 QuickBooks verbs). The single subledgers UI screen is replaced by grouped GL/AR/AP/
  Planning & Treasury workbenches with real pickers, reusable exact line/split
  editors, draft editing, 409 resync, mobile wrapping, RBAC/SoD gating,
  Settings Demo & Training/branding panels, demo banner/return-to-production
  and company create/switch; Playwright E2E covers 36 flows with zero
  console/page errors. Upstream consumed for RC2 adds
  `@shing.wong/sure-document@^0.3.1`; see `session-state.md` §17–§19.

## 10. Release Candidate 3 Implementation Notes (2026-12-17)

- RC3 packages the completed RC2 review remediation
  (`REV-ACC-RC2-001`..`022`) without changing the model/schema surface or
  upstream dependency ranges: auth-active global/company/demo/user/assign
  operations require `system_admin` (never derived from demo scope or
  `X-Company-Id`) with demo-scope isolation and capped demo roles; draft
  journal/invoice/bill updates track `last_edited_by` and enforce SoD against
  creator and editor with WORM actors; auth-active CLI GL/subledger/branding
  commands authenticate and authorize before book/target resolution and share
  centralized token/MFA/`batch-id` handling; demo cleanup verifies `is_demo`
  in-transaction and serializes lifecycle mutations.
- Branded invoice rendering runs exact BigInt assertions plus the generated
  `taxGuard` (9 guards), wraps guard evaluation errors as `ReportError`,
  renders dynamic headers/multi-page final-sheet summaries/notes/footers and
  correct credit-note/bill-credit/voided presentations with regenerated goldens;
  `updateInvoice` preserves `dueDate` and `listCompanies` keeps archived
  companies archived.
- The server-hosted UI gains exact BigInt half-away-from-zero client formatting,
  currency-fraction-aware decimals (KWD `1.005`), live line amounts,
  split-editor validation alerts, load-sequence/disposed/dirty-form guards,
  ID-stripped allowlisted SVG previews, RBAC/picker/logout cleanup and mobile
  polish; HTTP branding/demo validation hardening and a 37-flow Playwright
  E2E matrix cover the updated behavior. See `session-state.md` §20–§21.

## 11. Release Candidate 4 Implementation Notes (2026-12-18)

- RC4 packages the QuickBooks-grade UX Stages 3 & 4: slim demo strip, 32×32
  toolbar + live theme/skin popover, multi-column Quick New with all 13 kinds,
  scrollable masked sidebar rails, hidden-title inline `.sure-query-bar`
  filters, Account Register auto-load + `.sure-money-bar`, clickable Invoice/
  Bill money-bar buckets, Journal status pills, AI Assistant live pills with
  inline Approve/Reject confirmations and ingestion/Q&A modals, full-canvas
  `.sure-sheet` composers with live totals/spreadsheet grids, 2-column
  annotated form dialogs and slide-over `.sure-drawer` details across
  workbenches while Aging exports stay on the page.
- Stage 3/4 review fixes cover sheet-dialog CSS isolation, Quick New grid
  specificity/tablet bounds, payment-batch RBAC, register guards/currency,
  AI busy/disposed locks, money-bar foreign-currency fallback/filter reset, AR
  Payments layout, theme synchronization, FX query bar, drawer overflow/clear
  and table/number alignment polish.
- Post-review UI polish restores phone conflict banner visibility (P1),
  hides empty `.sure-query-bar` hosts, adds the phone drawer top border,
  restricts drawer-exempt shortcuts to Alt+P, clears `themeMenuSync` on shell
  disposal, covers AI Reject flow, and spans dropdown menu dividers across
  menu panels with regression tests.
- Upstream consumption: `@shing.wong/sure-ui@^0.6.0`,
  `@shing.wong/sure-factor@^0.8.4`, `@shing.wong/sure-document@^0.4.0`.
  RC4 version was `0.1.0-rc.4`; see §12 for `0.1.0-rc.5`.

## 12. Release Candidate 5 Implementation Notes (2026-12-27)

- RC5 adds the optional `inventory` (7 tables; WAC + Specific-ID serials,
  perpetual COGS), `payroll` (8 tables; 2026 federal/Louisiana tax engine,
  `v2` PII vault, NACHA PPD, separate accounting/payment state machines), and
  `projects` (5 tables; proposals, atomic quote-to-invoice with inventory issue
  and commission accrual, T&E billing, commissions) modules behind build flags.
- The tree-shaken optional UI adds 11 screens, 17 generated FormSpecs, Settings
  Modules and Example Companies panels, four new icons, conditional payroll
  roles, and the deterministic 4-company Louisiana demo suite (`152 W-2 + 1
  Solo`) with collision guards, one-time runtime clerk rotation and production
  isolation. Flag-OFF builds keep zero optional workspace inputs/sentinels.
- Stage 5 hardening records the SEA dependency metafile, scans the Flag-OFF
  packaged binary for optional sentinels, exercises the Flag-ON optional API
  end-to-end inside the packaged SEA, and wires explicit host subledger and
  inventory ports into `ProjectsStore` for SEA-safe proposal conversion.
- RC5 version was `0.1.0-rc.5`; `v1.0.0` stable and independent security audit
  remain ahead.

## 13. Release Candidate 6 Implementation Notes (2026-12-27)

- RC6 consolidates exact rational parsing, checked/unbounded math, rounding
  and fixed-decimal formatting into `@shing.wong/sure-accounting-model/rational`
  (pure TypeScript + BigInt); inventory/payroll/projects keep only small
  error-mapping adapters, reports and UI compose on the model, and the
  inventory `formatMoney`/`formatQuantity` scaling defect is fixed.
- `PayrollStore` enforces the constructive-receipt invariant
  `taxYear === year(payDate)` with matching `tax_rule_version` across
  `createRun`, `updateRun`, `calculateRun`, `approveRun` and `postRun`;
  cross-year `payDate` edits auto-update the tax year/rule version.
- Added the multi-year tax-table registry for `2026` + `2027`
  (`getTaxTablesForYear`, `SUPPORTED_TAX_YEARS`, deep-frozen snapshots), with
  official 2027 IRS Pub 15-T / Rev. Proc. 2026-35 / SSA OASDI (`$192,300`) /
  IRS 401(k) (`$25,500`) pins, hand-worked golden vectors, cap-crossing and
  January-2027 end-to-end coverage, and explicitly provisional Louisiana
  R-1306 carryover pending 2027 LDR publication.
- Version is `0.1.0-rc.7` (RC7 adds clean-room QuickBooks Desktop/Online/Web Connect import/export, universal CLI `--dry-run`, and Vertical Host API v1.1.0 on top of RC6); `v1.0.0` stable and independent security audit
  remain ahead.
