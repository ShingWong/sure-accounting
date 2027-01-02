<!-- SPDX-License-Identifier: MIT -->
# Changelog

All notable changes to `sure-accounting` are documented here. This project
follows semantic versioning for its scoped packages.

## [0.1.0-rc.7] — 2027-01-01 (Clean-room QuickBooks Import/Export, Universal CLI `--dry-run`, Vertical Host API v1.1.0 & Mode A Payments Readiness)

Release Candidate 7 (`0.1.0-rc.7`) delivers clean-room MIT QuickBooks Desktop (`.IIF`), QuickBooks Online (CSV/ZIP/directory), and QuickBooks Web Connect (`.qbo`) migration/export alongside universal CLI `--dry-run`, Vertical Host API v1.1.0 (`WO-P0`), and Mode A vertical plugin embedding. Root and all nine workspace packages are versioned at `0.1.0-rc.7` with annotated GitHub tag `v0.1.0-rc.7` (latest published npm release remains `0.1.0-rc.6` pending npm publish).

- **Clean-room QuickBooks migration engine (`@shing.wong/sure-accounting-host-node/quickbooks`, lazy subpath):**
  - Supports QuickBooks Desktop `.IIF` (dynamic `!SECTION` mapping, strict UTF-8 default with opt-in `windows-1252`), QuickBooks Online CSV/directory/ZIP bundles (`chart-of-accounts.csv`, `customers.csv`, `vendors.csv`, `journal.csv`, `invoices.csv`, `bills.csv`, `trial-balance.csv`), and `.qbo` Web Connect bank feeds via the existing OFX/FITID bank statement importer (wire-compatible `ofx` persistence preserving the frozen RC.6 core schema).
  - Exact `BigInt` rational arithmetic throughout parsing, reconciliation, and serialization; native account-type preservation (`BANK`, `RECEIVABLE`, `PAYABLE`, `CREDIT`, `ASSET`, `LIABILITY`, `EQUITY`, `INCOME`, `EXPENSE`) with leaf `accounts.name` + `parent_id` hierarchy.
  - Three-layer deterministic identity (`quickbooks_desktop` / `quickbooks_online`), book-scoped `metadata_slots` provenance + one-to-many fingerprint index, serialized per-`(companyId, bookId)` migration locking (`pg_advisory_xact_lock` on PG; `BEGIN IMMEDIATE` on SQLite/Turso), atomic rollback (999+1 verified across SQLite, Turso, and PostgreSQL), deterministic `planFingerprint` + in-transaction stale-plan `E_CONFLICT` guard, direct subledger linkage with zero GL double-posting, and four-level L1–L4 reconciliation (`journalBalance`, `trialBalance`, `accountsReceivable`, `accountsPayable`, `sourceCompleteness`).
  - Bounded streaming ZIP reader (`createInflateRaw`, 16 MiB / 32 MiB / 64 entries / 50:1 ratio, fail-closed on encryption, bit-3 data descriptors, ZIP64, symlinks, traversal, CRC mismatch) and three honest export profiles (`qb_desktop_iif_v1` posted-only, `sure_qbo_archive_v1`, `qbo_import_csv_v1` with text-only CSV formula neutralization).
  - Verified against the hand-authored Bayou Hardware & Supply LLC perpetual-inventory synthetic dataset across SQLite, Turso, and PostgreSQL.
- **QuickBooks CLI, HTTP API, Web UI & Docs:**
  - Added lazy `quickbooks.import` and `quickbooks.export` CLI commands (**118 documented commands** in `COMMAND_SCHEMA` and `packages/cli/SKILL.md`), universal `--dry-run` `plan_only` support, and `.qbo` filename auto-detection on `bank.import --dry-run`.
  - Added `POST /api/quickbooks/import` (RBAC `account:manage` + `journal:post`, CSRF, 16 MiB cap, authenticated scope) and read-only `GET /api/quickbooks/export` (`report:export`, `nosniff`, `no-store`) plus `modules.quickbooks`.
  - Added Mode A Web UI panel (`ui/src/quickbooks-panel.ts`, `sure-ui` `h()` + `sure-factor` `renderForm`, zero HTML sinks, Dry Run default, L1–L4 badges, plan-hash commit), `.qbo` bank statement picker, and [`docs/QUICKBOOKS-MIGRATION.md`](docs/QUICKBOOKS-MIGRATION.md).
- **Platform foundation included since RC.6:**
  - Universal `--dry-run` across all 118 CLI commands (`docs/CLI-DRY-RUN.md`, `docs/CLI-DRY-RUN-INVENTORY.md`), pinned single-connection savepoint dry-run driver across SQLite, Turso, and PostgreSQL.
  - Generic External Vertical Host API v1.1.0 (`WO-P0` + Mode A combined build hardening for embedded `@shing.wong/sure-payments` with zero Flag-OFF overhead).

## [0.1.0-rc.6] — 2026-12-27 (Post-RC5 review remediation `REV-RC5-001`..`003`)

Release Candidate 6 (`0.1.0-rc.6`) packages the post-RC5 review remediation
below on top of RC5. Root and all nine workspace packages are versioned at
`0.1.0-rc.6` with aligned lockfile/internal dependencies. The six public
scoped packages were published on npm at `0.1.0-rc.6` (`latest`); optional
workspace modules remain private, and no live service change or `v1.0.0`
release is part of this release/tag.

- **Canonical rational consolidation (`REV-RC5-001`):** consolidated exact
  BigInt parsing, rounding (`roundHalfEvenInteger`, `roundHalfEvenUnits`,
  `roundHalfEvenCents`, `ceilCents`, `roundHalfAwayFromZeroInteger`),
  `fixedDecimalUnits`, `groupIntegerDigits`, `formatMoney`, and
  `formatQuantity` into `@shing.wong/sure-accounting-model`
  (`packages/model/src/rational.ts`, exported as
  `@shing.wong/sure-accounting-model/rational`). Reduced
  `packages/inventory`, `packages/payroll`, and `packages/projects` rational
  modules to 56-line domain error adapters, composed `packages/reports` and
  `ui/src/rational.ts` on the canonical unbounded model helpers, and fixed the
  live `packages/inventory` `formatMoney`/`formatQuantity` scaling defect for
  reduced fractions (`$100.00`, `$1.50`, quantity `5`).
- **Constructive-receipt tax-year guard (`REV-RC5-002`):** `PayrollStore`
  enforces `taxYear === year(payDate)` and matching `tax_rule_version` across
  `createRun`, `updateRun` (auto-syncing `taxYear` and resetting `calculated`
  runs to `draft` on cross-year `payDate` edits), `calculateRun`, `approveRun`,
  and `postRun`.
