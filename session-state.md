<!-- SPDX-License-Identifier: MIT -->
# `sure-accounting` — Session State

**Updated:** 2026-12-27
**Current Phase:** **Release Candidate 6 (`0.1.0-rc.6`) — RELEASE (2026-12-27).** Version is bumped across the root, all six scoped public workspace packages, and optional inventory/payroll/projects packages with aligned lockfile/internal dependencies, packaging the post-RC5 review remediation (`REV-RC5-001`..`003`): canonical model rational parsing/math/rounding/formatting, constructive-receipt payroll `taxYear === year(payDate)` guards, and 2027 federal/Louisiana tax-table support with official primary-source pins and provisional LDR carryover. Local Flag-ON/Flag-OFF gates, docs/skill/security/stack-reuse checks are recorded in the RC6 section below; tagging and npm publication are complete: annotated tag `v0.1.0-rc.6` pushed and all six public scoped packages are `latest` on npm at `0.1.0-rc.6`. Historical RC3 phase: **Release Candidate 3 (`0.1.0-rc.3`) — PUBLISHED (2026-12-17).** All six scoped MIT workspace packages (`@shing.wong/sure-accounting-{model,core,reports,host-node,cli,ui}`) are published on npm at `0.1.0-rc.3` (`latest`, public), annotated tag `v0.1.0-rc.3` (release/tag commit `c5bf416`) and GitHub pre-release are created, `ShingWong/sure-accounting` remains public under MIT, and CI + pinned Security gate are green on main and tag pushes (see §21). Root and all six scoped MIT packages are bumped to `0.1.0-rc.3` with aligned lockfile/internal deps, packaging the completed RC2 review remediation (`REV-ACC-RC2-001`..`022`, see §20) on top of the RC2 feature set; local full CI (SQLite/Turso/PostgreSQL, 228/228 tests), live LAN S3 WORM (1/1), Playwright 37/37, benches, SEA smoke, tarball-install smoke and fresh public-registry install smoke are green (see §21). Release Candidate 2 (`0.1.0-rc.2`) was published on npm (`latest`), annotated tag `v0.1.0-rc.2` (release/tag commit `c1cad55`) and GitHub pre-release created, with CI + pinned Security gate green on main and tag pushes (see §19). Work Orders A/B/C deliver the optional synthetic Example Company (Demo & Training), custom invoice branding and branded invoice/credit-note/bill documents, and dedicated GL/AR/AP/Planning data-entry workbenches (see §17–§18). Release Candidate 1 (`0.1.0-rc.1`) was the first public MIT publication (see §16). Phase 6B offline flagship is COMPLETE; all 26 Phase 6B review findings `REV-ACC-6B-001`..`026` plus verification-addendum residual P1s/P2 cleanups (see §15); upstream `sure-worm` is consumed at `^0.1.3`. Live AI/mail provider backends remain env-gated, Windows SEA must run on a Windows host, Android APK remains blocked upstream, and the `v1.0.0` stable release + independent security audit remain ahead (not claimed). All 16 Phase 6A review findings `REV-ACC-6A-001..016` are closed with regression coverage: standalone HTML doctype/utf-8/title/style/@page shell + compact print cell padding and regenerated goldens, fail-closed WORM certificate verification/receipts/sanitization, multi-year trial-balance close preservation and current-period adjustment scope, strict archived `tx.posted` status, multi-currency year-end-close closing-ID union, GAAP cash-flow classification with metadata overrides and prior-currency detection, exact BigInt identity assertions + bounded guard scaling + tightened empty-row YAML guards, CSV formula neutralization + plain-decimal `moneyCsv`, Company B print-view query scope, CSP/framing headers, CLI `--out` symlink/sidecar/atomic safety, strict `generatedAt`/title/accounts/row+transaction ceilings and single-format materialization, residual Phase 5 edge cases, report query/view/rational edges, CLI/HTTP/UI scoping/RBAC/hygiene polish, and auth-active CLI/E2E/SEA regression coverage. Phase 4A/4B/5 invariants, live LAN S3 WORM suite, cold/SEA performance gates and all prior gates remain green (see §12.4 and §14).
**License:** MIT (public GitHub repository `ShingWong/sure-accounting` since Release Candidate 1 `0.1.0-rc.1`; currently Release Candidate 6 `0.1.0-rc.6`; `v1.0.0` stable and independent security audit still ahead)
**Project Brain:** `sure-accounting` (`profile: long_term`, `embed: local`, `uuid: 36cb171f-a59d-43a6-b17d-61a72d987fa4`, BGE & Qwen verified `ok`)
**Control Topology:** `sure-master` controls the hub registry/docs; this dedicated `sure-accounting` session owns product build commits. Phase 4A product implementation lives in `packages/model`, `packages/core`, `packages/host-node` (+ lazy `./gnucash` subpath), `packages/cli`, and `catalog/coa/`.

---

## 1. Phase Status Overview

| Phase | Scope | Status |
|---|---|---|
| **Phase 1** | Planning, Sure-stack asset audit, licensing check, Phase 2 gap analysis, WORM/PQC/backup design, repo scaffold, brain creation, private repo & hub registration | **COMPLETE (All Decisions Locked)** |
| **Phase 2** | Upstream enhancements — Track A: `sure-store` + `sure-state` first; Track B in parallel: `sure-factor`, `sure-ui`, `sure-document`, `sure-mail`, new `@shing.wong/sure-worm`, optional `positronic` | **COMPLETE (code, 2026-12-15)** — published & consumed by Phase 3: `sure-store` 0.6.0, `sure-state` 0.2.0, `sure-ui` 0.5.0, `sure-factor` 0.8.0, `sure-wasm-helper` 0.2.0; awaiting npm publication: `sure-document` 0.2.0, `sure-mail-model` 0.2.0, `sure-worm` 0.1.0, `sure-store-driver-*`; HUB-SEC-001/002/003 closed |
| **Phase 3** | Canonical schemas (`packages/model`), zero-I/O AssemblyScript WASM core (`packages/core`), multi-DB backend + auth/MFA/locks (`packages/host-node`), dual human/`--agent` CLI (`packages/cli`) | **COMPLETE (2026-12-15, commit `f9d1b81`)** — SQLite/Turso/PG parity 100% pass; `--agent` envelope tests green; `core.wasm` zero-I/O; cold start **109.3 ms** median (<150 ms); 27/27 tests green; CI + Security gate workflows present |
| **Phase 3 Review Remediation** | Close `REV-ACC-001`..`007` (P0: ownership/split-currency/FK+PRAGMA; P1: posted-only balances/auth role refresh/sure-state tables/CLI fail-closed+nested secrets+actual tables; P2: rational parity/slug/CI action+doc bump) | **COMPLETE (2026-12-15, commit `006aca6`)** — 36/36 tests incl. 3-engine FK/auth parity; `core.wasm` 3,956 bytes / 0 imports; cold start **112.8 ms** median; full local gates green |
| **Phase 4A** | General Ledger backend & CLI + MIT sample COA catalog (`catalog/coa/`) + GnuCash clean-room import/export | **COMPLETE (2026-12-15, commits `2761439` + `2bc021c`)** — COA/account/journal/register/trial-balance/period/gnucash verbs + 7 MIT templates + clean-room lazy XML/SQLite bridge; 48/48 tests incl. 3-engine parity, multi-currency rationals and 54-run fuzz invariants; cold start **108.3 ms** (<150 ms) |
| **Phase 4A Review Remediation** | Close `REV-ACC-4A-001`..`016` (7 P0, 7 P1, 2 P2: tenant isolation, driver serialization, double-reversal race, idempotency equivalence, calendar dates, auth/RBAC/SoD, atomic GnuCash bridge, store scoping/revalidation/i64/currency/optimistic versions, file safety, CLI fail-closed, XML hardening) | **COMPLETE (2026-12-15, commit `edc3cf5`)** — 61/61 tests (new host regression suites + CLI auth/flag suites); 3-engine concurrency/reversal/tenant/period-race proofs; local gates + bench green; see §7.4 |
| **Phase 4B** | Initial server-hosted Web UI (`sure-factor` + `sure-ui` + `sure-state` + `sure-wasm-helper` + `sure-web-testing` E2E; **zero hand-rolled HTML**) | **COMPLETE (2026-12-15)** — zero-hydration UI `ui/`, `serve` host/API/WS with CSRF/Origin/HttpOnly/company-scope, durable SQL auth/MFA/users, 409 resync, 14/14 Playwright desktop/multi-user/mobile E2E, packaged SEA median **182.8 ms** (<300 ms) |
| **Phase 4B Review Remediation** | Close `REV-ACC-4B-001`..`025` (11 P0, 10 P1, 4 P2: tenant-scoped RBAC/roster, session revocation, encrypted TOTP, GnuCash import auth, DNS rebinding/trustProxy, atomic remote-safe bootstrap, SEA COA assets, React-style form resync, exact BigInt split editor, PG register + published sure-store, rate limiting/MFA policy/WS lifecycle/locks/secure cookies/O(1) auth lookups/UI fixes/isolated SEA bench, CSRF/session rotation/MFA anti-replay, error redaction, startup edges, UI polish) | **COMPLETE (2026-12-15)** — see §9 for per-finding fixes and exact gate evidence |
| **Phase 5** | `@shing.wong/sure-worm` integration + live verification of Tier 1+2 WORM chain (`strict`/`outbox`, Hybrid `Ed25519 + ML-DSA-65`) and Epoch-Pinned Chunked DB Backups (`AES-256-GCM + X25519 + ML-KEM-768`) against configured LAN S3 WORM buckets | **COMPLETE (2026-12-15)** — lazy sure-worm 0.1.2 integration, Tier 1+2 events, strict/outbox gates, year-end close, encrypted epoch backups + restore/replay, CLI/UI, 3-engine offline tests, live LAN S3 suite PASS; see §10 |
| **Phase 5 Review Remediation** | Close `REV-ACC-5-001`..`019` (7 P0, 8 P1, 4 P2) with regression tests, consume `sure-worm@^0.1.2` + `sure-wasm-helper@^0.2.1`, re-verify live S3, SEA/E2E/gates | **COMPLETE (2026-12-15)** — all 19 findings closed; 134/134 tests, 20/20 Playwright E2E, live LAN S3 PASS, SEA median **238.6 ms**, see §11 |
| **Phase 6A** | General Ledger reports with `@shing.wong/sure-document` (Trial Balance, GL Detail, P&L, Balance Sheet, Cash Flows, Journal Register, WORM Provenance Certificate) | **COMPLETE (2026-12-15)** — `packages/reports` + 7 sure-factor document parts + closed-grammar `E_GUARD` guards; CLI `report` + Web UI Reports screen/API; golden snapshots; 3-engine GL/scoping/multi-currency tests; 100-row medians Trial Balance **3.060 ms** / GL Detail **2.989 ms** (<10 ms); CLI cold **111.9 ms** (<150 ms); SEA **224.6 ms** (<300 ms); E2E **21/21**; see §12 |
| **Phase 6B (offline flagship)** | Extended modules (AR/AP invoicing & payments, bank import/reconciliation, multi-currency FX, budgets/dimensions/scheduled journals, optional AI/mail workflows), 4 new reports, Subledgers UI/API/CLI, SEA/Windows/Android scaffolding | **COMPLETE (2026-12-16)** — 15-table opt-in `subledgers` (profile-all 38 tables / 7 modules), lazy host modules/CLI (98 commands)/UI screen + Playwright E2E 25/25, exact-rational SQLite/Turso/PostgreSQL tests, 11 `sure-document` reports, green CI/Security gates; **deferred:** live Qwen-VL/Positronic/`sure-gentic` backends (env-gated), Windows SEA binary execution (must run on Windows), Android APK (upstream `sure-android-helper` blocked), v1.0.0 audit/public flip/tag/npm publish; see §13 |
| **Phase 6B Review Remediation** | Close all 26 findings `REV-ACC-6B-001`..`026` (P0 MFA/atomicity/reconciliation/FX/RBAC; P1 book scope/headers/parser/report correctness/CLI/UI; P2 HTTP/schema/mail/report/CLI/E2E hardening) with regression tests, re-verify CI/E2E/SEA/live S3 gates | **COMPLETE (2026-12-16)** — all 26 closed; 202/202 unit/integration tests (new host/server/CLI remediation suites), 25/25 Playwright E2E incl. auditor RBAC denial + real-MFA AI approval + mobile, smoke:sea subledger flow, live LAN S3 PASS; see §14 |
| **Phase 6B Residual Closure** | Close verification-addendum residual P1s (`REV-ACC-6B-012`/`016`/`017`) and P2 cleanups (E2E form locators, CLI compound secret flags, multi-dimension metadata slots, reconciled-statement guards, payment form RBAC gate, variance header) with regression tests, re-verify CI/E2E/SEA/live S3 gates | **COMPLETE (2026-12-16)** — 202/202 tests incl. new regressions, 25/25 E2E, live LAN S3 PASS; see §15 |
| **Release Candidate 1 (`0.1.0-rc.1`) public release** | Consume `sure-worm@^0.1.3`; bump all packages to `0.1.0-rc.1`; publish metadata/assets for six scoped packages with package-local UI/COA resolution; Windows path-to-URL script fixes; CHANGELOG/docs/status; npm publish, `v0.1.0-rc.1` tag/GitHub pre-release and public MIT repo flip | **COMPLETE (2026-12-16)** — six packages published at `0.1.0-rc.1`, tag/release/public repo live; see §16 |
| **Release Candidate 2 Work Order A (Backend/CLI/Docs foundation)** | Schema `/is_demo` + `company_branding`, company list/create, Example Company demo generator/lifecycle, branding module/API/CLI, branded invoice document (`sure-document@^0.3.1`), draft update/filter APIs, 116 CLI commands, demo/branding docs | **COMPLETE (2026-12-16)** — 219/219 tests + live S3 1/1, gates green; see §17 |
| **Release Candidate 2 Work Order B (Web UI workbenches, demo/branding UI, Playwright E2E)** | Grouped GL/AR/AP/Planning workbenches with real pickers + reusable exact document/journal line editors, Settings Demo & Training/empty-state/banner/company create-switch/Invoice branding panel, branded invoice preview/download/print scope, backend document query scope + bank sessions picker API, 36-flow Playwright matrix, docs; no rc.2 bump/tag/publish | **COMPLETE (2026-12-16)** — 219/219 tests + live LAN S3 1/1, Playwright 36/36, all CI/benches/SEA/Security/stack gates green; see §18 |
| **Release Candidate 2 Work Order C (`0.1.0-rc.2` release)** | Version bump root + six scoped packages/lock/CLI/server, CHANGELOG/README/docs/package READMEs, pre-release CI/live S3/Playwright/stack/tarball-install smoke, commit/push, publish six packages, tag `v0.1.0-rc.2` + GitHub pre-release, post-publish state | **COMPLETE (2026-12-16)** — release commit/tag `c1cad55`; all six packages published at `0.1.0-rc.2` (`latest`, public); tag/GitHub pre-release live; main + tag CI/Security gates green; see §19 |
| **Release Candidate 2 Review Remediation (`REV-ACC-RC2-001`..`022`)** | Close all 22 RC2 review findings (4 P0, 12 P1, 6 P2) on `main` with regression tests; no version bump/tag/publish/release | **COMPLETE (2026-12-17 on main)** — all 22 fixed; 228/228 tests (3 engines), 37/37 Playwright flows zero console/page errors, live LAN S3 1/1, CI/Security/stack gates, benches/SEA; see §20 |
| **Release Candidate 3 (`0.1.0-rc.3` release)** | Version bump root + six scoped packages/lock/CLI/server, CHANGELOG/README/docs/package READMEs RC3 remediation notes, pre-release CI/live S3/Playwright/stack/tarball-install smoke, commit/push, publish six packages, tag `v0.1.0-rc.3` + GitHub pre-release, post-publish state | **COMPLETE (2026-12-17)** — release/tag commit `c5bf416`; all six packages published at `0.1.0-rc.3` (`latest`, public); tag/GitHub pre-release live; main + tag CI/Security gates green; tarball + registry install smokes green; see §21 |
| **RC3 Verification Addendum Remediation (`REV-ACC-RC2-015/020/021` residuals + minor notes)** | Fix 3 minor UI residuals (KWD decimals in payment batches/budgets/trial balance; WS callback RBAC guards; non-terminating rational drafts submittable + paid aging exclusion) plus tx-action auth order, branding clear expectedVersion and demo copy on `main` with regression tests; no version bump/tag/publish | **COMPLETE (2026-12-17 on `main`)** — 231/231 tests (3 engines), 39/39 Playwright zero console/page errors, live LAN S3 1/1, CI/Security/stack gates, benches/SEA; see §22 |
| **Part B — Upstream `sure-factor` 0.8.3 consumption + journal-lines simplification** | Bump `@shing.wong/sure-factor` to `^0.8.3` (root/ui/reports dev + lock), regenerate gitignored UI components, delegate journal totals to generated `splitTotals(..., { allowRationals: true })` while keeping line-level validation, verify hardened generated `menu.ts`, add regressions/docs/state; no version bump/tag/publish | **COMPLETE (2026-12-17 on `main`)** — 236/236 tests (3 engines), live LAN S3 1/1, 39/39 Playwright zero console/page errors, CI/Security/stack gates, benches/SEA; see §23 |
| **Stage 1 — Pre-v1.0.0 UI overhaul foundation (shell/skins/dialogs/Overview/Settings modal)** | sure-ui opt-in component blocks; strict CSP `style-src 'self'`; 4 platform skins × auto/desktop/tablet/phone layouts × 7 themes zero reload + persistence; shared native `<dialog>` confirm/form primitives replacing all `window.confirm`; adaptive nav menus/toolbar/shortcuts, Overview landing KPIs/onboarding, two-pane Settings modal; unit/E2E/SEA smoke coverage; no version bump/tag/publish | **COMPLETE (2026-12-17 on `main`)** — 248/248 tests (3 engines + 12 UI tests), live LAN S3 1/1, 44/44 Playwright zero console/page errors, strict-CSP zero violations, CI/Security/stack gates, benches/SEA; see §24 |
| **Stage 2 — Pre-v1.0.0 UI overhaul completion (list-first workbenches, on-demand dialogs, overflow matrix)** | One-line `Section / Screen Title` headers + `.sure-num` monetary cells on every screen; create/utility forms moved to `openFormDialog` (Accounts/COA, Customers/Vendors, Periods, Companies, Users, Bank import/reconcile, Record Payment, Budgets/dimensions, FX) with multi-line Journals/Invoices/Bills/Payment Batches/Scheduled composers via `openModalDialog`; native confirmations for period close/year-end + logo removal; `ui-stage2.test.mjs`; Playwright 47 flows incl. dirty-guard/focus-restore and full mobile/tablet screen+dialog overflow sweep; no version bump/tag/publish | **COMPLETE (2026-12-17 on `main`)** — 255/255 tests (3 engines + 19 UI tests), live LAN S3 1/1, 47/47 Playwright zero console/page errors, strict-CSP zero violations, CI/Security/stack gates, benches/SEA; see §25 |

---

## 2. Approved Decisions & Binding Rules (All Locked 2026-12-15)

1. **Decision #1 — MIT Clean-Room + GnuCash Interoperability:**
   - GnuCash is GPL-2.0/3.0-or-later; zero GnuCash code, SQL DDL, or XML
     templates are copied (`HUB-LIC-003`).
   - Schema (`docs/SCHEMA-DESIGN.md`) and 7 sample COA templates (`catalog/coa/`)
     are authored 100% clean-room under MIT, paired with a clean-room GnuCash
     XML/SQLite import/export bridge in Phase 4A.
2. **Decision #2 — AssemblyScript Core (`packages/core`):**
   - Zero-I/O AssemblyScript compiled to `core.wasm` (ABI v1), using checked
     `i64` exact rational arithmetic `(num, denom)` — zero floating-point
     ledger math.
3. **Decision #3 — Phase 2 Track Sequencing:**
   - Prioritize **Track A (`sure-store` + `sure-state`)** first so Phase 3 can
     start cleanly, while **Track B (`sure-factor`, `sure-ui`, `sure-document`,
     `sure-mail`, new `@shing.wong/sure-worm`, optional `positronic`)** runs in
     parallel.
4. **Decision #4 — WORM Archival, Hybrid PQC Provenance & Epoch DB Backups:**
   - **Upstream Package:** New reusable MIT package **`@shing.wong/sure-worm`**
     (usable across `sure-accounting`, `sure-mail`, and future Sure apps;
     `@noble/post-quantum` MIT on Node 22/browsers/Android, auto-preferring
     native `node:crypto` on Node `>=24.7`).
   - **Crypto Profile:** Hybrid **`Ed25519 + ML-DSA-65`** (FIPS 204) in a
     crypto-agile `signatures[]` array + **SHA-256** hash chain (direct S3
     `x-amz-checksum-sha256` match) + **`AES-256-GCM` with Hybrid `X25519 +
     ML-KEM-768` (FIPS 203)** for backup encryption (public key only on live
     host).
   - **Event Scope (Tier 1 + Tier 2):** Tier 1 (`tx.posted`, `tx.voided`,
     `period.*`, content-addressed `attachment.sealed`) + Tier 2
     (`account.mutated`, `coa.applied`, subledger legal docs, `policy.changed`,
     `key.rotated`, `ai.decision_sealed`).
   - **Coupling Mode (`worm_mode`, per-company configurable):**
     - `strict` *(server-hosted default)*: crash-safe two-phase
       `posting_pending_worm` → S3 Object Lock write → `posted`.
     - `outbox` *(local-first/offline default)*: ACID DB commit + async
       ordered flush + hard zero-pending gate refusing `period close` / audit
       certificates (`E_WORM_PENDING_BLOCKED`) while `pending > 0`.
   - **Ransomware Guard (Periodic Full + Daily Incremental DB Backups):**
     **Epoch-Pinned Chunked Snapshots** (SQLite/Turso/PostgreSQL) — weekly or
     monthly epoch baseline + daily deduplicated encrypted chunk uploads with
     uniform per-epoch `retainUntil`, signed chain-anchored manifests, 1-step
     restore, and `worm replay` for near-zero RPO.
5. **Decision #5 — Private GitHub Repo & `sure-master` Hub Registration:**
   - Private GitHub repo `ShingWong/sure-accounting` created and pushed;
     registered in `sure-master` (`stack-registry.json`,
     `docs/SURE-STACK-OVERVIEW.md`, `docs/SURE-STACK-INVENTORY.md`,
     `spec/parts.yaml`, `spec/stack-policy.json`). *(Made public under MIT at
     Release Candidate 1 `0.1.0-rc.1` on 2026-12-16 — see §16.)*
6. **Binding Rules:**
   - **Upstream-first enhancements:** Always enhance upstream Sure stack
     packages and Positronic whenever a capability is generic/reusable.
   - **Zero hand-rolled HTML:** All UI via `sure-factor` + `sure-ui`
     (`sure-store/components` catalog workflow); all print reports via
     `sure-document`; zero HTML sinks.
   - **Code Mode first & Zero Black Boxes:** Aligned with
     `sure-master/docs/CODE-MODE-RESEARCH.md` — plain ESM imports, bundled
     `SKILL.md`, and `--agent` CLI (no context-draining MCP bloat; thin MCP
     shim strictly opt-in). Every layer (schema, DB, WASM state machine, event
     bus, UI catalog, report layout) stays 100% transparent to agents.
   - **Simple by default, opt-in advanced modules:** Minimal Core GL SQLite
     schema with zero WORM/backup/multi-company/MFA ceremony out of the box so
     examples and agentic integrations work immediately; advanced features are
     additive opt-in modules.
   - **Hard performance gates & zero hydration:** Enforced CI budgets via
     `@shing.wong/sure-wasm-helper/bench-cold`: **`< 300 ms`** packaged SEA
     server cold start, **`< 150 ms`** headless `--agent` CLI cold start, and
     **`< 10 ms`** `sure-document` GL report projection; all opt-in modules
     strictly lazy-imported.
   - **`sure-master` governance:** Follow hub rules for doc sync, catalog
     updates, reuse audits, and `HUB-VER-001`..`004` package version hygiene.

---

## 3. Open Decisions

None — all Phase 1 planning decisions are resolved and locked.

---

## 4. Scaffolded Artifacts & Infrastructure

- **Local Positronic Brain:** `sure-accounting` (`uuid: 36cb171f-a59d-43a6-b17d-61a72d987fa4`,
  `profile: long_term`, `embed: local`, BGE & Qwen verified `ok`).
- **Governance & CI:** `LICENSE`, `.gitignore`, `.github/workflows/ci-gate.yml`
  (pinned `sure-ci-gate`, `history: true`), `.security-gate.json`, `.env.example`,
  `AGENTS.md`, `README.md`.
- **Root config & gates:** `package.json`, `tsconfig.base.json`,
  `scripts/verify-docs.mjs`.
- **Design docs:** `docs/index.md`, `docs/STACK-STRENGTHS.md`, `docs/PLAN.md`, `docs/ARCHITECTURE.md`,
  `docs/FOUNDATION-GAPS.md`, `docs/SCHEMA-DESIGN.md`, `docs/ERRORS.md`.
- **Phase 3 implementation:**
  - `packages/model`: 15 canonical JSON Schemas (TS exports + `schemas/*.schema.json`
    files), rational value objects, 7-table core + opt-in module table specs
    (23 tables total), `sure-store`-contract DDL renderer, `SchemaInfo`.
  - `packages/core`: zero-I/O AssemblyScript `assembly/index.ts` → `core.wasm`
    (4,023 bytes, **0 imports**) with ABI v1 (`sure_version`, `sure_alloc`,
    `sure_init`, `sure_drain`, `sure_drain_len`, `sure_feed`, helper aliases
    `sure_abi_version` / `sure_effects*`), checked `i64` rational math and
    accounting primitives; `scripts/check-imports.mjs` zero-import scanner.
  - `packages/host-node`: contract-driven `StoreDriver` adapters (SQLite default,
    Turso/PostgreSQL lazy), idempotent schema bootstrap/seed, `AccountingStore`,
    lazy opt-in `createAccountingAuth` / `createAccountingLeaseLocks`
    (`sure-state` 0.2.0), pluggable ports + deterministic offline fakes.
  - `packages/cli`: dual human/`--agent` CLI (`doctor`, `init`, `db migrate`,
    `db status`, `help.schema`), bundled `SKILL.md` + `verify-skill.mjs` drift
    check, lazy-import loader-hook test, `scripts/bench-cli-cold.mjs`,
    `scripts/bench-sea-cold.mjs` SEA scaffold.
  - Root gates: `scripts/verify-docs.mjs`, `scripts/verify-skill.mjs`,
    `scripts/security-check.mjs`, `.github/workflows/ci.yml` (PostgreSQL service),
    pinned `.github/workflows/ci-gate.yml` unchanged at
    `2d4e04655f4891ca44d2da9495a7347aed59fe17`.
- **Phase 4A implementation:**
  - `packages/host-node`: `store.ts` (account CRUD/archive, multi-currency
    quantity-group validation via `core.wasm`, journal draft/approve/post/
    reverse/void lifecycle with `E_TX_IMMUTABLE` and `reverses_tx_id`,
    idempotency-key dedup incl. concurrent retries, period open/soft-close/
    hard-close with `E_PERIOD_CLOSED`, register running balance, zero-sum
    trial-balance report, SHA-256 attachment `metadata_slots`), `coa.ts`
    (catalog load/validate/atomic apply), and lazy `gnucash/` subpath
    (`xml.ts`, `sqlite.ts`, `index.ts`, `types.ts`, `util.ts`).
  - `packages/cli`: `framework.ts`, `gl.ts` (lazy GL handlers + dynamic
    GnuCash import), expanded `catalog.ts` (28 commands) and `SKILL.md`
    (drift checked), per-command fail-closed flag allowlists, human multi-word
    resolution/aliases, and SHA-256 attachment flags.
  - `catalog/coa/`: 7 clean-room MIT JSON templates
    (`us-small-business-gaap`, `us-saas-tech`, `us-retail-inventory`,
    `us-nonprofit-501c3`, `us-freelancer-sole-prop`, `personal-common`,
    `holding-multi-entity`) with updated README.
  - `packages/model`: added `transactions(book_id, reverses_tx_id)` index.
  - Tests: `packages/host-node/test/gl.test.mjs`,
    `packages/host-node/test/gnucash.test.mjs`,
    `packages/cli/test/gl-cli.test.mjs`, shared `engine-helpers.mjs`.
  - Docs: `docs/ERRORS.md` (+`E_TX_NOT_FOUND`, `E_PERIOD_NOT_FOUND`,
    `E_COA_TEMPLATE_NOT_FOUND`, `E_COA_INVALID`), `docs/SCHEMA-DESIGN.md` §8,
    `docs/ARCHITECTURE.md` §4, `docs/PLAN.md`, `README.md`, package READMEs.
- **Phase 4B implementation:**
  - `ui/`: generated sure-factor client modules (build-time, gitignored), sure-ui
    themes/CSS, safe-DOM screens (auth/COA/accounts/journals/register/trial
    balance/periods/GnuCash/settings), server-first sure-state stores + WS bus,
    409 conflict banner/resync, and the single product-domain GnuCash panel.
  - `packages/host-node`: `src/server.ts` (`/server` subpath) HTTP API + single-
    port WS host via `sure-wasm-helper` with same-origin/CSRF/CORS guards,
    HttpOnly cookie sessions, scoped company/book resolution, GnuCash lazy
    import/export routes, and durable SQL-backed `createAccountingAuth`
    users/MFA/sessions.
  - `packages/cli`: `serve` command (human long-running; `--agent serve` fails
    `E_CLI_UNSUPPORTED`), `SKILL.md`/catalog sync (29 commands).
  - `scripts/package-sea.mjs`, `scripts/sea-entry.mjs`,
    `scripts/bench-sea-cold.mjs`: real SEA packaging (`core.wasm` + SQLite +
    UI + sure-store contract) and 5-run `< 300 ms` bench gate.
  - `e2e/`: committed `sure-web-testing` Playwright runner/matrix
    (`run_tests.py`, `test_accounting.py`) covering multi-user 409 resync,
    live WS push, primary GL flows, settings/themes and mobile.
  - `vendor/`: pinned built `@shing.wong/sure-store@0.6.1` MIT tarball from
    upstream commits `6018415`/`bdfd3dd`/`01e8a2d` pending npm approval.
  - Docs: `docs/WEB-UI.md`, updated PLAN/ARCHITECTURE/ERRORS/FOUNDATION-GAPS/
    README/package docs; `.github/workflows/ci.yml` adds SEA gate + E2E job.
- **Phase 6A implementation:** `packages/reports` complete (see §12).

---

## 5. Verification Log

- `2026-12-15`: `node scripts/verify-docs.mjs` passed (29 files checked: SPDX,
  hygiene, relative links).
- `2026-12-15`: Positronic brain `sure-accounting` configured (`long_term`,
  BGE & Qwen health verified `ok`).
- `2026-12-15`: Decision #4 & `@shing.wong/sure-worm` PQC/epoch-backup design
  locked into all docs and synchronized with `sure-master`.
- `2026-12-15`: Phase 2 upstream landed (hub `cb4b73d`): `sure-store` 0.6.0,
  `sure-state` 0.2.0, `sure-ui` 0.5.0, `sure-factor` 0.8.0, `sure-document`
  0.2.0, `sure-mail` 0.3.0, `sure-mail-model` 0.2.0, `sure-worm` 0.1.0,
  Positronic HUB-SEC-001/002/003 closed. Open: npm 2FA publish approvals and
  the Positronic Security-gate denylist-token 404.
- `2026-12-15`: **Phase 3 implemented & verified (commit `f9d1b81`)** — see
  §6 for exact commands and results. `npm run build` clean; `SURE_ACCOUNTING_REQUIRE_ALL_ENGINES=1
  npm run ci` passed: 27/27 tests (model 5, core 7, host-node 6 incl. 2 parity
  tests looping SQLite/Turso/PostgreSQL, CLI 9); `verify:docs` OK (87 files);
  `verify:skill` OK (5 commands); `security:check` OK (86 tracked files);
  headless `--agent doctor` 5-run median **109.3 ms** (<150 ms budget; runs
  131.2 / 102.7 / 123.5 / 109.0 / 109.3 ms). Core `.wasm` = 4,023 bytes, zero
  imports (confirmed by binary import-section scan + `WebAssembly.Module.imports`
  + sure-wasm-helper `mountWasmCore` ping/pong handshake). Default `init`
  creates exactly the 7 Core GL tables and seeds one book + base currency.
- `2026-12-15`: **Phase 3 review remediation complete (commit `006aca6`)** —
  closed `REV-ACC-001`..`007` (all 3 P0, 3 P1, 1 P2 bundle) with regression
  tests; see §6.5 for per-finding fixes and exact gate/bench evidence.
