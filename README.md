<!-- SPDX-License-Identifier: MIT -->
# sure-accounting

An agentic-friendly, multi-platform double-entry accounting system built on the
**Sure stack** (`sure-store`, `sure-state`, `sure-factor`, `sure-ui`,
`sure-document`, `sure-wasm-helper`, `sure-worm`, `sure-mail-model`, optional
`sure-gentic`, and optional Positronic memory; future Android packaging targets
`sure-android-helper`).

> **Status: Release Candidate 7 (`0.1.0-rc.7`, 2027-01-01) — public MIT repository.**
> RC7 adds clean-room MIT QuickBooks Desktop (`.IIF`), QuickBooks Online
> (CSV/ZIP/directory), and QuickBooks Web Connect (`.qbo`) import/export with
> exact rational math, L1–L4 reconciliation, lazy CLI verbs (118 commands),
> HTTP API, Mode A Web UI panel, and the Bayou Hardware 3-engine synthetic
> dataset, alongside universal CLI `--dry-run` and Vertical Host API v1.1.0
> (`WO-P0` Mode A/B vertical plugin support) on top of RC6's canonical rational
> model, 2026/2027 payroll tax engine, optional Inventory/Payroll/Projects
> modules, 4-company Louisiana demo suite (`152 W-2 + 1 Solo`), and Stage 5
> SEA hardening.

## Capabilities

- **Core ledger (Phases 3–4A):** canonical JSON schemas, checked `i64` rational
  `core.wasm` (zero host imports), SQLite/Turso/PostgreSQL storage through
  `sure-store`, GL/COA/journal/period/register/trial-balance workflows, 9 MIT
  COA templates, clean-room GnuCash XML/SQLite interchange, and lazy opt-in
  auth/MFA/RBAC/SoD/lease locks via `sure-state`.
- **Web UI and packaging (Phase 4B + RC2 workbenches + Stage 1–4 QBO UX):**
  server-hosted zero-hydration UI built from `sure-factor` generated components
  and `sure-ui` (strict `style-src 'self'` shell, 4 platform skins ×
  auto/desktop/tablet/phone layouts × 7 themes with zero-reload switching,
  Overview landing KPIs, native `<dialog>` confirmations and two-pane Settings
  modal, list-first Section / Title headers with `.sure-num` monetary cells,
  compact inline `.sure-query-bar` filters, clickable `.sure-money-bar`/pills
  triage, full-canvas `.sure-sheet` document composers and slide-over
  `.sure-drawer` details with on-demand create/edit dialogs across every
  workbench), and
  `sure-ui` `h()`, CSRF/origin checks, durable SQL users/MFA/RBAC, server-first
  `sure-state` sync with WS push and 409 conflict resync, grouped GL / AR / AP
  / Planning & Treasury workbenches with pickers and reusable exact line-item
  editors, Settings → Example Company / Example Companies (create/open/reset/
  remove with persistent demo banner and production return), Invoice branding
  panel
  (sanitized SVG preview, wordmark fallback, validation) and branded invoice
  preview/download/print, plus single-file Node SEA packaging via
  `sure-wasm-helper`.
- **WORM provenance and backups (Phase 5):** lazy
  `@shing.wong/sure-worm@^0.1.3` integration — Tier 1+2 events, hybrid
  `Ed25519 + ML-DSA-65` signatures, SHA-256 chain, per-company `strict` /
  `outbox` modes with `E_WORM_PENDING_BLOCKED`, epoch-pinned chunked encrypted
  backups, and offline-key `worm restore --replay`.
- **Reports (Phase 6A):** 11 deterministic `sure-document` reports — Trial
  Balance, GL Detail, Income Statement, Balance Sheet, Cash Flows, Journal
  Audit Trail, WORM Provenance Certificate, AR/AP Aging, Vendor 1099/Tax and
  Budget Variance — with closed-grammar `E_GUARD` accounting guards and
  HTML/JSON/CSV export.