- **2027 tax year support (`REV-RC5-003`):** added multi-year tax-table
  registry (`packages/payroll/src/tax-tables.ts`, `tax-tables-2027.ts`)
  supporting `2026` and `2027` with primary-source pins from official IRS
  Publication 15-T (2027), IRS Revenue Procedure 2026-35, SSA 2027 OASDI cap
  (`$192,300`), and IRS 2027 401(k) deferral limit (`$25,500`), plus
  explicitly marked provisional Louisiana 2027 carryover (`provisional: true`)
  pending LDR Form R-1306 (2027) publication, dynamic default tax-year
  resolution in routes/reports, and full January 2027 pay-run YTD isolation
  and golden-vector coverage.

## [0.1.0-rc.5] — 2026-12-27 (Optional inventory/payroll/projects, 4-company LA demo suite & hardened SEA)

Release Candidate 5 (`0.1.0-rc.5`) packages every change collected under the
`[Unreleased]` entries below since RC4: the optional inventory, Louisiana
payroll and projects/proposals/commissions modules, the 4-company Louisiana
demo suite (`152 W-2 + 1 Solo`), the tree-shaken optional UI and settings
extensions, the Stage 0–4 review remediations, and the Stage 5 SEA packaging,
smoke, benchmark and live-readiness hardening. Version is bumped across the
root and all nine workspace packages with aligned lockfile/internal
dependencies.

## [Unreleased] — 2026-12-27 (Stage 5 dual-build verification, SEA packaging & pre-deploy drill)

No version bump, tag, npm publication, GitHub release or live service change
is part of this change.

- **SEA port wiring:** `packages/host-node/src/server.ts` now supplies explicit
  `subledgerPort` and `inventoryPort` implementations to optional route
  dispatch, and `packages/projects/src/routes.ts` plus the Louisiana demo
  seeder pass those ports into `ProjectsStore`. This removes runtime workspace
  package resolution from Flag-ON SEA proposal win/quote/convert and inventory
  reservation flows while preserving Flag-OFF zero-byte isolation.
- **SEA packaging proofs:** `scripts/package-sea.mjs` writes the esbuild SEA
  dependency metafile to `dist/sea.metafile.json` for both flag states and,
  for Flag-OFF builds, scans the final packaged binary for 26 optional
  workspace/sentinel strings (0 hits) in addition to enforcing 0 optional
  modules in the metafile.
- **Flag-ON smoke:** `scripts/smoke-sea.mjs` retains the isolated core SEA
  checks and, when compiled with the enterprise demo flags, exercises health,
  session `buildFlags`/`companyModules`, 4-company LA demo creation, inventory
  locations/items/serials, payroll employees/runs, projects proposals/time/
  commissions plus proposal quote and atomic convert-invoice, inventory/project
  reports, owner portfolio and NACHA preview inside the packaged SEA executable.
- **Readiness drill:** verified staged-copy SQLite backup integrity, Flag-ON
  SEA additive migrations (`enabled_modules_json`, 9-role memberships),
  previous production SEA read compatibility, and WORM v2 snapshot restore
  with historical-key PII/NACHA decryption via `SURE_ACCOUNTING_PII_OLD_KEYS`
  in host tooling and packaged SEA. No live database or service was modified.

## [Unreleased] — 2026-12-27 (Stage 4 4-company Louisiana demo suite & tree-shaken optional UI)

No version bump, tag, npm publication or GitHub release is part of this change.

- **Louisiana demo suite (`packages/host-node/src/demo-la-suite.ts`):** added
  the Flag-ON (`SURE_ACCOUNTING_ENTERPRISE_DEMO=1`) deterministic 4-company
  suite with 152 W-2 employees + 1 Solo consulting company:
  `example-la-restaurant` (Bayou Table Kitchens LLC — 68 W-2 across 4 LA
  locations, tipped FOH + BOH OT, 4-location kitchen inventory + posted waste
  count), `example-la-retail` (Pelican Goods Retail LLC — 44 W-2 across 3
  stores, semi-monthly payroll with Operations Director crossing SS/Addl-Med
  caps, retail commissions, 401k/health, 3-store SKU inventory with reorder
  alerts and transfer), `example-la-consulting` (Bayou Advisory Consulting LLC
  — Solo Schedule C, AR invoices, Owner Draws, 2026 SE tax data, zero
  payroll rows), and `example-la-mechanical` (Gulf Coast Mechanical Systems
  LLC — 40 W-2, warehouse + trucks with serialized HVAC chillers, 4 proposals
  including won/reserved chiller, active projects with unbilled T&E,
  accrued/approved commissions, 3 posted + 1 draft payroll run). Create/reset
  rotates a runtime-generated non-deterministic `payroll_clerk` password
  returned once and never stored in plaintext/logs/audit; delete removes all
  demo rows + credentials and preserves production companies; collision guard
  refuses any reserved ID with `is_demo=0`; module disable/re-enable and
  cross-company isolation enforced. SQLite/Turso/PostgreSQL timings measured.
- **Optional UI (`ui/src/optional/`):** added tree-shaken optional module
  registration, all 11 primary screens with stable `#sa-*` DOM hooks,
  `Settings → Modules` optional-module toggles, `Settings → Example Companies`
  suite lifecycle + one-time clerk notice, conditional payroll roles, 4 new
  24×24 monochrome SVG icons, Quick New items, full `can*` client gating
  helpers, all 17 `sure-factor` FormSpecs and token-only optional CSS using
  `sure-ui@0.6.0` primitives + generated forms only. Flag-OFF build keeps 0
  optional workspace inputs in `app.metafile.json` and 0 optional sentinel
  strings in `ui/dist/app.js`.
- **Reports:** optional `sure-document` report HTML now shares the host report
  stylesheet shell (sure-ui document/table CSS) and payroll tax summary basis
  text fits the flow-sheet summary row so all new reports pass the layout
  audit.
- **Tests:** added Stage 4 demo-suite multi-engine parity/security tests,
  enterprise API permission/isolation/module-policy/report tests, UI contract
  tests and `e2e/test_enterprise_modules.py` (4 companies, settings, demo
  clerk isolation, report layout audit, desktop/tablet/phone and zero
  console/CSP errors).

## [Unreleased] — 2026-12-26 (Stage 3 optional projects, proposals, T&E and commissions)

No version bump, tag, npm publication or GitHub release is part of this change.

- **`packages/projects`:** added the 5-table schema (`project_proposals`,
  `project_proposal_lines`, `project_time_entries`, `project_expenses`,
  `sales_commissions`) with exact columns/checks/indexes and partial unique
  proposal idempotency, transactional `ProjectsStore` on the shared
  `ExecutionContext`, proposal CRUD/send/win with host `createJobInTransaction`
  job creation and inventory reservations, atomic SoD-preserving
  `convertToInvoice` using host `createInvoiceInTransaction` draft invoices plus
  serialized/WAC inventory issue/COGS, proposal commissions and T&E billing,
  draft-conversion compensation/reversal, standalone employee identity
  validation, manual/retail commissions, payroll pull/paid linkage,
  profitability and portfolio summaries.
- **Reports & API:** added `sure-document@0.4.0` pure reports
  (`proposal-quote` with subtotal + tax === total guard and signature block,
  `project-profitability`, `commission-statement`), entity quote endpoint,
  `/api/projects/*` module/RBAC/MFA-aware routes including T&E bill,
  commissions and report dispatch, plus `POST
  /api/payroll/runs/:id/pull-projects` and optional host report/portfolio
  wiring.