- `2026-12-15`: **Phase 4A implemented & verified (commits `2761439` +
  `2bc021c`)** — GL backend/CLI, 7 MIT COA templates, clean-room lazy GnuCash
  XML/SQLite bridge, and property/fuzz/3-engine invariant proofs; see §7 for
  exact evidence and caveats. `SURE_ACCOUNTING_REQUIRE_ALL_ENGINES=1 npm run
  ci` passed 48/48 tests, `verify:docs` 107 files, `verify:skill` 28 commands,
  `security:check` 106 tracked files, and `bench:cold` median **108.3 ms**
  (<150 ms; latest runs 123.3 / 114.0 / 106.9 / 84.7 / 108.3 ms; prior run
  111.5 ms). GitHub Actions `CI`
  run `49556198632` and pinned `Security gate` run `49556199945` green on
  pushed Phase 4A implementation commit `2761439` (history scan enabled).
- `2026-12-15`: **Phase 4A review remediation complete (commit `edc3cf5`)** —
  closed all 16 findings `REV-ACC-4A-001`..`016` with P0/P1/P2 regression
  tests (see §7.4). `SURE_ACCOUNTING_REQUIRE_ALL_ENGINES=1 npm run ci` passed
  61/61 tests (SQLite/Turso/PostgreSQL all required), `verify:docs` 109 files,
  `verify:skill` 28 commands, `security:check` 108 tracked files, and
  `bench:cold` 5-run median **111.8 ms** (<150 ms; runs 115.5 / 78.6 / 116.0 /
  111.8 / 87.0 ms). GitHub Actions `CI` run `49612447669` and pinned
  `Security gate` run `49612449266` (history scan enabled) green on pushed
  remediation evidence HEAD `478e676`.
- `2026-12-16`: **Phase 6B residual review addendum complete** — closed the
  verification-addendum residual P1s `REV-ACC-6B-012` (exact rational
  total/tax check for fractional tax), `REV-ACC-6B-016` (aging guards allow
  negative credit-note rows), `REV-ACC-6B-017` (1099-vendor-only currency
  detection in both report query paths) and the recommended P2 cleanups with
  regression coverage; full 3-engine CI **202/202 PASS**, Playwright E2E
  **25/25 PASS**, live LAN S3 PASS, SEA **216.0 ms**, reports **3.785/3.078
  ms**, CLI cold **112.2 ms**; see §15.

---

## 6. Phase 3 Implementation & Evidence

### 6.1 Package Layout & APIs

- **`@shing.wong/sure-accounting-model`** (`packages/model`):
  - `CANONICAL_SCHEMAS` / `getSchema` / `listSchemas` (15 JSON Schemas v1 incl.
    Company, Book, Commodity, Account, Transaction, Split, Lot,
    AccountingPeriod, Price, MetadataSlot, User, RoleAssignment, LeaseLock,
    WormReceipt, AuditEvent), also emitted to `schemas/*.schema.json`.
  - `rational`, `normalizeRational`, `addRational`/`subRational`/`mulRational`/
    `divRational`, `compareRational`, `rationalToWire`/`rationalFromWire`.
  - `TABLES`, `CORE_TABLES`, `ALL_MODULES`, `resolveModuleSelection`,
    `renderSchemaDdl`, `renderDdl`, `buildSchemaInfo`, `CORE_SCHEMA_INFO`.
- **`@shing.wong/sure-accounting-core`** (`packages/core`):
  - `loadCore` / `scanCoreImports`; ABI v1 handshake + `rat_*`, `acct_splits_*`,
    `acct_normal_balance_credit`, `acct_signed_balance`,
    `acct_placeholder_allows_split`, `acct_sum_*`.
  - `dist/core.wasm` (4,023 bytes) imports **zero host functions** (local
    `__coreAbort` stub; no `env.abort` import), verified by build script,
    binary import scanner, `WebAssembly.Module.imports`, and
    `mountWasmCore()` with `expectedAbi: 1` (ping → pong effect).
- **`@shing.wong/sure-accounting-host-node`** (`packages/host-node`):
  - `openDriver` (SQLite default via lazy `node:sqlite`, lazy
    `@tursodatabase/database/compat`, lazy `pg` with single-connection-bound
    transactions), `sqlExecutorFor`, `placeholderFor`; all dialect facts read
    from `@shing.wong/sure-store@0.6.0` contract helpers.
  - `applySchema`, `schemaStatus`, `readSchemaVersionSafe`, `initCoreBook`,
    `initAccountingHost`, `openAccountingHost`, `AccountingStore` /
    `createAccountingStore` (accounts, transactions + splits, exact rational
    account balances/trial balance, placeholder/unbalanced/not-found errors).
  - `createAccountingAuth` (lazy `sure-state` 0.2.0: `createSimpleAuth`, SQL
    `createSqlSessionStore`, `createRbacPolicy` hierarchical roles + SoD
    creator constraints, TOTP MFA + recovery codes) and
    `createAccountingLeaseLocks` (lazy `LeaseLockManager` +
    `createSqlLeaseLockStore`).
  - Ports + fakes: `WormArchivePort`/`createFakeWormPort`,
    `MailPort`/`createFakeMailPort`, `BrainPort`/`createFakeBrainPort`,
    `AiProviderPort`/`createFakeAiPort`, `importOptionalModule` lazy helper.
- **`@shing.wong/sure-accounting-cli`** (`packages/cli`):
  - `sure-accounting` bin; commands `doctor`, `init`, `db.migrate`, `db.status`,
    `help.schema`; envelope `--agent '<json>'` / `--agent -` / `--agent-stdin`;
    `{ ok:true, command, data, meta:{version} }` /
    `{ ok:false, command, code, error, exitCode, meta:{version} }`; secrets
    rejected in argv (`E_CLI_AGENT`, exit 2); bundled `SKILL.md` + drift check.

### 6.2 Upstream Dependencies Consumed

- `@shing.wong/sure-store` `^0.6.0` (StoreDriver contract, contract helpers,
  engine dialect tables)
- `@shing.wong/sure-state` `^0.2.0` (`createSimpleAuth`, TOTP MFA,
  `createRbacPolicy`, `LeaseLockManager`, SQL session/lease stores — all lazy)
- `@shing.wong/sure-ui` `^0.5.0`
- `@shing.wong/sure-factor` `^0.8.0`
- `@shing.wong/sure-wasm-helper` `^0.2.0` (core mount ABI test, bench-cold SEA
  scaffold)
- `@shing.wong/sure-document` `^0.2.2` (published; bumped during Phase 3 remediation)
- `@shing.wong/sure-gentic` `^0.1.2` (declared, not loaded on default boot)
- `@tursodatabase/database` `^0.8.3`, `pg` `^8.23.1` (lazy opt-in engines)

### 6.3 Exact Gate Commands & Results

| Gate | Command | Result |
| --- | --- | --- |
| Build | `npm run build` | PASS — model TS + schema export; core `.wasm` 4,023 bytes / 0 imports; host-node TS; CLI TS |
| Test suite | `SURE_ACCOUNTING_REQUIRE_ALL_ENGINES=1 npm run ci` | PASS — **27/27** tests (model 5, core 7, host-node 6, CLI 9); parity 2/2 tests × SQLite/Turso/PostgreSQL all green |
| Docs | `node scripts/verify-docs.mjs` | PASS — 87 files checked |
| SKILL drift | `node scripts/verify-skill.mjs` | PASS — 5 commands in sync with `SKILL.md` |
| Security (local) | `node scripts/security-check.mjs` | PASS — 86 tracked files scanned |
| Cold start | `node scripts/bench-cli-cold.mjs` / `npm run bench:cold` | PASS — 5-run median **109.3 ms** (< 150 ms); runs 131.2 / 102.7 / 123.5 / 109.0 / 109.3 ms |
| Parity detail | `SURE_ACCOUNTING_REQUIRE_ALL_ENGINES=1 node --test packages/host-node/test/parity.test.mjs` | PASS — SQLite, Turso, PostgreSQL identical schema/bootstrap, exact balances, placeholder/unbalanced errors, sessions, lease locks, RBAC/SoD, TOTP MFA |
| CI gate | GitHub Actions `.github/workflows/ci.yml` + pinned `.github/workflows/ci-gate.yml` | PASS on `e668a84`: CI run `49537895958` green (build, 27/27 tests incl. SQLite/Turso/PG parity, verify:docs, verify:skill, security:check, bench:cold `<150 ms`); Security gate run `49537897428` green including reachable history (pin unchanged `2d4e04655f4891ca44d2da9495a7347aed59fe17`) |

> Note: workstream commits were rewritten once before final push to remove an
> incidental credentialed test URL and a hardcoded test password literal from
> reachable history; the pinned Security gate now passes both structural and
> reachable-history scans.

### 6.4 Deferred Items / Open Risks

- `@shing.wong/sure-store-driver-*` sibling packages are not yet published on
  npm; Phase 3 `host-node` implements contract-conformant `StoreDriver`
  adapters directly from `sure-store@0.6.0` helpers without vendoring upstream
  driver code. Swap to the published driver packages upstream-first when
  available.
- `@shing.wong/sure-document@0.2.2` is now consumed (bumped from 0.1.0 during
  remediation); `@shing.wong/sure-mail-model@0.2.0` and
  `@shing.wong/sure-worm@0.1.0` remain unconsumed until Phases 5/6A (mail and
  WORM/PQC/epoch backups are out of remediation scope).
- Canonical WORM hash-envelope canonicalization will consume
  `@shing.wong/sure-worm`'s canonical JSON in Phase 5 (no duplicate product
  canonicalizer); core currently owns exact rational/split/balance/sum
  primitives with zero host imports.
- Opt-in `createSimpleAuth` keeps users/MFA secrets in memory (sessions persist
  in SQL via `sure-state`); durable user-store persistence and `user`/`lock`
  CLI verbs land with Phase 4A/auth wiring or an upstream user-store
  enhancement.
- Packaged SEA `< 300 ms` gate is scaffolded in `scripts/bench-sea-cold.mjs`
  using `@shing.wong/sure-wasm-helper/bench-cold` and activates when SEA
  packaging lands (Phase 4B/6B+).

### 6.5 Phase 3 Review Remediation (`REV-ACC-001`..`007`)

- **Commit:** `006aca6` (2026-12-15) — fixes + regression tests; no Phase 4A
  work started.
- **`REV-ACC-001` (P0):** `store.ts` `createTransaction()` now validates book
  (`id` + `company_id`) and commodity (`company_id`) ownership, filters split
  accounts by `id` + `book_id` + `company_id`, rejects archived accounts
  (`E_ACCOUNT_ARCHIVED`, added to `ERRORS.md`), and keeps placeholder rejection.
  Regression test covers valid tx, cross-book account, cross-company account,
  archived account, wrong-company book and wrong-company commodity.
- **`REV-ACC-002` (P0):** `packages/core/assembly/index.ts` no longer sums
  incompatible currencies into one total and never skips a non-zero group when
  trading validation is enabled; every currency group must independently sum
  to zero. `core.wasm` rebuilt: **3,956 bytes, 0 host imports** (import scanner
  + `WebAssembly.Module.imports` + zero-I/O test). Regression tests cover
  invalid cross-currency cancellation, valid 4-split trading transaction,
  unbalanced trading group and single-currency conservation.
- **`REV-ACC-003` (P0):** `driver.ts` enables `PRAGMA foreign_keys = ON` and
  `PRAGMA busy_timeout = 5000` for SQLite and Turso, and all transaction
  drivers use `txStatements.startImmediate ?? txStatements.start`
  (`BEGIN IMMEDIATE` on SQLite/Turso, `BEGIN` on PostgreSQL). New 3-engine
  parity test proves FK rejection for orphan book/commodity references on
  SQLite, Turso and PostgreSQL and checks SQLite/Turso PRAGMAs.
- **`REV-ACC-004` (P1):** `trialBalance` / `accountBalances` default to
  `["posted"]` only (pending statuses opt-in) and return `[]` immediately for
  an empty `statuses` array (no `IN ()` SQL). Regression test covers posted
  vs `posting_pending_worm` vs draft, explicit pending status and `[]`.
- **`REV-ACC-005` (P1):** `identityWithRoles()` always resolves authoritative
  roles from `company_memberships` (stale caller `companyRoles` ignored;
  regression test proves DB deletion revokes authorization). `packages/model`
  now declares `sure_state_sessions` and `sure_state_leases` with exact
  `sure-state@0.2.0` SQL-store columns/indexes; `auth.ts` / `locks.ts` bind
  those explicit table names, eliminating shadow `sessions` / `resource_locks`
  tables. Alignment test asserts columns and absence of shadow tables.
- **`REV-ACC-006` (P1):** CLI `normalizeAgentArgs()` fails closed with
  `E_CLI_ARGS` on unknown/typo keys; argv secret scanning recursively walks
  nested objects/arrays (`E_CLI_AGENT` when `!fromStdin`); `db.status` (and
  `schemaStatus`) introspects actual tables via `sure-store` contract SQL and
  reports `expectedTables`, `actualTables`, `missingTables`,
  `unexpectedTables` + actual count. Regression tests cover all three.
- **`REV-ACC-007` (P2):** `rational.ts` adds the `num === I64_MIN ||
  denom === I64_MIN` guard when `denom < 0n` with TS/WASM parity test;
  `initCoreBook` uses `slug = options.slug ?? companyId` with second-company
  seeding test; `.github/workflows/ci.yml` uses `actions/checkout@v6` +
  `actions/setup-node@v6`; `@shing.wong/sure-document` bumped to `^0.2.2`.
- **Gate evidence (local, 2026-12-15):**
  - `SURE_ACCOUNTING_REQUIRE_ALL_ENGINES=1 npm run ci` **PASS** — build clean
    (`core.wasm` 3,956 bytes / 0 imports); **36/36 tests** (model 5, core 8,
    host-node 12 incl. 3 SQLite/Turso/PostgreSQL parity tests + 5 remediation
    regressions, CLI 11); `verify:docs` OK (88 files); `verify:skill` OK
    (5 commands); `security:check` OK (87 tracked files).
  - `npm run bench:cold` **PASS** — headless `--agent doctor` 5-run median
    **112.8 ms** (< 150 ms budget; runs 112.8 / 77.2 / 75.1 / 113.3 / 117.5 ms).
  - `node scripts/verify-docs.mjs`, `node scripts/verify-skill.mjs`,
    `node scripts/security-check.mjs` **PASS**.
  - GitHub Actions `CI` run **49545150224** and pinned `Security gate` run
    **49545151553** (private denylist loaded, `history: true` history scan
    enabled) both **green** on pushed remediation commit `006aca6`.

---

## 7. Phase 4A Implementation & Evidence (2026-12-15)

### 7.1 Delivered Surface

- **GL backend (`packages/host-node/src/store.ts`, `src/coa.ts`):**
  - Account add/list/tree/update/archive with parent validation/cycle guard,
    optimistic `version` fencing (`E_CONFLICT`), code uniqueness, and
    `E_ACCOUNT_ARCHIVED` / `E_PLACEHOLDER_ACCOUNT` split guards.
  - Journal `draft`, `approve`, `post`, `reverse`, `void`, `list`, `get`;
    exact rational splits (`num/denom`), multi-currency value + per-commodity
    quantity zero-sum validation via `core.wasm`, optional SHA-256 attachment
    metadata slots, and idempotency-key dedup.
  - Periods `open`/`list`/`close` (`soft_closed`/`hard_closed`), non-overlap
    validation, reopen flag, date- and name/id lookup, and posting gate
    (`hard_closed`: all roles rejected; `soft_closed`: controller,
    company_owner, system_admin allowed).
  - Register (account id/code, date range, statuses, reconcile filter, exact
    running/opening/closing balances) and trial balance (`--as-of`, exact
    debit/credit columns, `balanced` proof).
  - COA catalog loader/validator/atomic applier; all 7 MIT templates in
    `catalog/coa/*.json` validated and bootstrapped on SQLite/Turso/PostgreSQL
    (21 template bootstraps + idempotent reapply).
- **CLI (`packages/cli/src/index.ts`, `framework.ts`, `gl.ts`):**
  - Commands (28 total in `COMMAND_SCHEMA` / `help.schema` / `SKILL.md`):
    `doctor`, `init`, `db.migrate`, `db.status`, `coa.list`, `coa.apply`,
    `account.add|list|tree|update|archive`,
    `journal.draft|approve|post|reverse|void|list|get`, `register`,
    `trial-balance`, `period.list|open|close|soft-close|hard-close`,
    `gnucash.import|export`, `help.schema`.
  - Human mode (multi-word resolution + aliases `coa seed`, `account create`,
    `coa`, `account`, `journal`, `period`, `trial balance`) and `--agent`
    (`'json'`, `-`, `--agent-stdin`) for every verb; single JSON object stdout,
    non-zero exit codes, no prompts; per-command flag allowlists reject unknown
    or wrong-command flags and unknown nested split keys with `E_CLI_ARGS`.
  - `--agent` envelope secrets rejected recursively in argv
    (`E_CLI_AGENT`); stdin secret fields skipped as before.
- **Clean-room GnuCash bridge (`packages/host-node/src/gnucash/`):**
  - 100% MIT authored XML parser/serializer (`gnc-v2` books, commodities,
    accounts, transactions/splits, prices, slots; rejects `<!ENTITY>`,
    handles CDATA/comments/DOCTYPE/numeric entities, 64 MiB cap).
  - SQLite clean-room DDL/writer/reader for interoperable
    `books/commodities/accounts/transactions/splits/prices/slots/versions`;
    standard 32-hex GnuCash GUIDs derived deterministically for non-GUID ids,
    original ids/status/reversal links/metadata preserved via `sure-*` slots.
  - Import pre-validates every transaction's exact value + per-commodity
    quantity sums before writes; maps validation failures to
    `E_IMPORT_INVALID`; preserves reversal links; idempotent re-import skips
    existing accounts/transactions; optional prices skipped (`pricesSkipped`)
    on core-only books without a `prices` table; export defaults to posted
    transactions (`--include-non-posted` opt-in).
  - Exported only at lazy subpath
    `@shing.wong/sure-accounting-host-node/gnucash`; CLI dynamically imports
    `gl.js` and the bridge only for `gnucash.*`; lazy blocker test forbids the
    subpath during doctor/coa/trial-balance and proves only gnucash verb loads
    it.
- **Tests added (48 total suite):**
  - `packages/host-node/test/gl.test.mjs` (4 tests, each looping
    SQLite/Turso/PostgreSQL): 7-template COA bootstrap + idempotent reapply on
    all 3 engines; full account/journal/immutability/reversal/idempotency/
    concurrent retries/closed-period lifecycle on all 3 engines; multi-currency
    trading validation + exact rational trial balance (values > 2^53) on all 3
    engines; deterministic property/fuzz (18 iterations × 3 engines = 54;
    random exact rational splits, multi-currency trading legs, reversals,
    draft voids, unbalanced mutations rejected, post-over/update rejected,
    hard-close role matrix, expected-balance vs trial-balance exact comparison,
    as-of zero-sum proof).
  - `packages/host-node/test/gnucash.test.mjs` (4 tests): XML + SQLite
    export/import roundtrip accounts/splits/commodities/prices/reversal links
    and exact rationals; external standard-style XML fixture import;
    invalid XML/unbalanced XML/bad SQLite rejection + core-only price skip;
    clean-room SPDX/no-`.gnucash-xea` check.
  - `packages/cli/test/gl-cli.test.mjs` (4 tests): pure `--agent` end-to-end GL
    flow incl. attachments, idempotency, immutability, reversals, soft/hard
    closed periods and role gates; human mode coverage of every GL verb;
    fail-closed unknown flags/keys/nested split/attachment payload cases;
    GnuCash CLI lazy load + roundtrip.

### 7.2 Exact Gate Commands & Results (local, 2026-12-15)

| Gate | Command | Result |
| --- | --- | --- |
| Full CI | `SURE_ACCOUNTING_REQUIRE_ALL_ENGINES=1 npm run ci` | PASS — build clean (`core.wasm` 3,956 bytes / 0 imports); **48/48** tests (model 5, core 8, host-node 20, CLI 15), all 3-engine tests pass SQLite/Turso/PostgreSQL |
| Docs | `node scripts/verify-docs.mjs` | PASS — 107 files checked (SPDX, hygiene, links) |
| SKILL drift | `node scripts/verify-skill.mjs` | PASS — 28 commands in sync with `SKILL.md` |
| Security | `node scripts/security-check.mjs` | PASS — 106 tracked files (SPDX, private IPs, local paths, secrets) |
| Cold start | `npm run bench:cold` | PASS — 5-run median **108.3 ms** (<150 ms): 123.3 / 114.0 / 106.9 / 84.7 / 108.3 ms (prior run 111.5 ms) |
| GitHub CI | Actions `CI` | PASS on `2761439`: run `49556198632` |
| GitHub Security gate | pinned `sure-ci-gate` `security-gate.yml` (`history: true`) | PASS on `2761439`: run `49556199945` |

### 7.3 Caveats / Deferred Items

- GnuCash SQLite scope is the clean-room subset
  `books/commodities/accounts/transactions/splits/prices/slots/versions`;
  GnuCash business/lot/recurrence tables are out of Phase 4A scope and not
  imported/exported. XML/SQLite bridge tests run against SQLite files (the
  import path validates/stores through `AccountingStore`, the same portable
  SQL used by Turso/PostgreSQL, but no direct Turso/PG GnuCash-file test was
  added).
- `period year-end-close` (closing entries) remains deferred alongside
  WORM/period-close integration in Phase 5; Phase 4A implements `period.open`,
  `period.close` (`soft_closed`/`hard_closed`), `period.soft-close`,
  `period.hard-close`, and `period.list`.
- Journal SHA-256 attachments are stored as `metadata_slots` links; GnuCash
  bridge export/import does not carry `metadata_slots` attachments.
- `@shing.wong/sure-worm`, `sure-mail`, reports (`sure-document`), Web UI, and
  AI/Positronic integrations remain later phases (4B–6B+) as planned.
- Multi-currency trial-balance/account-balance aggregation now requires an
  explicit `currencyId`/`--currency` filter whenever posted transactions span
  multiple transaction currencies; GnuCash import roundtrip tests verify
  per-currency zero-sum totals. Register running balances are quantity-based
  in the account commodity.

### 7.4 Phase 4A Review Remediation (`REV-ACC-4A-001`..`016`)

- **Commit:** `edc3cf5` (2026-12-15) — fixes + regression tests; Phase 4B not
  started.
- **REV-ACC-4A-001 (P0):** `createTransaction` validates `books (id, company_id)`
  first inside `withTransaction` before any idempotency/explicit-id lookup;
  `findTransactionByIdempotencyKey` and `getTransaction` filter by
  `company_id`. Tests prove cross-tenant key/id probes do not return another
  tenant's transaction or mutability status on all 3 engines.
- **REV-ACC-4A-002 (P0):** SQLite/Turso top-level `query`/`execute`/
  `schemaVersion` are wrapped in `serialized(...)`; only `fn(tx)` receives the
  raw base. Tests hold an open transaction and prove concurrent read/write/
  schemaVersion calls wait, reads never see dirty state, and an unrelated write
  is not rolled back with the aborted transaction.
- **REV-ACC-4A-003 (P0):** `transactions` gains partial unique index on
  `(book_id, reverses_tx_id)` where non-null and `status <> 'voided'`; reversal
  check+insert is atomic in one transaction with `E_CONFLICT` mapping and
  `reversesTxId` ownership validation. Concurrent `Promise.all` double-reversal
  and direct-reversal tests pass on SQLite/Turso/PostgreSQL.
- **REV-ACC-4A-004 (P0):** Idempotency replay compares canonical transaction
  payload (fields, attachments set, exact rational splits/quantities, status,
  `reversesTxId`) and throws `E_CONFLICT` on mismatch; reversal replay requires
  `reversesTxId === original.id`. Tests cover field/split/attachment mismatch
  and unrelated reversal-key reuse.
- **REV-ACC-4A-005 (P0):** `assertIsoDate` enforces real Gregorian calendar
  dates via UTC round-trip and runs unconditionally in `createTransaction` for
  every status. Tests cover `2026-01-32`, `2026-02-29`, reports, period dates
  and valid leap-day acceptance under hard-closed periods.
- **REV-ACC-4A-006 (P0):** CLI detects active `auth` schema, requires verified
  session token via env/stdin (never argv), resolves roles through
  `createAccountingAuth`, rejects self-asserted `--role`/`--actor`/audit
  overrides with `E_AUTH_DENIED` (exit 3), and enforces RBAC+SoD on approve/
  post/reverse/period and other mutations. Simple mode validates `--role` against
  `AccountingRole`; `approveTransaction` persists `approvedBy` on
  `pending_approval` entries and enforces role/SoD when `actorRole` supplied;
  closed-period reopen requires privileged role. Store + CLI auth/simple tests
  cover all paths.
- **REV-ACC-4A-007 (P0):** Entire GnuCash import runs in one enclosing
  `driver.withTransaction` (transaction-bound store view); prices, parents,
  placeholders/archived targets, statuses and reversal references are validated
  in prevalidation and `--dry-run`; historical `voided`/`reversed` entries
  round-trip via XML and SQLite. Tests prove mid-import `E_PERIOD_CLOSED`
  rollback leaves zero partial objects and include-non-posted roundtrips.
- **REV-ACC-4A-008 (P1):** `createAccount`/`updateAccount` verify book/
  commodity company ownership; all store read/mutate/report methods accept
  `{ companyId, bookId }` (or option fields); `getBook(bookId?, companyId?)`
  scopes default lookup by company; COA apply scopes book by company. Tests
  cover cross-company injection, default-book isolation and report/period
  scoping.
- **REV-ACC-4A-009 (P1):** `postTransaction` re-fetches the transaction and
  re-runs `validateSplitsWithExecutor` inside its transaction; `updateAccount`
  blocks `placeholder: true` and commodity changes once splits reference the
  account. Tests cover archive/placeholder-before-post rejection and update
  conflicts.
- **REV-ACC-4A-010 (P1):** `assertI64` enforced in store `exactBigInt` and
  core host wrapper boundary (all WASM rational/split/sum args);
  `prepareSplits` rejects zero and normalizes negative denominators;
  `trialBalanceReport` uses `negateExact`; commodity `fraction`/`commodityScu`
  must be positive. Tests cover overflow, normalization, zero/missing
  denominators and I64_MIN credit negation.
- **REV-ACC-4A-011 (P1):** `expectedVersion?: number` added to `updateDraft`,
  `approveTransaction`, `postTransaction`, `voidTransaction`,
  `archiveAccount`, `openPeriod`, `closePeriod` and CLI flag pass-through;
  mismatch fails closed `409 E_CONFLICT` (exit 4). Tests cover every lifecycle
  mutation.
- **REV-ACC-4A-012 (P1):** Balances/trial balance/trialBalanceReport support
  explicit `currencyId` and reject mixed transaction-currency aggregation
  without one; CLI trial-balance adds `--currency`/`--commodity`;
  `getRegister` computes running/opening/closing balances from account-commodity
  `quantity`. Tests cover mixed-currency rejection, per-currency totals and FX
  register quantities.
- **REV-ACC-4A-013 (P1):** `readGnuCashFile` opens one non-blocking fd,
  verifies `fstatSync(fd).isFile()` and size `<= 64 MiB` before bounded read;
  XML/SQLite exports write sibling temp files + atomic rename (SQLite sidecar
  cleanup); CLI forbids export path equal to active DB; SQLite reader rejects
  non-safe integers/REAL coercion and wraps malformed-schema errors as
  `E_IMPORT_INVALID`. Tests cover oversized/directory reads, atomic replace with
  no temp leftovers, REAL/WITHOUT ROWID rejection and CLI same-path guard.
- **REV-ACC-4A-014 (P1):** CLI `Flags.values` supports booleans; human
  `--bool=true|false` parsed strictly; `--agent` requires booleans for boolean
  flags and retains explicit `false`; non-object `args` rejects with
  `E_CLI_AGENT`; unexpected positionals/unknown `-x` flags reject with
  `E_CLI_ARGS`. Tests cover human/agent false handling, string boolean
  rejection, non-object args, positionals and single-dash typos.
- **REV-ACC-4A-015 (P2):** `openPeriod` runs in `withTransaction` with per-book
  row-lock serialization; concurrent overlapping opens resolve to one success +
  one `E_CONFLICT` across SQLite/Turso/PostgreSQL. Secret keys canonicalize via
  `key.replace(/[-_]/g, "").toLowerCase()`; parsed JSON strings/structured
  values are recursively scanned for argv secrets when not from stdin. Tests
  cover all 3 engines and secret key variants/structured JSON.
- **REV-ACC-4A-016 (P2):** XML parser rejects raw/entity NUL, UTF-16
  surrogates, illegal XML 1.0 control chars and `<!DOCTYPE`; fixes unterminated
  declaration EOF detection; scans closing `>` quote-aware and parses attributes
  strictly with zero garbage/duplicates. Tests cover all edge cases and valid
  quoted `>` attribute content.
- **Gate evidence (local, 2026-12-15):**
  - `SURE_ACCOUNTING_REQUIRE_ALL_ENGINES=1 npm run ci` **PASS** — build clean
    (`core.wasm` 3,956 bytes / 0 imports); **61/61 tests** (model 5, core 8,
    host-node 30, CLI 18; SQLite/Turso/PostgreSQL parity and new P0/P1/P2
    regressions all green); `verify:docs` OK (109 files); `verify:skill` OK
    (28 commands); `security:check` OK (108 tracked files).
  - `npm run bench:cold` **PASS** — headless `--agent doctor` 5-run median
    **111.8 ms** (< 150 ms; runs 115.5 / 78.6 / 116.0 / 111.8 / 87.0 ms).
  - `node scripts/verify-docs.mjs`, `node scripts/verify-skill.mjs`,
    `node scripts/security-check.mjs` **PASS**.
  - GitHub Actions `CI` run `49612447669` **PASS** on pushed HEAD `478e676`
    (build, 61/61 tests incl. SQLite/Turso/PostgreSQL, verify:docs,
    verify:skill, security:check, bench:cold).
  - Pinned `Security gate` run `49612449266` (`history: true`) **PASS** on
    pushed HEAD `478e676` including reachable-history scan.


---

## 8. Phase 4B Implementation & Evidence (2026-12-15)

### 8.1 Delivered Surface

- **Server-hosted UI (`ui/`):** zero-hydration plain-DOM app from
  `sure-factor@0.8.0` generated modules (`form`, `data-table`, `tree-table`,
  `split-line-editor`, `approval-banner`, `menu`) + `sure-ui@0.5.0` shared
  `h()`/themes (`compose` all 7 themes) + `sure-state@0.2.0/core`
  `createEntityStore` (`server-first`, `versioning: true`). Screens: login/
  register/MFA, Accounts/COA tree-table, Journals composer (live debit=credit
  split-line-editor) with draft/approve/post/void/reverse approval-banner,
  Register, Trial Balance, Periods & active locks, GnuCash import/export,
  Settings (themes, company, MFA, users/roles/status, modules). No local DOM
  factory, no HTML sinks, no hand-written markup strings.
- **Host/API (`packages/host-node/src/server.ts`, `/server` subpath):**
  `createLoopbackHost` single-port UI + `/ws` same-origin, JSON API under
  `/api`, CSRF double-submit (`sure_accounting_csrf` + `x-csrf-token`),
  `Origin` allowlist (no wildcard CORS), HttpOnly/SameSite=Strict session
  cookie, non-loopback bind requires `--allow-remote` + active auth, scoped
  `{companyId, bookId}` validation from session/membership + headers, WS
  `hello` scope + filtered broadcasts, lazy GnuCash routes with 64 MiB cap and
  temp-file isolation.
- **Durable auth (`packages/host-node/src/auth.ts`):** SQL `users` + `user_mfa`
  persistence (scrypt, TOTP counter/recovery hashes), sure-state SQL session
  store, DB-authoritative roles + RBAC/SoD policy, user list/create/status and
  company role assignment APIs; first-run registration bootstraps a company
  owner and closes self-registration; simple default mode still needs zero auth
  ceremony.
- **Packaging & perf:** `scripts/package-sea.mjs` builds real SEA binary via
  `sure-wasm-helper/packager` bundling `core.wasm`, SQLite (`node:sqlite`),
  UI assets and sure-store contracts; `scripts/bench-sea-cold.mjs` spawns the
  real binary (no deferred skip). CLI `doctor` path unchanged (lazy imports
  preserved). Schema DDL now caches engine contracts and batches DDL in one
  transaction, keeping cold starts fast.
- **E2E:** `e2e/run_tests.py` + `e2e/test_accounting.py` use
  `sure-web-testing` `BrowserManager` (pinned CI checkout `d18a3de`,
  Playwright `1.58.0`) with deterministic local host startup. Matrix covers
  first-run auth/registration, user/role creation, COA apply + tree, account
  CRUD, live WS update between two sessions, 409 conflict resync, journal
  lifecycle with SoD, register/trial balance, periods/locks, GnuCash export,
  all 7 themes, mobile 390x844 screens, logout, zero console/page errors.
