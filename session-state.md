<!-- SPDX-License-Identifier: MIT -->
# `sure-accounting` — Session State

**Updated:** 2026-12-15
**Current Phase:** Phase 2 upstream — **COMPLETE (code)**; Track A npm packages pending 2FA approval before Phase 3 starts
**License:** MIT (GitHub repository `ShingWong/sure-accounting` stays **private** until `v1.0.0`)
**Project Brain:** `sure-accounting` (`profile: long_term`, `embed: local`, `uuid: 36cb171f-a59d-43a6-b17d-61a72d987fa4`, BGE & Qwen verified `ok`)
**Control Topology:** `sure-master` session is master control; build execution will run in a dedicated `sure-accounting` session (and upstream Sure stack sessions for Phase 2). **No product build started yet.**

---

## 1. Phase Status Overview

| Phase | Scope | Status |
|---|---|---|
| **Phase 1** | Planning, Sure-stack asset audit, licensing check, Phase 2 gap analysis, WORM/PQC/backup design, repo scaffold, brain creation, private repo & hub registration | **COMPLETE (All Decisions Locked)** |
| **Phase 2** | Upstream enhancements — Track A: `sure-store` + `sure-state` first; Track B in parallel: `sure-factor`, `sure-ui`, `sure-document`, `sure-mail`, new `@shing.wong/sure-worm`, optional `positronic` | **COMPLETE (code, 2026-12-15)** — `sure-store` 0.6.0, `sure-state` 0.2.0, `sure-ui` 0.5.0, `sure-factor` 0.8.0, `sure-document` 0.2.0, `sure-mail` 0.3.0, `sure-mail-model` 0.2.0, `sure-worm` 0.1.0, HUB-SEC-001/002/003; npm approvals pending |
| **Phase 3** | Canonical schemas (`packages/model`), zero-I/O AssemblyScript WASM core (`packages/core`), multi-DB backend + auth/MFA/locks (`packages/host-node`), dual human/`--agent` CLI (`packages/cli`) | Ready once Track A npm packages are published |
| **Phase 4A** | General Ledger backend & CLI + MIT sample COA catalog (`catalog/coa/`) + GnuCash clean-room import/export | Planned |
| **Phase 4B** | Initial server-hosted Web UI (`sure-factor` + `sure-ui` + `sure-state` + `sure-wasm-helper` + `sure-web-testing` E2E; **zero hand-rolled HTML**) | Planned |
| **Phase 5** | `@shing.wong/sure-worm` integration + live verification of Tier 1+2 WORM chain (`strict`/`outbox`, Hybrid `Ed25519 + ML-DSA-65`) and Epoch-Pinned Chunked DB Backups (`AES-256-GCM + X25519 + ML-KEM-768`) against configured LAN S3 WORM buckets | Planned |
| **Phase 6A** | General Ledger reports with `@shing.wong/sure-document` (Trial Balance, GL Detail, P&L, Balance Sheet, Cash Flows, WORM Provenance Certificate) | Planned |
| **Phase 6B+** | Extended modules (AR/AP, Invoicing, Bank Reconciliation, Multi-Currency FX, Budgets, AI Document Ingestion via `sure-gentic`/Positronic, SEA + Android APK) | Planned |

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
     `spec/parts.yaml`, `spec/stack-policy.json`).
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
- **Workspace skeletons:** `packages/{model,core,host-node,cli,reports}`,
  `catalog/coa/README.md`, `ui/README.md`.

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