- **Verification:** Flag-ON build + projects/inventory/payroll/Stage 0 suite
  PASS (SQLite/Turso/PostgreSQL parity, races, failure injection, SoD, cross-
  company, standalone identity and Mechanical Contractor end-to-end); Flag-OFF
  build/offline suite/docs/skill/security/`check-stack-reuse.mjs` gates PASS;
  no version bump/tag/publish or live service changes.

## [Unreleased] — 2026-12-26 (Stage 2B payroll store, reports and API)

No version bump, tag, npm publication or GitHub release is part of this change.

- **`packages/payroll` store:** added transactional `PayrollStore` using the
  shared transaction-bound `ExecutionContext` contract with CRUD for locations,
  employees, deduction plans/enrollments and schedules; separated
  `accounting_status` (`draft → calculated → approved → posted → reversed` plus
  `cancelled`) and `payment_status` (`not_generated → generated → exported →
  submitted → settled | rejected`, `voided`) state machines; strict SoD with
  fail-closed `demoSingleUserOverride` limited to `is_demo` companies and
  audited as `payroll.demo_sod_override`; conditional optimistic updates and
  idempotent create/post/reverse paths; balanced atomic GL postings/reversals;
  redacted WORM receipts; project commission/T&E fallback integration plus
  optional `PayrollIntegrationPort`; employee termination/deletion guards;
  standalone Solo self-employed query and host portfolio summary hook.
- **NACHA & PII:** first export encrypts the exact NACHA artifact in
  `metadata_slots` (`payroll.nacha_artifact_enc`) with run-scoped AAD, stores
  `nacha_sha256`/`nacha_exported_at`, sets `payment_status = exported`, and
  writes a redacted `payroll.nacha_exported` audit event; re-exports return the
  byte-identical artifact without state mutation even after bank detail edits
  or PII key rotation. Rotation and reference scans include employee vault
  columns and NACHA artifact slots; WORM v2 snapshots record both in
  `piiKeyIds` and restore into a fresh DB decrypts historical PII/NACHA with an
  old-key ring. Post-export reversal requires `confirmPostExportReversal`,
  keeps `payment_status` unchanged, moves paid commissions to
  `recovery_pending` (never auto-reopening) and is audited.
- **Reports & routes:** added four `sure-document` reports with pure render
  paths (`payroll-stub`, `payroll-register`, `payroll-tax-summary`,
  `self-employed-tax`), masked last-4 PII, preview banners/watermarks, closed
  guard math and `<10 ms` 100-row register render; added conditional
  `/api/payroll/*` routes gated by effective modules with RBAC/MFA checks,
  entity register/stub/NACHA endpoints, reports/self-employed summary/portfolio
  dispatch, `Cache-Control: no-store`, attachment NACHA delivery and PII-free
  responses/errors/audit/WORM payloads.
- **Verification:** Flag-ON payroll + Stage 0 suite PASS (55/55, SQLite/Turso/
  PostgreSQL); Flag-OFF build, offline suite, docs, skill, security and
  `check-stack-reuse.mjs` gates PASS; no version bump/tag/publish/live service
  changes.

## [Unreleased] — 2026-12-26 (Stage 2A optional payroll core engine)

No version bump, tag, npm publication or GitHub release is part of this change.

- **`packages/payroll`:** added the 8-table payroll schema (locations,
  employees with full 2020+ W-4 fields, deduction plans and enrollments,
  schedules, runs with separated accounting/payment status, run lines and tax
  lines), pinned 2026 IRS Pub 15-T percentage-method tables and LDR Form
  R-1306 Louisiana fixtures with independently sourced golden vectors, exact
  BigInt rational gross-to-net calculator (deterministic deduction priority,
  CCPA garnishment cap, FLSA tipped make-up and $5.76 tipped-OT floor,
  informational IRC §45B credit, mid-run FICA/FUTA/SUTA caps, Solo SE 3.00%
  estimator and fail-closed unsupported-scenario rejections), `v2:<keyId>`
  AES-256-GCM PII vault with key rotation/retirement guards and SSN/ABA
  mod-10 validation, plus deterministic 94-character NACHA PPD output with a
  TEST/PREVIEW `000000000` destination guard.

## [Unreleased] — 2026-12-26 (Stage 1 optional inventory engine)

No version bump, tag, npm publication or GitHub release is part of this change.

- **`packages/inventory`:** added the 7-table schema (locations, items,
  stock, serials, movements, counts, count lines), exact BigInt WAC with
  half-even partial-issue rounding and final-unit zero-residual policy,
  Specific-ID serialized equipment lifecycle including terminal `returned`
  semantics/restocking, conditional optimistic updates + derived idempotency
  keys through `ExecutionContext`, perpetual COGS/asset/shrinkage GL postings,
  cost-preserving transfers, `InventoryPort` reservation/issue hooks, and
  `sure-document` valuation/reorder/serials reports.
- **API integration:** conditional `/api/inventory/*` routes (gated by compiled
  build flag + per-company module + RBAC/MFA-aware permissions), unified
  `/api/reports` dispatch for inventory reports, and host portfolio summary via
  generated optional registry. Flag-OFF builds retain zero optional bytes in
  `ui/dist/app.js` and unchanged 300-test offline suite.

## [Unreleased] — 2026-12-26 (Stage 0 optional-module host foundation)

No version bump, tag, npm publication or GitHub release is part of this change.

- **Shared host contracts:** added `tx-context.ts` (`ExecutionContext` bound to
  a single DB transaction, deterministic `deriveStepIdempotencyKey`, payload
  consistency 409 checks, transient-only serialization retry), transaction-bound
  `createInvoiceInTransaction` / `createJobInTransaction` subledger helpers with
  thin opening wrappers, `modules-policy.ts` (build flag && per-company opt-in &&
  prerequisites effective-module resolution and fail-closed disable policy) and
  host-owned `GET /api/portfolio` aggregation.
- **Build flags & scaffolds:** added `.env.local`-driven build flag generation
  (`scripts/build-flags.mjs`, `scripts/build.mjs`, `scripts/test.mjs`), zero-import
  generated optional registries with UI esbuild `define`s + metafile zero-byte
  proof, and empty typed scaffolds for `packages/inventory`, `packages/payroll`
  and `packages/projects`.
- **Schema/WORM/auth:** added `companies.enabled_modules_json`, the 9-role
  `company_memberships` CHECK rebuild migration, WORM snapshot v2 metadata with
  fail-closed restore validation, 17 additive `E_*` codes, and additive
  `payroll_clerk`/`payroll_approver` RBAC + SoD policy. Session responses now
  expose `buildFlags`/`companyModules`; `PATCH /api/companies/:id/modules` and
  is_demo API immutability are enforced; reports dispatch optionally delegates
  through the generated registry.

## [Unreleased] — 2026-12-26 (Users & Roles multi-role assignments, active company persistence, self-service password change)