- **Extended modules (Phase 6B):** opt-in `subledgers` schema module covering
  AR/AP invoices, credit notes, bills and approval workflows, payments and
  batches, bank import/reconciliation (OFX/QFX/QIF/CSV/MT940), multi-currency
  FX/revaluation, budgets/dimensions and scheduled journals; optional lazy
  `ai` workflows use injectable MailPort/BrainPort/`sure-gentic` adapters with
  deterministic offline providers for CI.
- **Example Companies (Demo & Training):** two opt-in, deterministic,
  synthetic demo modes — always **no WORM** (`worm_enabled=false`, no WORM
  rows or S3 calls), never automatic or overwriting, and strictly isolated
  from production companies (`is_demo = true`):
  - **Flag-OFF / CLI single Example Company (`example-company`,
    `us-small-business-gaap`):** populated GL/periods, AR/AP invoices and
    payments, bank imports/reconciliations, FX, budgets/dimensions/schedules,
    offline AI proposals, and branded `DEMO-INV-1001` invoice.
  - **Flag-ON 4-Company Louisiana Demo Suite
    (`SURE_ACCOUNTING_ENTERPRISE_DEMO=1`, `152 W-2 + 1 Solo`):** managed via
    `/api/demo/*` and `Settings → Example Companies` — Bayou Table Kitchens
    LLC (`68 W-2`, 4 locations, inventory + payroll), Pelican Goods Retail
    LLC (`44 W-2`, 3 stores, inventory + payroll), Bayou Advisory Consulting
    LLC (Solo Schedule C, `selfEmployedTax` only), and Gulf Coast Mechanical
    Systems LLC (`40 W-2`, inventory + payroll + projects/proposals/T&E/
    commissions), with a one-time runtime-generated demo `payroll_clerk`
    password scoped only to the 3 payroll demo companies.
  See [`docs/DEMO-COMPANY.md`](docs/DEMO-COMPANY.md) for datasets, safety
  rules, and the production switch checklist.
- **Company branding & branded documents (RC2):** safe inline-SVG-only logo
  upload sanitized by `sure-document@0.3.1` (`sanitizeInlineSvg`, 32 KiB cap,
  SHA-256, wordmark fallback, monochrome/alt/maxHeight) plus deterministic
  branded invoice, credit-note, bill and bill-credit documents with flowing
  tables, exact `E_GUARD` checks, HTML/JSON output and preview/print/download;
  see [`docs/INVOICE-BRANDING.md`](docs/INVOICE-BRANDING.md).
- **Dedicated data-entry workbenches (RC2–RC7):** grouped GL / AR / AP / Planning &
  Treasury navigation with Customers, Invoices, Bills, Payments, Payment
  Batches, Aging, 1099, Bank/FX/Budgets/Scheduled/AI workbenches, GnuCash and
  QuickBooks Import/Export panels, real record
  pickers, reusable exact line/split editors, draft `PATCH` editing, 409 resync,
  mobile wrapping and server-enforced RBAC/SoD; 118 documented CLI commands with
  universal `--dry-run` and a 37-flow Playwright E2E matrix.
- **RC2 review remediation (included in RC3):** `system_admin`-only global/
  demo/company/user/assign operations with demo-scope isolation and capped demo
  roles, creator + `last_edited_by` SoD and WORM actor recording, auth-active
  CLI GL session/MFA/RBAC before book lookup, serialized/locked demo lifecycle,
  exact BigInt invoice assertions + `taxGuard` (9 guards), corrected
  credit-note/bill-credit/voided and multi-page document rendering with
  regenerated goldens, centralized CLI token/MFA/`batch-id` flags, exact BigInt
  client rational and currency-fraction formatting, live line amounts,
  split-editor validation alerts, load-sequence/disposed/dirty-form guards,
  SVG preview allowlists/ID stripping, RBAC/picker/logout cleanup, HTTP
  hardening, and 37-flow Playwright coverage. See
  [`CHANGELOG.md`](CHANGELOG.md) and the
  [`docs/`](docs/index.md) index for details.
