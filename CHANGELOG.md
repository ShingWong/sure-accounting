<!-- SPDX-License-Identifier: MIT -->
# Changelog

All notable changes to `sure-accounting` are documented here. This project
follows semantic versioning for its scoped packages.

## [0.1.0-rc.1] — 2026-12-16 (Release Candidate 1, first public MIT publication)

The first public MIT release candidate of the six scoped packages:

- `@shing.wong/sure-accounting-model@0.1.0-rc.1`
- `@shing.wong/sure-accounting-core@0.1.0-rc.1`
- `@shing.wong/sure-accounting-reports@0.1.0-rc.1`
- `@shing.wong/sure-accounting-host-node@0.1.0-rc.1`
- `@shing.wong/sure-accounting-cli@0.1.0-rc.1`
- `@shing.wong/sure-accounting-ui@0.1.0-rc.1`

The root `sure-accounting` workspace aggregator remains private and is not
published. This is a release candidate, not the `v1.0.0` stable release, and no
independent security audit is claimed.

### Highlights (Phases 3–6B)

- **Canonical model (`packages/model`):** 15 JSON Schema v1 definitions,
  `SchemaInfo`, exact `BigInt` rational value objects, modular table specs
  (minimal 7-table Core GL default; 38 tables / 7 modules with all opt-ins),
  and deterministic DDL rendered through `@shing.wong/sure-store` for SQLite,
  Turso and PostgreSQL.
- **Zero-I/O WASM core (`packages/core`):** checked `i64` rational arithmetic,
  split/multi-currency validation, account sign rules and trial-balance sums in
  `core.wasm` (ABI v1, zero host imports).
- **Node host (`packages/host-node`):** SQLite/Turso/PostgreSQL drivers, GL
  journal/period/register/trial-balance lifecycle, 7 MIT COA templates bundled
  for published installs, clean-room GnuCash XML/SQLite bridge, lazy
  auth/MFA/RBAC/SoD/lease locks, lazy S3 WORM + hybrid PQC provenance +
  epoch-pinned encrypted backups, REST/WS server, and lazy subledger,
  bank-import and AI workflow modules (AR/AP invoicing, payments, bank
  import/reconciliation, FX, budgets/dimensions, scheduled journals).
- **Reports (`packages/reports`):** 11 deterministic `sure-document` reports
  with closed-grammar `E_GUARD` checks (Trial Balance, GL Detail, Income
  Statement, Balance Sheet, Cash Flows, Journal Register, WORM Certificate,
  AR Aging, AP Aging, Vendor 1099/Tax, Budget Variance).
- **CLI (`packages/cli`):** dual human + `--agent` JSON envelope CLI with 98
  documented commands, bundled `SKILL.md`, `doctor`, `init`, `db`, GL/COA,
  GnuCash, report, WORM, subledger, AI and `serve` commands. Published
  tarballs resolve UI assets via the UI package and COA templates via the
  bundled host-node catalog.
- **Web UI (`packages/ui`):** zero-hydration server-hosted UI generated from
  `sure-factor` and styled by `sure-ui` across 7 themes, with server-first
  sync, 409 conflict resync and live WebSocket updates.
- **Performance gates:** headless `--agent` CLI cold start `< 150 ms`, packaged
  SEA server cold start `< 300 ms`, and 100-row report projection `< 10 ms`
  (5-run medians on Linux x64).

### Packaging and cross-platform fixes

- Published tarballs resolve UI assets from the installed
  `@shing.wong/sure-accounting-ui` package and COA templates from the bundled
  `@shing.wong/sure-accounting-host-node/catalog/coa` files, independent of the
  repository checkout.
- Windows parity: model schema export, reports golden updates and skill drift
  verification import generated modules through `pathToFileURL()` instead of
  raw drive paths (`ERR_UNSUPPORTED_ESM_URL_SCHEME`), and per-package
  `LICENSE`/README files are included in every tarball.

### Upstream versions consumed

- `@shing.wong/sure-store` `^0.6.1`
- `@shing.wong/sure-state` `^0.2.0`
- `@shing.wong/sure-ui` `^0.5.0`
- `@shing.wong/sure-factor` `^0.8.2`
- `@shing.wong/sure-document` `^0.2.2`
- `@shing.wong/sure-wasm-helper` `^0.2.1`
- `@shing.wong/sure-worm` `^0.1.3`
- `@shing.wong/sure-mail-model` `^0.2.1` (optional/lazy)
- `@shing.wong/sure-gentic` `^0.1.2` (optional/lazy)
- `@tursodatabase/database` `^0.8.3` and `pg` `^8.23.1` (optional/lazy)

### Known deferred items

- **Android APK:** blocked upstream (`sure-android-helper` release evidence and
  owner signing secrets); only the schema-validated `sure-apk.json` manifest
  scaffold is present and no APK is produced or claimed.
- **Windows SEA:** scaffolded through `npm run package:sea:win`; the binary
  must be built and verified on a Windows host and was not executed on Linux.
- **Live AI / mail provider backends:** env-gated optional adapters; offline
  deterministic providers/fakes are the tested default path.
- **`v1.0.0` stable release / independent security audit:** not yet completed
  or claimed; no `v1.0.0` tag exists.