No version bump, tag, npm publication or GitHub release is part of this change.

- **Users & Roles multi-role support:** `company_memberships` now allows one
  row per `(company_id, user_id, role)` (unique index) instead of one role per
  user/company; `auth.setRoles` and the roster API accept `roles[]` (legacy
  `role` still works and replaces the role set). The create-user role dropdown
  includes all roles including `system_admin` and `agent_scoped`; selecting a
  user shows multi-select role checkboxes. Assigning `system_admin` syncs the
  global `users.is_system_admin` flag so new system admins see every company.
  Schema startup migration drops the old one-role unique index on existing
  databases.
- **Active company persistence:** the browser remembers the selected company
  in `localStorage` and sends it as `x-company-id` when bootstrapping
  `/api/session` or logging back in, so refreshing while in the Example
  Company (or any other company) stays on that company; logout clears the
  remembered active company while preserving the production-company return
  target.
- **Password change API:** added `POST /api/auth/password` and
  `auth.changePassword()`: requires an authenticated session, verifies the
  current password, enforces the existing new-password policy, rejects reuse
  of the same password, rotates the CSRF token, keeps the current session
  active, and revokes all other sessions for the account.
- **UI:** Settings → **Security & MFA** now includes a **Change password**
  form (current, new, confirm) using the generated form stack and existing
  zero-HTML-sink UI contracts. This fills the missing self-service password
  management path for users created with temporary passwords.
- **Verification:** build, unit/server tests (including new password-change
  API coverage), docs/skill/security checks, SEA packaging, and live beta
  service smoke.

## [0.1.0-rc.4] — 2026-12-18 (QuickBooks-grade UX Stages 3 & 4, review fixes and UI polish)

Release Candidate 4 (`0.1.0-rc.4`) packages every change collected under the
RC3 post-release `[Unreleased]` entries below on the RC3 base, including the
QuickBooks-grade UX Stages 3 & 4 and the follow-up UI polish fixes. Version is
bumped across root and all six scoped packages with aligned lockfile/internal
dependencies; npm publication/tagging follows verification.

- **Upstream consumption:** bumped to live `@shing.wong/sure-ui@^0.6.0` and
  `@shing.wong/sure-factor@^0.8.4` across root, UI and reports manifests +
  lockfile; added skin contract assertions for the new opt-in
  `.sure-query-bar`, `.sure-pills`, `.sure-money-bar`, `.sure-form--grid`,
  `.sure-sheet` and `.sure-drawer` families in all 7 themes.
- **Stage 3 chrome & triage:** slim 32px demo strip (not a primary button),
  32×32 toolbar hit targets with live `#sa-toolbar-theme` theme/skin popover,
  multi-column `+ New` quick-create popover (all 13 kinds consumed by their
  destination dialogs), sticky scrollable sidebar rails with gradient mask and
  zero bottom clipping, horizontal hidden-title `.sure-query-bar` filters across
  workbenches, Account Register auto-load + 3-tile balance `.sure-money-bar`,
  clickable Invoice/Bill money-bar filters, Journal status pills, AI Assistant
  live pills + inline Approve/Reject confirmations with MFA/RBAC checks, and
  numeric `sure-num` alignment.
- **Stage 4 sheets & drawers:** full-canvas `.sure-sheet` composers for Journal
  Entry, Invoice/Credit Memo, Bill/Bill Credit and Payment Batch (3-column
  metadata band, `.sure-sheet__grid` with Enter-to-add-row, live totals and
  validity-synced save buttons); `openFormDialog` 2-column defaults with
  annotated long/decimal fields; reusable `.sure-drawer` row-click details for
  Journals, Invoices, Bills, Accounts, AR Payments, Payment Batches and Aging
  with header status/title refresh and Clear-selection close, while Aging
  report-level exports remain on the page.
- **Review fixes:** `.sa-sheet-dialog` isolation prevents non-sheet modals
  losing padding/scrolling; quick-create panel specificity and tablet bounds;
  payment-batch creation gated only by `payment:manage`; register guards,
  currency mnemonic and exact zero formatting; AI modal/row busy/disposed
  locks; money-bar foreign-currency BigInt fallback and filter reset;
  2-column and query-bar forms on FX; collapsed sidebar rail gutter; dead
  demo-banner CSS pruned; static Register KPI cursor; drawer overflow fixed.
- **Post-review UI polish:** restored phone `.sa-banner-stack .sa-banner`
  spacing so 409/error banners are visible (P1); hid empty `.sure-query-bar`
  hosts; added the phone `.sure-drawer` top border; restricted drawer-exempt
  shortcuts to `Alt+P` and cleared `themeMenuSync` on shell disposal; added an
  inline AI Reject + Rejected-pill E2E assertion and a phone-banner CSS guard;
  made dropdown menu dividers span the column menu instead of inheriting
  sure-ui's 1px vertical width.
- **Verification:** full CI with live LAN S3/all engines PASS (**279/279
  tests** after UI polish, docs 288, skill 116, security 263, CLI cold
  110.6 ms, reports 3.017/2.973 ms, SEA median 220.4 ms + isolated
  `smoke:sea` PASS); **50/50** Playwright flows PASS with zero console/CSP
  errors including 49-document standalone layout audit and QBO
  geometry/query-bar/money-bar/sheet/drawer desktop-tablet-phone checks plus
  AI Reject coverage; `check-stack-reuse` 0 findings for `sure-accounting`.
  GitHub CI/security gates green on the post-review UI commits.

## [Unreleased] — 2026-12-18 (Upstream sure-document 0.4.0 body-box validation consumed)

No version bump, tag, npm publication or GitHub release is part of this change.

- **Upstream consumption:** bumped `@shing.wong/sure-document` to `^0.4.0` in
  the root, `packages/host-node` and `packages/reports` manifests plus the
  lockfile (`0.4.0` live on npm `latest`). `sure-document` 0.4.0 validates every
  positioned box against the printable body box (sheet margins, binding gutter
  and reserved header/footer bands), failing closed with `E_PAGE` when a box
  would be clipped by sure-ui's print-origin translation.
- **Product impact:** none of the existing report, invoice, credit-note, bill
  or void document layouts require geometry changes; all document and layout
  contracts pass unchanged.
- **Verification:** full CI with live LAN S3/all engines PASS (**276/276
  tests**, docs 288, skill 116, security 263, CLI cold 83.2 ms, reports
  4.231/3.649 ms, SEA destructive smoke PASS); **49/49** Playwright zero
  console/CSP errors including the 49-document standalone layout contract.

## [Unreleased] — 2026-12-18 (Desktop header controls no longer overlap)

No version bump, tag, npm publication or GitHub release is part of this change.

- **Header layout:** in macOS/Windows/Linux sidebar modes the shell top row now
  uses three columns (`brand`, centered `top` meta, right `actions` toolbar) so
  the company switcher / Live status / user email no longer share a grid cell
  with the toolbar; the base `margin-left: auto` override on the centered meta
  is reset in sidebar mode and the header background spans both top columns.
  The centered meta is shrinkable (`max-width: 100%`, ellipsis on company name
  and email, non-shrinking connection status), which also fixes classic/Linux
  dropdown collisions at 1024px desktop widths.