- **Release Candidate 7 packages:** root and all nine workspace packages are
  versioned at `0.1.0-rc.7` (GitHub tag `v0.1.0-rc.7`; latest published npm
  release is `0.1.0-rc.6` pending npm publish), and the three optional
  workspace modules remain private/unpublished:
  `@shing.wong/sure-accounting-model`,
  `@shing.wong/sure-accounting-core`,
  `@shing.wong/sure-accounting-reports`,
  `@shing.wong/sure-accounting-host-node`,
  `@shing.wong/sure-accounting-cli`,
  `@shing.wong/sure-accounting-ui`, plus optional
  `@shing.wong/sure-accounting-inventory`,
  `@shing.wong/sure-accounting-payroll`, and
  `@shing.wong/sure-accounting-projects`.
- **Still ahead / deferred:** independent security audit and `v1.0.0` stable
  release; Android APK (blocked on upstream `sure-android-helper` release
  evidence and owner signing secrets — only a validated `sure-apk.json`
  manifest scaffold is present); live AI/mail provider backends (env-gated;
  offline determinism is the default); Windows SEA builds are run on a Windows
  host via `npm run package:sea:win`.

## Install and Quick Start

### From npm (Release Candidate 6 latest)

The current published npm release is `0.1.0-rc.6` (source, annotated GitHub tag
`v0.1.0-rc.6`, and npm publication are live):

```sh
npm install -g @shing.wong/sure-accounting-cli@0.1.0-rc.6
sure-accounting --version
sure-accounting --agent '{"command":"doctor"}'
```

Or run without a global install:

```sh
npx -p @shing.wong/sure-accounting-cli@0.1.0-rc.6 sure-accounting --version
npx -p @shing.wong/sure-accounting-cli@0.1.0-rc.6 sure-accounting --agent '{"command":"doctor"}'
```

### Run locally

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
# In the UI, Settings → Example Company (or Settings → Example Companies when
# built with SURE_ACCOUNTING_ENTERPRISE_DEMO=1) creates/opens synthetic demo
# data (never automatic, no WORM actions), and Settings → Invoice Branding
# edits branding/logo; branded invoices preview/download/print from Invoices.
```

### Try the Example Companies

The optional synthetic demo data is never created automatically, never
overwrites production data, and is always WORM-free (`worm_enabled=false`).
Running the single CLI `example-company` in its own SQLite file is the fastest
way to explore core accounting:

```sh
sure-accounting demo create --db ./example-company.db --as-of 2026-12-16
sure-accounting demo status --db ./example-company.db
sure-accounting serve --db ./example-company.db --no-open
# In the UI, open the demo company to see the banner/no-WORM behavior, then
# try Settings → Invoice Branding and the branded DEMO-INV-1001 invoice.
```

When built with the optional enterprise flags
(`SURE_ACCOUNTING_INVENTORY=1 SURE_ACCOUNTING_PAYROLL=1 SURE_ACCOUNTING_PROJECTS=1 SURE_ACCOUNTING_ENTERPRISE_DEMO=1`),
open **Settings → Example Companies** (or `POST /api/demo/create`) to create
the 4-company Louisiana demo suite (`152 W-2 + 1 Solo`); see
[`docs/DEMO-COMPANY.md`](docs/DEMO-COMPANY.md) for all datasets, safety
invariants, and the production switch checklist.

### From source

```sh
npm install
npm run build
npm test
npm run verify:docs
npm run security:check
npm run bench:cold
npm run bench:reports

# Real packaged SEA server cold-start gate (< 300 ms 5-run median)
npm run package:sea
npm run bench:sea

