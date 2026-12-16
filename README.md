<!-- SPDX-License-Identifier: MIT -->
# sure-accounting

An agentic-friendly, multi-platform double-entry accounting system built on the
**Sure stack** (`sure-store`, `sure-state`, `sure-factor`, `sure-ui`,
`sure-document`, `sure-wasm-helper`, `sure-android-helper`, `sure-mail`,
optional `sure-gentic`, and optional Positronic memory).

> **Status: Release Candidate 1 (`0.1.0-rc.1`, 2026-12-16) — public MIT repository.**
> Phases 3–6A delivered the canonical schemas, checked `i64` rational
> `core.wasm`, SQLite/Turso/PostgreSQL store layer with lazy opt-in
> auth/MFA/RBAC/locks, GL verbs, 7 MIT COA templates, clean-room GnuCash
> bridge, zero-hydration Web UI (`sure-factor@0.8.2` + `sure-ui` +
> `sure-state`), packed SEA server, `@shing.wong/sure-worm@^0.1.3` Tier 1+2
> WORM archival/backups, and the 11 `sure-document` reports (Trial Balance,
> GL Detail, Income Statement, Balance Sheet, Cash Flows, Journal Register,
> WORM Certificate plus AR aging, AP aging, vendor 1099/tax and budget
> variance).
> Phase 6B adds opt-in `subledgers` (AR/AP invoices, bills, credit notes,
> approval/SoD posting, payments, payment batches, bank import/reconciliation,
> FX rates/revaluation/consolidation, budgets/dimensions, scheduled journals)
> and optional `ai` workflows (document ingestion with SHA-256/WORM seal,
> categorization/anomaly proposals, MFA/RBAC-gated approval, invoice email and
> read-only Q&A/checklist) across the host API, CLI (98 documented commands),
> Web UI Subledgers screen and HTTP/WS routes. All six MIT workspace packages
> are published on npm at `0.1.0-rc.1`: `@shing.wong/sure-accounting-model`,
> `@shing.wong/sure-accounting-core`, `@shing.wong/sure-accounting-reports`,
> `@shing.wong/sure-accounting-host-node`, `@shing.wong/sure-accounting-cli`
> and `@shing.wong/sure-accounting-ui`. Live AI/mail backends remain
> env-gated/lazy, Windows SEA packaging runs on a Windows host, Android APK
> remains blocked upstream (only the schema-validated `sure-apk.json` manifest
> scaffold is present), and the `v1.0.0` stable release + independent security
> audit are still ahead. All Phase 6B review findings plus
> verification-addendum residuals are closed with regression coverage (see
> [`CHANGELOG.md`](CHANGELOG.md) and [`session-state.md`](session-state.md)
> §14–§16). See [`docs/PLAN.md`](docs/PLAN.md),
> [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), [`docs/WEB-UI.md`](docs/WEB-UI.md),
> [`docs/SCHEMA-DESIGN.md`](docs/SCHEMA-DESIGN.md) and
> [`session-state.md`](session-state.md).

## Quick Start

```sh
npm install
npm run build
npm test
npm run verify:docs
npm run security:check
npm run bench:cold
npm run bench:reports
```

```sh
# Published Release Candidate 1 packages from npm
npm install @shing.wong/sure-accounting-cli@0.1.0-rc.1
npx sure-accounting --version
npx sure-accounting --agent '{"command":"doctor"}'
```

```sh
# Simple default: minimal 7-table Core GL SQLite profile, zero ceremony
sure-accounting init --data-dir ./data

# Machine-readable agent mode (strict one-object JSON stdout, no prompts)
sure-accounting --agent '{"command":"doctor"}'
sure-accounting --agent '{"command":"help.schema"}'
sure-accounting --agent '{"command":"init","args":{"data-dir":"./data"}}'

# Opt-in modules only when needed
sure-accounting db migrate --db ./data/accounting.db --auth --worm
sure-accounting init --db ./data/extended.db --modules subledgers,advanced-gl,ai,worm

# Server-hosted Web UI (HTTP API + WebSocket push) on loopback
sure-accounting init --db ./data/accounting.db
sure-accounting serve --db ./data/accounting.db --port 8788 --no-open

# Real packaged SEA server cold-start gate (< 300 ms 5-run median)
npm run package:sea
npm run bench:sea
```