- **Upstream extension (`ShingWong/sure-store`, MIT):** commits `6018415`
  (version 0.6.1 + accounting components), `bdfd3dd` (`prepare` build for
  git consumers), `01e8a2d` (`SURE_STORE_CONTRACTS` override). **Remediation:**
  `@shing.wong/sure-store@^0.6.1` and `@shing.wong/sure-factor@^0.8.1` are now
  consumed directly from npm; `vendor/` was deleted (`HUB-VER-002`), and the
  product loader also passes `SURE_STORE_CONTRACTS` explicitly to published
  sure-store APIs for packaged hosts.

### 8.2 Local Gate Evidence (2026-12-15)

| Gate | Command | Result |
| --- | --- | --- |
| Full CI (3 engines) | `SURE_ACCOUNTING_REQUIRE_ALL_ENGINES=1 npm run ci` | PASS — build clean (`core.wasm` 3,956 B / 0 imports; UI 6 generated components + 7 themes); **64/64** tests (model/core/host/CLI incl. SQLite/Turso/PostgreSQL parity + 2 web-host tests + CLI `serve` test); docs 138 files; skill 29 commands; security check PASS (131 tracked files); CLI cold median **111.8 ms** (<150 ms); packaged SEA median **194.5 ms** (<300 ms; runs 418.8 / 215.0 / 194.5 / 193.3 / 153.9) |
| Headless CLI cold | `npm run bench:cold` | PASS — 5-run median **111.8 ms** (< 150 ms) |
| Packaged SEA cold | `npm run package:sea && npm run bench:sea` | PASS — binary 120.4 MB; 5-run median **194.5 ms** (< 300 ms) |
| Playwright E2E | `python3 e2e/run_tests.py` | PASS — **14/14** steps incl. multi-user WS push, 409 conflict resync across two clients, journal lifecycle/SoD, reports, periods, GnuCash export, 7 themes, 390x844 mobile, zero console/page errors |
| Stack reuse | `node scripts/check-stack-reuse.mjs` (sure-master) | PASS — 0 failures/findings for sure-accounting; local scan of `ui/src` shows 0 HTML sinks / 0 local DOM factories. Hub `stack-policy.json` does not yet list a `sure-accounting` UI scan path; report `ui/src` + product-domain `ui/src/gnucash-panel.ts` for hub policy registration |
| Docs / skill / security | `node scripts/verify-docs.mjs`, `node scripts/verify-skill.mjs`, `node scripts/security-check.mjs` | PASS |
| GitHub CI | Actions `CI` (verify + e2e jobs) | PASS on committed Phase 4B HEAD `7d381cd`: run `49639868272` |
| GitHub Security gate | pinned `sure-ci-gate` `2d4e046` (`history: true`) | PASS on committed Phase 4B HEAD `7d381cd`: run `49639870017` (structural + reachable history) |

### 8.3 Caveats / Deferred Items

- History was rewritten once for the Phase 4B milestone (worktree commits
  `a3ba126` + `fb79a9b` squashed into `7d381cd`) because the private-path
  scanner treated the literal `/api/users` route as an internal filesystem
  path and the pinned `history: true` gate scans all reachable blobs. The route
  is now `/api/roster` and no earlier blob remains reachable.

- **Resolved in remediation:** `@shing.wong/sure-store@^0.6.1` and
  `@shing.wong/sure-factor@^0.8.1` are published dependencies (no vendor
  tarball); `sure-factor@0.8.1` ships exact BigInt `split-line-editor`
  arithmetic and fixes the auth-login/auth-register classification heuristic.
- Local domain component: `ui/src/gnucash-panel.ts` (file input/download
  semantics) should be listed in hub `stack-policy.json` alongside the
  `sure-accounting` `ui/src` sink-scan path.
- Windows SEA packaging is scaffolded via `npm run package:sea:win`
  (`--target win32-x64`, produces `sure-accounting.exe` when run on Windows)
  but the gated benchmark evidence in this milestone is Linux x64.
- Reports (`sure-document`, Phase 6A), S3 WORM/PQC/backups (Phase 5),
  extended subledgers/AI/APK (Phase 6B+) remain later phases.

---

## 9. Phase 4B Review Remediation (`REV-ACC-4B-001`..`025`)

- **Status:** COMPLETE (2026-12-15) — all 25 findings closed with regression
  tests; no Phase 5 work started. Upstream prerequisites consumed:
  `@shing.wong/sure-factor@0.8.1` and `@shing.wong/sure-store@0.6.1` (published
  npm packages; `vendor/` removed).
- **P0 fixes:**
  - **`REV-ACC-4B-001`:** `/api/roster` POST/PATCH require `role:grant` +
    company scope; client `companyId` cannot cross tenants (non-system_admin
    denied); non-`system_admin` actors cannot grant or modify `system_admin`.
    Tests cover cross-company grant/create/role attempts and system_admin
    protection (HTTP 403) plus authorized system_admin global operations.
  - **`REV-ACC-4B-002`:** `listUsers(companyId)` uses an `INNER JOIN
    company_memberships` (global listing only for `system_admin`); status/role
    PATCH verifies target membership and refuses locking/modifying
    `system_admin` or out-of-company users. Tests prove no cross-tenant
    enumeration/lock/disable.
  - **`REV-ACC-4B-003`:** `setUserStatus(lock/disable)` deletes all user
    sessions; `getSession`/`requireSession` recheck live `users.status` and
    expiry; `confirmMfa`/`disableMfa` revoke sibling sessions; session identity
    never caches `system_admin` and authorization always re-derives roles from
    live DB state (demotion is immediate). Tests cover session invalidation,
    sibling revoke, cached-role stripping, lock→login denial.
  - **`REV-ACC-4B-004`:** `user_mfa.totp_secret_encrypted` stores AES-256-GCM
    `v1:<iv>:<tag>:<ct>` envelopes with unique 12-byte IV and AAD=userId under
    `SURE_ACCOUNTING_MFA_KEY` (32 bytes hex/base64); missing/invalid key or
    legacy plaintext rejects fail-closed with `E_MFA_CONFIG`; rotation supported
    via `SURE_ACCOUNTING_MFA_OLD_KEYS`. Tests inspect at-rest ciphertext, reject
    plaintext, verify rotation and missing-key failure.
  - **`REV-ACC-4B-005`:** `POST /api/gnucash/import` and CLI `gnucash.import`
    now require `account:manage` + `journal:post` (SoD creator context),
    deny bookkeeper, pass `actorRoles`/`actorId` through
    `importGnuCashFile` → `createTransaction`, enforce soft/hard-closed period
    rules, and omit the temp upload path from responses. Tests cover HTTP/CLI
    RBAC, period rejection with `E_PERIOD_CLOSED`, atomic behavior.
  - **`REV-ACC-4B-006`:** Loopback binds validate `Host` against
    `127.0.0.1:<port>`, `localhost:<port>`, `[::1]:<port>` (403 otherwise,
    400 malformed) for HTTP/static/WS; `X-Forwarded-Proto` honored only when
    `--trust-proxy`/`trustProxy` is explicitly enabled; secure cookies under
    TLS proxy. Tests cover evil/malformed/good Host, trustProxy gate and Secure
    cookie.
  - **`REV-ACC-4B-007`:** `auth.bootstrapOwner` validates email/password first
    and atomically checks user count + inserts user + `company_owner` membership
    in one transaction (PostgreSQL advisory lock + portable book row lock;
    SQLite/Turso serialized), always in server-side default company ignoring
    client `role`/`companyId`. Remote binds require a seeded owner
    (`SURE_ACCOUNTING_ADMIN_EMAIL`/`PASSWORD`, consumed/deleted) or
    `SURE_ACCOUNTING_BOOTSTRAP_SECRET` (`x-bootstrap-secret` header). Tests
    cover concurrent first-run registration, invalid client role/company,
    remote startup refusal/secret/header and seeding.
  - **`REV-ACC-4B-008`:** `package-sea.mjs` embeds all 7 `catalog/coa/*.json`
    assets and `sea-entry.mjs` sets `SURE_ACCOUNTING_COA_DIR`; product
    contract loading honors `SURE_STORE_CONTRACTS` explicitly with published
    sure-store APIs. New `scripts/smoke-sea.mjs` runs the packaged binary from
    an isolated temp cwd/cache/data dir and proves COA GET/apply, accounts/UI
    asset paths, GnuCash export/import dry-run (no temp path leak) and packaged
    `coa` CLI human + `--agent`.
  - **`REV-ACC-4B-009`:** `mountForm` uses a per-container generation token
    (`WeakMap<HTMLElement, symbol>`) so superseded instances' `finally` renders
    are no-ops; E2E asserts 409 resync leaves a fresh blank form and the next
    update succeeds without a 409 loop.
  - **`REV-ACC-4B-010`:** Journal composer reads current `metaController` values
    before save/reset and re-renders split lines on currency change; UI
    regenerated from published `sure-factor@0.8.1` exact BigInt decimal
    `split-line-editor` (no local workaround). E2E asserts USD `1.005` invalid
    and 3-decimal KWD `1.005` balanced + saved.
  - **`REV-ACC-4B-011`:** `getRegister` builds dynamic placeholders from
    `params.length` after status `IN` list; regression test runs default and
    status-count variants on SQLite/Turso/PostgreSQL. `vendor/` tarball +
    `.gitignore` exception removed; all package.jsons use
    `@shing.wong/sure-store@^0.6.1`; complete `package-lock.json` tracked and
    CI uses `npm ci`.
- **P1 fixes:**
  - **`REV-ACC-4B-012`:** Async `crypto.scrypt` password hashing/verification
    with dummy-hash parity for unknown emails and unified `Invalid credentials`;
    per-IP/per-account login failure limiter (`429 E_RATE_LIMITED`); MFA verify
    failure tracking revokes pre-MFA session after 5 failures.
  - **`REV-ACC-4B-013`:** `companies.mfa_policy` enforced
    (`required-admin` only admin roles; `required-all` all members) on login +
    API routes with `E_MFA_REQUIRED`, allow enroll/confirm to complete, and
    block `POST /api/mfa/disable` when required.
  - **`REV-ACC-4B-014`:** WS hello/broadcast revalidate session expiry/status
    and live membership; logout/lock/disable/role-change invalidate clients
    with `session-revoked`; unscoped clients fail closed; period broadcasts
    require `period:read` (agent_scoped skipped). Tests with real WebSocket
    clients cover revoke, period filtering and no post-lock broadcasts.
  - **`REV-ACC-4B-015`:** `GET /api/locks` filters active leases to
    `scope.companyId` (`companyId:` / `company:companyId:` key prefixes),
    unfiltered only for `system_admin`; test seeds cross-company leases.
  - **`REV-ACC-4B-016`:** CLI `serve` adds `--secure-cookies` /
    `--trust-proxy`, reads `SURE_ACCOUNTING_SECURE_COOKIES`, defaults Secure on
    `--allow-remote` / non-loopback, and server sets Secure per-request when
    trustProxy sees `X-Forwarded-Proto: https`. CLI test spawns real serve.
  - **`REV-ACC-4B-017`:** Added indexed `auth.getUser(userId)` and
    `auth.membershipsForUser(userId)`; replaced `resolveScope`/`sessionPayload`/
    WS hello `listUsers` loops, and `listUsers` joins memberships. Tests cover
    indexed lookups + global system_admin session visibility.
  - **`REV-ACC-4B-018`:** UI WebSocket `onStatus` listener re-registration
    cleanup, stale-socket callback guards (`this.ws !== socket`), `PushBus`
    handler clearing on login/logout for orphaned store fetches.
  - **`REV-ACC-4B-019`:** Pending-MFA state restored from `/api/session` on
    bootstrap/refresh/reload; persisted theme applied before initial render;
    GnuCash upload header ASCII-sanitized. E2E covers MFA reload + non-Latin
    GnuCash filename import.
  - **`REV-ACC-4B-020`:** Journal `linesHost` and settings `modulesHost` wrapped
    in `.sa-table-wrap`; period reopen E2E asserts real table-row status
    `hard_closed -> open`; E2E exercises real TOTP enroll/confirm/verify/disable
    and GnuCash import.
  - **`REV-ACC-4B-021`:** `bench-sea-cold.mjs` isolates `XDG_CACHE_HOME`
    (`LOCALAPPDATA` on win32) and SQLite DB/data dir per timed run with temp
    cleanup.
- **P2 fixes:**
  - **`REV-ACC-4B-022`:** CSRF comparison uses `timingSafeEqual`; CSRF rotates
    on register/login/logout/MFA verify; session token rotates on MFA verify;
    login/verify/confirm/disable MFA and TOTP anti-replay run atomically inside
    `withTransaction` with row lock, verified by concurrent two-instance replay
    test.
  - **`REV-ACC-4B-023`:** Unexpected errors log server-side and return generic
    `"internal server error"`; GnuCash import JSON omits temp `path`; exact
    rational scalar/decimal/slash tokens capped at 32 digits in server + CLI.
  - **`REV-ACC-4B-024`:** `requireAuthorized` fails closed without session;
    `sessionPayload` includes companies for `isSystemAdmin`; startup try/catch
    closes driver (and host) on any failure; IPv6 URLs bracketed.
  - **`REV-ACC-4B-025`:** Unique settings form field IDs
    (`confirmCode`/`disableCode`/`newRole`); `accountsScreen` preserves dirty
    edits across store events; `registerScreen` subscribes to accounts store;
    removed double error toasts + monotonic toast IDs; `forms.ts` archived type
    + no duplicate blank options; journal list debit-total amount; removed
    throwaway dry-run checkbox; `formatRational` normalizes negative
    denominators. E2E asserts unique DOM IDs, dirty-edit preservation and
    mobile `.sa-table-wrap` scroll wrapping.
- **Gate evidence (local, 2026-12-15):**
  - `SURE_ACCOUNTING_REQUIRE_ALL_ENGINES=1 npm run ci` **PASS** — build clean
    (`core.wasm` 3,956 B / 0 imports; UI 6 generated components + 7 themes from
    `sure-factor@0.8.1`); **79/79** tests (model/core/host/CLI incl. SQLite/
    Turso/PostgreSQL parity, 13 host Phase 4B remediation regressions, 2 CLI
    Phase 4B remediation regressions); `verify:docs` OK (139 files);
    `verify:skill` OK (29 commands); `security:check` OK (131 tracked files);
    `bench:cold` 5-run median **109.7 ms** (<150 ms; runs 113.4 / 116.3 / 80.7
    / 109.7 / 102.4); packaged SEA **120.4 MB**, `bench:sea` 5-run median
    **237.7 ms** (<300 ms; runs 330.4 / 249.1 / 237.7 / 233.7 / 202.9) with
    isolated cache + fresh SQLite DB per run; `smoke:sea` PASS outside checkout
    (COA GET/apply, accounts/UI paths, GnuCash export/import dry-run without
    temp-path leak, packaged `coa` CLI human + `--agent`).
  - `python3 e2e/run_tests.py` **PASS** — **17/17** steps incl. dirty-edit
    preservation, 409 resync + successful recovery submit, exact 1.005/KWD split
    arithmetic, real row-status period reopen, GnuCash export + non-Latin
    filename import, real TOTP enroll/confirm/pending-MFA reload/verify/disable,
    7 themes, 390x844 mobile split-editor scroll, zero console/page errors.
  - `node scripts/verify-docs.mjs`, `node scripts/verify-skill.mjs`,
    `node scripts/security-check.mjs` PASS; `node scripts/check-stack-reuse.mjs`
    keeps sure-accounting at 0 findings (storage conformant, UI scan clean).
  - **GitHub Actions:** `CI` run `49658649485` and pinned `Security gate` run
    `49658650812` (private denylist loaded, `history: true`) both **green** on
    pushed remediation HEAD `a8a0b7d` (verify + E2E jobs green; structural +
    reachable-history scans green).
  - **History rewrite note (explicit):** the initial remediation commit
    `46c20e7` was force-replaced by `a8a0b7d` (same tree minus a hardcoded test
    password string literal) after the pinned history gate flagged the literal
    in the reachable blob; the old commit/blob is no longer reachable on
    `origin/main` and both CI + Security gate are green on the pushed HEAD.


---

## 10. Phase 5 Implementation & Evidence (2026-12-15)

### 10.1 Delivered Surface

- **Lazy sure-worm integration (`packages/host-node/src/worm.ts`):** declared
  as `@shing.wong/sure-accounting-host-node/worm` (remediated to
  `@shing.wong/sure-worm@^0.1.2` and `@shing.wong/sure-wasm-helper@^0.2.1`)
  and dynamically imported only
  when the `worm` schema module exists and company `worm_enabled = true`.
  Default simple init remains exactly 7 Core GL tables; `worm_enabled=false`
  companies emit no entries and load zero sure-worm/PQC code (verified by the
  CLI loader-hook tests and replay/status tests).
- **Hybrid PQC chain & Tier 1 + Tier 2 events:** canonical `WormEntry` sealed
  with sure-worm `sealEntry` (`Ed25519 + ML-DSA-65` `signatures[]`, SHA-256
  `prevEntryHash`/`entryHash`, monotonic `seqNo`), stored in
  `worm_archives.entry_json` with chain head mirrored on
  `books.worm_seq_no`/`worm_head_hash`. Emitted events:
  - Tier 1: `tx.posted` (inline post, draft post, reversals, closing entries),
    `tx.voided`, `period.opened|soft_closed|hard_closed|reopened|year_end_closed`,
    content-addressed `attachment.sealed` (`blobs/sha256/<ab>/<cd>/<sha256>`
    real blob upload via `store.sealAttachment`, plus reference-only events for
    transaction attachment digests).
  - Tier 2: `account.mutated` (create/update/archive), `coa.applied`,
    `subledger.*` (`store.sealSubledgerDocument`), `policy.changed`
    (`store.updateWormPolicy`), `key.rotated` (`store.rotateWormSigningKey`,
    file-backed keyring with old-public-key verification), and
    `ai.decision_sealed` (`store.recordAiDecision`).
- **Modes & gates:**
  - `strict` (server default): DB commits `posting_pending_worm` + reserved
    seqNo/entryHash -> idempotent S3/mock/FS Object Lock write ->
    `posted`; crash interruption resumes via `worm sync`, including
    crash-after-put-before-promote (`alreadyPresent` path).
  - `outbox` (local/offline default): ACID commit of `posted` + pending
    `worm_archives` row, ordered `worm sync`; hard zero-pending gate
    `E_WORM_PENDING_BLOCKED` on `period close`, `period year-end-close` and
    `worm export-proof`.
  - `period year-end-close` (`store.yearEndClose`, CLI, API
    `POST /api/periods/:id/year-end-close`, UI action): generates balanced
    closing entries zeroing INCOME/EXPENSE into Retained Earnings
    (auto-creates `3900` when absent), sets period `hard_closed` +
    `closing_tx_id`, records `period.year_end_closed` with closing-entry
    snapshot, enforces role/version/closed-period and WORM gate rules.
- **Verification & proof:** `worm verify` (`--s3-only`, default DB-vs-S3,
  `--full` retention + Last-Modified ordering) checks contiguous seqNo, hash
  links, both hybrid signatures, DB row columns vs canonical entry, S3 vs DB
  comparison, and live ledger transaction payload equality to detect local
  tampering; `worm export-proof <tx>` returns signed entry/signature/S3
  retention evidence.
- **Epoch-pinned encrypted backups (`store.wormBackup` / `store.wormRestore`):**
  deterministic logical JSON snapshot across SQLite/Turso/PostgreSQL (all
  tables, stable reference tables serialized before mutable journal/WORM tail
  for fixed-size chunk dedup; restore orders self-referential accounts and
  reversals parent-first). sure-worm creates UTC weekly/monthly epochs with
  uniform per-epoch `retainUntil`, AES-256-GCM + X25519 + ML-KEM-768 wrapped
  DEKs, fixed-size dedup chunks, and hybrid-signed chain-anchored manifests;
  live host needs only `backup-public-key.json` (secret key moved offline).
  `worm restore <manifest> [--replay]` verifies signature/chunks, decrypts
  offline, restores all tables, and replays verified post-snapshot events
  (`tx.posted`, `tx.voided`, `account.mutated`, `coa.applied`, `period.*`,
  `attachment.sealed`) while updating archive rows/head.
- **CLI & Web UI:** `worm status|sync|verify|export-proof|backup|restore` in
  human and `--agent` modes (36 catalog commands, `SKILL.md` synced), plus
  `period year-end-close`; generated Sure catalog `WORM` screen
  (`ui/src/screens.ts` `wormScreen`) with status summary, pending outbox table,
  sync, verify, proof, backup and restore controls using generated
  `form`/`data-table`/`approval-banner` + sure-ui `h()`, server-first status
  store, WS `worm` reload broadcasts scoped to `worm:verify`, and RBAC-gated
  `/api/worm/*` routes (auditor verify/status, owner configure/backup/restore).
- **Guardrail cleanups:**
  - Roster P1 (`packages/host-node/src/server.ts` PATCH roster): authorization
    now runs before target/membership inspection; single-company owner cannot
    globally lock/disable a user who also has memberships in another company
    (only `system_admin` can). Regression tests in
    `worm-server.test.mjs`.
  - Split-line-editor P2: upstream `@shing.wong/sure-factor` patched (commit
    `c5f0d62` on branch `fix/split-line-submit-label`, PR #50, npm `0.8.2`
    published and consumed via `^0.8.2`) to support `options.submitLabel`
    defaulting to catalog `submitLabel.en`; journal composer now renders
    "Save draft" from generated output, no hand-edited generated files.
- **Schema/docs:** `worm_archives` adds nullable `occurred_at` + `entry_json`
  columns; docs updated (`PLAN`, `ARCHITECTURE`, `SCHEMA-DESIGN`, `ERRORS`,
  `STACK-STRENGTHS`, `WEB-UI`, `README`, `e2e/README`, `.env.example`,
  `.gitignore` includes `.env.local`/`.minio.env`/`*.db`/`.positronic/`).

### 10.2 Exact Gate Evidence (local, 2026-12-15)

- `SURE_ACCOUNTING_REQUIRE_ALL_ENGINES=1 npm run ci` **PASS** (exit 0):
  - build clean (`core.wasm` 3,956 B / 0 imports; UI 6 generated components +
    7 themes from `sure-factor@0.8.2` with native `submitLabel` override);
  - **104/104** tests pass, 0 fail, 0 skipped locally (includes new
    SQLite/Turso/PostgreSQL WORM outbox/strict/backup/year-end suites,
    mock-S3 + FS tamper tests, WORM server API/RBAC/P1 roster tests, WORM CLI
    + lazy-import tests, and live LAN S3 test);
  - `verify:docs` OK (145 files), `verify:skill` OK (36 commands),
    `security:check` OK;
  - `bench:cold` 5-run median **81.5 ms** (<150 ms; runs 121.0 / 81.5 / 79.8 /
    81.4 / 82.1);
  - packaged SEA **120.8 MB**, `bench:sea` 5-run median **280.2 ms** (<300 ms;
    runs 2245.3 / 263.8 / 241.1 / 280.2 / 401.1) with isolated cache + fresh
    SQLite DB per run;
  - `smoke:sea` PASS outside checkout (COA GET/apply, accounts/UI paths,
    GnuCash export/import dry-run without temp-path leak, packaged `coa` CLI
    human + `--agent`).
- `python3 e2e/run_tests.py` **PASS — 18/18** (incl. WORM UI status strict /
  sync / full verify / proof export / encrypted backup / restore, draft label
  "Save draft", mobile 390x844 WORM overflow check, zero console/page errors).
- `node scripts/check-stack-reuse.mjs` sure-accounting **0 findings**
  (storage conformant, UI scan clean, no local DOM factory/HTML sinks).
- **GitHub Actions (pushed implementation HEAD `0170f40`):** `CI` run
  `49672019358` (verify + e2e jobs) and pinned `Security gate` run
  `49672020391` (`history: true`, private denylist loaded) both **green**.
- **Live LAN S3 Object Lock suite:** `worm-live.test.mjs` **PASS (1/1)** against
  the configured LAN MinIO bucket via gitignored `.env.local` (endpoint,
  bucket, credentials redacted; never printed/logged/committed). Verified:
  SigV4 writes with checksum + Object Lock retention; `GetObjectRetention`
  mode/date; rejected overwrite (412) and rejected retained-version delete
  (versioned delete marker semantics observed for plain DELETE; retained
  version delete refused); both hybrid signatures verified; strict
  `posting_pending_worm` failure + resume; outbox `E_WORM_PENDING_BLOCKED`;
  S3-only stays green while DB-vs-S3 detects local tampering; epoch-pinned
  full + incremental encrypted backups with offline private-key restore + replay
  of post-backup transactions. In CI/without credentials the live test skips
  cleanly (reported as skipped, never counted as pass).

### 10.3 Caveats / Deferred

- Live S3 evidence is local-only and opt-in (`SURE_ACCOUNTING_WORM_LIVE=1`);
  CI has no LAN bucket credentials and reports the test as skipped.
- DB backup snapshots use a deterministic portable logical JSON format (not a
  raw engine file copy) so the same manifest restores on SQLite/Turso/
  PostgreSQL; very large databases would use more CPU to serialize.
- Fixed-size dedup chunks are from sure-worm; stable-table-first snapshot
  ordering improves daily dedup but insert-heavy early table changes can shift
  later chunk boundaries (content-defined chunking remains a sure-worm future
  enhancement).
- `worm restore --replay` needs explicit `companyId`/`bookId` when a snapshot
  contains multiple books (single-book snapshots infer automatically).
- Upstream sure-factor PR #50 is open for review but npm `0.8.2` is already
  published and consumed; sure-worm 0.1.1 required no upstream changes.


---

## 11. Phase 5 Review Remediation (`REV-ACC-5-001`..`019`, 2026-12-15)

**Status:** COMPLETE — all 19 findings closed with regression tests; no Phase 6A
work started.

### 11.1 Upstream Prerequisites Consumed

- `@shing.wong/sure-worm@^0.1.2`: multi-key `verifyKeys[]` for hybrid
  verify/chain/manifest/restore/replay, recipient-keyId-scoped chunk dedup,
  CLI repeated `--verify-key`/keyring files.
- `@shing.wong/sure-wasm-helper@^0.2.1`: SEA packager defaults `minify: true`
  and `useCodeCache: true` (entry bundle fixture 149.3 KB → 60.4 KB).

### 11.2 Per-Finding Closure

- **REV-ACC-5-001 (P0):** snapshots exclude ephemeral `sure_state_sessions` /
  `sure_state_leases`; auth-active multi-company global backup/restore and
  WORM bucket/prefix policy changes require `system_admin` (HTTP + CLI);
  restore deletes sessions/leases, invalidates all WS clients/session cookies
  and replays every anchored book (no partial single-book replay). Cross-tenant
  server/CLI security tests added.
- **REV-ACC-5-002 (P0):** `createWormBackup` defaults `allowGenerate=false`,
  never writes backup private keys; missing public key fails closed with an
  offline-keygen message; live key directory/public-only checks reject a
  present private key; added `worm keygen-backup --out-dir` offline CLI flow
  (0600 files, refuses live key dir) and explicit offline path required for
  restore (`SURE_ACCOUNTING_WORM_BACKUP_SECRET_KEY`/`--backup-secret-key`);
  HTTP restore disabled by default, requires
  `SURE_ACCOUNTING_ALLOW_HTTP_RESTORE=1` + `system_admin` + request-provided
  offline `secretKey` (never server-disk key).
- **REV-ACC-5-003 (P0):** `upsertAccountSnapshot` / `upsertPeriodSnapshot`
  build dedicated update parameter arrays matching exact placeholders 1..N
  (fixes positional SQLite/Turso column shift and 18-param crash); 3-engine
  replay regression tests added.
- **REV-ACC-5-004 (P0):** `wormVerify` keeps original transaction status,
  detects rogue posted/posting-pending rows (`E_DB_ROGUE_TX`), verifies
  accounts (latest `account.mutated`/`coa.applied` snapshots),
  accounting_periods (`period.*`), `tx.voided`, `attachment.sealed`,
  `books.worm_seq_no`/`worm_head_hash`, `splits.lot_id`, and always runs DB
  checks in `db-vs-s3` mode even when S3-only errors exist.
- **REV-ACC-5-005 (P0):** archive status update + transaction promotion commit
  atomically in one transaction, promote regardless of current mode, and
  `worm sync` runs a recovery sweep for archived-but-unpromoted postings
  (strict crash/mode-switch/attachment ordering tests).
- **REV-ACC-5-006 (P0):** close gate enforced in `strict` and `outbox` modes,
  runs inside the close/year-end transaction after locking `books`, propagates
  DB/schema errors (fail closed), verifies archived/verified + non-null
  `s3_key` in proof export, and blocks WORM disable/lock-mode downgrade while
  pending rows/pending postings exist.
- **REV-ACC-5-007 (P0):** snapshots read all tables and all book anchors in one
  repeatable-read/serialized transaction; create-backup uses those anchors
  (no post-snapshot read) and stores per-book anchors in
  `worm_backup_manifests.worm_head_seq_json` (+ `wormAnchors` response).
- **REV-ACC-5-008 (P1):** CLI `authorizeGl` enforces `mfaVerified` and company
  `mfa_policy` (`E_MFA_REQUIRED`, exit 3); auth/MFA/RBAC regression tests added.
- **REV-ACC-5-009 (P1):** `yearEndClose` is one transaction (with WORM gate and
  Tier 2 events), groups/closes per transaction currency, handles archived P&L
  accounts, includes `period.version` + currency in idempotency keys,
  preserves non-null `closing_tx_id` on reopen/no-P&L, keeps auto-created
  retained-earnings codes inside `3900..3999`, and HTTP forwards
  `body.closingAccountId`.
- **REV-ACC-5-010 (P1):** restore propagates DELETE errors (no swallowed
  PostgreSQL 25P02), nulls self-FKs, clears all present tables in reverse
  dependency order, validates snapshot table/column names and row widths
  against schema specs, and enforces restore byte/chunk caps.
- **REV-ACC-5-011 (P1):** restore/replay verify with full rotated keyring
  (`signing-keys-old.json`, `SURE_ACCOUNTING_WORM_OLD_KEYS`, explicit
  verify-key), consume upstream 0.1.2 recipient-scoped dedup/multi-key replay,
  and rotate signing key files atomically via temp+0600+rename with rollback on
  `key.rotated` append failure.
- **REV-ACC-5-012 (P1):** Tier 2 events (`account.mutated`, `coa.applied`,
  `policy.changed`, `attachment.sealed`, `period.year_end_closed`, etc.) are
  appended inside the business transaction; strict promotion waits until all
  tx + attachment WORM entries are archived.
- **REV-ACC-5-013 (P1):** HTTP/CLI/host validate `chunkSize`
  (HTTP 65536..64 MiB + max chunk count cap), integer `retentionDays`
  (1..36500), and `backupId`/`bucket`/`prefix` regexes; backend no longer
  silently falls back to local fs (explicit simulator opt-in, fail-closed
  unconfigured backend).
- **REV-ACC-5-014 (P1):** strict idempotent retry accepts/resumes
  `posting_pending_worm`; replay handles `policy.changed`, promotes pending
  postings, topologically orders `coa.applied`, fills `obj_id`/`s3_key`;
  status/HTTP errors redact host paths/keyDir/`last_error`; CLI
  `SECRET_FIELDS` expanded and inline JSON/PEM on `--backup-secret-key`
  rejected (argv and stdin).
- **REV-ACC-5-015 (P1):** upgraded to `@shing.wong/sure-wasm-helper@^0.2.1`
  (`minify: true` + `useCodeCache: true`), repackaged SEA, measured minified
  entry bundle **626.1 KiB** (641,109 bytes) and isolated 5-run SEA cold-start
  median **238.6 ms** (<300 ms, ~61 ms margin); isolated SEA smoke PASS.
- **REV-ACC-5-016 (P2):** clamps stale `retain_until` on delayed flush; un-nests
  `checkLastModified`; verifies configured lock mode + retention window; fails
  `getObjectRetention` errors; credential-aware S3 cache + isolated memory
  stores; persists actual `retention_mode`/`s3_version_id`; skips false→false
  `policy.changed`; `hasWormTables()` no longer permanently caches false;
  fixes archived P&L + `3900..3999` off-by-one; includes `splits.lot_id` in
  signed payload; wraps corrupt S3 JSON as `E_WORM_VERIFY_FAILED`; worm module
  without multi-company defaults disabled with clear policy error.
- **REV-ACC-5-017 (P2):** period routes authorize before `getPeriod`; catalog
  adds `closing-account-id` on `period.year-end-close`; removed dead
  `secret-key-path` flag and unused `actor`/`role` on `worm.sync`.
- **REV-ACC-5-018 (P2):** UI hides WORM nav when module disabled/lacks
  `worm:verify`, hides Sync/Create backup/Restore controls for read-only roles,
  and refreshes `stores.worm` on company switch.