# On a Windows host, build the Windows SEA executable:
npm run package:sea:win
```

## Packages

The root `package.json` is a private workspace aggregator; the six scoped
packages below are public (`publishConfig.access=public`) and depend on matching
`0.1.0-rc.7` internal versions.

| npm package | Path | Purpose |
| --- | --- | --- |
| `@shing.wong/sure-accounting-model` | `packages/model` | Canonical JSON Schema v1 (15 definitions), `SchemaInfo`, exact rational value objects and modular DDL (7-table Core GL default; 50 tables / 7 modules with all opt-ins). |
| `@shing.wong/sure-accounting-core` | `packages/core` | Zero-I/O AssemblyScript `core.wasm` (3,956 bytes, zero imports) implementing Sure ABI v1, checked `i64` rational math and exact trial-balance sums. |
| `@shing.wong/sure-accounting-reports` | `packages/reports` | 11 deterministic `sure-document` reports plus branded invoice/credit-note/bill documents with closed-grammar `E_GUARD` checks, exact-rational HTML/JSON/CSV output and a `< 10 ms` 100-row projection gate. |
| `@shing.wong/sure-accounting-host-node` | `packages/host-node` | SQLite/Turso/PostgreSQL `StoreDriver` adapters, `AccountingStore`, lazy auth/MFA/RBAC/locks, WORM/backup engine, REST/WS server and lazy `./subledgers`, `./bank-import`, `./ai-workflows`, `./branding`, `./demo` modules. |
| `@shing.wong/sure-accounting-cli` | `packages/cli` | Dual human + `--agent` CLI (116 documented commands), bundled `SKILL.md`, `doctor`, `init`, `db`, GL/COA/GnuCash/report/WORM/subledger/AI/company/demo/branding verbs and `serve`. |
| `@shing.wong/sure-accounting-ui` | `ui` | Zero-hydration server-hosted UI generated from `sure-factor@0.8.4` and styled by `sure-ui@0.6.0` across 7 themes, with server-first stores/WS sync, grouped GL/AR/AP/treasury data-entry workbenches, Example Company / Example Companies settings & demo banner, Invoice branding, Reports, and tree-shaken optional enterprise screens. |

Three additional private build-flag-gated workspace modules (`0.1.0-rc.7`, tree-shaken out of Flag-OFF builds) live under `packages/inventory` (`@shing.wong/sure-accounting-inventory`), `packages/payroll` (`@shing.wong/sure-accounting-payroll`), and `packages/projects` (`@shing.wong/sure-accounting-projects`).

## Key Design Goals

- **Double-entry precision:** clean-room MIT schema inspired by GnuCash's
  relational accounting concepts (GUIDs, commodities, hierarchical accounts,
  balanced splits, lots, typed metadata slots, scheduled transactions) using
  exact rational integer arithmetic (`num/denom`) with zero floating-point
  drift, plus clean-room GnuCash import/export compatibility.
- **Optional multi-company:** single-company mode by default; optional
  multi-company books with tenant isolation, per-company currency/fiscal
  calendar and inter-company support.
- **Multi-level auth, RBAC and optional MFA:** hierarchical company-scoped roles
  (system admin, owner, controller, bookkeeper, auditor, scoped AI agent),
  separation-of-duties posting guards and optional zero-dependency TOTP MFA.
- **Multi-user concurrency and locks:** accounting period locks, portable
  lease-based resource locks across SQLite/Turso/PostgreSQL, and `sure-state`
  optimistic version-stamp fencing with real-time WebSocket push.
- **Dual human + agent CLI:** human-readable subcommands alongside the Sure
  stack `--agent '<json>'` / `--agent -` / `--agent-stdin` JSON envelope
  contract (matching `sure-agent-term`) with stable `E_*` error codes and no
  secrets in `argv`. Production secrets (`SURE_ACCOUNTING_MFA_KEY`,
  `SURE_ACCOUNTING_VAULT_KEY`, `SURE_ACCOUNTING_PII_KEY`,
  `SURE_ACCOUNTING_WORM_*`, `SURE_ACCOUNTING_ADMIN_PASSWORD`,
  `SURE_ACCOUNTING_BOOTSTRAP_SECRET`) support `<NAME>_FILE` (`0600`/`0400` on
  POSIX) and systemd `${CREDENTIALS_DIRECTORY}/<NAME>` (`LoadCredential=`) so
  secrets never need to reside in `/proc/<pid>/environ`.
- **Multi-database via `sure-store`:** SQLite (`node:sqlite`), Turso and
  PostgreSQL through the measured `sure-store` dialect contract.
- **Multi-platform packaging:** headless zero-I/O `core.wasm` packaged via
  `sure-wasm-helper` as single-file Node SEA executables (Linux and Windows)
  with a loopback/server host; Android APK remains on the deferred track.
- **Performance gates:** headless `--agent` CLI cold start `< 150 ms` (5-run
  median), packaged SEA server `< 300 ms`, and `sure-document` 100-row Trial
  Balance projection `< 10 ms`; opt-in modules are strictly lazy-imported.
- **Mail integration:** pluggable `MailPort` via `sure-mail-model` / MailPort
  adapters for sending invoices/statements and ingesting emailed receipts and
  vendor bills (live providers env-gated).
- **Optional AI and workflow automation:** pluggable `sure-gentic` skills
  (document ingestion, categorization, reconciliation, Q&A) and optional
  Positronic `BrainPort` memory — draft-first and policy-gated.
- **Optional S3 WORM archival and provenance:** `@shing.wong/sure-worm` Tier
  1+2 SHA-256 chain with hybrid `Ed25519 + ML-DSA-65` signatures,
  `strict`/`outbox` per-company modes, epoch-pinned AES-256-GCM /
  `X25519 + ML-KEM-768` encrypted backups with signed per-book manifests,
  offline public-key-only host custody and multi-key-verified restore + replay.
- **Deterministic GL reports:** print-ready, point-accurate financial statements
  rendered via `@shing.wong/sure-document` with no headless browser.

## Documentation

See [`docs/index.md`](docs/index.md) for the complete documentation index:

- [`CHANGELOG.md`](CHANGELOG.md) — Release Candidate 7 (`0.1.0-rc.7`) clean-room QuickBooks Desktop/Online/Web Connect import/export, universal CLI `--dry-run`, Vertical Host API v1.1.0, plus RC6/RC5/RC4/RC3/RC2/RC1 history
- [`docs/STACK-STRENGTHS.md`](docs/STACK-STRENGTHS.md) — Stack package strengths, Positronic episodic memory and strategic positioning
- [`docs/PLAN.md`](docs/PLAN.md) — Multi-phase roadmap (Phase 1 through Phase 6B+)
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — System architecture and ports
- [`docs/QUICKBOOKS-MIGRATION.md`](docs/QUICKBOOKS-MIGRATION.md) — Clean-room QuickBooks IIF/QBO CSV/ZIP import/export, L1–L4 reconciliation, compatibility profiles and ZIP limits
- [`docs/WEB-UI.md`](docs/WEB-UI.md) — Server-hosted UI screens, HTTP/WS API and 409 resync
- [`docs/VERTICAL-PLUGINS.md`](docs/VERTICAL-PLUGINS.md) — External vertical module integration guide (Mode A embedded, Mode B standalone SDK, capability ports, service-principal GL API, outbox, Ed25519 SSO, `portalShell`, public-route middleware, and licensing)
- [`docs/SCHEMA-DESIGN.md`](docs/SCHEMA-DESIGN.md) — Clean-room double-entry schema and GnuCash mapping
- [`docs/FOUNDATION-GAPS.md`](docs/FOUNDATION-GAPS.md) — Phase 2 enhancements to the Sure stack and Positronic
- [`docs/DEMO-COMPANY.md`](docs/DEMO-COMPANY.md) — Example Companies (single `example-company` and Flag-ON 4-company Louisiana demo suite), safety/isolation and production switch checklist
- [`docs/INVOICE-BRANDING.md`](docs/INVOICE-BRANDING.md) — Company branding, inline SVG logo sanitizer contract and branded invoice documents
- [`docs/ERRORS.md`](docs/ERRORS.md) — Stable `E_*` error code catalog
- [`packages/cli/SKILL.md`](packages/cli/SKILL.md) — Bundled agent skill
- [`session-state.md`](session-state.md) — Current progress and handoff state

## License

MIT — Copyright (c) 2026 Shing Wong / Project Sure. First released publicly
under MIT as Release Candidate 1 (`0.1.0-rc.1`) and now at Release Candidate 6
(`0.1.0-rc.7`); the first stable release (`v1.0.0`) and independent security
audit are still ahead.