## Packages

All six scoped packages below are published on npm at `0.1.0-rc.1` with
`publishConfig.access=public` and depend on matching RC versions. The root
`package.json` remains a private workspace aggregator.

| Package | Implementation |
| --- | --- |
| `packages/model` | 15 canonical JSON Schema v1 definitions mirrored under `schemas/`, `SchemaInfo`, exact `BigInt` rational value objects, modular table specs (**7-table Core GL default; 38 tables / 7 modules when all are enabled**) and deterministic DDL rendered through `@shing.wong/sure-store@0.6.1` for SQLite, Turso and PostgreSQL. |
| `packages/core` | Zero-I/O AssemblyScript `core.wasm` (3,956 bytes, **zero imports**) implementing Sure ABI v1 (`sure_version`, `sure_alloc`, `sure_init`, `sure_drain`, `sure_feed`, plus `sure_abi_version` / `sure_effects*` helper aliases), checked `i64` rational math, split/multi-currency validation, account sign rules and exact trial-balance sums. |
| `packages/host-node` | Contract-driven `StoreDriver` adapters (SQLite default, Turso and PostgreSQL lazy-imported), `AccountingStore`, idempotent schema bootstrap, lazy opt-in auth/MFA/RBAC/SoD/lease locks via `@shing.wong/sure-state` 0.2.0, AES-256-GCM-encrypted TOTP secrets, pluggable ports/offline fakes (`WormArchivePort`, `MailPort`, `BrainPort`, `AiProviderPort`), plus lazy `./subledgers`, `./bank-import` and `./ai-workflows` modules (exact-rational AR/AP/bank/FX/budget/schedule services, clean-room OFX/QFX/QIF/CSV/MT940 parsers, `sure-mail-model` adapter, WORM Tier 2 subledger/AI seals). |
| `packages/cli` | Dual human + `--agent '<json>'` / `--agent -` / `--agent-stdin` CLI, bundled `SKILL.md` with drift check (98 commands), `doctor`, `init`, `db migrate`, `db status`, GL/journal/period/GnuCash/report verbs, extended customer/vendor/invoice/bill/payment/bank/FX/dimension/budget/scheduled/AI verbs, `serve`, `help.schema`. |
| `ui` | Zero-hydration server-hosted UI generated from `sure-factor@0.8.2` (exact BigInt `split-line-editor`) + styled by `sure-ui@0.5.0` (7 themes); `sure-state@0.2.0` server-first stores with WS push + 409 resync banner; Reports screen with catalog forms/tables and deterministic report downloads; Phase 6B Subledgers screen (contacts, invoices/bills, payment, bank import/match, FX, budget variance, scheduled journal, AI review/Q&A/checklist) with live reload; committed `sure-web-testing` E2E matrix (`e2e/`). |
| `packages/reports` | Deterministic report engine: `sure-factor` document-part YAMLs, declarative `sure-document` flow layouts, closed-grammar `E_GUARD` accounting guards, exact-rational HTML/JSON/CSV output for **11 reports** (seven Phase 6A GL/governance reports + Phase 6B `ar-aging`, `ap-aging`, `vendor-tax`, `budget-variance`), tenant/book-scoped queries and `< 10 ms` 100-row projection gate (`npm run bench:reports`). |

## Key Design Goals

- **Double-entry precision:** Clean-room MIT schema inspired by GnuCash's
  proven relational accounting concepts (GUIDs, commodities, hierarchical
  accounts, transactions + balanced splits, lots, typed metadata slots,
  scheduled transactions) using exact rational integer arithmetic (`num/denom`)
  — zero floating-point drift — plus clean-room GnuCash import/export
  compatibility.
- **Optional multi-company:** Single-company mode by default with zero setup
  friction; optional multi-company books with strict tenant isolation,
  per-company currency/fiscal calendar, and inter-company support.