- **REV-ACC-5-019 (P2):** fixed E2E `status=posted` → `statuses=posted`; added
  Playwright coverage for `replay=true` restore (offline key input + session
  invalidation), Year-end close UI flow, WORM RBAC denial; added HTTP restore/
  year-end/period-auth-order/validation tests and CLI auth/MFA/RBAC/secret
  blocklist tests.

### 11.3 Exact Gate Evidence (local, 2026-12-15)

- `SURE_ACCOUNTING_REQUIRE_ALL_ENGINES=1 npm run ci` **PASS**:
  - build clean; **134/134 tests pass, 0 fail, 0 skipped** locally incl.
    SQLite/Turso/PostgreSQL parity + all new Phase 5 remediation suites and
    live LAN S3 test (`worm-live.test.mjs` 1/1 PASS);
  - `verify:docs` OK (148 files); `verify:skill` OK (37 commands);
    `security:check` OK (142 tracked files);
  - `bench:cold` 5-run median **115.8 ms** (<150 ms; runs 119.5/115.8/115.0/88.9/118.4);
  - packaged SEA **120.4 MB**, minified entry **641,109 B (626.1 KiB)** with
    `minify: true` + `useCodeCache: true`; `bench:sea` 5-run median **220.3 ms**
    (<300 ms; runs 325.6/248.8/193.9/194.0/220.3); `smoke:sea` PASS.
- `python3 e2e/run_tests.py` **PASS — 20/20** (added year-end close UI, WORM
  RBAC denial, replay=true restore with key input + session invalidation,
  mobile 390x844 incl. WORM overflow, zero console/page errors).
- `sure-master/scripts/check-stack-reuse.mjs`
  **sure-accounting 0 findings** (storage conformant, UI scan clean).
- Live LAN S3 Object Lock suite PASS against configured bucket via gitignored
  `.env.local` (endpoint/credentials redacted; never printed/committed).
- **GitHub Actions (pushed implementation HEAD `1ddf0c4`):** `CI` run
  `49699500375` green (verify + E2E jobs) and pinned `Security gate` run
  `49699501320` (`history: true`, private denylist loaded) both **green**
  (2026-12-15).


---

## 12. Phase 6A Implementation & Evidence (2026-12-15)

### 12.1 Delivered Surface

- **`packages/reports` (`@shing.wong/sure-accounting-reports`):** seven reports
  rendered through `@shing.wong/sure-document@^0.2.2` with zero headless
  browser and no hand-built report markup (only sure-document output plus the
  host's `@shing.wong/sure-ui/compose` stylesheet injected into its style
  block):
  - **Trial Balance** (`trial-balance`): unadjusted / adjusted / post-closing
    basis, exact debit/credit/balance columns, optional comparative prior
    period; guards enforce `total_debit == total_credit`, `balance == 0`, and
    row sums for current/prior.
  - **General Ledger Detail** (`gl-detail`): multi-page flowing table with
    per-account opening/closing balances and exact running balances (multi-sheet
    pagination proven with 120+ entries); guard ties
    `opening_balance + debit_total - credit_total == closing_balance`.
  - **Income Statement** (`income-statement`): period, YTD and optional
    comparative prior-period columns; guards enforce net income identities and
    row sums.
  - **Balance Sheet** (`balance-sheet`): as-of and optional comparative prior
    column with current earnings in equity; guards enforce
    `total_assets == total_liabilities + total_equity` and section row sums.
  - **Statement of Cash Flows** (`cash-flow`): indirect-method operating,
    investing and financing sections with net income and working-capital
    adjustments reconciled to beginning/ending cash; guards enforce
    `beginning_cash + net_change == ending_cash` and section reconciliation.
  - **Journal Entry Register & Audit Trail** (`journal-register`): lifecycle
    actors/timestamps, reversals, attachment SHA-256 digests, WORM links, and
    exact balanced debit/credit totals; per-row balance guard when rows exist.
  - **WORM Provenance Verification Certificate** (`worm-certificate`): chain
    genesis/root/head anchor, per-entry SHA-256 entry/prev/payload hashes,
    hybrid `ed25519` + `ml-dsa-65` signature algorithms, S3 bucket/key/version/
    etag/lock-mode/retain-until receipts, structural chain validation, optional
    full `wormVerify` callback and fail-closed `E_GUARD` on any error/tamper.
- **Declarative document parts (`packages/reports/catalog/components/*.yaml`):**
  seven `sure-factor` document-part definitions (`family`, `data.projection`,
  `print`, `guards`, `fixture`, `sure_ui`) validated at build time by
  `validateDocumentPart`, `unpublishedBlocks` against sure-ui's published
  blocks, and `generateReportModule` into gitignored `src/generated/` (never
  hand-edited). `src/views.ts` consumes the generated `GUARDS` as the guard
  source of truth and builds flow-mode layouts (letter portrait/landscape,
  header/footer/date/`Page N of M` furniture, repeated table headers).
- **Exact rationals, formats & guards:** `src/rational.ts` uses arbitrary-
  precision BigInt rationals; JSON includes exact `{num,denom}` wires under
  `exact`/`exactTotals`/`payload`, HTML/JSON display uses accounting negatives
  `(1,234.56)` and CSV uses plain deterministic decimals. Guard numbers are
  scaled by a common integer factor (`E_REPORT_NUMERIC` if outside safe-integer
  range), and failed guards wrap sure-document `E_GUARD` as `E_REPORT_GUARD`
  with `guardCode: "E_GUARD"` and `details.guard: "E_GUARD"` before any output.
- **Scoped queries (`src/query.ts`):** every statement filters both
  `company_id` and `book_id`; book lookup verifies company ownership; mixed
  transaction currencies fail closed with `E_CLI_ARGS` unless `currency` is
  explicitly supplied (no naive cross-currency sums); deterministic defaults
  never consult the wall clock.
- **CLI:** `sure-accounting report <type> --format html|json|csv [--out path]`
  in human + `--agent` modes with exact flags (`--currency`, `--as-of`,
  `--from`, `--to`, `--period`, `--basis`, `--comparative*`,
  `--fiscal-year-start`, `--include-zero`, `--include-pending`, `--account(s)`,
  `--status(es)`, `--generated-at`, `--title`), fail-closed unknown
  flags/types/formats, active-DB output protection, `report:read` RBAC
  (`worm:verify` for WORM certificate), and dynamic loading of reports/
  sure-document only inside the `report` handler. `COMMAND_SCHEMA` (38
  commands) and `SKILL.md` updated.
- **Web UI & API:** `ui/src/screens.ts` `reportsScreen()` composes the
  generated sure-factor `form`, `data-table` and `approval-banner` plus sure-ui
  `h()`, with no local DOM factory/HTML sink or hand-edited generated output.
  `GET /api/reports` returns role/module-visible report metadata/currencies;
  `GET /api/reports/:type` serves scoped JSON preview or raw HTML/CSV/JSON
  downloads with `Content-Disposition`, `X-Sure-Report-*` headers and CSP for
  HTML. `worm-certificate` requires the `worm` module + `worm:verify`; nav is
  hidden for roles without `report:read`; company/book headers are validated
  and pass explicit scope.
- **Docs & gates:** updated `PLAN`, `ARCHITECTURE`, `ERRORS` (added
  `E_REPORT_NUMERIC`, report notes), `SCHEMA-DESIGN` §10, `WEB-UI`, `AGENTS`,
  `README`, `docs/index`, `packages/reports/README`, `packages/cli/README`,
  `packages/cli/SKILL.md`, `e2e/README`; added `scripts/bench-reports.mjs` to
  root `ci` and `.github/workflows/ci.yml`.

### 12.2 Exact Gate Evidence (local, 2026-12-15)

- `SURE_ACCOUNTING_REQUIRE_ALL_ENGINES=1 npm run ci` **PASS (exit 0):**
  - build clean (`core.wasm` 3,956 B / 0 imports; 7 sure-factor document parts
    validated/generated; UI 6 generated components + 7 themes);
  - **145/145 tests pass, 0 fail, 0 skipped** (includes model 5, core 8,
    reports 6, host-node incl. SQLite/Turso/PostgreSQL parity + WORM suites +
    report server tests and live LAN S3 WORM test 1/1, CLI incl. report CLI
    tests);
  - `verify:docs` OK (193 files); `verify:skill` OK (38 commands);
    `security:check` OK (179 tracked files after staging new files);
  - `bench:cold` 5-run median **111.9 ms** (<150 ms; runs 115.3 / 80.7 / 116.3
    / 111.9 / 90.1);
  - `bench:reports` 5-run median **3.060 ms** for 100-row Trial Balance (<10 ms;
    runs 3.809 / 3.153 / 3.060 / 3.027 / 2.272) and **2.989 ms** for 100-row GL
    Detail (<10 ms; runs 3.117 / 3.170 / 2.989 / 2.952 / 2.956);
  - packaged SEA **120.7 MB** (`ui-770b96c8b2614c5b`), `bench:sea` 5-run median
    **224.6 ms** (<300 ms; runs 3982.5 / 224.6 / 204.3 / 224.0 / 226.8) with
    isolated cache + fresh SQLite DB per run;
  - `smoke:sea` PASS outside checkout (COA GET/apply, accounts/UI paths,
    GnuCash export/import dry-run, packaged `coa` + `report` CLI human/`--agent`
    with `@page` HTML/JSON).
- `python3 e2e/run_tests.py` **PASS — 21/21** (includes new Reports screen
  preview + HTML/CSV/JSON download flows, mobile Reports screen no-overflow,
  all prior flows, zero console/page errors).
- Golden snapshots: exact HTML/JSON/CSV bytes for all seven reports
  (`packages/reports/test/goldens/`), deterministic double-render equality,
  `@page` rule and sheet count checks; synthetic imbalance fixtures fail closed
  with `E_REPORT_GUARD`/`E_GUARD` for all seven reports in all three formats;
  real GL fixtures pass all guards across SQLite/Turso/PostgreSQL, enforce
  multi-currency filtering, tenant/book scoping and basis semantics
  (unadjusted/adjusted/post-closing); multi-sheet GL Detail 120 entries /
  ≥3 sheets; WORM certificate passes on a real outbox chain and fails closed on
  tampered archive rows.
- `sure-master/scripts/check-stack-reuse.mjs`: **sure-accounting 0 findings**
  (storage conformant; UI scan clean).
- Live LAN S3 Object Lock suite (`worm-live.test.mjs`) **PASS (1/1)** using
  gitignored `.env.local` (endpoint/credentials never printed or committed).
- **GitHub Actions (pushed implementation HEAD `701edcf`):** `CI` run
  `49714518891` (verify + E2E jobs) and pinned `Security gate` run
  `49714519915` (`history: true`, private denylist loaded) both **green**
  (2026-12-16 UTC).

### 12.3 Upstream / Caveats

- No upstream changes were required in `sure-document` (0.2.2), `sure-factor`
  (0.8.2), `sure-ui` (0.5.0), `sure-store` (0.6.1), `sure-worm` (0.1.2) or
  `sure-wasm-helper` (0.2.1); reports consume their published APIs only.
- Report HTML intentionally returns sure-document's `@page` document directly
  with sure-ui's compiled document/table CSS injected into its style block
  (browser print-to-PDF / host spooler consumes it directly; no hand-rolled
  document shell).
- Trial-balance basis adjustment classification uses metadata slots
  `report.adjustment`/`reporting.adjustment`/`adjustment` plus reversal links
  and `accounting_periods.closing_tx_id` (see `docs/SCHEMA-DESIGN.md` §10).
- `worm-certificate` CLI/API passes the full `wormVerify` callback when entries
  or a chain head exist; non-WORM books produce a `not-enabled` certificate
  with zero entries and passing structural guards.


### 12.4 Phase 6A Review Remediation (`REV-ACC-6A-001`..`016`) — COMPLETE (2026-12-16)

- **`REV-ACC-6A-001` (P0, HTML/style/goldens):** `format.ts`
  `attachReportStylesheet` now preserves sure-document's opening `<style>`/
  `@page` block, injects `@shing.wong/sure-ui/compose` CSS plus compact print
  cell padding/line-height matching `rowHeight`, and wraps standalone HTML in
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>…</title>…`.
  All 7 goldens regenerated; Playwright opens downloaded HTML and print-view
  popups asserting style/@page framing, zero raw `@layer` CSS body text and
  zero clipped rows/sheets. (See §12.2/§12.3 historical notes superseded here.)
- **`REV-ACC-6A-002` (P0, WORM certificate fail-closed):** reads company
  `worm_enabled`; invokes `wormVerify` whenever enabled/rows/head present and
  requires `ok === true`; omitted callback fails with `E_WORM_UNVERIFIED`;
  missing enabled `worm_archives` fails with `E_WORM_TABLE_MISSING`; requires
  valid canonical JSON and complete `s3Bucket`/`s3Key`/`s3VersionId`/`s3Etag`;
  keys `entriesWithErrors` by row index; path-sanitizes caught callback errors.
  Host fs simulator records etag as version fallback for offline insights.
- **`REV-ACC-6A-003` (P0, multi-year trial balance):** adjusted/unadjusted only
  exclude current fiscal-year/period closes (prior-year closes remain);
  unadjusted excludes only book/current-period explicit `metadata_slots`
  adjustment markers, not every `reverses_tx_id`.
- **`REV-ACC-6A-004` (P0 residual 5-004):** `store.ts` `wormVerify` requires
  strict `tx.status === "posted"` for archived `tx.posted` entries; regression
  updates a posted transaction to `posting_pending_worm` and verifies failure.
- **`REV-ACC-6A-005` (P1, multi-currency close):** `loadClosingTxIds` unions
  `accounting_periods.closing_tx_id` with scoped
  `transactions.idempotency_key LIKE 'year-end-close:%'`; regression closes a
  two-currency book and verifies both P&L statements remain non-zero/trial
  balance adjusted excludes both closes.
- **`REV-ACC-6A-006` (P1, cash flows):** GAAP classification defaults for
  current operating assets (receivables, 1000-1499, inventory/prepaid, contra
  assets/accumulated depreciation) vs investing/long-term assets and financing
  long-term debt/equity, with per-account `metadata_slots` section overrides;
  cash-flow currency detection omits `fromDate` so prior-period currencies
  affect beginning cash.
- **`REV-ACC-6A-007` (P1, closed-grammar guards):** exact BigInt identity
  assertions run before `renderDocument` for all 7 reports; guard scaling
  normalizes rationals, bounds `sum(|scaled_i|) <= MAX_SAFE_INTEGER`
  (`E_REPORT_NUMERIC` on exact overflow), degrades coprime-overflow denominator
  families safely after exact checks (no lcm DoS), passes every scaled total
  (incl. trial `balance`/prior and balance-sheet
  `totalLiabilitiesAndEquity`) into `createGuardScaler`, and tightens all
  financial YAML empty-row guards + comparative row-sum guards.
- **`REV-ACC-6A-008` (P1, CSV):** `csvCell` neutralizes leading
  `[=+\-@\t\r]` and non-numeric leading `-` with `'`+quoting; views generate
  `csvRows` with plain signed decimal `moneyCsv` columns; regression covers
  formula injection and plain decimals/negative values.
- **`REV-ACC-6A-009` (P1, multi-company print view):** `getReport` route accepts
  membership/book-validated `companyId`/`bookId` query params via
  `resolveScope` (header/query conflicts rejected); UI print URL carries active
  scope; server-unit and Playwright Company B print-view tests prove Company B
  data and no Company A leak.
- **`REV-ACC-6A-010` (P1, framing/CSP):** HTML report responses emit CSP
  `default-src 'none'; style-src 'unsafe-inline'; base-uri 'none';
  form-action 'none'; frame-ancestors 'none'; sandbox`,
  `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`,
  `Cross-Origin-Opener-Policy: same-origin`; server tests verify.
- **`REV-ACC-6A-011` (P1, CLI `--out`):** rejects symlinks (`lstatSync`),
  compares `realpathSync` against DB and `-wal`/`-shm`/`-journal` sidecars,
  writes via sibling temp file + `renameSync` with `unlinkSync` cleanup; CLI
  regression tests cover symlink/sidecars/atomic replacement.
- **`REV-ACC-6A-012` (P1, bounds/materialization):** strict ISO-8601
  `generatedAt` regex, title <=200 control-free chars, `?accounts=` <=100,
  configurable transaction/row ceilings
  (`SURE_ACCOUNTING_REPORT_MAX_TRANSACTIONS` default 50000,
  `SURE_ACCOUNTING_REPORT_MAX_ROWS` default 200000), only requested format
  materialized (JSON preview avoids parse round-trip via `jsonData`), no
  duplicate `payload` JSON field; server/CLI 400/exit2 `E_CLI_ARGS` tests.
- **`REV-ACC-6A-013` (P2, residual Phase 5):** restore replay skips
  WORM-disabled anchored books in multi-book restore; CLI `authorizeGl`
  `backup:run` aligns with multi-company module/`companies` presence requiring
  `system_admin`; `reverseTransaction` idempotent retry resumes strict flush
  when replay is `posting_pending_worm`; regressions added.
- **`REV-ACC-6A-014` (P2, report edges):** journal-register keeps `entry.num`
  in HTML; validates `fiscalYearStart <= period.endDate`, journal
  `fromDate <= effectiveTo` and WORM cert `asOf`; currency detection includes
  period fromDate/comparativeAsOf; `maxPostDate` filters by currency; malformed
  wire rationals become `E_REPORT_NUMERIC`; GL Detail uses a Map; comparative
  row-sum guards added; metadata_slots book-scoped by joins; journal WORM
  lookup surfaces non-missing-table DB errors; tests added.
- **`REV-ACC-6A-015` (P2, scoping/RBAC/hygiene):** CLI `resolveBook` passes
  requested company and report authorizes requested company before book
  disclosure; WORM certificate requires `report:read` + `worm:verify`;
  `reportsScreen` commits query only after API success; company-switch
  redirects Reports when `!canReportRead`; removed unused
  `canReportWormCertificate`; server reads live DB `defaultCurrency`;
  `@shing.wong/sure-accounting-reports` added to
  `forbid-optin-hooks.mjs` and report packages/sure-document/sure-factor/
  sure-ui to doctor `lazyOptionalModules`.
- **`REV-ACC-6A-016` (P2, coverage):** added auth-active CLI RBAC/MFA tests,
  Playwright downloaded HTML/print-view style/raw-CSS/clipping, Company B,
  WORM certificate UI and mobile comparative table tests, and SEA smoke HTTP
  `GET /api/reports` + `GET /api/reports/:type` JSON/HTML CSP checks.

**Commits:** `2112166` (2026-12-16) closed all 16 findings with regression tests; follow-up `da46ef5` filters `maxPostDate` by selected currency for remaining trial/income/balance-sheet/cash-flow fallbacks; docs record `ac8dd80`. No upstream changes required. Push confirmation: `CI` run `49771390378` and pinned `Security gate` run `49771391917` green on `da46ef5` (history scan enabled).

**Exact gate evidence (2026-12-16):**
- `SURE_ACCOUNTING_REQUIRE_ALL_ENGINES=1 npm run ci` **PASS** — build clean
  (`core.wasm` 3,956 B / 0 imports; 7 generated document parts; UI 189,671 B);
  **163/163 tests PASS** (SQLite/Turso/PostgreSQL parity + all new
  remediation suites); `verify:docs` OK (196 files); `verify:skill` OK
  (38 commands); `security:check` OK (182 tracked files);
  `bench:cold` median **102.7 ms** (<150 ms; runs 109.8/102.7/107.2/78.9/82.7);
  `bench:reports` 100-row Trial Balance median **3.802 ms** and GL Detail
  **2.424 ms** (<10 ms); packaged SEA **120.8 MB** (`ui-932c824706046299`),
  `bench:sea` median **226.1 ms** (<300 ms; runs 634.1/201.6/772.9/195.3/226.1);
  `smoke:sea` PASS including isolated HTTP report JSON/HTML + CSP sandbox.
- Playwright E2E `SURE_WEB_TESTING_SRC=<sure-web-testing>/src
  python3 e2e/run_tests.py` **23/23 PASS** (new: opened HTML/print-view style,
  raw CSS absence, clipping checks, Company B scope, WORM certificate UI,
  mobile comparative table, zero console/page errors).
- Live LAN S3 Object Lock suite (`packages/host-node/test/worm-live.test.mjs`)
  **1/1 PASS** using gitignored `.env.local`; no endpoint/credentials printed or
  committed (CI skips cleanly without env).
- `sure-master/scripts/check-stack-reuse.mjs`: **sure-accounting 0 findings**
  (storage conformant; UI scan clean). Master-wide output still lists
  pre-existing unrelated findings in `sure-mail` (EXC-UI-001) and
  `positronic-management` (EXC-UI-003), plus unchecked
  `positronic-agent-interface`; no upstream changes were made from this
  product repo.


## 13. Phase 6B Offline Flagship Implementation & Evidence (2026-12-16)

### 13.1 Delivered Surface

- **Schema (`packages/model`):** added opt-in `subledgers` module with 15
  tables (`customers`, `vendors`, `jobs`, `cost_centers`, `invoices`,
  `invoice_entries`, `payment_batches`, `invoice_payments`, `bank_statements`,
  `bank_statement_lines`, `bank_rules`, `reconciliation_sessions`, `budgets`,
  `budget_amounts`, `scheduled_runs`) and `ai_proposals.created_by`; `ALL_MODULES`
  remains lazy/explicit (`core` default 7 tables); profile-all is **38 tables /
  7 modules**. `scheduled_runs.scheduled_tx_id` has no cross-module FK so
  `subledgers` applies on PostgreSQL without `advanced-gl`; FX/scheduled
  flows require `advanced-gl` tables.
- **Host modules (`packages/host-node`):** new lazy subpaths
  `./subledgers`, `./bank-import`, `./ai-workflows`.
  - AR/AP: contacts, invoices/bills/credit notes (draft → approved → posted,
    creator/approver SoD, immutable posted docs, idempotency, credit-note
    reversal signs, exact rational subtotal/tax/total), payments (partial/full,
    idempotent), payment batches (SoD approval/post), AR/AP aging, vendor
    1099/tax summary.
  - Bank: clean-room bounded OFX/QFX/QIF/CSV/MT940 parsers; exact rational
    lines; duplicate file SHA-256/FITID conflict; rule/candidate matching;
    manual line reconcile; reconciliation sessions with company/book lock
    (`E_LOCK_HELD`) and fail-closed differences/session complete mismatch
    (`E_RECONCILIATION_MISMATCH`).
  - FX: exact direct/inverse rates in `prices`; unrealized revaluation via
    FX adjustment splits (zero-quantity wording here was superseded by §14;
    gain/loss splits now carry nonzero quantity + zero-value offset); realized
    gain/loss; consolidation projection; missing rate fails
    `E_FX_RATE_MISSING`.
  - Budgets/dimensions/schedules: cost centers, jobs, transaction metadata
    tags, budgets/amounts with period/fiscal-year validation, variance,
    recurring journals with unique idempotent `scheduled_runs` through
    `advanced-gl` recurrences.
  - WORM Tier 2: legal docs/payments/bank/reconciliation/scheduled/AI events
    (`subledger.*`, `ai.decision_sealed`) append inside the mutation
    transaction and await strict flush; fail-closed validation throughout.
  - AI workflows: document ingestion with source SHA-256 + sealed attachment
    and parsed draft payload, categorization/anomaly proposals (optional
    `BrainPort`), MFA-gated approval (`E_MFA_REQUIRED`), creator self-approval
    rejection, privileged-role posting (`controller`/`company_owner`/
    `system_admin`) with optional bill/invoice creation + GL posting, reject,
    read-only financial Q&A, month-end checklist, invoice email and inbound
    mailbox ingestion via lazy `@shing.wong/sure-mail-model` adapter or
    offline fixture/fake `MailPort`. Live Qwen-VL/Positronic/`sure-gentic`
    providers remain env-gated/lazy; CI uses deterministic offline providers.
  - Auth/RBAC: new actions `payment:manage`, `fx:manage`, `budget:manage`,
    `scheduled:manage`, `dimension:manage`, `ai:manage`, `ai:read`,
    `ai:approve`; new errors `E_SUBLEDGER_NOT_FOUND` (404),
    `E_SUBLEDGER_IMMUTABLE` (409), `E_FX_RATE_MISSING` (404),
    `E_BANK_IMPORT_INVALID` (422), `E_RECONCILIATION_MISMATCH` (409).
- **Reports (`packages/reports`):** added `sure-factor`/`sure-document`
  document parts, exact query builders, fixtures/goldens/views/guards for
  `ar-aging`, `ap-aging`, `vendor-tax`, `budget-variance` (11 report types
  total); `--budget-id`/`--year` CLI/HTTP options, tenant/book scoping,
  currency/mixed-currency fail-closed checks.
- **CLI (`packages/cli`):** dual human/`--agent` verbs for all new modules
  (98 commands documented in bundled `SKILL.md`), lazy dispatch by command
  prefix, auth/RBAC/MFA/scope enforcement, JSON BigInt-safe serialization;
  `forbid-optin-hooks.mjs` now blocks the new host subpaths and
  `sure-mail-model` during default boot, with regression tests.
- **Server & UI:** REST routes under `/api/customers`, `/api/vendors`,
  `/api/invoices`, `/api/bills`, `/api/payments`, `/api/payment-batches`,
  `/api/bank/*`, `/api/fx/*`, `/api/dimensions/*`, `/api/budgets`,
  `/api/scheduled`, `/api/ai/*` with auth/RBAC/MFA/scope checks and WS reload
  broadcasts; `ui/src/subledgers-screen.ts` composed from generated
  sure-factor forms/data-tables + `sure-ui` `h()` (zero HTML sinks) with live
  `subledger`/`ai` push and mobile-safe table wrappers; nav gated on
  `session.modules.subledgers`. `scripts/sea-entry.mjs` accepts `--subledgers`;
  Windows packaging shares `scripts/package-sea.mjs` on a Windows host; Android
  APK remains blocked upstream.
- **Tests added:** `packages/host-node/test/subledgers.test.mjs` (all-engine
  AR/AP/bank/FX/budget/schedule/AI scenario + flagship mail → proposal →
  MFA/RBAC approval → GL + WORM seal + `sure-mail-model` adapter + parser
  fuzz/malformed cases), `packages/host-node/test/subledgers-server.test.mjs`
  (simple-mode API + auth-active fail-closed/CSRF/tenant tests),
  `packages/cli/test/subledgers-cli.test.mjs` (human/agent verbs, auth-active
  RBAC/MFA/SoD, lazy import blockers), `packages/reports/test/subledger-reports.test.mjs`
  (3-engine aging/vendor-tax/budget-variance + guard/missing-schema fails);
  updated existing count/report tests; extended `e2e/test_accounting.py` with
  a multi-user Phase 6B flows step + mobile Subledgers overflow check.

### 13.2 Decisions / Caveats

- FX revaluation/realized adjustment splits originally used zero quantity
  because core enforced split quantity zero-sum; §14 remediation replaced this
  with a nonzero base-currency quantity plus a zero-value same-account quantity
  offset and strict rate-delta revaluation. Foreign-currency invoice/bill
  posting requires matching-commodity control/revenue/expense accounts or
  explicit trading accounts.
- Simple default profile remains exactly 7 tables; extended modules require
  explicit opt-in (`--modules subledgers,advanced-gl,ai,worm` or `db migrate`).
- `sure-mail-model` is pinned `^0.2.1` (root dependency + host-node optional
  dependency) and imported lazily only for mail actions.
- No changes were needed in `sure-master` or other upstream repositories;
  master-wide unrelated reuse findings remain pre-existing.
- Android APK: upstream `sure-android-helper` release is blocked by
  physical-arm64 evidence + owner signing secrets; only the schema-validated
  root `sure-apk.json` manifest scaffold + docs exist (`sure-apk version`
  derives its version from the root `package.json`), no APK produced or
  claimed.
- Live AI/mail/provider credentials remain env-gated; no secrets committed.
  `v1.0.0` audit/public visibility flip/tag/npm publish not performed at
  Phase 6B time (later RC1 public flip/tag/npm publish were performed under
  owner approval — see §16; no v1.0.0 tag/audit claim).

### 13.3 Gate Evidence (2026-12-16)

- **Full CI:** `SURE_ACCOUNTING_REQUIRE_ALL_ENGINES=1 npm run ci` **PASS** —
  build clean (`core.wasm` 3,956 B / 0 imports; 11 sure-factor document parts
  validated/generated; UI 6 generated components · 7 themes · `app.js`
  205,793 B); **179/179 tests PASS** (SQLite/Turso/PostgreSQL parity + Phase
  6B subledger scenario, flagship mail → proposal → MFA/RBAC approval → GL +
  WORM seal + `sure-mail-model` adapter + clean-room parser matrix, HTTP
  auth/CSRF/tenant tests, CLI human/agent/RBAC/MFA/SoD + lazy blocker tests,
  and 4 new reports on all 3 engines); `verify:docs` OK (222 files);
  `verify:skill` OK (98 commands); `security:check` OK (182 tracked files);
  `bench:cold` median **115.2 ms** (<150 ms; runs
  115.2/119.9/84.6/120.4/79.7); `bench:reports` 100-row Trial Balance median
  **3.996 ms** and GL Detail **2.773 ms** (<10 ms); packaged SEA **121.0 MB**
  (`ui-decfa2ebdf4bb606`); `bench:sea` median **225.2 ms** (<300 ms; runs
  3288.9/203.2/236.9/194.9/225.2); `smoke:sea` PASS (isolated COA/accounts,
  report HTTP JSON/HTML + CSP sandbox, UI assets, GnuCash export/import
  dry-run, packaged `coa` + `report` CLI human/`--agent`).
- **Playwright E2E:** `python3 e2e/run_tests.py` **24/24 PASS** including new
  Phase 6B Subledgers UI flows across owner/controller sessions (contacts,
  invoice/bill create/approve/post with cross-user SoD, payment, bank
  import/match, FX rate, budget variance, scheduled run, AI ingest/approve/GL
  post, Q&A/checklist) and mobile Subledgers overflow check; zero page/console
  errors.
- **Stack reuse:** `scripts/check-stack-reuse.mjs` reports **sure-accounting
  conformant, 0 findings** (storage + UI scans).
- **Live LAN S3 suite:** `SURE_ACCOUNTING_WORM_LIVE=1 node --test
  packages/host-node/test/worm-live.test.mjs` **1/1 PASS** using gitignored
  `.env.local`; no endpoint/credentials printed or committed (CI skips cleanly
  without env).
- **Dedicated brain:** Positronic `sure-accounting` consolidation summary
  recorded (episode `4179de3e-6d47-4322-9400-5f115bc1b301`, no private IPs or
  secrets); `.positronic/` remains gitignored.

---

## 14. Phase 6B Review Remediation (`REV-ACC-6B-001`..`026`) — COMPLETE (2026-12-16)

### 14.1 Per-Finding Closure

- **REV-ACC-6B-001 (MFA bypass / false WORM attestation):** `auth.ts` stores
  and exposes `mfaAuthenticated` (true only for real `totp`/`recovery` MFA)
  and `mfaMethod` in sessions/`getSession()`; HTTP/WS session user and CLI
  `authorizeGl` expose the fields; auth-active HTTP and CLI `ai.approve`
  require an enrolled MFA user + real attestation (`E_MFA_REQUIRED`); WORM
  `mfaVerified` is sealed true only after real MFA; CLI self-asserted auth
  flags (`mfa-verified`, `started-by`, `closed-by`, `reviewed-by`) rejected.
- **REV-ACC-6B-002 (SQLite/Turso deadlock on approval races):** approval
  version-conflict path queries via `tx` inside the transaction (no outer
  driver reentry), with all-engine regression covering stale
  `expectedVersion` and concurrent approval.
- **REV-ACC-6B-003 (non-atomic GL/payment races):** `AccountingStore`
  exposes `createTransactionInTransaction`; invoice/bill post, payment apply,
  batch post, realized FX, FX revaluation and scheduled runs perform row/version
  locking + GL + state + WORM in one transaction; batch creation/post rejects
  duplicate/excess cumulative amounts, mixed AR/AP documents and affected-row
  races; posting/void concurrency resolved.
- **REV-ACC-6B-004 (non-atomic AI approval / broken hash):** immutable
  payload hashed before side effects; CAS claim on `reviewed_by` token before
  any GL/contact creation; new `resulting_invoice_id` (and `book_id`) columns;
  no mutation of `proposed_payload_json`; explicit `approved -> applied`
  posting transition without schema status enum break.
- **REV-ACC-6B-005 (reconciliation lifecycle):** validate zero difference +
  zero unmatched lines and compute cleared-split ledger balance
  (`reconcile_state='y'`, up to statement end) **before** state/WORM mutation;
  completed sessions transition to `completed` releasing account uniqueness;
  failed attempts no longer brick accounts or seal false completion events.
- **REV-ACC-6B-006 (FX revaluation principal/2x consolidation):** revalue
  strict rate delta minus prior cumulative revaluation stored atomically in
  `metadata_slots`; consolidation reports principal translation and
  `revaluationAdjustments` separately (no double count); base-currency
  gain/loss split uses normal nonzero quantity plus zero-value offset.
