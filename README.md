<!-- SPDX-License-Identifier: MIT -->
# sure-accounting

An agentic-friendly, multi-platform double-entry accounting system built on the
**Sure stack** (`sure-store`, `sure-state`, `sure-factor`, `sure-ui`,
`sure-document`, `sure-wasm-helper`, `sure-android-helper`, `sure-mail`,
optional `sure-gentic`, and optional Positronic memory).

> **Status: Phase 1 (Planning & Scaffolding).** Architecture, schema design,
> foundational package gap analysis, multi-phase plan, and repository skeleton
> are established here. No runtime ledger, CLI, UI, WORM client, or reports are
> implemented yet. See [`docs/PLAN.md`](docs/PLAN.md) and
> [`session-state.md`](session-state.md).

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
- **Mail integration:** Pluggable `MailPort` backed by `sure-mail` /
  `sure-mail-model` / `sure-mime` for sending invoices/statements and ingesting
  emailed receipts and vendor bills.
- **Optional AI & workflow automation:** Pluggable `sure-gentic` skills
  (document ingestion, categorization, reconciliation, Q&A) and optional
  Positronic `BrainPort` memory — draft-first and policy-gated.
- **Optional S3 WORM archival & proof of provenance:** Cryptographic SHA-256
  hash chain (plus optional Ed25519 signing) written to S3 Object Lock storage
  on every posted transaction, with independent CLI verification.
- **Deterministic GL reports:** Print-ready, point-accurate financial
  statements rendered via `@shing.wong/sure-document` (zero headless browser).

## Documentation

See [`docs/index.md`](docs/index.md) for the complete documentation index:

- [`docs/STACK-STRENGTHS.md`](docs/STACK-STRENGTHS.md) — Stack package strengths, Positronic episodic memory, and strategic positioning
- [`docs/PLAN.md`](docs/PLAN.md) — Multi-phase roadmap (Phase 1 through Phase 6B+)
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — System architecture & ports
- [`docs/SCHEMA-DESIGN.md`](docs/SCHEMA-DESIGN.md) — Clean-room double-entry schema & GnuCash mapping
- [`docs/FOUNDATION-GAPS.md`](docs/FOUNDATION-GAPS.md) — Phase 2 enhancements to Sure stack & Positronic
- [`docs/ERRORS.md`](docs/ERRORS.md) — Stable `E_*` error code catalog
- [`session-state.md`](session-state.md) — Current progress and handoff state

## License

MIT — Copyright (c) 2026 Shing Wong / Project Sure. Repository remains private
until the first stable release (`v1.0.0`).