- **Tests:** added a CSS contract unit test for the three-column sidebar grid
  and an E2E header overlap audit across all four skins at 1024px and 1280px
  desktop widths (leaf and block bounding-box overlap checks against the
  toolbar and nav).
- **Verification:** full CI with live LAN S3/all engines PASS (**276/276
  tests**, docs 288, skill 116, security 263, SEA smoke PASS); **49/49**
  Playwright zero console/CSP errors including the new header overlap audit
  and 49-doc layout contract.

## [Unreleased] — 2026-12-18 (Upstream document furniture/print contract consumed)

No version bump, tag, npm publication or GitHub release is part of this change.

- **Upstream releases:** consumed `@shing.wong/sure-ui@^0.5.1` and
  `@shing.wong/sure-document@^0.3.2` (root, reports and UI workspace manifests
  plus lockfile). `sure-ui` now owns the sheet flex column/footer anchoring,
  reserved 36pt/34pt furniture height clipping, zone ellipsis, per-side margin
  variables, printable sheet geometry and `data-sure-positioned` body translation
  in print. `sure-document` now emits per-side margin vars, reserved
  header/footer height vars and `data-sure-positioned` markers on positioned
  body boxes and flow-table slices.
- **Debt removal:** `packages/reports/src/format.ts` no longer carries the
  product-local `.sure-document__sheet` / footer / header / `@media print`
  overrides; only the deterministic HTML/body reset and compact report-table
  cell CSS remain. Report and invoice goldens refreshed from the live upstream
  packages, and the report contract test asserts the upstream rules are present
  without local sheet/print overrides.
- **Verification:** upstream CI/Security gates green on `sure-ui@0aefd2a` and
  `sure-document@06076bc`; both npm releases approved with 2FA and live as
  `latest`. Product-local tarball verification passed full CI with live LAN S3
  and all engines (**275/275 tests**, **49/49 Playwright**, 48/48 layout audit,
  SEA/smoke PASS); final live-registry CI/Security results recorded after push.

## [Unreleased] — 2026-12-17 (Standalone invoice/bill and report document layout fixes)

No version bump, tag, npm publication or GitHub release is part of this change.

- **Reports:** initial product-side `REPORT_PRINT_CSS` fix (later moved to
  upstream `sure-ui@0.5.1` / `sure-document@0.3.2`; see newer entry) pinned
  the sure-document footer with a column-flex sheet and `margin-top: auto`,
  kept header/footer furniture single-line inside the 36pt/34pt reserved bands,
  and preserved declared sheet geometry in print media while shifting absolute
  body boxes to the printable origin. Footer/header furniture no longer overlaps
  report titles, subtitles, tables, or subsequent sheets.
- **Invoices/bills/credit notes/voided documents:** `invoice.ts` now keeps the
  running header on every page, starts the page-1 brand block at the 72pt body
  origin below the header band, renders footer furniture as the one-line
  `Page N of M` only (payment instructions/terms/footer notes render once in
  last-page note blocks), and estimates wrapped text heights deterministically
  for branding, bill-to, memo, and notes so all boxes stay inside the printable
  frame above the footer. Credit/void labels, signs, exact rational guards, and
  multi-page pagination are preserved.
- **Tests:** new unit geometry/CSS contract tests (`phase6a-remediation.test.mjs`,
  `invoice-document.test.mjs`), updated invoice/report goldens, and a new
  systematic E2E browser layout-contract audit (`e2e/layout_audit.py` plus
  `standalone document layout contract` step) covering every Example Company
  report type/variant, all 33 seeded invoices/bills, credit documents, and a
  deterministic voided fixture in both screen and print media.
- **Hardening:** `packages/reports/scripts/update-goldens.mjs` now regenerates
  the invoice-document golden alongside report goldens.

## [Unreleased] — 2026-12-17 (Sidebar/drawer Quick New menu CSS scoping fix)

No version bump, tag, npm publication or GitHub release is part of this change.

- **Bug fix:** sidebar/drawer navigation-only `.sa-menu` / `.sa-menu__panel` /
  `.sa-menu__item` CSS in `macos`/`windows`/`linux` skins and `app.css` is now
  scoped under `.sa-nav`. Previously these unlayered rules also matched the
  toolbar Quick New menu in `macos`/`windows`/`linux` sidebar and tablet/phone
  drawer modes, forcing its panel `display: flex` permanently so it stayed on
  screen and could not be dismissed by Escape or outside click. Toolbar Quick
  New now opens/closes as a dropdown in every Skin × Layout mode while nav
  groups keep their sidebar/drawer styling.
- **Regressions:** `ui/test/skins.test.mjs` asserts every sidebar/drawer
  `.sa-menu` selector is scoped under `.sa-nav`; Playwright skin flow asserts
  Quick New starts hidden, opens, and closes via Escape and outside click in
  `macos` desktop sidebar mode.

## [Unreleased] — 2026-12-17 (UI-overhaul review verification residual)

No version bump, tag, npm publication or GitHub release is part of this change.

- **REV-ACC-UI-001 residual:** app-shell HTML header enforcement now matches
  `/index.html` case-insensitively for `GET`/`HEAD`, closing the macOS/Windows
  case-insensitive filesystem bypass (`/INDEX.HTML`, `/Index.html`) while
  preserving strict CSP `style-src 'self'`, `X-Frame-Options: DENY`,
  `X-Content-Type-Options: nosniff`, and `Referrer-Policy: no-referrer`.
- **Micro-hardening:** malformed protocol-relative targets (`//%zz`) return
  400 instead of 500; company switches recreate scoped stores on the fresh
  push bus before fetching; Journals init `catch` skips notifications after
  screen disposal. Regressions extended in `web.test.mjs`, `smoke-sea.mjs`,
  and `ui/test/ui-remediation.test.mjs`.

## [Unreleased] — 2026-12-17 (Stage 2 pre-v1.0.0 UI overhaul: list-first workbenches, on-demand form/composer dialogs, mobile/tablet overflow sweep)

No version bump, tag, npm publication or GitHub release is part of this change.

- **List-first workbenches:** every screen (Overview, Chart of Accounts, Account
  Register, Trial Balance, Reports/exports, Periods & Locks, GnuCash, WORM,
  Customers, Vendors, Invoices, Bills, Customer Payments, Payment Batches,
  AR/AP Aging, Vendor 1099/Tax, Journals, Bank Reconciliation, Budgets &
  Dimensions, Scheduled Journals, Multi-Currency FX, AI Assistant) now opens
  with the shared one-line `Section / Screen Title` header (`screenHeader()`)
  plus primary `+ New ...` action buttons on the right. Tables are full-width
  inside `.sa-table-wrap` and every monetary column/cell renders through
  `.sure-num` tabular-nums spans (`numCell()` / `sure-num` classes), including
  list totals, detail split/line cells, variance columns, aging/tax amounts,
  builder totals and generated date/report cells where monetary.