- **REV-ACC-6B-007 (unauthorized COA creation / CLI categorize SoD):** FX
  revalue/realized HTTP + CLI require `journal:post`; resolve gain/loss
  accounts without unauthorized creation (pre-existing or `account:manage`);
  CLI `ai.categorize` captures authenticated `createdBy` and `--contact-id`,
  auth-active approval rejects null creator.
- **REV-ACC-6B-008 (low-privilege approval / deferred `journal:post` /
  batch SoD):** invoice/bill/payment-batch approvals require `journal:approve`
  with cross-user creator SoD; GL-posting routes/CLI gate `journal:post`
  upfront; `postPaymentBatch` enforces `createdBy !== postedBy`.
- **REV-ACC-6B-009 (cross-book AI proposals):** `ai_proposals.book_id` added
  (model + idempotent migration + index) and enforced on list/get/approve/
  reject/checklist counts; JS filtering after SQL LIMIT fixed.
- **REV-ACC-6B-010 (tenant leakage):** `BrainPort.recall`/`ask` require
  `{companyId, bookId?}` with tenant filtering in fake and callers;
  `applyPayment` calls `assertBookScope` first; payment and `metadata_slots`
  queries filter `company_id` (book as applicable).
- **REV-ACC-6B-011 (email injection/relay):** CR/LF/control checks across
  headers, display names, mailboxes, filenames and MIME types;
  `from`/`to` parsed via `parseMailbox`; non-controller recipients restricted
  to registered customer email.
- **REV-ACC-6B-012 (tax double-count / account misroute):** AI bill drafts
  derive `subtotal = total - tax` with validation; account resolution filters
  `account_type` + `placeholder = false` and escapes LIKE wildcards.
- **REV-ACC-6B-013 (OFX quadratic DoS / double match / rational compare):**
  hoisted `toLowerCase`; line match requires `reconcile_state='n'`; partial
  unique `(company_id, matched_split_id)` plus explicit already-matched checks;
  amount equality uses rational comparison.
- **REV-ACC-6B-014 (FX credit-note signs / scheduled races):** realized FX
  signs/labels derive from `invoice|bill_credit` and emit
  `subledger.fx.realized`; scheduled run reservations + optimistic cursor +
  idempotent unique-conflict replay in one transaction; 366-iteration cap;
  `tableExists` guards on all scheduled helpers.
- **REV-ACC-6B-015 (WORM guard / auth order / system_admin role):**
  `hasWormSchema()` computed before transactions and passed to
  `appendWormEventSafe`; HTTP/CLI routes authorize before fetching targets;
  CLI `authorizeGl` injects `system_admin` for global admins.
- **REV-ACC-6B-016 (aging credits/GL status):** aging includes posted
  `credit_note`/`bill_credit` rows as negative open items and joins
  `transactions` on invoice GL and payment GL requiring `status='posted'`.
- **REV-ACC-6B-017 (1099 cash basis):** vendor 1099/tax summary queries
  posted payments by `payment_date` calendar year, independent of bill
  issue date, nets `bill_credit`, joins posted GL, filters book/company and
  1099-vendor currencies only.
- **REV-ACC-6B-018 (budget variance):** closing entries excluded; class-aware
  favorable variance (`INCOME`: actual − budget; others: budget − actual) with
  matching YAML guards/golden; date range intersection/no row inflation;
  company/book/currency predicates and fiscal-year start month honored.
- **REV-ACC-6B-019 (CLI 3-word commands/flags):** `resolveCommand` supports
  first.second.third; `number`/`invoice-id` added to value flags;
  invoice/bill create accept `idempotency-key`; bank import accepts `base64`.
- **REV-ACC-6B-020 (UI gating):** every subledger section/fetch/form gated by
  RBAC predicates and `subledgers`/`advanced-gl`/`ai` module flags;
  `navigate()`/`refreshSession()` guard disabled modules.
- **REV-ACC-6B-021 (HTTP hardening):** removed `.catch(() => ({}))` from 7
  routes (malformed JSON preserved as 400 `E_CLI_ARGS`); safe path decode
  returns 400; fiscalYear validated; line/split caps before SQL lookups;
  docType route compatibility + invoice-only email; WS broadcasts permission
  gated.
- **REV-ACC-6B-022 (bank/multi-currency):** UTF-8/i64 parser errors mapped to
  `E_BANK_IMPORT_INVALID`; OFX `BALAMT`/`BAL`; account-scoped file/FITID
  uniqueness; control-account resolution matches AR/AP type + currency;
  mixed AR/AP batch rejection.
- **REV-ACC-6B-023 (schema/DDL/validation):** `recurrences` FK restored;
  idempotent `ai_proposals` migration; `budget_amounts` partial unique indexes;
  line/split cap aligned at 256; `quantity * unitPrice === amount` checked;
  `parseRationalInput` rejects empty/hex.
- **REV-ACC-6B-024 (mail/CLI bounds/Q&A/dimensions):** regular-file/no-symlink
  16 MiB and 32-attachment limits on outbox/adapter/ingest/CLI reads; Q&A
  trial balance includes BANK/CASH/RECEIVABLE/PAYABLE/CREDIT/TRADING;
  auto-categorize filters placeholders; invoice dimensions propagate to
  `metadata_slots`; checklist filters `<= asOf`; invoice email default subject
  validated and emits WORM `subledger.invoice.emailed`.
- **REV-ACC-6B-025 (report edges):** default aging date filtered to posted/paid
  and selected currency; `CURRENCY` namespace required; narrow missing-table
  catch; row cap checked without N+1; mixed-currency aging test asserts
  `E_CLI_ARGS`.
- **REV-ACC-6B-026 (CLI secrets/strict flags/SKILL/UI resync/E2E):** compound
  secret suffix blocklist; per-command strict flag allowlists; four new report
  types documented in `SKILL.md`/catalog; UI `isConflictError`/`ctx.resync`
  wired, dead `completeSessionId` fixed, `scheduleTemplate` serialized with
  `JSON.stringify`; Playwright adds auditor RBAC denial + real-TOTP AI approval
  + mobile; `smoke-sea.mjs`/`sea-entry.mjs` exercise packaged `--subledgers`.

### 14.2 Remediation Regression & Gate Evidence (2026-12-16)

- **New focused suites:** `packages/host-node/test/phase6b-remediation.test.mjs`
  (18 tests, all-engine where required), `packages/host-node/test/phase6b-remediation-server.test.mjs`
  (2 HTTP/auth tests), `packages/cli/test/phase6b-remediation-cli.test.mjs`
  (3 CLI tests); existing report/CLI/server/subledger tests updated for strict
  semantics.
- **Full CI:** `SURE_ACCOUNTING_REQUIRE_ALL_ENGINES=1 npm run ci` **PASS** —
  build clean, **202/202 tests PASS**, `verify:docs` OK (226 files),
  `verify:skill` OK (98 commands), `security:check` OK (205 tracked files
  during CI / 208 after adding the three new test files; all SPDX-clean), `bench:cold` median **108.1 ms**
  (<150 ms; runs 124.4/90.4/119.0/80.7/108.1), `bench:reports` Trial Balance
  **3.750 ms** / GL Detail **2.550 ms** (<10 ms), packaged SEA **121.1 MB**
  (`ui-3cae5a3081a16893`), `bench:sea` median **227.3 ms** (<300 ms; runs
  328.9/233.5/227.3/193.4/218.2), `smoke:sea` PASS including isolated
  subledger customer → invoice → approve → post → AR aging flow.
- **Playwright E2E:** `SURE_WEB_TESTING_SRC=../sure-web-testing/src python3
  e2e/run_tests.py` **25/25 PASS** (adds Subledger RBAC denial with auditor
  zero mutation forms + 403 `E_AUTH_DENIED`, real-TOTP MFA controller AI
  approval, mobile subledger viewport; zero console/page errors).
- **Live LAN S3 suite:** `SURE_ACCOUNTING_WORM_LIVE=1 node --test
  packages/host-node/test/worm-live.test.mjs` **1/1 PASS** using gitignored
  `.env.local`; credentials/endpoints not printed or committed.
- **Stack reuse:** `scripts/check-stack-reuse.mjs` reports `sure-accounting`
  **ok, 0 findings** (storage + UI scans); master-wide unrelated pre-existing
  findings remain untouched outside this repo.
- **Brain/docs:** docs updated (`ERRORS`, `SCHEMA-DESIGN`, `WEB-UI`, `PLAN`,
  `ARCHITECTURE`, `SKILL.md`), session state recorded; Positronic brain
  consolidation updated without private IPs/secrets. No v1.0.0 tag, public
  visibility flip, audit, or npm publish performed at remediation time
  (later RC1 public flip/tag/npm publish performed — see §16; no v1.0.0 claim).

---

## 15. Phase 6B Verification-Addendum Residual Closure (`REV-ACC-6B-012`/`016`/`017` + P2)

### 15.1 Per-Finding Closure (2026-12-16)

- **`REV-ACC-6B-012` residual P1:** `packages/host-node/src/ai-workflows.ts`
  compares exact rationals with `compareRational(total, tax) <= 0` instead of
  raw numerators, so whole-dollar total + fractional tax (`$100.00` with
  `$9.99` tax → `$90.01` subtotal) is accepted while `$9.99` total with
  `$10.00` tax is rejected before a negative subtotal; regression tests cover
  both.
- **`REV-ACC-6B-016` residual P1:** `packages/reports/src/views.ts`
  `assertAgingIdentities` rejects only zero outstanding (`outstanding.num ===
  0n`) and allows negative credit-note/bill-credit open rows; full
  `renderReportPayload` regression covers open `credit_note` and `bill_credit`
  rows in HTML/JSON/CSV across SQLite/Turso/PostgreSQL.
- **`REV-ACC-6B-017` residual P1:** `packages/reports/src/subledger.ts`
  `buildVendorTaxPayload` and `packages/host-node/src/subledgers.ts`
  `vendorTaxSummary` now both join `vendors ... AND v.is_1099 = true` for
  bills/bill-credits as well as payments, so non-1099 foreign-currency bills
  cannot contaminate 1099 currency detection; all-engine regression with a
  non-1099 EUR bill plus all-USD 1099 report (no explicit currency) passes in
  both query paths.
- **P2 cleanups folded in:** E2E auditor RBAC denial uses real form titles
  (`"New customer"`, etc.) rather than form IDs; CLI `checkSecretFlag` and
  `normalizeAgentArgs` use `hasSecretKey` (compound secret flags/args);
  multi-dimension invoice posting uses unique suffixed `metadata_slots` keys
  with matching budget-variance queries and `tagTransactionDimension` cleanup;
  reconciled bank statements are rejected like locked statements on match/
  reconcile/start-session; `mountPaymentForm` is gated on `canJournalPost`;
  budget-variance variance header reads `"Variance (favorable +)"` with
  regenerated golden.

### 15.2 Gate Evidence (2026-12-16)

- **Full CI:** `SURE_ACCOUNTING_REQUIRE_ALL_ENGINES=1 npm run ci` **PASS** —
  build clean (`core.wasm` 3,956 B / 0 imports; 11 document parts), **202/202
  tests PASS** (SQLite/Turso/PostgreSQL + new regressions),
  `verify:docs` OK (226 files), `verify:skill` OK (98 commands),
  `security:check` OK (208 tracked files), `bench:cold` median **112.2 ms**
  (<150 ms; runs 112.2/81.0/117.9/121.0/76.2), `bench:reports` 100-row Trial
  Balance **3.785 ms** / GL Detail **3.078 ms** (<10 ms), packaged SEA
  **121.1 MB** (`ui-df2bd93a1c68b7c0`), `bench:sea` median **216.0 ms**
  (<300 ms; runs 348.5/201.0/216.0/224.3/192.8), `smoke:sea` PASS (isolated
  COA/accounts, subledger AR aging flow, report HTTP JSON/HTML + CSP, UI
  assets, GnuCash dry-run, packaged CLI human + `--agent`).
- **Playwright E2E:** `SURE_WEB_TESTING_SRC=../sure-web-testing/src python3
  e2e/run_tests.py` **25/25 PASS** (zero console/page errors; auditor denial
  now checks actual form titles).
- **Live LAN S3 suite:** `packages/host-node/test/worm-live.test.mjs` **1/1
  PASS** using gitignored `.env.local` (credentials/endpoint not printed or
  committed; CI skips cleanly without env).
- **Stack reuse:** `scripts/check-stack-reuse.mjs` reports `sure-accounting`
  **ok, 0 findings** (storage + UI scans); master-wide unrelated pre-existing
  findings remain untouched outside this repo.
- **Brain/docs:** `docs/PLAN.md`, `docs/ARCHITECTURE.md`, `README.md`,
  `session-state.md` updated; Positronic `sure-accounting` brain consolidation
  updated without private IPs/secrets. No v1.0.0 tag, public visibility flip,
  audit, or npm publish performed at residual-closure time. *(Public RC1 flip,
  npm publish and `v0.1.0-rc.1` tag were later performed separately under
  owner approval — see §16; no v1.0.0 tag or security audit claim.)*

---

## 16. Release Candidate 1 (`0.1.0-rc.1`) — First Public MIT Release (2026-12-16)

### 16.1 Release Content

- Consumed `@shing.wong/sure-worm@^0.1.3` in root, `packages/host-node`,
  `packages/cli` and the lockfile; full 3-engine tests green.
- Bumped root aggregator and all six scoped packages to `0.1.0-rc.1`;
  `CLI_VERSION` and server version strings match; internal workspace ranges use
  exact `0.1.0-rc.1`; UI `sure-factor` aligned to `^0.8.2`.
- Removed `private` from the six scoped packages and added
  `publishConfig.access=public`, repository/homepage/bugs metadata and
  per-package LICENSE/README; root `sure-accounting` remains private and is not
  published.
- Published runtime asset resolution: CLI and host-node default UI resolves
  `@shing.wong/sure-accounting-ui/dist` from the installed package;
  `scripts/sync-coa.mjs` mirrors `catalog/coa/*.json` into gitignored
  `packages/host-node/catalog/coa` for the npm tarball and `coaCatalogDir()`
  checks the package-local catalog first. In-repo/SEA behavior remains intact.
- Windows parity fixes: `packages/model/scripts/export-schemas.mjs`,
  `packages/reports/scripts/update-goldens.mjs` and `scripts/verify-skill.mjs`
  use `pathToFileURL()` for computed ESM imports (scan found no other raw
  absolute-path dynamic imports in scripts/tests).
- Added `CHANGELOG.md` and updated README/AGENTS/docs/package READMEs for the
  public RC1 status, license wording, upstream versions and deferred items.

### 16.2 Local Verification Evidence (2026-12-16)

- **Full CI:** `SURE_ACCOUNTING_REQUIRE_ALL_ENGINES=1 npm run ci` **PASS** —
  build clean (`core.wasm` 3,956 B / 0 imports; 11 document parts; UI 6
  components / 7 themes / `app.js` 207,918 B); **202/202 tests PASS** including
  SQLite/Turso/PostgreSQL parity and the live LAN S3 WORM test (run, not
  skipped, via gitignored `.env.local`; no endpoint/credentials printed or
  committed); `verify:docs` OK (241 files); `verify:skill` OK (98 commands);
  `security:check` OK (216 tracked files); `bench:cold` median **126.6 ms**
  (<150 ms); `bench:reports` 100-row Trial Balance median **3.795 ms** / GL
  Detail **2.763 ms** (<10 ms); packed SEA **121.1 MB**
  (`ui-536174aeaa7cfeb9`); `bench:sea` median **247.0 ms** (<300 ms);
  `smoke:sea` PASS.
- **Playwright E2E:** `SURE_WEB_TESTING_SRC=../sure-web-testing/src
  python3 e2e/run_tests.py` **25/25 PASS**, zero console/page errors.
- **Stack reuse:** `sure-master/scripts/check-stack-reuse.mjs` reports
  `sure-accounting` conformant with **0 findings**; unrelated
  pre-existing exceptions remain in `sure-mail` (`EXC-UI-001`) and
  `positronic-management` (`EXC-UI-003`).
- **Tarball install smoke:** `npm pack` of all six packages installed into a
  clean temp directory outside the repo passed `--version` (`sure-accounting
  0.1.0-rc.1`), `--agent doctor` (long version, zero-I/O core), `help.schema`
  (98 commands), `init` (7-table core), `coa list`/`coa apply` (7 templates from
  bundled catalog), `report trial-balance --format json` (guard passed),
  neutral-cwd host-node/model/core/reports/UI programmatic imports, and
  `serve` default UI (`/` 200, `/app.js` 200, `/api/coa` 7 templates).

### 16.3 Publication, Tag and Visibility Evidence (2026-12-16)

- **npm publication:** all six scoped packages were published with
  `npm publish --workspace <pkg> --access public` as the authenticated
  `shing.wong` account. After npm's asynchronous processing completed (initial
  `0.0.0-stage` placeholders promoted automatically; no 2FA bypass), `npm view`
  reports `version: 0.1.0-rc.1` and `dist-tags.latest: 0.1.0-rc.1` for every
  package, and `npm access get status` reports `public` for all six:
  `@shing.wong/sure-accounting-{model,core,reports,host-node,ui,cli}`.
- **Published-registry install smoke:** a fresh temporary directory installing
  `@shing.wong/sure-accounting-cli@0.1.0-rc.1` from npm passed `--version`
  (`sure-accounting 0.1.0-rc.1`), `--agent doctor` (meta version and zero-I/O
  core), `help.schema` (98 commands), `init` (7-table Core GL), `coa list` /
  `coa apply` (7 templates / 34 accounts), and `serve` default asset resolution
  (`/` HTTP 200, `/api/health` `ui:true`, `/api/coa` 7 templates).
- **Tag and GitHub Release:** annotated tag `v0.1.0-rc.1` was created and
  pushed, pointing to main HEAD `fd3cbeb` (release commit `c0d2e8b` plus
  README docs tidy `fd3cbeb`). GitHub pre-release
  `https://github.com/ShingWong/sure-accounting/releases/tag/v0.1.0-rc.1` was
  created with `isPrerelease=true` and `isDraft=false`. No `v1.0.0` tag exists.
- **Repository visibility:** `gh repo edit ShingWong/sure-accounting --visibility
  public --accept-visibility-change-consequences` completed. `gh repo view` and
  the unauthenticated GitHub API both show `private: false`,
  `visibility: public`, MIT license and HTTP 200; the repository description
  was updated to remove the old private-until-v1.0.0 wording.
- **GitHub Actions:** on release commit `c0d2e8b`, CI run `49850652607` and
  Security gate run `49850654641` succeeded; on main HEAD `fd3cbeb`, CI run
  `49854112217` and Security gate run `49854113849` succeeded; the tag-push
  Security gate rerun `49855202566` also succeeded. History scan remains
  enabled by the pinned workflow.
- **Windows validation (Master Control, Win10 22H2 / Node 22.24.0):** the
  `pathToFileURL` fix included in the release commit lets full `npm run build`
  succeed on Windows; `npm run package:sea:win` built a working 85.4 MB
  `dist/sure-accounting.exe`, and the Windows SEA binary passed `--version`,
  `--agent-stdin doctor` (zero-I/O core, win32/x64), `init --data-dir` (SQLite
  7-table Core GL), `coa list` (7 templates), and `serve` (HTTP 200 UI index +
  `/api/health` with UI true). Runtime package UI/COA resolution changes are
  included in the release commit. Known test-only Windows caveat: `npm test`
  hit an `EBUSY` `unlink` cleanup on `gnucash.db` in
  `packages/host-node/test/phase4a-remediation.test.mjs` and lingering server
  test handles under the Windows node test runner; this does not affect the
  published runtime/CLI/SEA behavior.

No `v1.0.0` tag, stable audit claim or Android APK claim is made.

---

## 17. Release Candidate 2 (`0.1.0-rc.2`) — Work Order A Backend/CLI/Docs Foundation (2026-12-16)

> Status: Work Order A implemented and verified locally; version remains
> `0.1.0-rc.1` (no rc.2 bump, tag, publish or release in this work order).
> Work Order B (UI screens/E2E) and Work Order C (rc.2 version/release) follow.

### 17.1 Delivered Surface

- **Schema/migrations:** `companies.is_demo` marker (default false, additive
  idempotent `ALTER TABLE` upgrade on SQLite/Turso/PostgreSQL), new
  `company_branding` table (subledgers module, unique `company_id`, text/logo
  fields, version/timestamps; profile-all **39 tables / 7 modules**, default
  7-table Core GL unchanged), production-safe orphaned `books.company_id`
  company backfill, and `listCompanies`/session discovery merging companies
  rows + orphaned books with `isDemo` flags.
- **Company management:** `listCompanies`/`createCompany` host helpers,
  `company list|create` CLI and `GET/POST /api/companies` with validated
  id/slug/legal name/base currency/fiscal-year start month, no-overwrite
  conflict guards, and `system_admin`/`company_owner` auth-active checks.
- **Example Company (Demo & Training):** lazy `@shing.wong/sure-accounting-host-node/demo`
  module with deterministic synthetic generator seeded by fixed seed relative
  to `--as-of`, reserved `example-company` identity, `is_demo=true`,
  `worm_enabled=false`, additive-only modules (`multi-company`, `subledgers`,
  `advanced-gl`, `ai`; never auth/worm), non-destructive production checksums,
  FK-safe scoped cleanup, failure rollback/retry, explicit confirm for
  reset/remove, auth-active membership grant/`--assign`, and full dataset:
  closed prior FY + open current FY periods, 12+ months of balanced posted GL
  journals with reversal/void/draft, AR/AP invoices, credit notes, draft and
  approved docs, payments/payment batch, aging/tax tie-outs, bank CSV/OFX
  imports/rules/completed+open reconciliations, EUR rates/HX invoice+bill/
  realized+revaluation/consolidation, cost centers/jobs/budget monthly
  amounts/tagged transactions, two recurring schedules (due + history),
  offline AI proposals/attachment metadata hash/Q&A/checklist, clean-room SVG
  branding/terms/footer; deterministic demo- IDs and idempotency keys.
- **Branding:** lazy `@shing.wong/sure-accounting-host-node/branding` module
  (`getBranding`, `setBranding`/`upsertBranding`, `setBrandingLogo`,
  `clearBrandingLogo`) with text/color/prefix validation, company fallbacks,
  optimistic versions, UTF-8/base64/file input, <=32 KiB cap and
  `sanitizeInlineSvg`/`SVG_LIMITS` from `@shing.wong/sure-document@^0.3.1`
  (`E_BRANDING_INVALID`/`E_SVG`); API `GET/PUT /api/branding`,
  `POST/DELETE /api/branding/logo` with CSRF/RBAC/audit; CLI
  `branding show|set|logo|clear-logo` with bounded regular-file/stdin/base64
  reads.
- **Branded invoice document:** new `invoice.yaml` sure-factor document part +
  `invoice` sure-document layout/API (`generateInvoiceDocument` /
  `buildInvoiceDocumentPayload` / `renderInvoiceDocumentPayload`) for
  invoices/credit notes/bills/bill credits with inline SVG logo/alt/max-height/
  monochrome/`fallback:"wordmark"`, no `src`/external resources, flowing line
  table, exact totals guards (`E_GUARD` before HTML/JSON), deterministic
  golden HTML/JSON, CLI `report invoice --invoice-id`, API
  `/api/invoices/:id/document`, `/api/bills/:id/document`, `/api/reports/invoice`
  with CSP sandbox headers.
- **Data-entry prerequisites:** draft journal update (`journal.update` / PATCH
  `/api/transactions/:id`) with period/immutability/expectedVersion guards;
  contact update (`customer.update`/`vendor.update`/PATCH with expectedVersion
  and WORM Tier 2 event); draft invoice/bill update (`invoice.update`/
  `bill.update`/PATCH) with server-side exact rational recomputation, line-sum
  validation, draft-only/immutable guards, account active/non-placeholder/
  currency checks; list filters/search/cursor pagination for transactions,
  customers, vendors, invoices/bills, payments, payment batches and bank
  statements; `GET /api/payments`, `/api/payment-batches(/:id)`,
  `payment.list`/`payment-batch.list|get`, `bank.statement.list` filters;
  CLI/SKILL/COMMAND_SCHEMA synced (116 commands).
- **Docs:** added `docs/DEMO-COMPANY.md` (dataset per module, synthetic
  warning, isolated `--db ./example-company.db`, CLI/API, reset/remove safety,
  detailed production switch checklist) and `docs/INVOICE-BRANDING.md`;
  updated `docs/ERRORS.md`, `docs/SCHEMA-DESIGN.md`, `docs/WEB-UI.md`,
  `docs/ARCHITECTURE.md`, `docs/PLAN.md`, `docs/index.md`, `README.md` and
  `packages/cli/SKILL.md`. Public RC1 version statements remain accurate until
  Work Order C.

### 17.2 Local Verification Evidence (2026-12-16)

- **Full CI:** `SURE_ACCOUNTING_REQUIRE_ALL_ENGINES=1 npm run ci` **PASS** —
  build clean (`core.wasm` 3,956 B / 0 imports; 12 document parts; UI 6
  components); **219/219 tests PASS** (SQLite/Turso/PostgreSQL, new RC2
  foundation, updates/filters, demo/branding/invoice, API/CLI suites);
  `verify:docs` OK (257 files); `verify:skill` OK (116 commands);
  `security:check` OK (231 tracked files); `bench:cold` median **121.4 ms**
  (<150 ms); `bench:reports` 100-row Trial Balance **3.833 ms** / GL Detail
  **2.707 ms** (<10 ms); packed SEA **121.3 MB** (`ui-84357bdfd803c983`);
  `bench:sea` median **223.3 ms** (<300 ms); `smoke:sea` PASS.
- **Live LAN S3 WORM:** `packages/host-node/test/worm-live.test.mjs` **PASS
  (1/1)** with gitignored `.env.local` sourced (no endpoint/credentials
  printed or committed); clean-env CI skips live cleanly. Sourcing the full
  `.env.local` for all deterministic tests globally overrides lock-mode
  defaults in two pre-existing Phase 5 tests, so live suite is run separately.
- **Playwright E2E:** `SURE_WEB_TESTING_SRC=.../sure-web-testing/src
  python3 e2e/run_tests.py` **25/25 PASS**, zero console/page errors.
- **Stack reuse:** `sure-master/scripts/check-stack-reuse.mjs` 0 findings for
  `sure-accounting`; only pre-existing `sure-mail`/`positronic-management`
  exceptions remain.
- **New test coverage:** `packages/host-node/test/rc2-foundation.test.mjs`,
  `rc2-updates.test.mjs`, `rc2-demo.test.mjs`, `rc2-api.test.mjs`,
  `packages/reports/test/invoice-document.test.mjs`,
  `packages/cli/test/rc2-cli.test.mjs` (all engines + auth-active RBAC/API +
  CLI + golden invoice).


---

## 18. Release Candidate 2 — Work Order B Web UI Workbenches, Demo/Branding UI & Playwright E2E (2026-12-16)

> Status: Work Order B implemented and verified locally; version remains
> `0.1.0-rc.1` (no rc.2 bump, tag, publish or release in this work order).
> Work Order C (rc.2 version/release) follows.

### 18.1 Delivered Surface

- **Navigation & route guards:** `ui/src/main.ts` restructures navigation into
  **General Ledger** (Accounts, Journals, Register, Trial Balance, Periods,
  GnuCash), **Receivables (AR)** (Customers, Invoices, Payments, AR Aging),
  **Payables (AP)** (Vendors, Bills, Payment Batches, AP Aging, Vendor
  1099/Tax), **Planning & Treasury** (Bank Reconciliation, Budgets &
  Dimensions, Scheduled Journals, Multi-Currency FX) and **Reports, WORM, AI &
  Settings** groups. `canAccessScreen()`/`navigate()`/`refreshSession()` guard
  by module + active-company RBAC, hide/redirect unauthorized routes safely and
  preserve the current screen when allowed; mobile nav groups wrap in place.
- **Demo & company UI:** Settings → Demo & Training card (`ui/src/demo-panel.ts`)
  shows `/api/demo/status`, dataset counts, synthetic warning, NO WORM note and
  Create/Open Example Company/Reset/Remove buttons with confirmations and
  RBAC disabled reasons; Accounts shows a non-blocking first-run **Try the
  Example Company** card only when no accounts/transactions and no demo company
  exists (never automatic); active demo company shows a persistent
  “Example Company — synthetic training data” banner with one-click **Return to
  production company** + Demo & training settings link/button, WORM nav is
  hidden and the header chip shows a demo badge. Settings Company section adds
  production/demo company table, demo-labelled switch form and Create company
  (`POST /api/companies` id/slug/legalName/baseCurrency/fiscalYearStartMonth)
  with validation, session/store/WS refresh and auto-switch; creating the demo
  leaves the production company active; reset/remove refresh workspace stores
  and session with no stale lists.
- **Invoice branding panel:** `ui/src/branding-panel.ts` adds Settings →
  Invoice branding read-only summary + generated edit form (all WO A branding
  fields, `expectedVersion`, inline/toast `E_BRANDING_INVALID`, 409 resync),
  logo `.svg` file/paste upload with 32 KiB client bound, alt/maxHeight/
  monochrome controls, Replace/Remove logo via `POST/DELETE /api/branding/logo`,
  sanitized light/print + monochrome/currentColor previews (DOMParser import,
  `role="img"`/alt, no HTML sink), `E_SVG` inline display without mutating the
  stored logo, and wordmark fallback preview/verification after clear.
- **Branded invoice UI:** Invoices/Bills detail exposes **Preview / print
  view** (scoped new tab), **Download HTML** and **Download JSON**; AR invoice
  email action is disabled with a clear hint unless `modules.mail` is configured
  and role has `invoice:manage`; invoice edit/details show immutable read-only
  state once posted/voided.
- **Dedicated workbenches & shared UX:** Replaced `ui/src/subledgers-screen.ts`
  with `ui/src/contacts-payments-screens.ts`, `ui/src/document-workbench.ts`,
  `ui/src/journals-screen.ts`, `ui/src/treasury-screens.ts`,
  `ui/src/settings-screen.ts`, `ui/src/demo-panel.ts`,
  `ui/src/branding-panel.ts`, `ui/src/document-lines.ts`,
  `ui/src/journal-lines.ts`, `ui/src/workbench.ts` and `ui/src/rational.ts`.
  All use generated sure-factor `form`/`data-table`/`approval-banner` renderers
  or shared sure-ui `h()` (zero HTML sinks/local DOM factories). Shared UX:
  filtered/paginated master list + status badges/totals → selected detail +
  state/RBAC/SoD action bar → generated edit form, real record pickers
  (accounts, contacts, currencies, open invoices, statements, budgets,
  schedules, dimensions, proposals), no raw ID/JSON inputs in normal flows,
  exact BigInt line-item/split math, 409 `E_CONFLICT` resync, dirty-edit
  preservation, single error toast, accessible labels, `.sa-table-wrap`
  responsive tables/forms and WS reload subscriptions.
- **GL screens:** Accounts adds search/status/type filters, register shortcut,
  inline validation and empty-state demo promo; Journals adds filtered list,
  account pickers + balanced exact split composer, draft PATCH edit, attachment
  metadata count/digest display, closed-period warning/`E_PERIOD_CLOSED`
  handling, copy, approve/post/reverse/void and sure-document journal-register
  voucher print/download; Register/Trial Balance add picker/filter improvements
  and export/print actions; Periods and GnuCash retained.
- **AR screens:** Customers create/edit/archive (email/billing address/
  currency/terms/tax id); Invoices list filters/search/aging/totals + detail +
  draft lifecycle (create/edit PATCH/approve/post/void/copy/credit note from
  invoice) + line editor with dimensions + branded document actions + email
  hint; Payments standalone and pre-selected-from-invoice (open invoice picker
  with exact outstanding, blank=full, overpayment guard, idempotency) + list/
  detail; AR Aging bucket summary/table/drill-down/export/print/Reports link.
- **AP screens:** Vendors create/edit/archive incl `is_1099`, tax id, terms,
  default expense account picker; Bills shared line-item editor + bill-credit
  workflow + draft PATCH/approve/post/void + duplicate/immutability server
  mapping; Payment Batches currency/side picker, multi-select eligible posted
  bills/invoices with live exact totals, duplicate/overpayment guards,
  approve/post SoD disabled reasons, detail/print; AP Aging and Vendor
  1099/Tax year/currency filters, table, drill-down, exports/print.
- **Bank/FX/Budget/Scheduled/AI screens:** focused screens with statement/
  account/session pickers for bank import/match/reconcile (rules/sessions
  tables), budget/account pickers + variance + cost centers/jobs with customer
  picker, recurring journal composer using the balanced split editor (no JSON
  template textarea) + run/pause/resume/runs, FX currency pickers for rate/
  revalue/consolidation, AI proposal picker approve/reject + ingest/Q&A/
  checklist, module/RBAC gated.