- **Multi-level auth, RBAC & optional MFA:** Hierarchical company-scoped roles
  (system admin, owner, controller, bookkeeper, auditor, scoped AI agent),
  separation-of-duties posting guards, and optional zero-dependency TOTP MFA.
- **Multi-user concurrency & locks:** Three-layer Sure-stack locking —
  accounting period locks, portable lease-based resource locks across
  SQLite/Turso/PostgreSQL, and `sure-state` optimistic version-stamp fencing
  with real-time WebSocket push.
- **Dual Human + Agent CLI:** Human-readable subcommands alongside the Sure
  stack `--agent '<json>'` / `--agent -` / `--agent-stdin` JSON envelope
  contract (matching `sure-agent-term`) with stable `E_*` error codes and zero
  secrets in `argv`.
- **Multi-database via `sure-store`:** Runs on SQLite (`node:sqlite`), Turso,
  and PostgreSQL through the measured `sure-store` dialect contract.
- **Multi-platform:** Headless zero-I/O WASM core (`core.wasm`) packaged via
  `sure-wasm-helper` (Node SEA single-file binaries for Linux/Windows +
  loopback/server host) and `sure-android-helper` (standalone Android APK track).
- **Own the performance gates:** Headless `--agent` CLI cold start `< 150 ms`
  (5-run median), packaged SEA server `< 300 ms`, and `sure-document` 100-row
  Trial Balance projection `< 10 ms`; opt-in modules are strictly lazy-imported.
- **Mail integration:** Pluggable `MailPort` backed by `sure-mail` /
  `sure-mail-model` / `sure-mime` for sending invoices/statements and ingesting
  emailed receipts and vendor bills.
- **Optional AI & workflow automation:** Pluggable `sure-gentic` skills
  (document ingestion, categorization, reconciliation, Q&A) and optional
  Positronic `BrainPort` memory — draft-first and policy-gated.
- **Optional S3 WORM archival & proof of provenance:** `@shing.wong/sure-worm`
  Tier 1+2 SHA-256 hash chain with Hybrid `Ed25519 + ML-DSA-65` signatures,
  `strict`/`outbox` per-company modes, and epoch-pinned AES-256-GCM /
  `X25519 + ML-KEM-768` encrypted backups with signed per-book manifests,
  offline public-key-only host custody and multi-key-verified restore + replay.
- **Deterministic GL reports:** Print-ready, point-accurate financial
  statements rendered via `@shing.wong/sure-document` (zero headless browser).

## Documentation

See [`docs/index.md`](docs/index.md) for the complete documentation index:

- [`CHANGELOG.md`](CHANGELOG.md) — Release Candidate 1 (`0.1.0-rc.1`) capabilities, upstream versions and deferred items
- [`docs/STACK-STRENGTHS.md`](docs/STACK-STRENGTHS.md) — Stack package strengths, Positronic episodic memory, and strategic positioning
- [`docs/PLAN.md`](docs/PLAN.md) — Multi-phase roadmap (Phase 1 through Phase 6B+)
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — System architecture & ports
- [`docs/WEB-UI.md`](docs/WEB-UI.md) — Server-hosted UI screens, HTTP/WS API and 409 resync
- [`docs/SCHEMA-DESIGN.md`](docs/SCHEMA-DESIGN.md) — Clean-room double-entry schema & GnuCash mapping
- [`docs/FOUNDATION-GAPS.md`](docs/FOUNDATION-GAPS.md) — Phase 2 enhancements to Sure stack & Positronic
- [`docs/ERRORS.md`](docs/ERRORS.md) — Stable `E_*` error code catalog
- [`packages/cli/SKILL.md`](packages/cli/SKILL.md) — Bundled agent skill
- [`session-state.md`](session-state.md) — Current progress and handoff state

## License

MIT — Copyright (c) 2026 Shing Wong / Project Sure. This repository is public
under MIT at Release Candidate 1 (`0.1.0-rc.1`); the first stable release
(`v1.0.0`) and independent security audit are still ahead.