- **On-demand dialogs:** short create/utility forms moved out of permanent
  stacked sections into the shared native `<dialog>` `openFormDialog(...)`
  modal (with busy state, inline `role="alert"` errors, dirty-guard discard
  confirm, focus restore and single-active-modal enforcement): Accounts
  `+ New Account`/row edit + `Apply COA`, Customers/Vendors create/edit,
  Periods `+ Open Period` (with native confirm for soft/hard/year-end close),
  Settings Companies `+ New Company`, Settings Users `+ New User`, Bank
  `+ Import Bank Statement` + `Match & Reconcile`, AR Payments
  `+ Record Payment` (auto-opened for invoice Apply payment), Budgets
  `+ Add Budget` + cost center/job, FX `+ Set FX Rate`, and multi-line
  composers for Journals, Invoices/Bills, Payment Batches and Scheduled
  Journals via `openModalDialog(...)`. Draft row selection reopens editable
  composers; posted/voided documents stay inspectable with lifecycle
  actions/confirmations. Filters, pagination, 409 resync, RBAC/module gating,
  unique DOM IDs, WS guards/cleanup and `requestFormOpen` Quick New routing
  (including opening the destination create dialog) are preserved.
- **New tests/docs:** added `ui/test/ui-stage2.test.mjs` (header/num contracts,
  dialog triggers, Quick New consumption, zero HTML sinks/window.confirm, dirty
  guard/focus primitives) and extended the Playwright matrix with list-first
  `+ New` dialog coverage across representative workbenches, Escape/dirty
  guard/focus restore, full 390×844 + 768×1024 screen/dialog zero-overflow
  sweep (incl. scrolling table wrap and phone sticky first column) and zero
  `window.confirm`; docs updated for the Stage 2 UI contract.

## [Unreleased] — 2026-12-17 (Stage 1 pre-v1.0.0 UI overhaul: shell, skins, dialogs, Overview, Settings modal)

No version bump, tag, npm publication or GitHub release is part of this change.

- **Strict CSP shell:** the app HTML route now serves `style-src 'self'` (zero
  `'unsafe-inline'`); report/print HTML CSP remains sandboxed with
  `style-src 'unsafe-inline'` for sure-document. The shell stops using
  generated `renderMenu`/sure-ui `applyTheme`+`mountThemeSwitcher` inline-style
  paths, swaps `<link id="sure-theme-link">` to `/themes/<name>.css`, builds
  18×18 1-stroke monochrome inline SVG icons with `createElementNS`, and logs
  zero console/page CSP errors in Chromium.
- **Skin × Layout × Theme axes (zero reload):** `ui/src/skins/` adds the
  `SkinSpec` registry/engine for `classic` (default Sure Console 44px top bar),
  `macos` (translucent toolbar + 220px/52px collapsible sidebar), `windows`
  (Fluent header + NavigationView rail, 4px corners) and `linux` (Adwaita
  headerbar, dense tables, mono tabular nums/focus rings); explicit layouts
  `auto`/`desktop`/`tablet`/`phone` resolve to `data-device`/`data-nav-mode`
  with phone bottom action bar, slide-up sheets, tablet drawer/tabs and sticky
  first table columns; seven themes persist with `?skin=&layout=&theme=` and
  `sure-accounting-{skin,layout,theme}` localStorage keys. Build compiles
  unlayered `ui/dist/skins/*.css` overlays and composes all 7 themes with the
  explicit non-mail sure-ui component list (unlocking `settings`, `tabs`,
  `num`, `tree-table`, `dialog`, `modal`).
- **Shared dialogs:** `ui/src/dialogs.ts` adds native `<dialog>` primitives
  `openConfirmDialog` (Escape cancels, destructive actions focus Cancel,
  optional `requirePhrase`, focus restore) and `openFormDialog` (wraps
  `mountForm`, busy state, inline `role="alert"`, dirty-guard discard confirm,
  focus restore). 100% of `window.confirm`/`confirmAction` call sites
  (demo reset/remove, account/contact archive, document void, journal reverse)
  route through `openConfirmDialog`; `confirmAction` is removed.
- **Shell/navigation/Overview:** single adaptive DOM with top-left accounting
  menus/groups (RBAC/module filtered, report deep-links pre-select report type,
  keyboard Esc, arrow keys, Home, End and outside-click), centered clickable company
  switcher with DEMO badge + live WS dot (`#sa-connection-status`), top-right
  monochrome toolbar (Quick New `Alt+N`, Reports/Print `Alt+P`, AI `Alt+A`,
  WORM `Alt+W`, Settings `Alt+,`, Sign out; live badge counters) and new default
  **Overview** landing screen with 4 live rational KPI cards (Cash, Open AR,
  Open AP, Net Income YTD), Pending Actions, Quick Actions and first-run
  onboarding (`Try the Example Company` + COA setup) computed from existing
  APIs only.
- **Two-pane Settings modal:** `ui/src/settings-screen.ts` becomes a
  `.sure-dialog.sure-settings` modal with 13rem left section list desktop /
  top tabs tablet+phone, Esc/Close, and Appearance (Skin · Layout · Theme),
  Companies, Invoice Branding, Example Company, Security & MFA, Users & Roles
  and Modules & integrations panels preserving RBAC/module gating and unique
  DOM IDs.
- **Tests/docs:** added `ui/test/skins.test.mjs` and
  `ui/test/ui-contract.test.mjs` (12 tests) wired into root `npm test`;
  extended host `web.test.mjs` and packaged SEA `smoke-sea.mjs` for strict CSP
  and `/skins/*.css` + `/themes/*.css` serving; Playwright matrix expanded
  with Overview KPIs, full skin×layout×theme zero-reload/persistence matrix,
  keyboard menus/toolbar shortcuts/live badge, native dialog confirm + two-pane
  Settings, and tablet zero-overflow coverage.

## [Unreleased] — 2026-12-17 (Part B: sure-factor 0.8.3 + journal-lines simplification)

No version bump, tag, npm publication or GitHub release is part of this change.

- **Upstream dependency:** bumped `@shing.wong/sure-factor` from `^0.8.2` to
  `^0.8.3` in root `package.json`, `ui/package.json`,
  `packages/reports/package.json` (devDependency) and reconciled
  `package-lock.json` to a single `0.8.3` resolution with no stale `0.8.2`
  entries. Regenerated the gitignored `ui/src/generated/` modules via
  `npm run build -w @shing.wong/sure-accounting-ui`; generated
  `split-line-editor.ts` now exposes `allowRationals` exact BigInt rational
  totals, and generated `menu.ts` `parseSvgIcon` uses an explicit SVG
  namespace/tag/attribute allowlist with the `^\s*` scheme regex fix.
