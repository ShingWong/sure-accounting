<!-- SPDX-License-Identifier: MIT -->
# Documentation Index

Public contract and planning record for `sure-accounting`.

- [README](../README.md) — project overview, goals, and current status.
- [Changelog](../CHANGELOG.md) — Release Candidate 6 (`0.1.0-rc.6`) post-RC5 remediation (canonical rationals, constructive-receipt tax-year guard, 2027 tax tables) plus RC5 optional inventory/payroll/projects modules, 4-company Louisiana demo suite, optional UI and SEA packaging (plus historical RC4/RC3/RC2/RC1 notes).
- [Stack Strengths & Positioning](STACK-STRENGTHS.md) — why each Sure stack
  package and Positronic episodic memory give `sure-accounting` its edge.
- [Master Build Plan](PLAN.md) — multi-phase roadmap from Phase 1 (planning)
  through Phase 6B+ (Phase 6B offline flagship modules/AI workflows delivered;
  Release Candidate 6 `0.1.0-rc.6` packaging post-RC5 rational consolidation,
  constructive-receipt payroll tax-year guards and 2027 federal/Louisiana tax
  tables on the RC5 feature set, after first public Release Candidate 1
  `0.1.0-rc.1`; live AI/mail, Windows SEA on Windows, Android APK and v1.0.0
  stable/audit remain gated).
- [QuickBooks Migration Guide](QUICKBOOKS-MIGRATION.md) — clean-room QuickBooks Desktop IIF and QuickBooks Online CSV/ZIP import/export, L1–L4 reconciliation, compatibility profiles, CLI/HTTP/UI workflows and ZIP fail-closed limits.
- [Architecture](ARCHITECTURE.md) — layered architecture, zero-I/O WASM core,
  multi-DB `sure-store` layer, auth/RBAC/MFA, locking, `--agent` CLI, mail,
  optional AI/Positronic, and S3 WORM provenance.
- [Web UI](WEB-UI.md) — server-hosted zero-hydration UI, catalog generation, HTTP/WS API, auth/tenant scope, SEA packaging and perf gates.
- [External Vertical Plugins](VERTICAL-PLUGINS.md) — complete guide to connecting external domain verticals in Mode A (build-time embedded) and Mode B (standalone sidecar with `StandaloneVerticalHost`, service-principal GL API, transactional outbox, Ed25519 delegated SSO, `portalShell`, public-route middleware, and licensing).
- [Example Companies (Demo & Training)](DEMO-COMPANY.md) — synthetic deterministic single `example-company` and Flag-ON 4-company Louisiana demo suite (`152 W-2 + 1 Solo`), safety/isolation, CLI/API/UI usage and production switch checklist.
- [Company Branding & Branded Invoice Documents](INVOICE-BRANDING.md) — `company_branding`, inline SVG sanitizer contract, API/CLI and branded `sure-document` invoice output/guards.
- [Schema Design](SCHEMA-DESIGN.md) — clean-room MIT double-entry schema
  (inspired by GnuCash concepts), exact rational arithmetic, multi-company &
  WORM tables, and GnuCash import/export parity rules.
- [Foundation Gaps](FOUNDATION-GAPS.md) — Phase 2 upstream enhancements needed
  in `sure-store`, `sure-state`, `sure-factor`, `sure-ui`, `sure-document`,
  `sure-android-helper`, and `positronic`.
- [Error Codes](ERRORS.md) — stable `E_*` error registry, HTTP status mapping,
  CLI exit codes, and recovery guidance (including report `E_REPORT_GUARD` /
  `E_GUARD`).
- [Reports Package](../packages/reports/README.md) — `sure-document` layouts,
  `sure-factor` document parts, closed-grammar guards, golden snapshots and
  performance gates for all 11 reports (Phase 6A + Phase 6B aging/tax/budget).
- [Session State](../session-state.md) — live milestone log, decisions, and
  open questions.

## Support Policy

- Node.js `>=22` (ESM, strict TypeScript).
- AssemblyScript `^0.28.21` for `packages/core` (`core.wasm`, ABI v1).
- MIT licensed; all tracked files carry `SPDX-License-Identifier: MIT`.
- Public MIT GitHub repository (`ShingWong/sure-accounting`) at Release
  Candidate 6 (`0.1.0-rc.6`; first public under MIT at Release Candidate 1
  `0.1.0-rc.1`, RC2 `0.1.0-rc.2`, RC3 `0.1.0-rc.3`, RC5 `0.1.0-rc.5`);
  `v1.0.0` stable and independent security audit remain ahead. Pinned
  `sure-ci-gate` runs with `history: true` from commit 1.