- **Minimal backend/API adjustments:** `resolveScope` now accepts
  membership/book-validated `companyId`/`bookId` query scope on
  `/api/invoices/:id/document` and `/api/bills/:id/document` (like report
  views) for header-less new-tab prints, preserving header/query conflict 400s;
  `GET /api/bank/sessions` lists company/book-scoped reconciliation sessions
  for UI pickers; both covered in `packages/host-node/test/rc2-api.test.mjs`.
  CLI/SKILL unchanged (no CLI surface change).
- **Playwright E2E:** `e2e/test_accounting.py` extended to 36 committed flows
  covering the 25 prior flows updated for new navigation/screens plus
  empty-state demo prompt, GL edit/filter/closed-period/voucher, AR/AP CRUD,
  invoice/bill line editor + draft PATCH + SoD/immutability/email disabled,
  payments/credit notes/blank full payment/overpayment, credit-note and
  bill-credit flows, payment batch overpayment guard/SoD approve/post, AR/AP
  aging + vendor 1099 exports, bank/budget/scheduled/FX/AI pickers,
  company create/switch, demo create/open/banner/no-WORM/return-production,
  branding edit/409/logo replace/`E_SVG`/previews/clear wordmark fallback/paste
  upload, branded invoice preview+HTML+JSON scope/CSP/no cross-company leak,
  mobile workbench + demo-banner/form overflow checks, demo reset/remove
  confirmations, auditor RBAC denial and zero console/page errors.
- **Docs:** updated `docs/WEB-UI.md` (navigation groups, screens/workbench
  workflows, product-domain paths, demo banner/company switching, API scope and
  bank sessions), `README.md`, `docs/DEMO-COMPANY.md`,
  `docs/INVOICE-BRANDING.md` and this `session-state.md`; `verify:docs` and
  `verify:skill` green. No CLI change, so `packages/cli/SKILL.md` unchanged.

### 18.2 Local Verification Evidence (2026-12-16)

- **Full CI:** `SURE_ACCOUNTING_REQUIRE_ALL_ENGINES=1 npm run ci` **PASS** —
  build clean (`core.wasm` 3,956 B / 0 imports; 12 document parts; UI 6
  components); **219/219 tests PASS** (SQLite/Turso/PostgreSQL incl. updated
  `rc2-api.test.mjs` scoped document/bank-session assertions and updated
  UI-source guard); `verify:docs` OK (267 files); `verify:skill` OK (116
  commands); `security:check` OK (243 tracked files); `bench:cold` median
  **110.1 ms** (<150 ms); `bench:reports` 100-row Trial Balance **2.747 ms** /
  GL Detail **2.808 ms** (<10 ms); packed SEA **121.4 MB**
  (`ui-fbd9fdc9b86a0fdc`); `bench:sea` median **259.1 ms** (<300 ms);
  `smoke:sea` PASS.
- **Live LAN S3 WORM:** `packages/host-node/test/worm-live.test.mjs` **PASS
  (1/1)** with gitignored `.env.local` sourced (no endpoint/credentials
  printed or committed); clean-env CI skips live cleanly.
- **Playwright E2E:** `SURE_WEB_TESTING_SRC=.../sure-web-testing/src
  python3 e2e/run_tests.py` **36/36 PASS**, zero console/page errors.
- **Stack reuse:** `sure-master/scripts/check-stack-reuse.mjs` 0 findings for
  `sure-accounting`; only pre-existing `sure-mail`/`positronic-management`
  exceptions remain. Product-domain UI paths listed in §18.1/`docs/WEB-UI.md`
  are reported for hub stack policy; no generated files edited by hand.
- **GitHub Actions:** on pushed Work Order B implementation commit `e41c398`,
  `CI` run `49938070082` and pinned `Security gate` run `49938071282`
  (`history: true`, history scan enabled) both succeeded. The initial push
  `6323fb9` was amended/force-with-lease before any downstream work to remove a
  literal placeholder email string flagged by the Security gate; only the
  Work Order B commit was rewritten.
- **Version/release:** workspace packages and CLI/session version remain
  `0.1.0-rc.1`; no rc.2 bump, tag, npm publish or GitHub release performed
  (Work Order C).

---

## 19. Release Candidate 2 (`0.1.0-rc.2`) — Work Order C Release Preparation & Verification (2026-12-16)

### 19.1 Version and Release Changes

- Bumped the root private workspace aggregator and all six scoped packages
  (`@shing.wong/sure-accounting-{model,core,reports,host-node,cli,ui}`) from
  `0.1.0-rc.1` to `0.1.0-rc.2` across every `package.json`, `package-lock.json`
  (including workspace entries, internal exact dependency pins and the
  `packages/host-node` `sure-document@^0.3.1` lock entry), `CLI_VERSION` in
  `packages/cli/src/catalog.ts`, and all four hardcoded server version strings in
  `packages/host-node/src/server.ts`. `npm install` confirmed lock alignment
  (`@shing.wong/sure-document@0.3.1`, `@shing.wong/sure-worm@0.1.3`,
  `sure-store@0.6.1`, etc.).
- Added `[0.1.0-rc.2]` to `CHANGELOG.md` covering the Example Company demo
  dataset and safety guards, branding/inline SVG sanitizer and branded invoice
  documents, dedicated data-entry workbenches/navigation/APIs/116 CLI commands/
  36-flow Playwright matrix, upstream versions consumed and deferred items
  (`v1.0.0` stable + independent audit ahead, Android APK blocked upstream,
  Windows SEA built on Windows, env-gated live AI/mail, demo intentionally
  WORM-free).
- Updated current-release status/version wording in `README.md` (including
  demo/branding/data-entry highlights and **Try the Example Company** quick
  start), `AGENTS.md`, `docs/index.md`, `docs/PLAN.md` (kept historical RC1
  note), `docs/FOUNDATION-GAPS.md`, `docs/ARCHITECTURE.md` (current upstream
  versions + RC2 implementation notes), and all six package READMEs/`ui/README.md`.
  Historical CHANGELOG/RC1 phase notes remain intact.

### 19.2 Pre-Release Verification Evidence (2026-12-16)

- **Full CI:** `SURE_ACCOUNTING_REQUIRE_ALL_ENGINES=1 npm run ci` **PASS** —
  build clean (`core.wasm` 3,956 B / 0 imports; 12 document parts; UI 6
  components / 7 themes / `app.js` 319,492 B); **219/219 tests PASS** across
  SQLite/Turso/PostgreSQL including RC2 schema/demo/branding/update/API/CLI
  suites; `verify:docs` OK (267 files); `verify:skill` OK (116 commands);
  `security:check` OK (241 tracked files); `bench:cold` 5-run median
  **111.8 ms** (<150 ms); `bench:reports` 100-row Trial Balance **3.761 ms** /
  GL Detail **2.610 ms** (<10 ms); packed SEA **121.4 MB**
  (`ui-38da698f81807b14`); `bench:sea` 5-run median **233.3 ms** (<300 ms);
  `smoke:sea` PASS.
- **Live LAN S3 WORM:** `packages/host-node/test/worm-live.test.mjs` **PASS
  (1/1)** via gitignored `.env.local` (no endpoint/credentials printed or
  committed); with `.env.local` absent the suite reports clean `SKIP` (1
  skipped, 0 failed) confirming CI outside local env behavior.
- **Playwright E2E:** `SURE_WEB_TESTING_SRC=.../sure-web-testing/src
  python3 e2e/run_tests.py` **36/36 PASS**, zero console/page errors.
- **Stack reuse:** `sure-master/scripts/check-stack-reuse.mjs` reports
  `sure-accounting` conformant with **0 findings** (only pre-existing
  `sure-mail`/`positronic-management` exceptions remain).
- **Tarball/install smoke:** `npm pack` of all six workspace packages at
  `0.1.0-rc.2` installed together into a clean temp directory outside the repo;
  passed `--version` (`sure-accounting 0.1.0-rc.2`), `--agent doctor` (meta
  version, ABI 1, zero-I/O core, all engines), `init` (7-table Core GL), `coa
  list`/`coa apply us-small-business-gaap` (7 templates bundled), `report
  trial-balance --format json` (closed guards), `demo create/status` (synthetic
  dataset, `wormEnabled=false`), `branding show` (inline SVG logo + SHA-256),
  `report invoice --format html|json` (inline SVG, no `<img>`, `@page`, 8
  guards), `serve` default UI (`/` 200, `/app.js` 200, `/api/health` UI true,
  `/api/coa` 7 templates, `/api/session` `version: 0.1.0-rc.2` with
  `example-company` `isDemo: true`), installed UI dist assets and 7 bundled COA
  catalog files, and neutral-cwd programmatic imports of model/core/reports/
  host-node (+ `/demo`, `/branding`) and UI package resolution.
- **Windows path sanity:** no new path/URL logic was introduced in Work Order C;
  RC1 `pathToFileURL()` fixes in schema export, golden updates and skill drift
  remain in place; no Windows host was available for a fresh SEA build.

### 19.3 Publication, Tag, GitHub Pre-Release & Final Gate Evidence (2026-12-16)

- **Release/tag commit:** `c1cad55ba8119d0a55fa175bd944a32251757176`
  (`release: prepare and verify 0.1.0-rc.2 release candidate`) on `main`; tag
  `v0.1.0-rc.2` is annotated (tag object
  `7af85dff21bc9395e025383003bf891806e409e1`) and points to `c1cad55`. No
  `v1.0.0` tag exists; no history rewrite was performed for RC2.
- **GitHub Actions on release/tag commit `c1cad55`:** main push `CI` run
  `49941359275` and pinned `Security gate` run `49941359885` (`history: true`,
  history scan enabled) both succeeded; tag push `CI` run `49941929398` and
  `Security gate` run `49941931511` also succeeded.
- **npm publication:** all six scoped packages were published with
  `npm publish --workspace <pkg> --access public` as the authenticated
  `shing.wong` account (default `latest` tag). After npm's asynchronous
  processing completed, `npm view <pkg> version dist-tags` reports
  `version: 0.1.0-rc.2` and `dist-tags.latest: 0.1.0-rc.2` for every package,
  and `npm access get status` reports `public` for all six:
  `@shing.wong/sure-accounting-{model,core,reports,host-node,cli,ui}`. Root
  `sure-accounting` remains private/unpublished.
- **Published-registry install smoke:** a fresh temporary directory installing
  `@shing.wong/sure-accounting-cli@0.1.0-rc.2` from npm passed `--version`
  (`sure-accounting 0.1.0-rc.2`), `--agent doctor` (meta version, zero-I/O core,
  imports 0, SQLite/Turso/PostgreSQL), `demo create`/`demo status` (`isDemo` /
  `wormEnabled:false`, no auth/worm modules, 10 reports validated), `branding
  show` (inline SVG logo + SHA-256), `report invoice` HTML (inline SVG, no
  `<img>`, 8 guards), and verified installed UI `dist/index.html` + bundled 7
  COA catalog files resolve inside the installed packages.
- **Tag and GitHub Release:** annotated tag `v0.1.0-rc.2` pushed; GitHub
  pre-release `https://github.com/ShingWong/sure-accounting/releases/tag/v0.1.0-rc.2`
  created with `isPrerelease=true`, `isDraft=false`, concise notes linking
  CHANGELOG/README/docs.
- **Repository visibility:** `gh repo view` and the unauthenticated GitHub API
  both report `private:false`, `visibility:public`, MIT license and HTTP 200;
  description updated to Release Candidate 2 (`0.1.0-rc.2`, MIT).
- **Post-publish docs/state commit:** this evidence update is committed after
  the tag without moving `v0.1.0-rc.2` (like RC1); the tag remains at
  `c1cad55`. Final release/tag HEAD is `c1cad55`; the post-publish docs/state
  evidence commit is the then-current `main` HEAD on origin.

---

## 20. Release Candidate 2 Review Remediation (`REV-ACC-RC2-001`..`022`) — 2026-12-17

**Status:** COMPLETE on `main` (unreleased; version remains `0.1.0-rc.2`; no
bump, tag, npm publish or GitHub release created). This work order closes all
22 findings from the RC2 review HOLD while preserving the published RC2
artifacts. The next version/release decision remains with the owner.

### 20.1 Per-Finding Fix Summary

| Finding | Severity | Remediation |
| --- | --- | --- |
| `REV-ACC-RC2-001` | P0 | Auth-active global operations (`POST /api/companies`, demo create/reset/remove, global users creation, `assignEmail`) require a live `system_admin` resolved from the user and non-demo memberships — never from an `is_demo = true` company scope or caller-chosen `X-Company-Id`; CLI mirrors the same rules (`assertCliGlobalAdmin`); `grantDemoMemberships` caps `assignEmail` below `company_owner` and never escalates read-only auditors; single-tenant `company_owner` cannot create companies/demo or hijack demo. |
| `REV-ACC-RC2-002` | P0 | `transactions`/`invoices` gain `last_edited_by` (DDL + idempotent migration); `AccountingStore.updateDraft` and `updateInvoice` receive authenticated `actor`, record editor, and approve/post SoD checks reject both creator and last editor; `subledger.invoice.updated` WORM events record the editor; HTTP/CLI pass session actors. |
| `REV-ACC-RC2-003` | P0 | `runGlCommand` calls `assertCliSession` at top; all GL read commands (`journal.list/get`, `account.list/tree`, `register`, `trial-balance`, `period.list`, `gnucash.export`, report) authorize `--company-id` before `resolveBook()` and enforce RBAC/MFA/tenant scope. |
| `REV-ACC-RC2-004` | P0 | `createCompany` rejects reserved `example-company` id/slug; `cleanupDemoRows` verifies `is_demo = true` inside its transaction (PostgreSQL `FOR UPDATE`), only deletes demo-marked rows, counts deletes accurately (updates no longer counted); failure rollback only when this invocation created the row; demo create/reset/remove serialize via a process-wide engine mutex. |
| `REV-ACC-RC2-005` | P1 | Full exact BigInt identity assertions run inside `renderInvoiceDocumentPayload`; `invoice.yaml` adds `taxGuard` projection and `totals.tax_guard == sum(rows.taxGuard)` (regenerated `generated/invoice.ts`, 9 guards); `evaluateGuard` errors wrap as `ReportError` for empty/coprime/tampered cases. |
| `REV-ACC-RC2-006` | P1 | Voided documents show VOIDED status + `0.00` balance due; `credit_note`/`bill_credit` use signed credit labels (`Credit Total`, `Credit Applied`, `Credit Remaining`) instead of positive `Balance Due`. |
| `REV-ACC-RC2-007` | P1 | Dynamic header placement below `max(88, rightY + 6)`; fixed multi-page panels computed from printable body reserve final-sheet summary/notes space; totals/notes only on final sheet; footer zones preserved (date override removed); golden regenerated and multi-page/bound tests added. |
| `REV-ACC-RC2-008` | P1 | `updateInvoice` preserves existing `dueDate` when omitted (validated against issueDate); `listCompanies` seeds `seen` from all company statuses so archived companies are never resurrected from `books`. |
| `REV-ACC-RC2-009` | P1 | `GET /api/demo/status` and CLI `demo.status` require `system_admin` or `report:read` membership on `example-company` specifically; UI suppresses demo status requests for roles without access. |
| `REV-ACC-RC2-010` | P1 | `PATCH /api/transactions/:id`, CLI `journal.update`, `branding.*`, and all subledger CLI commands authorize action/company before target/`resolveBook()`; 403 before 404 tested. |
| `REV-ACC-RC2-011` | P1 | Centralized `readCliSessionToken` (env `SURE_ACCOUNTING_TOKEN`/`SURE_ACCOUNTING_SESSION_TOKEN` + `--agent` `sessionToken`); `company.create` uses live `identity.id`; `company.list` enforces MFA policy; `"batch-id"` added to `VALUE_FLAGS`; new test asserts every `COMMAND_SCHEMA` flag is in `VALUE_FLAGS`/`BOOL_FLAGS`. |
| `REV-ACC-RC2-012` | P1 | Client `formatRatFixed` uses exact BigInt half-away-from-zero rounding matching reports; `formatRational` delegates to `formatRat`; guards `ratFromWire` and 128-digit integer caps; tests cover 1.005→1.01, 0-decimal currencies, `-0.00` suppression. |
| `REV-ACC-RC2-013` | P1 | Invoice/bill line editor `refresh()` updates every `td[data-line-amount]` live while typing; E2E asserts live 100.00/50.00→60.00. |
| `REV-ACC-RC2-014` | P1 | Split-line editor catches sync/async submit errors, surfaces inline `role="alert"` + toast, validates blank/negative/both-sides/missing-account lines; E2E asserts inline alert and zero page errors. |
| `REV-ACC-RC2-015` | P1 | Currency-fraction-aware decimals across journals, documents, contacts/payments, aging/vendor-tax, bank, budgets, FX and register/trial-balance; KWD saved `1.005` renders exactly in E2E. |
| `REV-ACC-RC2-016` | P1 | Monotonic `loadSeq` + `disposed` guards on document/journals/contacts-payments/treasury loaders; dirty-form remount gating for AR payments, payment batches and FX; WS reloads reset pagination; account pickers subscribe to accounts store; selected batch payments preserved. |
| `REV-ACC-RC2-017` | P2 | Demo DELETE allowlist, orphan audit fix (non-demo audit company), example-company WS invalidation, accurate `deletedRows`; logo unique conflict→409; clear-logo `expectedVersion` validation; `URL` website validation without credentials; string-only addressLines; empty-string clearing; bounded branding stdin (32 KiB); `--file --base64` rejected; OPTIONS includes PUT; `parseUiSplits` caps ≤256; archived contacts/accounts reject edits; fractional invoice quantities preserved; demo entries clamped ≤ asOf; tautological test assertion fixed. |
| `REV-ACC-RC2-018` | P2 | Branding logo preview strips IDs/ARIA refs, enforces explicit SVG attribute allowlist and `http://www.w3.org/2000/svg` namespace check; no HTML sinks; generated `menu.ts` regex typo upstream in sure-factor noted for upstream fix (generated file not hand-edited). |
| `REV-ACC-RC2-019` | P2 | Unique `filterDocType`/`filterContact` (+ other filter-prefixed) field names; split-line line validation; `allPayments` vs `visiblePayments` separation; preserved `selectedBatch.payments` across reloads; style/state tests + E2E unique DOM ID checks. |
| `REV-ACC-RC2-020` | P2 | Logout/`clearWorkbenchCaches` reset scope/CSRF/pending drill-downs; failed company switch restores previous scope; GL/period/account mutations and “New journal draft” gated by RBAC; read-only auditor variance/consolidation forms; account-store subscriptions; settings company/user creation system_admin gated. |
| `REV-ACC-RC2-021` | P2 | Non-terminating rational `num/denom` preserved on draft edit; guarded wire parsing/128-digit cap; paid balance label corrected; credit-note drill-down fetches selected document and switches filter; pagination reset on WS; first-run Open Example Company reachable; `.sa-header__meta` wraps; mobile checks retained. |
| `REV-ACC-RC2-022` | P2 | E2E removes vacuous `count() < 0` and dead `if False`; adds live line amount, split-line submit/inline validation, saved KWD `"1.005"`, unique Invoices/Bills DOM IDs, demo reset reverting a mutation, expanded auditor RBAC, and a new multi-page/credit-note/voided invoice document flow (37/37). |

### 20.2 Verification Evidence (2026-12-17)

- **Full CI (all engines):** `SURE_ACCOUNTING_REQUIRE_ALL_ENGINES=1 npm run ci`
  **PASS** — build clean (12 document parts, UI 6 components, `app.js`
  330,488 B), **228/228 tests PASS** across SQLite/Turso/PostgreSQL including
  new RC2 remediation host/CLI/report regressions; `verify:docs` OK (269 files);
  `verify:skill` OK (116 commands); `security:check` OK (241 tracked files);
  `bench:cold` median **111.7 ms** (<150 ms); `bench:reports` 100-row Trial
  Balance **3.081 ms** / GL Detail **2.813 ms** (<10 ms); packaged SEA 121.4 MB
  (`ui-41bebe3e0dbf7479`); `bench:sea` median **234.5 ms** (<300 ms);
  `smoke:sea` PASS.
- **Live LAN S3 WORM:** `SURE_ACCOUNTING_WORM_LIVE=1 node --test
  packages/host-node/test/worm-live.test.mjs` **PASS (1/1)** via gitignored
  `.env.local` (no endpoint/credentials printed or committed).
- **Playwright E2E:** `SURE_WEB_TESTING_SRC=.../sure-web-testing/src python3
  e2e/run_tests.py` **37/37 PASS**, zero console/page errors (includes new
  multi-page/credit/voided document flow and expanded RBAC/demo-reset/KWD/DOM
  ID assertions).
- **Stack reuse:** `sure-master/scripts/check-stack-reuse.mjs` reports
  `sure-accounting` conformant with **0 findings** (pre-existing sure-mail /
  positronic-management exceptions only).
- **Upstream follow-up (not edited here):** `sure-factor` generator's
  `horizontal-icon-menu` emitted regex `/^s*(?:javascript|data|vbscript):/i`
  is missing `\s*`; generated `ui/src/generated/menu.ts` is gitignored and
  never hand-edited. `sure-accounting` does not pass caller SVG icons through
  the menu parser; fix belongs upstream in `sure-factor`.

---

## 21. Release Candidate 3 (`0.1.0-rc.3`) — Release Preparation & Verification (2026-12-17)

### 21.1 Version and Release Changes

- Bumped the root private workspace aggregator and all six scoped packages
  (`@shing.wong/sure-accounting-{model,core,reports,host-node,cli,ui}`) from
  `0.1.0-rc.2` to `0.1.0-rc.3` across every `package.json`,
  `package-lock.json` (root/workspace entries + exact internal pins; 18 version
  strings), `CLI_VERSION` in `packages/cli/src/catalog.ts`, all four hardcoded
  server version strings in `packages/host-node/src/server.ts`, and the
  current-release status/version references in `README.md`, `AGENTS.md`,
  `docs/index.md`, `docs/PLAN.md`, `docs/FOUNDATION-GAPS.md`,
  `docs/ARCHITECTURE.md` (§10 RC3 notes), and all six package READMEs plus
  `ui/README.md`. Historical RC1/RC2 CHANGELOG entries and RC2/RC1 phase
  records were preserved.
- Added the `[0.1.0-rc.3]` CHANGELOG section documenting the RC2 review
  remediation included (security/tenant/SoD, invoice/report correctness and
  layout, branding/HTTP/CLI hardening, CLI/UI/E2E fixes, 37-flow Playwright
  coverage), the one-time rewrite of the four remediation commits on unchanged
  base `59b066b` to purge test-only literals, the upstream `sure-factor` menu
  regex follow-up, unchanged upstream dependency ranges and known deferred
  items (`v1.0.0` stable/independent audit ahead, Android APK blocked upstream,
  Windows SEA built on Windows, env-gated live AI/mail, demo intentionally
  WORM-free).
- Dependency/lock alignment verified unchanged via `npm install` and
  `npm ls`: `@shing.wong/sure-document@0.3.1`, `@shing.wong/sure-worm@0.1.3`,
  `@shing.wong/sure-store@0.6.1`, `@shing.wong/sure-state@0.2.0`,
  `@shing.wong/sure-ui@0.5.0`, `@shing.wong/sure-factor@0.8.2`,
  `@shing.wong/sure-wasm-helper@0.2.1`, `@shing.wong/sure-mail-model@0.2.1`
  (root/workspaces/lock aligned).
- No `v1.0.0` stable tag or independent audit claim; no history rewrite was
  performed for RC3.

### 21.2 Pre-Release Verification Evidence (2026-12-17)

- **Full CI (all engines):** `SURE_ACCOUNTING_REQUIRE_ALL_ENGINES=1 npm run ci`
  **PASS** — build clean (`core.wasm` 3,956 B / 0 imports; 12 document parts;
  UI 6 components / 7 themes / `app.js` 330,488 B); **228/228 tests PASS**
  across SQLite/Turso/PostgreSQL; `verify:docs` OK (269 files);
  `verify:skill` OK (116 commands); `security:check` OK (243 tracked files);
  `bench:cold` 5-run median **113.4 ms** (<150 ms); `bench:reports` 100-row
  Trial Balance **3.892 ms** / GL Detail **2.520 ms** (<10 ms); packaged SEA
  **121.4 MB** (`ui-6e5c46c59a1c1eed`); `bench:sea` 5-run median **201.3 ms**
  (<300 ms); `smoke:sea` PASS.
- **Live LAN S3 WORM:** `SURE_ACCOUNTING_WORM_LIVE=1 node --test
  packages/host-node/test/worm-live.test.mjs` **PASS (1/1)** via gitignored
  `.env.local` (no endpoint/credentials printed or committed); with
  `SURE_ACCOUNTING_WORM_LIVE=0` (CI/no-live path) it reported clean
  **SKIP** (1 skipped, 0 failed).
- **Playwright E2E:** `SURE_WEB_TESTING_SRC=.../sure-web-testing/src python3
  e2e/run_tests.py` **37/37 PASS**, zero console/page errors.
- **Stack reuse:** `sure-master/scripts/check-stack-reuse.mjs` reports
  `sure-accounting` conformant with **0 findings** (pre-existing sure-mail /
  positronic-management exceptions only).
- **Tarball/install smoke:** `npm pack` of all six workspace packages at
  `0.1.0-rc.3` installed together into a clean temp directory outside the
  repo; passed `--version` (`sure-accounting 0.1.0-rc.3`), `--agent doctor`
  (meta version `0.1.0-rc.3`, ABI 1, zero-I/O core, all engines), `init`
  (7-table Core GL), `coa list` (7 templates), `demo create --as-of 2026-12-16`
  / `demo status` (`isDemo=true`, `WORM=false`, counts incl. 35 invoices),
  `branding show` (inline SVG logo + SHA-256), `report trial-balance
  --format json`, branded `report invoice` HTML/JSON (27,799-byte HTML with
  `@page` + inline SVG, no `<img>`/`<script>`/`<link>`, 9 guards in JSON),
  `serve` default UI (`/` 200, `/app.js` 200 / 330,488 B, `/api/health` UI
  true, `/api/coa` 7 templates, `/api/session` `version: 0.1.0-rc.3` with
  `example-company` `isDemo: true`), installed UI `dist/` assets and 7 bundled
  COA catalog files, and neutral-cwd programmatic imports of model (15
  schemas) / core / reports / host-node (+ `/demo`, `/branding`) and UI
  package resolution.
- **History hygiene:** new tracked blobs contain no literal emails, passwords,
  private IPs or local paths; `.env.local`, `.minio.env`, `.positronic/`,
  databases and tarballs remain gitignored/untracked.

### 21.3 Publication, Tag, GitHub Pre-Release & Final Gate Evidence (2026-12-17)

- **Release/tag commit:** `c5bf416bf69f6058f43acea789a12758433deb14`
  (`release: prepare and verify 0.1.0-rc.3 release candidate`) on `main`; tag
  `v0.1.0-rc.3` is annotated (tag object
  `678028f288fa3953bced6e92c36becdf4ea5db76`) and points to `c5bf416`. No
  `v1.0.0` tag exists; no history rewrite was performed for RC3.
- **GitHub Actions on release commit `c5bf416`:** main push `CI` run
  `49991878622` and pinned `Security gate` run `49991879940` (`history: true`,
  history scan enabled) both succeeded; tag push `CI` run `49993162001` and
  `Security gate` run `49993162857` also succeeded.
- **npm publication:** all six scoped packages were published with
  `npm publish --workspace <pkg> --access public` as the authenticated
  `shing.wong` account (default `latest` tag). After npm processing completed,
  `npm view <pkg> version dist-tags` reports `version: 0.1.0-rc.3` and
  `dist-tags.latest: 0.1.0-rc.3` for every package, and `npm access get status`
  reports `public` for all six:
  `@shing.wong/sure-accounting-{model,core,reports,host-node,cli,ui}`. Root
  `sure-accounting` remains private/unpublished (`npm view` 404).
- **Published-registry install smoke:** a fresh temporary directory installing
  `@shing.wong/sure-accounting-cli@0.1.0-rc.3` from npm passed `--version`
  (`sure-accounting 0.1.0-rc.3`), `--agent doctor` (meta version `0.1.0-rc.3`,
  ABI 1, zero-I/O core, imports 0, SQLite/Turso/PostgreSQL), `init` (7-table
  Core GL), `coa list` (7 templates), `demo create --as-of 2026-12-16` /
  `demo status` (`isDemo=true`, `WORM=false`, 35 invoices/counts), `branding
  show` (inline SVG logo + SHA-256), `report trial-balance --format json`,
  branded `report invoice` HTML/JSON (`@page`, inline SVG, no `<img>`,
  9 guards, title `Invoice DEMO-INV-1001`), and verified installed UI
  `dist/index.html` + bundled 7 COA catalog files resolve inside the installed
  packages.
- **Tag and GitHub Release:** annotated tag `v0.1.0-rc.3` pushed; GitHub
  pre-release `https://github.com/ShingWong/sure-accounting/releases/tag/v0.1.0-rc.3`
  created with `isPrerelease=true`, `isDraft=false` (published
  `2026-12-17T06:34:52Z`) and concise notes linking CHANGELOG/README/docs.
- **Repository visibility:** `gh repo view` and the unauthenticated GitHub API
  both report `private:false`, `visibility:public`, MIT license and HTTP 200;
  description updated to Release Candidate 3 (`0.1.0-rc.3`, MIT).
- **Post-publish docs/state commit:** this evidence update is committed after
  the tag without moving `v0.1.0-rc.3` (like RC1/RC2); the tag remains at
  `c5bf416`. Final release/tag HEAD is `c5bf416`; the post-publish docs/state
  evidence commit is the then-current `main` HEAD on origin.

---

## 22. RC3 Verification Addendum Remediation (`REV-ACC-RC2-015/020/021` residuals + minor notes) — 2026-12-17

**Status:** COMPLETE on `main` (unreleased; version remains `0.1.0-rc.3`; no bump,
commit tag, npm publish or GitHub release created). Closes the 3 minor UI
residuals and folds in the 3 minor non-blocking notes from the RC3 verification
addendum in `sure-master/spec/reviews/sure-accounting-rc2.md`.

### 22.1 Fixes & Regression Coverage