- **Journal line totals:** `ui/src/journal-lines.ts` removed its local
  rational-arithmetic duplicate (`addRat`/`subRat`/`formatRatFixed`/`rat`
  imports and manual fraction parsing) and now delegates totals directly to
  generated `splitTotals(mapped, { currency, allowRationals: true })`. Product
  `validateJournalLines()` retains line-level account, empty-side, malformed
  decimal/fraction, non-negative debit/credit, both-sides and one-side-only
  validation.
- **Regressions:** added `packages/host-node/test/journal-lines.test.mjs`
  covering exact `1/3` totals, `1/3` vs `2/3`, KWD/USD precision, no `-0.00`,
  generated-path `1/0` and negative-fraction rejection, product validation
  rules, and generated `menu.ts` SVG allowlist hardening; updated the RC3
  source guard in `rc3-addendum.test.mjs`.

## [0.1.0-rc.3] — 2026-12-17 (Release Candidate 3)

Release Candidate 3 of the six scoped packages:

- `@shing.wong/sure-accounting-model@0.1.0-rc.3`
- `@shing.wong/sure-accounting-core@0.1.0-rc.3`
- `@shing.wong/sure-accounting-reports@0.1.0-rc.3`
- `@shing.wong/sure-accounting-host-node@0.1.0-rc.3`
- `@shing.wong/sure-accounting-cli@0.1.0-rc.3`
- `@shing.wong/sure-accounting-ui@0.1.0-rc.3`

The root `sure-accounting` workspace aggregator remains private and is not
published. This is a release candidate, not the `v1.0.0` stable release, and no
independent security audit is claimed.

Release Candidate 3 packages the completed RC2 review remediation — all 22
findings `REV-ACC-RC2-001`..`022` (4 P0, 12 P1, 6 P2) — on top of the published
RC2 feature set, with no feature regressions.

### RC2 review remediation included

- **Security / tenant isolation / separation of duties:** `system_admin`
  required for company creation, demo create/reset/remove, global user creation
  and `assignEmail` escalation in auth-active multi-company mode (never derived
  from demo-company scope or `X-Company-Id`, resolved from live user and
  non-demo memberships); `assignEmail` roles capped below `company_owner` and
  read-only auditors are not escalated; demo status requires `system_admin` or
  `report:read` membership on `example-company`; auth-active CLI GL reads call
  `assertCliSession` and RBAC-authorize `--company-id` before `resolveBook()`
  (all GL/subledger/branding reads and writes authorize before target/book
  resolution, preventing 403/404 existence oracles); draft journal/invoice/bill
  updates track `last_edited_by` and enforce SoD against both creator and
  editor, with `subledger.invoice.updated` WORM events recording the actor;
  `cleanupDemoRows` verifies `is_demo` inside its transaction (with PostgreSQL
  `FOR UPDATE`), only deletes demo-marked rows with accurate `deletedRows`,
  serializes demo lifecycle mutations and fails safe on `createCompany`
  reserved-id races; centralized CLI token lookup + MFA policy for
  `company.list`/`company.create`.
- **Invoice / report correctness:** `updateInvoice` preserves existing
  `dueDate` when only `issueDate` changes (validated against `issueDate`);
  archived companies are not resurrected by `listCompanies`; branded invoice
  documents run exact BigInt assertions in `renderInvoiceDocumentPayload`, add
  the generated `taxGuard` sum guard (9 guards total), wrap guard evaluation
  errors as `ReportError`, fix credit-note/bill-credit labels and signs, show
  voided documents with `0.00` due/VOIDED status, dynamically place the header
  below right-side company details, render multi-page panels with totals/notes
  cleanly on the final sheet, preserve footer zones and format fractional
  quantities exactly, with regenerated golden snapshots.
- **Branding/HTTP/CLI hardening:** website URL validation via `URL` (http/https
  only, no credentials), string-only address lines, empty-string clearing,
  `expectedVersion` validation on logo clear, concurrent logo insert 409,
  demo DELETE allowlist/audit cleanup/WS invalidation/accurate `deletedRows`,
  OPTIONS `Allow: PUT`, splitting cap (`<=256`), bounded branding stdin
  (32 KiB), `--file --base64` rejection, archived contact/account edit
  rejection, demo current-month dates clamped to `--as-of`, centralized CLI
  `--token`/MFA/`batch-id` flags with a schema-flag coverage test, and
  `payment.list --batch-id` value-flag/catalog parity.
- **CLI / UI / E2E:** demo status scoping; auth-order fixes; centralized CLI
  token/MFA/`batch-id` flags; exact BigInt half-away-from-zero client rational
  formatting with guarded wire parsing and 128-digit integer cap; currency-aware
  decimal formatting (KWD 1.005 displays exactly, 0-decimal currencies); live
  per-line `Amount` updates in invoice/bill editors; split-line editor catches
  errors with inline `role="alert"` + toast and validates blank/negative/
  both-sides/missing account lines; load-sequence/disposed guards and dirty-form
  remount gating across workbenches; account-picker store subscriptions; unique
  filter field names and DOM IDs; `allPayments` vs `visiblePayments` separation
  and preserved batch payment details; logout/scope/CSRF/pending drill-down
  cleanup and failed company-switch scope restore; RBAC-gated GL/period/account
  mutations and read-only auditor variance/consolidation access; preserved
  non-terminating rational draft values; reachable first-run Open Example
  Company; mobile header wrap; ID-stripped SVG logo previews with explicit
  attribute allowlists + SVG namespace checks; demo/branding HTTP hardening;
  37-flow Playwright matrix with zero console/page errors, including new
  multi-page/credit-note/voided document flow and expanded live line-amount,
  KWD, unique DOM ID, split-line validation, demo-reset and auditor RBAC
  assertions, with vacuous checks removed.
- **Tests:** new host/CLI/report regressions across SQLite/Turso/PostgreSQL,
  expanded E2E assertions, and removal of vacuous E2E checks; full CI (all
  engines), live LAN S3 WORM, 37/37 Playwright, benches, SEA and
  tarball/registry installation smokes pass.

### Commit and follow-up notes

- The four remediation commits (`603c55d`, `dd47f9c`, `62477db`, `c30b231`)
  were rewritten once on unchanged base `59b066b` to purge test-only literals;
  no published RC2 artifact was affected.
- Upstream `sure-factor` `horizontal-icon-menu` emitted regex
  `/^s*(?:javascript|data|vbscript):/i` (missing `\s*`) remains a known
  upstream follow-up; its generated `menu.ts` is gitignored and never
  hand-edited in `sure-accounting` (caller SVG icons are not passed through the
  menu parser here).

### Upstream versions consumed

- `@shing.wong/sure-store` `^0.6.1`
- `@shing.wong/sure-state` `^0.2.0`
- `@shing.wong/sure-ui` `^0.5.0`
- `@shing.wong/sure-factor` `^0.8.2`
- `@shing.wong/sure-document` `^0.3.1`
- `@shing.wong/sure-wasm-helper` `^0.2.1`
- `@shing.wong/sure-worm` `^0.1.3`
- `@shing.wong/sure-mail-model` `^0.2.1` (optional/lazy)
- `@shing.wong/sure-gentic` `^0.1.2` (optional/lazy)
- `@tursodatabase/database` `^0.8.3` and `pg` `^8.23.1` (optional/lazy)

### Known deferred items

- **`v1.0.0` stable release / independent security audit:** still ahead and
  not claimed; no `v1.0.0` tag exists.
- **Android APK:** blocked upstream (`sure-android-helper` release evidence and
  owner signing secrets); only the schema-validated `sure-apk.json` manifest
  scaffold is present and no APK is produced or claimed.
- **Windows SEA:** scaffolded through `npm run package:sea:win`; the binary
  must be built and verified on a Windows host and was not executed on Linux.
- **Live AI / mail provider backends:** env-gated optional adapters; offline
  deterministic providers/fakes are the tested default path.
- **Example Company:** intentionally synthetic and WORM-free (`worm_enabled =
  false`, no WORM archive writes or S3 calls); use the production switch
  checklist before real books and never reuse demo data/branding.

## [0.1.0-rc.2] — 2026-12-16 (Release Candidate 2)

Release Candidate 2 of the six scoped packages:

- `@shing.wong/sure-accounting-model@0.1.0-rc.2`
- `@shing.wong/sure-accounting-core@0.1.0-rc.2`
- `@shing.wong/sure-accounting-reports@0.1.0-rc.2`
- `@shing.wong/sure-accounting-host-node@0.1.0-rc.2`
- `@shing.wong/sure-accounting-cli@0.1.0-rc.2`
- `@shing.wong/sure-accounting-ui@0.1.0-rc.2`

The root `sure-accounting` workspace aggregator remains private and is not
published. This is a release candidate, not the `v1.0.0` stable release, and no
independent security audit is claimed.

### Highlights

- **Optional Example Company (Demo & Training):** additive `companies.is_demo`
  marker and `company_branding` table (opt-in profile-all now 39 tables / 7
  modules; simple default stays 7-table Core GL), production-safe orphaned
  book-company backfill, and a lazy `host-node/demo` module that seeds the
  reserved `example-company` (`us-small-business-gaap`) dataset relative to
  `--as-of` with deterministic synthetic GL/periods, AR/AP invoices/credit
  notes/payments/batches, bank imports/reconciliations, FX rates and
  revaluation/consolidation, budgets/dimensions/schedules, offline AI proposals,
  and clean-room branding/invoice content. The demo always has
  `worm_enabled=false` (no WORM rows, UI actions or S3 calls), never overwrites
  a production company, uses non-destructive guarded `create`/`reset`/`remove`
  (explicit confirmation, scoped FK-safe cleanup, rollback on failure) and
  leaves existing production tables untouched. CLI (`demo.*`, `company.*`),
  HTTP API (`/api/demo/*`, `GET/POST /api/companies`), Settings → Demo &
  Training card, empty-state “Try the Example Company” prompt, persistent demo
  banner with one-click return to production, demo/production badges and
  company create/switch are included, with a production-switch checklist in
  `docs/DEMO-COMPANY.md`.
- **Custom invoice branding and branded documents:** `company_branding` with
  validated text/contact/numbering/accent fields and safe **inline SVG only**
  logos sanitized by `@shing.wong/sure-document@0.3.1`
  (`sanitizeInlineSvg`/`SVG_LIMITS`, 32 KiB cap, no remote/data URLs, scripts,
  event handlers, `foreignObject`, `<style>` or external references), canonical
  re-serialization, SHA-256 storage, `alt`/`maxHeight`/`monochrome` controls,
  and wordmark fallback after logo removal. New branded `invoice.yaml`
  sure-document part and `invoice` report render invoices, credit notes, bills
  and bill credits with flowing multi-page tables, inline SVG logo, exact
  closed-grammar `E_GUARD` subtotal/tax/total/paid/balance identities before
  HTML or JSON output, deterministic golden snapshots, CSP-sandboxed previews,
  and preview/print/download actions in the UI. See `docs/INVOICE-BRANDING.md`.
- **Dedicated GL/AR/AP data-entry workbenches and navigation groups:** the
  single subledgers page is replaced by module/RBAC-gated workbenches grouped
  as General Ledger (Accounts, Journals, Register, Trial Balance, Periods,
  GnuCash), Receivables (Customers, Invoices, Payments, AR Aging), Payables
  (Vendors, Bills, Payment Batches, AP Aging, Vendor 1099/Tax), Planning &
  Treasury (Bank Reconciliation, Budgets & Dimensions, Scheduled Journals,
  Multi-Currency FX) and Reports/WORM/AI/Settings. Shared UX adds filtered and
  cursor-paginated master lists, real record pickers, reusable exact-rational
  line-item/journal editors, draft editing (`PATCH`), 409 conflict resync,
  dirty-edit preservation, WebSocket live refresh, mobile table/form wrapping
  and server-enforced RBAC/SoD. New draft update/filter/pagination APIs
  (journals, contacts, invoices/bills, payments, payment batches, bank
  statements), `GET /api/bank/sessions`, scoped document print queries,
  `journal.update`/`contact.update`/`invoice.update`/`bill.update` and related
  list filters bring the documented CLI/SKILL surface to **116 commands**; the
  committed Playwright E2E matrix now covers **36 flows** with zero
  console/page errors.
- **Shared foundation/API work:** company discovery/creation helpers,
  `demo.seeded`/`demo.reset`/`demo.removed` audit events, draft invoice/bill server-side
  exact recomputation, `branding.*` CLI/API, and updated schema/error/API/UI
  documentation.

### Upstream versions consumed

- `@shing.wong/sure-store` `^0.6.1`
- `@shing.wong/sure-state` `^0.2.0`
- `@shing.wong/sure-ui` `^0.5.0`
- `@shing.wong/sure-factor` `^0.8.2`
- `@shing.wong/sure-document` `^0.3.1`
- `@shing.wong/sure-wasm-helper` `^0.2.1`
- `@shing.wong/sure-worm` `^0.1.3`
- `@shing.wong/sure-mail-model` `^0.2.1` (optional/lazy)
- `@shing.wong/sure-gentic` `^0.1.2` (optional/lazy)
- `@tursodatabase/database` `^0.8.3` and `pg` `^8.23.1` (optional/lazy)

### Known deferred items

- **`v1.0.0` stable release / independent security audit:** still ahead and
  not claimed; no `v1.0.0` tag exists.
- **Android APK:** blocked upstream (`sure-android-helper` release evidence and
  owner signing secrets); only the schema-validated `sure-apk.json` manifest
  scaffold is present and no APK is produced or claimed.
- **Windows SEA:** scaffolded through `npm run package:sea:win`; the binary
  must be built and verified on a Windows host and was not executed on Linux.
- **Live AI / mail provider backends:** env-gated optional adapters; offline
  deterministic providers/fakes are the tested default path.
- **Example Company:** intentionally synthetic and WORM-free (`worm_enabled =
  false`, no WORM archive writes or S3 calls); use the production switch
  checklist before real books and never reuse demo data/branding.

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