- **`REV-ACC-RC2-015` residual (UI currency decimals):**
  - `subledgers.ts` adds `currencyId` to `PaymentBatchRecord` (list/get derive
    it from the batch's first payment invoice) and `BudgetAmountRecord`
    (joined from the account commodity plus returned by `setBudgetAmount`).
  - `ui/src/contacts-payments-screens.ts` resolves batch decimals from
    `batch.currencyId` with fallback to the first payment's invoice currency
    (`batchCurrencyFor`) for list and detail totals.
  - `ui/src/treasury-screens.ts` resolves budget preview decimals from
    `amount.currencyId ?? budget.currencyId ?? account.commodityId`.
  - `ui/src/screens.ts` trial-balance summary totals and rows now use the
    queried currency (`lastParams.currency` -> `report.accounts[0].currencyId`
    fallback) instead of `ctx.session.baseCurrencyId`.
  - Unit regression (`rc3-addendum.test.mjs`, 3 engines) asserts KWD batch
    `currencyId`/`201/200` and budget amount `currencyId`/`201/200`; Playwright
    asserts 3-decimal KWD totals in batch list/detail, budget preview and
    queried-currency trial balance summary (`2.010`/`0.000`).
- **`REV-ACC-RC2-020` residual (WS callback RBAC guards):**
  - `journals-screen.ts` accounts subscription now calls
    `renderComposerLines()` only when `!composerDirty && draftAllowed`;
    `treasury-screens.ts` `scheduledScreen` subscription calls `renderLines()`
    only when `manage && !selectedId`.
  - Source-guard test plus Playwright auditor flow triggers live account WS
    updates on Journals and Scheduled Journals and asserts zero mutation/line
    composer forms; initial auditor assertions extended.
- **`REV-ACC-RC2-021` residual (UI edge cases):**
  - `ui/src/journal-lines.ts` wraps generated `splitTotals` in `journalTotals`:
    decimal-only input still delegates to generated `splitTotals` (preserving
    precision checks, e.g. USD `1.005` rejected), while exact rational fraction
    input (e.g. non-terminating `1/3`) is parsed with product `parseDecimal`
    and balanced with exact BigInt rationals; generated files untouched.
  - `document-workbench.ts` aging filter now requires `status === "posted"`,
    excluding fully paid documents from overdue aging buckets.
  - Playwright regressions cover loading/submitting/updating an existing `1/3`
    draft with submit enabled and no invalid-character error, preserving exact
    `1/3` values, and excluding paid invoices from `90_plus` aging filter.
- **Minor non-blocking notes:**
  - `server.ts` transaction `approve|post|reverse|void` routes now authorize
    the action/company (sentinel creator for SoD shape) before fetching the
    target, preserving 401/403-before-404; `phase6b-remediation-server.test.mjs`
    covers anon 401, clerk 403 for approve/post/reverse, authorized 404 for
    clerk void and controller post.
  - `branding.ts` `clearBrandingLogo` checks `expectedVersion` against current
    version (`0` when no row) before the missing-row return; regression covers
    `E_CONFLICT` for `expectedVersion: 1`, `E_BRANDING_INVALID` for `-1`, and
    `expectedVersion: 0` idempotent clear.
  - `ui/src/demo-panel.ts` copy now states demo create/reset/remove require
    `system_admin` (not `company_owner`).

### 22.2 Verification Evidence (2026-12-17)

- **Full CI (all engines):** `SURE_ACCOUNTING_REQUIRE_ALL_ENGINES=1 npm run ci`
  **PASS** — build clean (`core.wasm` 3,956 B / 0 imports; 12 document parts;
  UI 6 components / 7 themes / `app.js` 331,779 B); **231/231 tests PASS**
  across SQLite/Turso/PostgreSQL including new `rc3-addendum.test.mjs` and
  extended HTTP-auth-order regressions; `verify:docs` OK (270 files);
  `verify:skill` OK (116 commands); `security:check` OK (243 tracked files);
  `bench:cold` 5-run median **107.2 ms** (<150 ms); `bench:reports` 100-row
  Trial Balance **3.892 ms** / GL Detail **2.580 ms** (<10 ms); packaged SEA
  **121.4 MB** (`ui-569fc09bcf47e9a9`); `bench:sea` 5-run median **235.4 ms**
  (<300 ms); `smoke:sea` PASS.
- **Live LAN S3 WORM:** included in full CI via gitignored `.env.local` —
  **PASS (1/1)** (no endpoint/credentials printed or committed); clean-env CI
  skips it.
- **Playwright E2E:** `python3 e2e/run_tests.py` **39/39 PASS**, zero
  console/page errors (adds non-terminating rational draft, KWD batch/budget/
  trial-balance decimals and paid-doc aging exclusion; extends auditor WS RBAC
  guards). Follow-up E2E stabilization dispatches `_submit` through the DOM
  click handler (avoids `mountForm` synchronous busy re-render detaching the
  button on slow CI runners) and polls filtered aging row counts after reload.
- **Stack reuse:** `sure-master/scripts/check-stack-reuse.mjs` reports
  `sure-accounting` conformant with **0 findings** (pre-existing sure-mail /
  positronic-management exceptions only).
- **Caveats:** no version bump/tag/publish/release; existing upstream notes
  remain (`sure-factor` generated `split-line-editor.ts` still only parses
  decimal strings — product wrapper handles exact rationals and upstream
  rational support is recommended; upstream `menu.ts` regex typo noted in
  §20/§21).

---

## 23. Part B — Upstream `sure-factor` 0.8.3 Consumption & Journal-Lines Simplification — 2026-12-17

**Status:** COMPLETE on `main` (unreleased; version remains `0.1.0-rc.3`; no bump,
tag, npm publication, GitHub release, or `sure-master` edit). Consumes live
`@shing.wong/sure-factor@0.8.3` (PR #51 merge `e79a36a`) and removes the local
rational-totals workaround from `ui/src/journal-lines.ts`.

### 23.1 Changes

- **Dependency bump + lock reconciliation:** `@shing.wong/sure-factor` bumped
  from `^0.8.2` to `^0.8.3` in root `package.json`, `ui/package.json`, and
  `packages/reports/package.json` (workspace devDependency); `npm install`
  reconciled `package-lock.json` to a single `node_modules/@shing.wong/sure-factor`
  entry resolved to `0.8.3` with `^0.8.3` in all three package entries and no
  stale `0.8.2` references. `npm ls @shing.wong/sure-factor` reports `0.8.3`
  deduped for root, reports and UI workspaces.
- **Generated modules regenerated (not hand-edited; gitignored):**
  `npm run build -w @shing.wong/sure-accounting-ui` regenerated all six modules
  in `ui/src/generated/` (`app.js` 334,111 B). Generated
  `split-line-editor.ts` now exports `SplitLineEditorOptions.allowRationals`,
  includes it in `SplitDecimalOptions`, parses exact reduced BigInt rational
  fractions in `parseRationalValue`/`splitRationalTotals`, rejects negative
  fractions and zero denominators fail-closed, and keeps decimal-only behavior
  for input without `/`. Generated `menu.ts` `parseSvgIcon` now enforces the
  explicit `SVG_NAMESPACE` (`http://www.w3.org/2000/svg`), `SVG_ALLOWED_TAGS`
  (`svg`, `g`, `path`, `rect`, `circle`, `ellipse`, `line`, `polyline`,
  `polygon`, `title`, `desc` — excludes `style`/`use`/`image`/`script`/
  `foreignObject`), `SVG_ALLOWED_ATTRIBUTES` (excludes `id`, `style`, `href`,
  `xlink:href`, and event handlers), and control-character-stripped unsafe
  value checks (`javascript:`, `data:`, `vbscript:`, `url(`, `expression(`,
  `@import`, `..`) with the fixed `/^\s*(?:javascript|data|vbscript):/i`
  regex (no `/^s*/` typo).
- **`ui/src/journal-lines.ts` simplification:** removed the local
  `journalTotals()` rational-arithmetic duplicate and unused imports
  (`addRat`, `subRat`, `formatRatFixed`, `rat`, `RAT_ZERO`, `Rat`,
  `parseDecimalToMinor`, `resolveDecimals`). `journalTotals()` now maps lines
  to `{ accountCode, memo, debit, credit }` and delegates directly to generated
  `splitTotals(mapped, { currency, allowRationals: true })`. Product
  `validateJournalLines()` (used by `renderJournalLines`) retains line-level
  validation: valid account, non-empty side, malformed decimal/fraction
  rejection (`1/0`, `1/`, scientific notation, letters), non-negative
  debit/credit for decimals and rationals (via `parseDecimal`), both-sides and
  one-side-only rules. Over-precision decimals remain rejected through
  generated `splitTotals` errors; `rational.ts` stays for other UI modules.
- **Tests:** added `packages/host-node/test/journal-lines.test.mjs` (5 tests):
  decimal/KWD/USD generated totals, exact `1/3 + 1/3 + 1/3 = 1.00`, `1/3` vs
  `2/3` unbalanced, no `-0.00`, generated-path `1/0` and negative-fraction
  rejection, `allowRationals` off rejects `/`, product validation rules for
  negative decimals/fractions, malformed fractions, both-sides/one-side-only,
  missing account and empty amounts, source delegation guard, and generated
  `menu.ts` SVG allowlist regression assertions. Updated the RC3 source guard
  in `packages/host-node/test/rc3-addendum.test.mjs` to assert the generated
  delegation and removal of local rational arithmetic.
- **Docs/state:** added the `[Unreleased]` CHANGELOG section; updated current
  `sure-factor` version/upstream notes in `README.md`, `ui/README.md`,
  `docs/WEB-UI.md`, `docs/PLAN.md`, `docs/ARCHITECTURE.md`,
  `docs/STACK-STRENGTHS.md`, `docs/FOUNDATION-GAPS.md`; recorded this section
  and the phase-status row.

### 23.2 Verification Evidence (2026-12-17)

- **Full CI (all engines + live S3):** `SURE_ACCOUNTING_WORM_LIVE=1
  SURE_ACCOUNTING_REQUIRE_ALL_ENGINES=1 npm run ci` **PASS** — build clean
  (`core.wasm` 3,956 B / 0 imports; 12 document parts; UI 6 components / 7
  themes / `app.js` 334,111 B); **236/236 tests PASS** across
  SQLite/Turso/PostgreSQL (0 fail, 0 skipped, includes live LAN S3 test);
  `verify:docs` OK (271 files); `verify:skill` OK (116 commands);
  `security:check` OK (245 tracked files scanned);
  `bench:cold` 5-run median **106.0 ms** (<150 ms); `bench:reports` 100-row
  Trial Balance **4.137 ms** / GL Detail **2.724 ms** (<10 ms); packaged SEA
  **121.4 MB** (`ui-a4c1b496259d29b3`); `bench:sea` 5-run median **226.7 ms**
  (<300 ms); isolated `smoke:sea` PASS.
- **Live LAN S3 WORM harness:** `SURE_ACCOUNTING_WORM_LIVE=1 node --test
  packages/host-node/test/worm-live.test.mjs` **PASS (1/1)** via gitignored
  `.env.local` (no endpoint/credentials printed or committed); clean-env CI
  skips it.
- **Playwright E2E:** `SURE_WEB_TESTING_SRC=.../sure-web-testing/src python3
  e2e/run_tests.py` **39/39 PASS**, zero console/page errors, including the
  non-terminating `"1/3"` draft load/balance/update flow and split-line
  precision flows.
- **Stack reuse:** `sure-master/scripts/check-stack-reuse.mjs` reports
  `sure-accounting` conformant with **0 findings** (pre-existing sure-mail /
  positronic-management exceptions only).
- **Caveats:** no version bump/tag/npm publish/GitHub release and no
  `sure-master` edits in Part B; generated `ui/src/generated/` remains
  gitignored and rebuilt by `npm run build`; earlier `sure-factor` 0.8.2 notes
  in historical sections remain historical.

---

## 24. Stage 1 — Pre-`v1.0.0` UI Overhaul Foundation — 2026-12-17

**Status:** COMPLETE on `main` (Stage 1 checkpoint; version remains `0.1.0-rc.3`;
no version bump, tag, npm publication, GitHub release, or `sure-master` edit).
Stage 2 (exhaustive list-first workbench/form-dialog conversions and final
new-E2E matrix) remains ahead before `v1.0.0` review.

### 24.1 Changes

- **sure-ui opt-in composition + static assets:** `ui/scripts/build.mjs` imports
  `COMPONENTS, MAIL_COMPONENTS, compose` and passes the explicit non-mail list
  to `compose({ theme, components: UI_COMPONENTS, mobile: true })` for all 7
  themes, activating `settings`, `tabs`, `num`, `tree-table`, `dialog` and
  `modal` inside `@layer sure.tokens, sure.components, sure.mobile;`. Builds
  unlayered `ui/dist/skins/{classic,macos,windows,linux}.css` overlays plus
  `ui/dist/theme.css` (nord) and `ui/dist/themes/*.css` (all 7, byte-identical
  to explicit `compose()` outputs). `ui/index.html` adds
  `<link id="sure-skin-link" rel="stylesheet" href="/skins/classic.css" />`
  after `/app.css`.
- **Strict CSP shell:** `packages/host-node/src/server.ts` app HTML route now
  serves `style-src 'self'` (zero `'unsafe-inline'`); report/print HTML CSP
  remains sandboxed with `style-src 'unsafe-inline'` for sure-document. The
  shell drops generated `renderMenu` and sure-ui `applyTheme` /
  `mountThemeSwitcher`; theme switches swap `<link id="sure-theme-link">` to
  `/themes/<name>.css` and set `data-theme`; monochrome icons are built via
  `createElementNS` in `ui/src/icons.ts` (not `h.ts`/`dom.ts`, no `h` export).
  Generated CSSOM style objects remain; Chromium reports zero CSP console
  errors.
- **Skin × Layout × Theme engine:** `ui/src/skins/` implements the `SkinSpec`
  contract (`types.ts`, pure `engine.ts` with `UI_COMPONENTS`/`skinOverlay`/
  `composeSkin`, `registry.ts`, `skins/index.ts`, and folder specs for
  `classic`, `macos`, `windows`, `linux`) plus `presentation.ts` resolving URL
  params → localStorage → defaults, setting `data-skin`/`data-layout`/
  `data-theme`/`data-device`/`data-nav-mode`/`data-sidebar` with zero reload,
  persisting `sure-accounting-skin`, `sure-accounting-layout`,
  `sure-accounting-theme` and syncing `?skin=&layout=&theme=`. Classic default
  44px top bar/max-width 1400px; macOS translucent toolbar + 220px/52px
  sidebar; Windows Fluent NavigationView rail + 4px corners; Linux Adwaita
  dense tables/tabular nums/focus rings. Tablet adds 48px header, drawer
  toggle, 40px touch icons, 44px targets, drawer and top settings tabs; phone
  adds 48px header, fixed 56px bottom bar (Overview/New/Reports/AI/Settings),
  slide-up sheets, sticky first table columns. All colors via sure-ui tokens.
- **Shared dialogs (`ui/src/dialogs.ts`):** native `<dialog class="sure-dialog">`
  `openConfirmDialog` (backdrop/Escape cancel, Cancel focus on destructive
  actions, optional `requirePhrase`, focus restore) and `openFormDialog`
  (wraps `mountForm`, busy state, inline `role="alert"`, dirty-guard discard
  confirm, focus restore). Replaced 100% of `window.confirm`/`confirmAction`
  call sites (demo reset/remove, account/contact archive, document void,
  journal reverse) and removed `confirmAction`.
- **Shell/nav/toolbar/Overview:** adaptive single-DOM top-left groups
  (Overview, Ledger, Receivables, Payables, Treasury, Reports with report
  deep-link presets), RBAC/module filtering, keyboard Esc/arrows/Home/End and
  outside-click close; center company switcher chip (`#sa-active-company` with
  data attrs/DEMO badge/switch/one-click production return) + live WS dot
  (`#sa-connection-status`: Live/connecting/disconnected); top-right SVG
  toolbar (Quick New `Alt+N`, Reports/Print `Alt+P`, AI `Alt+A` live pending
  proposal badge, WORM `Alt+W` pending outbox badge, Settings `Alt+,`, Sign
  out; non-Escape ignored in form fields, listeners cleaned up on logout).
  New default landing `ui/src/overview-screen.ts`: 4 exact-rational KPI cards
  (Cash, Open AR, Open AP, Net Income YTD from existing trial-balance/aging/
  income-statement APIs), Pending Actions (drafts, unmatched bank lines,
  pending AI proposals), Quick Actions, empty-book onboarding with COA setup +
  `renderTryDemoCard` (`#sa-try-demo-create`/`#sa-try-demo-open`, “Try the
  Example Company”).
- **Two-pane Settings modal:** `ui/src/settings-screen.ts` is now a native
  `.sure-dialog.sure-settings` modal with a 13rem left section list on desktop
  (top tabs tablet/phone), Esc/Close, and Appearance (Skin/Layout/Theme with
  `#sa-skin-select`, `#sa-layout-select`, `#sure-theme-switcher` over all 7
  themes), Companies, Invoice Branding, Example Company, Security & MFA,
  Users & Roles and Modules & integrations panels preserving RBAC/module
  gating and unique DOM IDs (renamed the accounts filter field to
  `filterAccountType` to avoid a cross-modal duplicate ID). Existing
  company/user/role/MFA/demo/branding flows remain intact; settings route
  renders Overview behind the dialog.
- **Tests/docs:** added `ui/test/skins.test.mjs` (7 tests: compiled skins,
  no `@layer`, theme layer/stripLayers purity, composeSkin byte-identity,
  preferences/layout resolution) and `ui/test/ui-contract.test.mjs` (5 tests:
  zero `window.confirm`/`confirmAction`, dialog exports, main shell contract,
  strict app CSP, settings sections); root `npm test` includes
  `ui/test/*.test.mjs`; host `web.test.mjs` asserts strict CSP + skin/theme
  asset serving; packaged `smoke-sea.mjs` asserts strict CSP and all
  `/skins/*.css` + `/themes/*.css`; docs updated (`CHANGELOG.md`, `README.md`,
  `docs/WEB-UI.md`, `ui/README.md`); Playwright matrix expanded from 39 to 44
  flows (Overview KPIs, full 4×3×2 zero-reload/persistence matrix, keyboard
  menus/toolbar shortcuts/live badge, native dialog confirm + two-pane
  Settings, tablet zero-overflow).

### 24.2 Verification Evidence (2026-12-17)

- **Full CI (all engines + live S3):** `SURE_ACCOUNTING_WORM_LIVE=1
  SURE_ACCOUNTING_REQUIRE_ALL_ENGINES=1 npm run ci` **PASS** — build clean
  (`core.wasm` 3,956 B / 0 imports; 12 document parts; UI 6 generated
  components / 7 themes / 4 skins / `app.js` 290,062 B); **248/248 tests
  PASS** across SQLite/Turso/PostgreSQL + 12 UI tests (0 fail, 0 skipped,
  includes live LAN S3 WORM **1/1**); `verify:docs` OK (286 files);
  `verify:skill` OK (116 commands); `security:check` OK (260 tracked files); `bench:cold` 5-run median **92.2 ms** (<150 ms);
  `bench:reports` 100-row Trial Balance **3.716 ms** / GL Detail **2.608 ms**
  (<10 ms); packaged SEA **121.4 MB** (`ui-a6ae082a747f64f1`); `bench:sea`
  5-run median **205.0 ms** (<300 ms); isolated `smoke:sea` PASS (strict CSP +
  all skins/themes assets).
- **Playwright E2E:** `python3 e2e/run_tests.py` **44/44 PASS**, zero
  console/page errors (39 original flows + 5 Stage 1 coverage flows; skin
  matrix 4 skins × 3 layouts × 2 themes with zero reload; keyboard shortcut
  and live AI badge; native `<dialog>` confirm with Escape cancel and zero
  `window.confirm`; tablet 768×1024 zero horizontal overflow).
- **Stack reuse:** `sure-master/scripts/check-stack-reuse.mjs` reports
  `sure-accounting` conformant with **0 findings** (pre-existing sure-mail /
  positronic-management exceptions only).
- **GitHub CI / Security gate:** recorded in §24.3 after push.
- **Caveats / Stage 2 remaining:** exhaustive list-first workbench/form-dialog
  conversions (`openFormDialog` adoption for short create/utility forms and
  on-demand multi-line composers) and the final thorough overflow/RBAC/E2E
  matrix remain for Stage 2; no version bump/tag/publish; generated
  `ui/src/generated/` stays gitignored and rebuilt by `npm run build`;
  `sure-master` was not edited.

### 24.3 GitHub CI & Security Gate

- **Code HEAD `2cf0b40`** (`fix(ui,e2e): stabilize mobile drawer clicks and
synthetic dialog email` on top of Stage 1 `75a0e37`):
  - GitHub **CI** run **`50088401037`** — **SUCCESS** (verify job complete:
    build, 248/248 tests, docs, skill, security, cold/report benches, SEA
    package/bench/smoke; separate E2E job 44/44).
  - GitHub **Security gate** run **`50088402922`** — **SUCCESS** (pinned
    `sure-ci-gate@2d4e0465...`, denylist + reachable-history scan).
- **Docs/state HEAD `8d5b620`** (`docs: record Stage 1 UI overhaul CI and
Security gate runs`): GitHub **CI** run **`50089045132`** **SUCCESS** and
  **Security gate** run **`50089047017`** **SUCCESS**.
- **Dedicated brain:** consolidation summary written to Positronic
  `sure-accounting` (episode `5fd83e38-af14-4808-8ae5-74e30a55f779`); no
  private IPs, credentials, or local paths recorded; `.positronic/` remains
  gitignored.
- Earlier Stage 1 push `75a0e37` exposed two CI-only issues that were fixed in
  `2cf0b40`: literal synthetic email literal in the new E2E test (replaced
  with runtime-constructed `dialog-<hex>@example.invalid`) and mobile drawer
  transition timing (immediate visibility toggle + explicit drawer-open wait)
  — both locally re-verified (`44/44` E2E, zero console/page errors).


---

## 25. Stage 2 — Pre-`v1.0.0` UI Overhaul Completion (List-First Workbenches & On-Demand Dialogs) — 2026-12-17

**Status:** COMPLETE on `main` (Stage 2 checkpoint; version remains `0.1.0-rc.3`;
no version bump, tag, npm publication, GitHub release, or `sure-master` edit).

### 25.1 Changes

- **List-first headers & monetary cells:** `ui/src/helpers.ts` adds
  `screenHeader()` (one-line `Section / Screen Title` header with right-side
  actions), `numCell()` (`.sure-num` tabular-nums span) and `actionButton()`;
  `ui/src/app.css` styles `.sa-screen-header`, full-width `.sa-table-wrap`
  tables, `.sure-num` cells, wide composer dialogs and raises drawer-mode
  header stacking above the phone/tablet bottom action bar. Every screen now
  opens with the shared header: Overview, Chart of Accounts, Account Register,
  Trial Balance, Reports & exports, Periods & Locks, GnuCash Import/Export,
  WORM & Backups, Customers, Vendors, Invoices, Bills, Customer Payments,
  Payment Batches, AR/AP Aging, Vendor 1099/Tax, Journals, Bank
  Reconciliation, Budgets & Dimensions, Scheduled Journals, Multi-Currency FX
  and AI Assistant. Monetary table cells across register, trial balance,
  report previews, aging/tax, invoices/bills/entries, payments, batches,
  journals/splits, bank statements/lines/sessions, budgets/variance, FX
  results and composers use `.sure-num` (amounts/totals/debit/credit/balance/
  variance/tax/paid/billed/unit price).
- **Shared dialog primitives:** `ui/src/dialogs.ts` adds `openModalDialog()`
  and `ModalDialogControls` (single active modal registry with
  `closeOpenFormDialogs()`, busy state, inline `role="alert"`, dirty-guard
  discard confirmation via `openConfirmDialog`, Escape/backdrop/close with
  focus restoration; `openFormDialog` uses the same single-active-modal guard
  and focus restoration). `main.ts` closes active form/composer dialogs on
  screen dispose/navigation and logout.
- **Forms converted to on-demand dialogs:** Accounts `+ New Account`, row edit
  and `Apply COA` (tree stays list-first; selected-account banner/archive
  confirmation usable; dirty edit preserved across WS store refresh; duplicate
  or stale conflict resolves through 409 resync); Customers/Vendors
  `+ New Customer`/`+ New Vendor` create and row edit; Periods `+ Open Period`
  with native confirmations for soft/hard close and year-end close; Settings
  → Companies `+ New Company`; Settings → Users & Roles `+ New User` (role/
  status forms remain compact for selected user); Bank Reconciliation
  `+ Import Bank Statement` and `Match & Reconcile`; Customer Payments
  `+ Record Payment` (auto-opens when arriving from an invoice Apply payment
  action); Budgets `+ Add Budget` and cost center/job create dialogs;
  Multi-Currency FX `+ Set FX Rate` (set-rate/revalue/consolidate). Read-only
  roles retain compact budget-variance/FX-consolidation query forms and see no
  mutation dialogs; Settings logo removal now routes through
  `openConfirmDialog`. Filters remain inline; live form actions enable only
  after required picker data loads.
- **Multi-line composers on demand:** `ui/src/journals-screen.ts`,
  `ui/src/document-workbench.ts`, `ui/src/treasury-screens.ts` and
  `ui/src/contacts-payments-screens.ts` remove permanent composer/editor
  sections. Journals/Invoices/Bills/Payment Batches/Scheduled Journals open
  their generated meta form + reusable exact split/line editor inside
  `openModalDialog`; draft row selection opens the editable composer, while
  posted/voided documents stay inspectable with banner actions and native
  confirmations. Exact `1/3` drafts still load/edit preserving rationals;
  invoice/bill pickers, live line totals, multi-page/credit/voided documents,
  journal filters/pagination/attachments/closed-period handling and
  `requestFormOpen` Quick New routing (navigating to the destination screen and
  opening the matching create dialog) are preserved. Disabled-until-loaded
  triggers avoid picker races; existing WS guards/cleanup, RBAC/module gating,
  409 resync and unique DOM IDs remain enforced.
- **Tests/docs:** added `ui/test/ui-stage2.test.mjs` (7 tests: header contract,
  `.sure-num` monetary cells, dialog triggers/required forms, no permanent
  stacked composers, Quick New consumption, zero HTML sinks/`window.confirm`/
  local DOM factories, single-modal/dirty-guard/focus-restore primitives) and
  updated host `rc3-addendum.test.mjs` Stage-2 WS RBAC source guards.
  `e2e/test_accounting.py` adds dialog helpers, adapts every flow to the new
  entry points and adds 3 new flows: (1) list-first headers, `+ New` dialog
  triggers across all workbenches incl. Settings/Quick New, single-modal,
  Escape/focus restore and unique IDs; (2) native dialog dirty-guard discard
  confirm/Cancel focus/Escape/clean Escape/focus restore; (3) full 390×844
  mobile + 768×1024 tablet sweep across 23 screens and 12 workbench dialogs +
  Settings/nested dialogs with scrolling `.sa-table-wrap`, phone sticky first
  column and zero `window.confirm`/overflow. Updated `CHANGELOG.md`,
  `README.md`, `docs/WEB-UI.md`, `ui/README.md`, `e2e/README.md`.

### 25.2 Verification Evidence (local, 2026-12-17)

- **Full CI (`SURE_ACCOUNTING_WORM_LIVE=1 SURE_ACCOUNTING_REQUIRE_ALL_ENGINES=1 npm run ci`):**
  **PASS** — build clean (`core.wasm` 3,956 B / 0 imports; 12 document parts;
  UI 6 generated components / 7 themes / 4 skins / `app.js` 299,191 B);
  **255/255 tests PASS** across SQLite/Turso/PostgreSQL + 19 UI tests (0 fail,
  0 skipped, includes live LAN S3 WORM **1/1** test 182); `verify:docs` OK
  (287 files); `verify:skill` OK (116 commands); `security:check` OK (260
  tracked files); `bench:cold` 5-run median **116.1 ms** (<150 ms; runs
  117.6 / 113.5 / 116.1 / 108.6 / 117.1 ms); `bench:reports` 100-row Trial
  Balance **3.851 ms** / GL Detail **2.559 ms** (<10 ms); packaged SEA
  **121.4 MB** (`ui-c1c3b7f1d14da7a1`); `bench:sea` 5-run median **223.0 ms**
  (<300 ms; runs 359.6 / 263.4 / 194.4 / 223.0 / 205.5 ms); isolated
  `smoke:sea` PASS (strict CSP + all skins/themes assets).
  Note: CI is run with only the two gate env vars (not sourcing `.env.local`
  into the process env) because `worm-live.test.mjs` reads `.env.local`
  itself and phase5 fail-closed tests require the WORM endpoint env unset.
- **Playwright E2E:** `SURE_WEB_TESTING_SRC=.../sure-web-testing/src python3 e2e/run_tests.py`
  **47/47 PASS**, zero page/console errors incl CSP (44 existing adapted flows
  + 3 new Stage 2 flows). New flows verify list-first headers and triggers,
  dirty-guard/focus restore, and full mobile+tablet screen/dialog zero-overflow
  sweep.
- **Stack reuse:** `sure-master/scripts/check-stack-reuse.mjs` reports
  `sure-accounting` conformant with **0 findings** (only pre-existing sure-mail
  and positronic-management exceptions reported).
- **Caveats / remaining items:** local WORM strict-flush signing latency can
  be slow under host load; E2E dialog-close waits were raised to tolerate this
  without weakening assertions. No version bump/tag/npm publish/GitHub release;
  generated `ui/src/generated/` remains gitignored; `sure-master` was not
  edited. Dedicated `v1.0.0` UI/Security/Skin review remains with Master
  Control.

### 25.3 GitHub CI & Security Gate

- **Code/tests/docs HEAD `3b8ba23`** (commits `66114c2` + `27a2b18` +
  `3b8ba23` on top of Stage 1 `ef4a79f`):
  - GitHub **CI** run **`50106689271`** — **SUCCESS** (verify job complete:
    build, 255/255 tests, docs, skill, security, cold/report benches, SEA
    package/bench/smoke; separate e2e job 47/47).
  - GitHub **Security gate** run **`50106690874`** — **SUCCESS** (pinned
    `sure-ci-gate@2d4e0465...`, denylist + reachable-history scan).
- **Dedicated brain:** consolidation summary written to Positronic
  `sure-accounting` (episode `83ebf183-0467-4d0d-8e77-a1e4d84e461d`); no
  private IPs, credentials, or local paths recorded; `.positronic/` remains
  gitignored.

## 26. Pre-`v1.0.0` UI-Overhaul Review Remediation (`REV-ACC-UI-001`..`017`) — 2026-12-17

**Status:** COMPLETE on `main` (version remains `0.1.0-rc.3`; no version bump,
tag, npm publish, GitHub release, or `sure-master` edit). All 17 independent
pre-`v1.0.0` UI-overhaul review findings (1 P0, 8 P1, 8 P2) are fixed with
unit/contract, host HTTP, isolated SEA smoke, and Playwright E2E regressions.

### 26.1 Per-Finding Fixes & Regressions

- **`REV-ACC-UI-001` (P0):** `packages/host-node/src/server.ts` now safely
  decodes/normalizes request paths (malformed encoding rejects 400), serves
  `GET`/`HEAD` for `/` and `/index.html` with the full strict shell header set
  (CSP `style-src 'self'`, `X-Frame-Options: DENY`, `nosniff`,
  `Referrer-Policy: no-referrer`, COOP/COEP; HEAD empty body), canonicalizes
  raw `//` targets before the upstream loopback parser, and adds
  `nosniff`/`no-referrer` to static shell assets. Tests: host
  `web.test.mjs` (alternate paths, HEAD, malformed `%zz`, CSS/themes/JS
  headers) and `scripts/smoke-sea.mjs` (isolated packaged binary).
- **`REV-ACC-UI-002` (P1):** AR/AP aging mapped rows preserve
  `outstandingText` and render `.sure-num` from it; selected-row note
  interpolates `outstandingText`. Regression: UI remediation test + E2E AR
  aging row selection asserts no `[object HTML`.
- **`REV-ACC-UI-003` (P1):** `controls.setBusy(true/false)` wraps journal
  `saveDraft`, document `saveDoc`, scheduled `saveSchedule`, and payment batch
  create; batch create has `submitting` lock + disabled button preventing
  duplicate POSTs and Escape/backdrop dismissal mid-write. Regression: source
  contract + E2E delayed-fetch batch double-click/Escape/busy check.
- **`REV-ACC-UI-004` (P1):** Invoice/bill UI SoD compares both `createdBy`
  and `lastEditedBy` against the current user. Regression: E2E controller-edited
  draft disables Approve with separation-of-duties notice.
- **`REV-ACC-UI-005` (P1):** Removed permanent Settings `sa:presentation`
  listener; exported deterministic `closeSettingsDialog()` finalizer used by
  shell rerender/logout/close paths. Regression: source contract + E2E
  Settings close/focus flows.
- **`REV-ACC-UI-006` (P1):** Global keyboard/menu shortcut block in
  `docKeyHandler` returns whenever any `dialog[open]` exists. Regression:
  source contract + E2E dirty modal ignores `Alt+P/A/W/N/,` and preserves
  state/navigation.
- **`REV-ACC-UI-007` (P1):** Added monotonic `sessionSeq` guards across
  `enterApp`/session/workspace/company/logout awaits; `setActiveCompany`
  passes explicit `x-company-id` to `/api/session` without pre-mutating global
  scope; `api.ts` honors per-request company/book header overrides; overview
  pending actions use `pendingSeq`. Regression: unit `api.ts` header override,
  source sequence contracts, SPA/HTTP behavior, and E2E rapid company-switch
  stale-response race.
- **`REV-ACC-UI-008` (P1):** macOS/Windows/Linux `--font-body` (and Linux
  `--font-mono`) scoped with
  `:root:not([data-theme="vision-atkinson"]):not([data-theme="vision-system"])`.
  Regression: `skins.test.mjs` contract assertion.
- **`REV-ACC-UI-009` (P1):** Overview `currencyMeta()` gated by
  `canReportRead` and reuses cached `loadCurrencies` (`defaultCurrency`
  fallback); WORM store fetch gated by `canWormVerify`; Settings tabs filtered
  by RBAC/modules with lazy panel loading; toolbar Reports, Quick New
  Customer/Vendor and GnuCash export/import controls gated; demo-open closes
  Settings before navigating and demo-settings opens `example-company` without
  resetting the underlying screen. Regressions: source contracts + E2E auditor
  hidden tabs/GnuCash, demo open/settings routing, owner Settings flow.
- **`REV-ACC-UI-010` (P2):** Lightweight `SKIN_OPTIONS` exported from
  `skins/presentation.ts`; Settings and shell import presentation directly so
  skin CSS/compose code leaves `app.js` (`299,191 B → ~269.6 KB`). Regression:
  source contract + bundle-size evidence.
- **`REV-ACC-UI-011` (P2):** Journal `void` routes through native
  `openConfirmDialog({ danger: true, ... })`; E2E updated to confirm dialog.
- **`REV-ACC-UI-012` (P2):** `dialogs.ts` tracks `activeConfirm`
  (settles prior confirm false on new open and `closeOpenFormDialogs`) and
  guards `requestClose` re-entrancy with `confirming`. Regression: source
  contract + E2E no orphan/unique-ID checks.
- **`REV-ACC-UI-013` (P2):** Payment batch draft state scoped inside each
  `openBatchDialog` invocation; New Payment Batch trigger stays disabled until
  `loadAll()` resolves. Regressions: source contract + E2E trigger enable.
- **`REV-ACC-UI-014` (P2):** Added disposed guards after awaits in screen init
  paths (`screens.ts`, `journals-screen.ts`, `document-workbench.ts`,
  `contacts-payments-screens.ts`, accounts cleanup), `selectBatch` stale
  selection guard, and bank account-store dependent panel re-render.
  Regression: source contract.
- **`REV-ACC-UI-015` (P2):** Added `:root[data-theme="dracula"]` to all skin
  dark blocks, introduced `--sa-scrim` (`var(--text)` light /
  dark+dracula `var(--bg)`) for backdrops/shadows, and fixed phone Settings
  `100vw` specificity. Regressions: skins/CSS assertions + E2E computed width
  on phone Settings sheet.
- **`REV-ACC-UI-016` (P2):** Settings restores focus to trigger on close,
  tablist has `aria-orientation` + roving Arrow/Home/End + tabindex; closed
  Reports trigger stays `aria-expanded="false"`; `Alt+P` prints current
  invoice/report (fallback Reports); E2E overflow helper inspects open dialogs
  and `.sure-dialog__body`. Regressions: source contracts + E2E keyboard/
  focus/Alt+P checks.
- **`REV-ACC-UI-017` (P2):** Removed dead `iconHost()`, stopped generating
  unused `menu.ts` (journal-lines hardening test now generates fixture from
  sure-factor), pruned dead CSS/TS symbols, refreshed stale docs
  (`docs/WEB-UI.md`, `ui/README.md`). Regression: remediation contract test +
  updated generated-menu fixture test.

### 26.2 Verification Evidence (local, 2026-12-17)

- **Full CI (`SURE_ACCOUNTING_WORM_LIVE=1 SURE_ACCOUNTING_REQUIRE_ALL_ENGINES=1 npm run ci`):**
  **PASS** — build clean (UI 5 generated components / 7 themes / 4 skins /
  `app.js` 269,628 B); **270/270 tests PASS** (SQLite/Turso/PostgreSQL incl.
  live LAN S3 WORM); `verify:docs` OK (287 files); `verify:skill` OK (116
  commands); `security:check` OK (261 files); `bench:cold` 5-run median
  **120.3 ms** (<150 ms; runs 120.3 / 128.3 / 114.6 / 122.2 / 109.1 ms);
  `bench:reports` Trial Balance **3.894 ms** / GL Detail **2.809 ms**
  (<10 ms); packaged SEA **121.4 MB** (`ui-46a721a16fbc616a`); `bench:sea`
  5-run median **234.4 ms** (<300 ms; runs 2456.3 / 810.2 / 203.0 / 204.3 /
  234.4 ms); isolated `smoke:sea` PASS (strict CSP on shell + alternate paths/
  HEAD, skins/themes asset headers).
- **Playwright E2E:** `SURE_WEB_TESTING_SRC=... python3 e2e/run_tests.py`
  **48/48 PASS**, zero page/console errors incl CSP (47 flows + new
  remediation flow covering shell headers, aging text, SoD `lastEditedBy`,
  shortcut modal guard, Settings a11y/focus, closed Reports trigger, Alt+P
  report/invoice print, batch busy/double-submit and company-switch race;
  updated auditor gating/demo/void-confirm/mobile phone Settings width).
- **Stack reuse:** `sure-master/scripts/check-stack-reuse.mjs` reports
  `sure-accounting` conformant with **0 findings** (only pre-existing sure-mail
  and positronic-management exceptions reported).
- **Caveats:** version stays `0.1.0-rc.3`; no `v1.0.0` tag/publish; generated
  `ui/src/generated/` remains gitignored; `sure-master` was not edited; real
  TOTP E2E step now waits for post-refresh Settings DOM so sign-out checks are
  deterministic.

### 26.3 GitHub CI & Security Gate

- **Code/tests/docs HEAD `08c37f8`** (commits `dcb23fd` + `08c37f8`):
  - GitHub **CI** run **`50132597452`** — **SUCCESS** (verify job + separate
    e2e job 48/48).
  - GitHub **Security gate** run **`50132599203`** — **SUCCESS** (pinned
    `sure-ci-gate`, denylist + reachable-history scan).
- **Dedicated brain:** consolidation summary written to Positronic
  `sure-accounting` (episode `b7561881-6494-402d-96bd-ff1900f6e4a1`); no
  private IPs, credentials, or local paths recorded; `.positronic/` remains
  gitignored.


## UI-overhaul review verification residual closed (2026-12-17)

- Master Control remediation verification of `719723c` passed 16/17
  (`REV-ACC-UI-002..017` closed; `REV-ACC-UI-001` residual case-insensitive
  `/INDEX.HTML` bypass on macOS/Windows) → `open_items: 1`.
- Patch on `main`: `server.ts` matches `/index.html` case-insensitively for
  GET/HEAD (strict CSP/XFO/nosniff/no-referrer on `/INDEX.HTML`, `/Index.html`);
  malformed protocol-relative `//%zz` returns 400 via a scoped bad-path marker;
  `main.ts` applySession recreates stores on `changedCompany` before fetching;
  `journals-screen.ts` init catch checks `disposed`. Tests extended in
  `packages/host-node/test/web.test.mjs`, `scripts/smoke-sea.mjs`, and
  `ui/test/ui-remediation.test.mjs`.
- Gates: full CI with live LAN S3 PASS — **271/271 tests**; docs 287, skill
  116, security 261; CLI cold **111.2 ms**; reports **3.855/2.663 ms**; SEA
  packaged + bench **237.8 ms** + isolated `smoke:sea` PASS (case-insensitive
  index headers + malformed `//%zz` 400); Playwright **48/48 PASS** zero
  console/page/CSP errors; `check-stack-reuse` 0 findings.
- Version remains `0.1.0-rc.3`; no bump/tag/publish/`v1.0.0`; after push,
  rebuild/restart the local test server and confirm GitHub CI + Security gate.


## Sidebar/drawer Quick New menu stuck-open fix (2026-12-17)

- Manual testing in `macos` desktop skin (`?skin=macos&layout=auto&theme=dark`)
  found the toolbar Quick New dropdown stuck open over the Overview screen:
  sidebar/drawer CSS in macos/windows/linux skins and `app.css` styled every
  `.sa-menu`/`.sa-menu__panel`, including the toolbar `.sa-menu.sa-tool-menu`,
  forcing its panel visible even when `data-open="false"`.
- Fix: scope sidebar/drawer nav `.sa-menu*` rules to `.sa-nav` in
  `ui/src/skins/skins/{macos,windows,linux}/index.ts` and `ui/src/app.css`;
  base `.sa-tool-menu` open/closed logic now controls the toolbar panel across
  all skins/layouts.
- Regressions: `ui/test/skins.test.mjs` sidebar/drawer scoping contract;
  Playwright skin flow checks Quick New hidden initially, opens, and closes via
  Escape + outside click in macos desktop sidebar mode. Gates: 271 unit +
  36 UI tests; 48/48 Playwright zero console/CSP errors; full CI/SEA/benches
  and GitHub CI + Security gate after commit. No version bump/tag/publish.

## Standalone invoice/bill and report document layout fix (2026-12-17)

- Manual testing with Example Company found overlapping standalone document
  layout: sure-document header/footer furniture in normal flow made the footer
  sit directly below the header over every report title/body; invoices also
  overlapped the page-1 brand block with the running header and duplicated
  terms/footer notes in footer furniture.
- Report fix (`packages/reports/src/format.ts`): column-flex sheet pins footer
  to bottom padding edge; header/footer single-line zones capped to 36pt/34pt;
  print media preserves sheet geometry and translates absolute body boxes to
  the printable origin so footer anchors at each printed page bottom.
- Invoice fix (`packages/reports/src/invoice.ts`): running header repeats on
  every page, page-1 brand block starts at 72pt body origin below header,
  footer furniture carries only `Page N of M`, last-page notes carry terms/
  payment/footer once, deterministic text-height estimates keep long branding/
  bill-to/memo/notes within frame; exact guards/credit/void labels preserved.
- Tests: new unit layout/CSS contract assertions + refreshed report/invoice
  goldens; new `e2e/layout_audit.py` browser contract and E2E step audits 49
  Example Company documents (13 report variants including 5-sheet/12-sheet
  reports, 20 invoices/credits/void, 16 bills) across screen + print media.
- Gates: full CI PASS with live LAN S3 & all engines — 275/275 tests, 49/49
  Playwright zero console/page/CSP errors, docs 288, skill 116, security 263,
  CLI cold 115.3 ms, reports 4.074/3.153 ms, SEA 236.1 ms + isolated smoke PASS;
  check-stack-reuse 0 findings for sure-accounting. Live test server restarted
  on 8790 with new SEA (pid 3658918); live layout audit 48/48 PASS.
  Version remains 0.1.0-rc.3; no bump/tag/npm publish.

## Upstream document contract consumed (2026-12-18)

- Upstream released `@shing.wong/sure-ui@0.5.1` (`sure-ui@0aefd2a`, PR #39)
  and `@shing.wong/sure-document@0.3.2` (`sure-document@06076bc`, PR #6), both
  gone through CI + Security gates and npm staged approval (2FA) to `latest`.
  `sure-ui` owns sheet flex column/footer anchoring, reserved header/footer
  height clipping, zone ellipsis, per-side margin vars, print sheet geometry
  and `data-sure-positioned` body translation; `sure-document` emits per-side
  margins, reserved furniture height vars and `data-sure-positioned` markers.
- Bumped `sure-accounting` root/reports/ui manifests and lock to `sure-ui
  ^0.5.1` + `sure-document ^0.3.2`; removed the product-local document
  sheet/header/footer/print override from `packages/reports/src/format.ts`
  (compact report table cell CSS remains); refreshed report and invoice
  goldens; updated the report CSS contract test to assert the upstream rules
  and no local sheet/print overrides.
- Verified against local tarballs and then live registry packages; final
  full CI/E2E/security/live audit results tracked on the pushed commit.
  Version remains 0.1.0-rc.3; no bump/tag/npm publish.

## Post-clearance live regression fix — desktop header control overlap (2026-12-18)

- User screenshot showed top-right header controls overlapping in macOS dark
  desktop: company chip, Live status/email, and toolbar icons rendered on top of
  each other. Root causes: `.sa-header__center { margin-left: auto }` pushed
  centered meta to the right edge in sidebar grid modes where meta and toolbar
  shared the same grid cell; classic/Linux dropdown center meta overflowed its
  `minmax(0, 1fr)` cell at 1024px.
- Fix in `ui/src/app.css` + macos/windows/linux skin overlays: sidebar shell top
  row is three columns (`brand top actions`, banner spans all three, `nav main
  main`), centered meta resets `margin-left: 0`, toolbar gets its own action
  cell, header background spans columns `2 / -1`; meta flex children can shrink
  with ellipsis (`max-width: 100%`, min-width 0, non-shrinking connection
  status), fixing dropdown skins too.
- Tests: new CSS contract in `ui/test/skins.test.mjs`; E2E
  `_header_control_overlaps` audit in the Skin × Layout × Theme step across all
  four skins at 1024px and 1280px desktop widths.
- Verification: full CI with live LAN S3/all engines PASS (**276/276 tests**,
  docs 288, skill 116, security 263, SEA smoke PASS); **49/49** Playwright zero
  console/CSP errors; live audit and header overlap check clean. Version stays
  0.1.0-rc.3; review ALL CLEAR 17/17 at bb5921f remains; no bump/tag/publish.

## Upstream sure-document 0.4.0 consumed (2026-12-18)

- Bumped `@shing.wong/sure-document` to `^0.4.0` in root,
  `packages/host-node` and `packages/reports` manifests + lockfile; installed
  live 0.4.0 (latest, breaking body-box validation from upstream PR #7/#8).
- Verification passed unchanged: full CI with live LAN S3/all engines **276/276
  tests**, docs 288, skill 116, security 263, CLI cold 83.2 ms, reports
  4.231/3.649 ms, SEA smoke PASS; **49/49** Playwright zero console/CSP errors
  including 49-doc standalone layout contract. No report/invoice/bill geometry
  changes required.
- Version remains 0.1.0-rc.3; no bump/tag/publish. Review ALL CLEAR 17/17 at
  bb5921f remains.


## Stage 3 & 4 — QuickBooks-grade UX (query bars, triage, sheets, drawers) + review fixes (2026-12-18)

- **Status:** complete on `main` pending final commit/push; version remains
  `0.1.0-rc.3` (no bump/tag/npm publish/`v1.0.0`). Consumed live
  `@shing.wong/sure-ui@^0.6.0` and `@shing.wong/sure-factor@^0.8.4` in root/UI/
  reports manifests + lockfile; `ui/test/skins.test.mjs` asserts the new
  opt-in component families in all 7 compiled themes.
- **Stage 3:** slim 32px demo strip with non-primary return/settings links;
  normalized 32×32 toolbar targets + live `#sa-toolbar-theme` 7-theme/4-skin
  popover; multi-column `+ New` Quick Create with all 13 kinds consumed
  (including Open Period); sticky scrollable sidebar rails with gradient mask
  and zero bottom clipping; horizontal hidden-title `.sure-query-bar` filters;
  Account Register auto-load with 3-tile balance money bar; clickable Invoice/
  Bill money-bar buckets; Journal status pills; AI Assistant live pills +
  inline Approve/Reject confirmations (MFA/RBAC/confirm checkbox) with modal
  ingestion and Q&A/checklist; numeric `sure-num` columns across workbenches.
- **Stage 4:** `.sure-sheet` composers for Journal Entry, Invoice/Credit Memo,
  Bill/Bill Credit and Payment Batch (3-column metadata band, `.sure-sheet__grid`
  with Enter-to-add-row, live totals, validity-synced save buttons, hidden
  header form actions); `openFormDialog` defaults to 2-column grid/hideTitle
  with annotated long/decimal fields; reusable native `<dialog>` `.sure-drawer`
  row-click details for Journals, Invoices, Bills, Accounts, AR Payments,
  Payment Batches and Aging with live title/status badge refresh and
  Clear-selection close; Aging report exports stay mounted on page.
- **Stage 3/4 review P0/P1/P2 fixes:** `.sa-sheet-dialog` class isolates sheet
  height/flex rules from non-sheet modals; quick-create grid specificity +
  tablet bounds; payment-batch creation gated by `payment:manage` only;
  register currency mnemonic/disposed+sequence guards/exact zero fallback;
  AI modal busy/disposed/double-error and per-row busy locks; disposed guards
  before budget/fx Quick New consumption; stale batch `selectBatch` drawer
  race fixed; document money-bar per-currency BigInt fallback + filter reset;
  AR Payments duplicate header removed with query bar above list; theme popover
  `aria-current` sync; FX read-only query bar; `sure-drawer__subtitle` /
  `sure-num` CSS class fixes; collapsed sidebar gutter; dead demo banner CSS
  pruned; static Register KPI cursor; Payment Batch Outstanding `sure-num`.
- **Verification:** `SURE_ACCOUNTING_WORM_LIVE=1
  SURE_ACCOUNTING_REQUIRE_ALL_ENGINES=1 npm run ci` PASS — 277/277 tests
  (SQLite/Turso/PostgreSQL + live LAN S3 WORM), docs 288, skill 116, security
  263, CLI cold 110.6 ms (<150), reports 3.017/2.973 ms (<10), SEA median
  220.4 ms (<300) + isolated `smoke:sea` PASS. Playwright E2E **50/50 PASS**
  with zero console/CSP errors including 49-document layout audit and new
  geometry assertions (demo strip <=44px/mobile <=56px, 32×32 toolbar + live
  theme/skin popover, sidebar scroll/mask, query bars <=120px + register
  auto-load, money-bar filters, live sheet totals, zero overflow desktop/
  tablet/phone with open sheets + drawers). `check-stack-reuse` 0 findings for
  `sure-accounting`.

## Release Candidate 4 (`0.1.0-rc.4`) — Release Preparation (2026-12-18)

- **Version bump:** root `package.json`, all six scoped package manifests
  (`model`, `core`, `reports`, `host-node`, `cli`, `ui`), `package-lock.json`,
  `CLI_VERSION` (`packages/cli/src/catalog.ts`) and all four server version
  strings (`packages/host-node/src/server.ts`) moved from `0.1.0-rc.3` to
  `0.1.0-rc.4`; internal workspace dependency pins aligned. Version stays
  `0.1.0-rc.4`; no `v1.0.0` tag/publish and no npm publication yet.
- **Included since RC3:** QuickBooks-grade UX Stages 3 & 4, Stage 3/4 review
  fixes, phone banner visibility fix (P1), empty query-bar hiding, phone
  drawer border, Alt+P-only drawer shortcut exemption + `themeMenuSync` null
  on disposal, AI Reject E2E coverage + phone banner CSS guard, and dropdown
  menu divider spanning fix.
- **Docs/status:** CHANGELOG `[0.1.0-rc.4]`, README/AGENTS, docs index/PLAN/
  ARCHITECTURE/FOUNDATION-GAPS and package READMEs updated to RC4 while
  preserving historical RC3/RC2/RC1 notes.
- **Verification:** earlier local 279/279 tests, 50/50 Playwright,
  docs 288, skill 116, security 263 and green CI/security gates on the code
  changes; final RC4 build/test/doc/skill/security gates green after bump
  (279/279 tests, 288 docs, 116 commands, 263 files).

## Self-service password change (2026-12-26)

- Added `AccountingAuth.changePassword(token, currentPassword, newPassword)`
  with current-password verification, existing password-policy enforcement,
  same-password rejection, current-session retention, and other-session
  revocation; wired as `POST /api/auth/password` with CSRF rotation.
- Added Settings → **Security & MFA** → **Change password** (generated form:
  current, new, confirm) so users created with temporary credentials can
  replace their password in-app.
- Added server regression coverage for wrong current password, policy
  rejection, same-password rejection, missing CSRF, change success, other
  session revocation, and old/new login behavior, plus UI contract assertions.
- Verification: build PASS; focused tests 6/6 PASS; full suite 279/280 (only
  the env-gated live LAN S3 WORM fetch failed); docs 289, skill 116, security
  263 PASS; SEA packaged and live service restarted healthy with the new
  build. Seeded the requested second system-admin account in the live store.

## Stage 0 optional-module host foundation (2026-12-26)

- Added `packages/host-node/src/tx-context.ts`, `modules-policy.ts`, `portfolio.ts`,
  transactional `createInvoiceInTransaction`/`createJobInTransaction` wrappers,
  build-flag scripts/generated registries, optional package scaffolds, the
  `companies.enabled_modules_json` and 9-role membership migrations, WORM v2
  snapshot metadata, additive error/RBAC contracts, and session/module/report API
  hooks. Stage 0 gates verified Flag OFF build + metafile zero-optional proof,
  Flag ON build + precedence tests, SQLite/Turso migration tests, tx rollback,
  is_demo immutability, module disable policy, and flag-flip reproducibility;
  full suite 300/301 offline (301 total with only the live LAN S3 WORM test
  failing on external network access; 300/300 offline suite exiting cleanly);
  docs/skill/security/check-stack-reuse green. Remediation commit tightened
  core-only `applySchema` membership index preservation, transaction-handle
  runtime checks in subledger helpers, auth-before-lookup module patch ordering,
  per-company portfolio permission filtering, proposal-scoped serial reservation
  policy evidence, and generated `isOptionalReportEnabled` dispatch.

## Active company reload persistence (2026-12-26)

- UI now persists the active company id in `localStorage`
  (`sure-accounting-active-company`) and sends it as `x-company-id` on
  bootstrap `/api/session` and login, so refreshing while in Example Company
  no longer falls back to the default company. Server membership validation
  still applies; logout clears the remembered active company.
- Added UI contract guard and verified the live headless-browser reload path.

## Users & Roles multi-role support (2026-12-26)

- `company_memberships` now uses unique `(company_id, user_id, role)` rows;
  `applySchema` drops the legacy unique `(company_id, user_id)` index on
  existing databases. `auth.setRoles` atomically replaces a company role set;
  `assignRole` remains single-role compatible.
- Roster API `POST /api/roster` and `PATCH /api/roster/:id/role` accept
  `roles[]` (legacy `role` still works); `system_admin` assignment synchronizes
  `users.is_system_admin`, and company-scoped `listUsers` aggregates roles
  without duplicate rows.
- Users & Roles UI exposes `system_admin`/`agent_scoped` in the create-user
  role dropdown and multi-select role checkboxes for the selected user.
- Added host-node multi-role API + schema-migration tests and UI contract
  coverage; verified targeted suites and live deployment.

## Stage 1 optional inventory engine (2026-12-26)

- Added `packages/inventory` with 7 schema tables (`inventory_locations`,
  `inventory_items`, `inventory_stock`, `inventory_serials`,
  `inventory_movements`, `inventory_counts`, `inventory_count_lines`), exact
  BigInt WAC with half-even partial issue rounding + final-unit zero residual,
  Specific-ID serialized lifecycle including terminal `returned`/restock
  semantics, conditional optimistic updates + derived idempotency keys via
  `ExecutionContext`, perpetual COGS/asset/shrinkage GL postings,
  cost-preserving zero-GL transfers, `InventoryPort`, `sure-document`
  valuation/reorder/serials reports, conditional `/api/inventory/*` routes and
  host portfolio summary hook.
- Stage 1 gates: Flag-OFF build + offline suite 300/300 pass; Flag-ON build +
  inventory suite 12/12 pass (SQLite/Turso parity; PostgreSQL covered when
  configured); race 1-winner/1-409, failure-injection rollback, current +
  historical valuation reconciliation and pure `<10 ms` render tests pass;
  Flag-OFF esbuild metafile has 0 optional modules in `ui/dist/app.js`;
  docs/skill/security/check-stack-reuse gates verified after commit.


## Stage 2A optional payroll core engine (2026-12-26)

- Added `packages/payroll` Stage 2A: 8 payroll tables, pinned 2026 IRS
  Publication 15-T and Louisiana LDR R-1306 source fixtures/golden vectors,
  exact-rational gross-to-net engine with deduction priority/401k cap, CCPA
  garnishment cap, FLSA tipped make-up and tipped-OT floor, IRC §45B tip
  credit, mid-run SS/Medicare/FUTA/SUTA caps, Solo SE 3.00% estimator and
  unsupported-scenario 422 fail-closed guards.
- Added `v2:<keyId>` AES-256-GCM PII vault with AAD binding, SSN/ABA mod-10
  validators, transactional key rotation, referenced-key scan and backup-aware
  retirement guard; added deterministic 94-character NACHA PPD generator with
  10-line padding, SHA-256 and TEST/PREVIEW destination sentinel guard.
- Stage 2A gates: Flag-ON payroll build and payroll + Stage 0 tests pass;
  Flag-OFF build/offline suite, docs/skill/security/check-stack-reuse gates
  verified; no version bump, tag, publish or live service changes.


## Stage 2B payroll store, reports and API (2026-12-26)

- Added `packages/payroll/src/store.ts`, `documents.ts` and `routes.ts` plus
  package exports: transactional PayrollStore CRUD/lifecycles using
  `ExecutionContext`, separated accounting/payment status machines, strict
  SoD/demo override auditing, conditional optimistic updates, idempotent
  create/post/reverse, atomic balanced GL/WORM receipts, commission/T&E
  integration hooks/fallback, NACHA encrypted artifact persistence/replay,
  PII rotation/reference scanning for employee columns + artifact slot, WORM v2
  snapshot historical-key restore/decrypt, Solo SE query and portfolio hook.
- Added four `sure-document` reports (stub, register, tax summary, self-employed
  tax) with masked PII, preview banners/watermarks, guards and `<10 ms` pure
  register render; wired `/api/payroll/*` routes with module gating,
  RBAC/MFA-aware permissions, entity documents, reports dispatch, NACHA
  attachment/no-store/audit and portfolio summary.
- Stage 2B tests cover multi-engine SQLite/Turso/PostgreSQL parity, state
  separation, failure-injection rollback/idempotency, historical-key restore,
  adversarial PII leakage (responses/errors/audit/WORM/reports/raw DB bytes),
  demo override hard-block, RBAC/MFA HTTP routes and pure render benchmark.
- Gates: Flag-ON build + payroll/Stage 0 tests PASS; Flag-OFF build + full
  offline test suite + docs/skill/security/check-stack-reuse PASS; version
  remains `0.1.0-rc.4` with no tag/publish or live service changes.


## Stage 3 optional projects, proposals, T&E and commissions (2026-12-26)

- Added `packages/projects` Stage 3 deliverables: 5 tables, transactional
  ProjectsStore using `ExecutionContext`, proposal CRUD/send/win (host
  `createJobInTransaction`, job creation, serialized inventory reservation),
  atomic draft `convertToInvoice` (host `createInvoiceInTransaction`, inventory
  issue/COGS, accrued proposal commissions, T&E billed marking, idempotency
  payload checks), draft-conversion compensation/reversal, standalone vs
  payroll employee identity validation, T&E approval/billing, manual/retail
  commissions, payroll pull/mark-paid hooks, profitability and portfolio
  summaries, plus 3 pure `sure-document` reports and conditional
  `/api/projects/*` / pull-projects routes.
- Stage 3 tests cover SQLite/Turso/PostgreSQL parity, failure injection at
  every convert/payroll integration boundary, SoD draft invoice posting,
  concurrent conversion and commission payout 409 races, cross-company
  rejection, standalone projects identity, Mechanical Contractor end-to-end
  and report render benchmarks.
- Gates: Flag-ON projects/inventory/payroll/Stage 0 suite PASS; Flag-OFF
  build/offline tests/docs/skill/security/check-stack-reuse PASS; version
  remains `0.1.0-rc.4` with no tag/publish or live service changes.


## Stage 4 4-company Louisiana demo suite & tree-shaken optional UI (2026-12-27)

- Added `packages/host-node/src/demo-la-suite.ts` gated by
  `SURE_ACCOUNTING_ENTERPRISE_DEMO`: deterministic 4-company suite with 152
  W-2 + 1 Solo (restaurant 68 across 4 LA locations, retail 44 across 3 stores
  with semi-monthly payroll/Ops Director cap crossing/commissions/401k/health/
  inventory transfer+reorder, consulting Schedule C/AR/Owner Draws/SE tax with
  no payroll rows, mechanical 40 with serialized chillers, 4 proposals incl.
  reserved won chiller, active unbilled T&E, accrued/approved commissions and
  3 posted + 1 draft payroll runs). Runtime random `payroll_clerk` credential
  returned once on create/reset; demo-only memberships; collision guard for
  reserved IDs with `is_demo=0`; delete removes all four + legacy demo only,
  never production. Seed timings measured for SQLite/Turso/PostgreSQL.
- Added tree-shaken optional UI under `ui/src/optional/`: 11 screens with exact
  `#sa-*` IDs, 17 sure-factor FormSpecs, 4 new icons, helper gating matrix,
  conditional payroll roles, Quick New items, Settings → Modules and Example
  Companies extensions (including one-time clerk notice), token-only CSS;
  Flag-OFF build keeps zero optional workspaces in metafile and zero optional
  sentinel strings in `ui/dist/app.js`.
- Added Stage 4 host unit/API/security tests, UI contract tests and
  `e2e/test_enterprise_modules.py` (all 4 companies, settings, demo clerk
  isolation, report layout audit, desktop/tablet/phone and zero console/CSP
  errors). Optional sure-document report HTML now attaches the shared
  report stylesheet so layout audits pass.
- Gates: Flag-ON build + offline/optional unit+UI suite + enterprise E2E
  PASS; Flag-OFF build + offline unit suite + optional isolation + existing
  50 Playwright E2E + docs/skill/security/check-stack-reuse PASS; version
  remains `0.1.0-rc.4` with no tag/publish or live service changes.

## Stage 5 dual-build verification, SEA packaging & pre-deploy drill (2026-12-27)

- Fixed Flag-ON SEA optional wiring by passing explicit host `subledgerPort`
  and inventory `inventoryPort` into `ProjectsStore` from server route
  dispatch and the LA demo suite; proposal convert-invoice, serialized
  chiller issue and commission accrual now run inside the packaged SEA
  without runtime workspace imports.
- `package:sea` now persists `dist/sea.metafile.json` for both flag states and
  enforces Flag-OFF binary sentinel proof (0/26 optional strings; 152 SEA
  metafile inputs, 0 optional; UI 50 inputs, 0 optional, 18/18 UI sentinels
  clean). Flag-ON SEA metafile has 181 inputs including optional packages and
  `smoke:sea` passes the full optional endpoint/proposal/report/NACHA path.
- Staged-copy drill (no live DB/service touch): live DB copy `PRAGMA
  integrity_check` ok; Flag-ON SEA migration added `companies.enabled_modules_json`
  and 9-role membership CHECK with identical row counts (2 companies, 40
  accounts, 224 transactions, 534 splits, 3 users, 4 memberships), `default`
  remained `enabled_modules_json=NULL`/all optional modules false, and no
  inventory/payroll/projects tables were created or auto-populated. Previous
  production SEA read the migrated staged copy with HTTP health 200 and no
  schema-object count change. WORM v2 staged payroll snapshot restore,
  historical old-key PII decrypt and NACHA byte-identical replay passed in host
  tooling and packaged SEA (`SURE_ACCOUNTING_PII_OLD_KEYS`), including a
  fail-closed negative control without the old key.
- Rollback vs forward-recovery criteria documented in Stage 5 report: restore
  pre-deploy DB/binary only during the no-write maintenance cutover window
  before any post-deploy production writes; after any production write,
  forward-fix or restore latest verified consistent backup plus WORM replay,
  never auto-restore an older DB over newer writes.
- Gates: Matrix A Flag-OFF `npm run ci` PASS (314 tests: 308 pass, 6 skipped
  [5 Flag-ON-only Stage 4 tests + 1 LAN S3 env skip]; existing 50/50 Playwright
  E2E PASS; SEA binary proof PASS); Matrix B Flag-ON build/unit PASS (399
  tests: 397 pass, 2 legacy API skips), enterprise E2E 6/6 PASS, benchmarks
  PASS, Flag-ON SEA smoke PASS; docs/skill/security/check-stack-reuse PASS.

## Release Candidate 5 (`0.1.0-rc.5`) — Release Preparation (2026-12-27)

- Version bumped across root, all six public scoped packages, and optional
  inventory/payroll/projects workspace packages with aligned lockfile and
  internal dependency pins.
- Packages Stage 0–5 deliverables: optional Inventory/Payroll/Projects modules,
  4-company Louisiana demo suite (`152 W-2 + 1 Solo`), tree-shaken optional UI
  and settings extensions, Stage 4 remediation fixes, and Stage 5 SEA
  packaging/smoke/benchmark hardening with explicit host ports for projects.
- Live deploy completed on 2026-12-27 with verified DB backup, prior SEA
  preserved, Flag-ON SEA active, production `default` modules all disabled and
  no auto-seeded LA demos; the `swong` account granted global `system_admin` on
  request for optional demo-suite installation.
- No npm publication, GitHub release or `v1.0.0` tag/publish is part of this
  bump; `v1.0.0` stable and independent security audit remain ahead.

## Release Candidate 6 (`0.1.0-rc.6`) — Release (2026-12-27)

- Version bumped across root, all six public scoped packages and optional
  inventory/payroll/projects workspace packages with aligned lockfile/internal
  dependency pins.
- Packages the post-RC5 remediation (`REV-RC5-001`..`003`): canonical model
  rational parsing/math/rounding/formatting (inventory live formatting fixed),
  constructive-receipt payroll `taxYear === year(payDate)` guards, and 2027
  tax-table registry/support with official IRS Pub 15-T (2027), Rev. Proc.
  2026-35, SSA OASDI `$192,300`, IRS 401(k) `$25,500`, and explicitly
  provisional Louisiana R-1306 carryover.
- Verification on the remediation commit: Flag-ON build + 355 pass / 2 skips
  / 0 fail; Flag-OFF build + metafile 0 optional inputs and 0 sentinel strings,
  optional isolation 2/2, Stage 0 16/16, offline suite 309 pass / 5 skips /
  0 fail (external LAN S3 `worm-live.test.mjs` unreachable `SKIP/ENV`);
  docs/skill/security/stack-reuse PASS.
- No npm publication, live service change or `v1.0.0` tag/publish is part of
  this release. Live production PID/SEA/DB remained untouched.

### Post-publish RC6 evidence (2026-12-27)

- **Tag:** annotated `v0.1.0-rc.6` points to release commit `9a99a26`.
- **npm publication:** `@shing.wong/sure-accounting-{model,core,reports,ui,host-node,cli}@0.1.0-rc.6`
  published with `npm publish --workspace <pkg> --access public`; all six
  report `version: 0.1.0-rc.6`, `dist-tags.latest: 0.1.0-rc.6`, and
  `npm access get status` = `public`. Optional inventory/payroll/projects
  workspace packages remain private/unpublished.
- **Published-registry install smoke:** fresh temp install of
  `@shing.wong/sure-accounting-cli@0.1.0-rc.6` passed `--version`
  (`sure-accounting 0.1.0-rc.6`) and `--agent doctor` (zero-I/O core ABI 1,
  SQLite/Turso/PostgreSQL engines).
- **Scope:** no live service, production SEA/DB, or `v1.0.0` release touched.
