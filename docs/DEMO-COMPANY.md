<!-- SPDX-License-Identifier: MIT -->
# Example Companies (Demo & Training)

`sure-accounting` ships two opt-in, deterministic, synthetic demo modes for
onboarding, training, demonstrations and UI development:

1. **Single Example Company (`example-company`)** — default in Flag-OFF builds
   and always the target of the CLI `sure-accounting demo create|status|reset|remove`
   commands.
2. **4-Company Louisiana Demo Suite (`152 W-2 + 1 Solo`)** — enabled on the
   HTTP `/api/demo/*` endpoints and in the Web UI (`Settings → Example
   Companies`) when built with `SURE_ACCOUNTING_ENTERPRISE_DEMO=1` (alongside
   the optional `inventory`, `payroll`, and `projects` build flags).

Both modes are generated offline with exact rational arithmetic and
deterministic `demo-`-prefixed IDs and idempotency keys. Nothing is ever
created automatically on startup or deployment.

> **Synthetic data warning:** every company, customer, vendor, employee,
> email (`@example.invalid`), address, tax ID, document number, payroll run,
> and transaction is fictional. Do not mix demo records with production books.
> Every demo company is marked `companies.is_demo = true` (immutable via the
> public company API) and is always created with `worm_enabled = false`.

## Reserved identities and safety

### Flag-OFF / CLI single Example Company

| Field | Value |
| --- | --- |
| Company ID / slug | `example-company` |
| Legal name | `Example Company (Demo & Training)` |
| Base currency | `USD` |
| Chart of accounts | `us-small-business-gaap` (plus EUR/FX helper accounts) |
| Optional modules | All OFF (`enabled_modules_json = NULL`) |
| Marker | `companies.is_demo = true` |
| WORM | `worm_enabled = false`, `worm_mode = outbox`; no WORM rows or S3 calls |

### Flag-ON 4-Company Louisiana Demo Suite (`SURE_ACCOUNTING_ENTERPRISE_DEMO=1`)

When built with `SURE_ACCOUNTING_ENTERPRISE_DEMO=1`, `POST /api/demo/create`,
`POST /api/demo/reset`, `GET /api/demo/status`, and `DELETE /api/demo` manage
the 4-company Louisiana training suite (default `asOf`: `2026-12-18`):

| Company ID | Legal name | COA template | Enabled modules (`enabled_modules_json`) | Headcount & locations |
| --- | --- | --- | --- | --- |
| `example-la-restaurant` | Bayou Table Kitchens LLC | `us-small-business-gaap` | `inventory`, `payroll` | 68 W-2 across 4 LA locations (`NOLA` 20 / `BR` 18 / `LFT` 16 / `MTY` 14) |
| `example-la-retail` | Pelican Goods Retail LLC | `us-retail-inventory` | `inventory`, `payroll` | 44 W-2 across 3 LA stores (`MAND` 16 / `SLID` 15 / `SHREV` 13) |
| `example-la-consulting` | Bayou Advisory Consulting LLC | `us-freelancer-sole-prop` | `selfEmployedTax` only | 1 Solo owner (0 W-2 payroll rows) |
| `example-la-mechanical` | Gulf Coast Mechanical Systems LLC | `us-small-business-gaap` | `inventory`, `payroll`, `projects` | 40 W-2 across HQ + 2 service trucks (`HQ` Metairie 20 / `TRK101` 10 / `TRK102` 10) |

All five reserved demo IDs (`example-company`, `example-la-restaurant`,
`example-la-retail`, `example-la-consulting`, `example-la-mechanical`) are
protected by the same safety invariants:

- **Never overwrites production data.** If any reserved demo ID/slug already
  exists with `is_demo = false`, `create`, `reset`, and `remove` fail closed
  with `409 E_CONFLICT`. Production companies (`is_demo = 0`) and their tables
  are never modified; only additive schema modules are applied.
- **No WORM or S3 traffic.** Demo creation never applies `worm`, never writes
  `worm_archives` rows, and never contacts S3. Every demo company is created
  with `worm_enabled = false`.
- **Scoped deletion.** `reset` and `remove` delete only rows scoped to
  `is_demo = true` demo companies (and their books/currencies) in FK-safe
  order inside a transaction (with a row lock on PostgreSQL). `POST /api/companies`
  rejects reserved demo IDs and rejects any caller-supplied `is_demo` field.
  In Flag-ON mode, `DELETE /api/demo` removes all four Louisiana demo
  companies, demo clerk credentials, and any legacy `example-company` marked
  `is_demo = true`, leaving production companies untouched.
- **Confirmation required.** `reset` and `remove` require `--yes` on the CLI
  or `{"confirm": true}` on the API; otherwise they fail closed with
  `E_CLI_ARGS`.
- **Auth-active authorization.** When `auth` is active, demo
  `create`/`reset`/`remove` and global company creation are restricted to
  global `system_admin` identities (resolved from live non-demo memberships,
  never from an `is_demo = true` company or a caller-chosen `X-Company-Id`).
  `demo status` requires `system_admin` or `report:read` membership on a demo
  company. The creating `system_admin` receives `company_owner` membership on
  the demo company/companies; `--assign <email>` / `assignEmail` grants an
  existing user a non-admin membership capped below `company_owner` and never
  escalates a read-only `auditor`.
- **Credential rules.**
  - Single `example-company` mode never creates users or passwords.
  - 4-Company Louisiana Suite mode (`SURE_ACCOUNTING_ENTERPRISE_DEMO=1`)
    creates one scoped synthetic user
    (`la-demo-payroll-clerk@example.invalid`) with a **runtime-generated
    non-deterministic password** returned once on create/reset (and displayed
    once in `Settings → Example Companies` via `#sa-demo-clerk-notice`). Only
    the local auth password hash is stored; plaintext is never written to
    logs, audit events, metadata, or WORM. The demo clerk is a member of only
    the three payroll demo companies (`example-la-restaurant`,
    `example-la-retail`, `example-la-mechanical`), cannot see or access
    production companies, and is deleted cleanly by `DELETE /api/demo`.

## Recommended usage (isolated database)

Running the single `example-company` demo in its own SQLite file via CLI keeps
production and training data separate:

```sh
# CLI manages the single legacy example-company dataset (us-small-business-gaap)
sure-accounting demo create --db ./example-company.db --as-of 2026-12-16
sure-accounting demo status --db ./example-company.db
sure-accounting serve --db ./example-company.db --no-open
```

The server session payload exposes `isDemo: true` on every demo company entry
so the UI can show a `DEMO` badge/banner and offer one-click return to the
active production company.

### Agent CLI and HTTP API usage

CLI commands (`demo.create`, `demo.status`, `demo.reset`, `demo.remove`) always
manage the single `example-company` dataset:

```sh
sure-accounting --agent '{"command":"demo.create","args":{"db":"./example-company.db","as-of":"2026-12-16"}}'
sure-accounting --agent '{"command":"demo.status","args":{"db":"./example-company.db"}}'
sure-accounting --agent '{"command":"demo.reset","args":{"db":"./example-company.db","as-of":"2026-12-16","yes":true}}'
sure-accounting --agent '{"command":"demo.remove","args":{"db":"./example-company.db","yes":true}}'
```

HTTP API (same-origin session + CSRF token; `x-company-id` selects scope;
manages `example-company` when Flag-OFF, or the 4-company Louisiana suite when
built with `SURE_ACCOUNTING_ENTERPRISE_DEMO=1`):

- `GET /api/demo/status`
- `POST /api/demo/create` — `{ "asOf"?: "YYYY-MM-DD", "assignEmail"?: "..." }`
- `POST /api/demo/reset` — `{ "asOf"?: "YYYY-MM-DD", "confirm": true, "assignEmail"?: "..." }`
- `DELETE /api/demo` — `{ "confirm": true }`

Each create/reset/remove writes an audit event (`demo.seeded`, `demo.reset`,
`demo.removed`) under a non-demo audit company. Deterministic business writes
mean identical `asOf` values produce the same IDs, dates, amounts, invoice
numbers, and branding hash after reset (only the one-time demo clerk password
rotates on each Flag-ON create/reset).

## Using Example Companies in the Web UI

- **Settings → Example Company** (Flag-OFF) / **Settings → Example Companies**
  (Flag-ON) shows live `/api/demo/status` (`absent`, `demo`, `conflict`, etc.),
  the synthetic-data warning, and a **NO WORM** notice (`worm_enabled=false`;
  no WORM rows, UI actions, or S3 calls).
  - In Flag-OFF mode, actions are **Create Example Company**, **Open Example
    Company**, **Reset demo data**, and **Remove Example Company**.
  - In Flag-ON mode (`SURE_ACCOUNTING_ENTERPRISE_DEMO=1`), the panel renders
    the 4-company Louisiana table (company ID, legal name, enabled modules,
    W-2 headcount, payroll run counts, status, and per-company **Open**
    buttons via `[data-demo-open]`), plus `#sa-demo-create`, `#sa-demo-reset`,
    `#sa-demo-remove`, and the one-time `#sa-demo-clerk-notice` banner showing
    `la-demo-payroll-clerk@example.invalid` and its generated password.
  - Destructive reset/remove actions require confirmation through the shared
    native modal `<dialog>` (`openConfirmDialog`; never `window.confirm`), and
    all mutations are disabled with a reason for roles other than
    `system_admin` in auth-active mode.
- **Empty-state prompt:** when the active book has no accounts/transactions
  and no demo company exists, Overview/Accounts shows a non-blocking **Try the
  Example Company** card (`#sa-try-demo-create` / `#sa-try-demo-open`).
  Nothing is ever created automatically.
- **Opening a demo company** switches the active company (the company switcher
  shows demo/production badges and `[DEMO]` labels). A persistent demo banner
  appears above navigation with one-click **Return to production company** and
  a Settings shortcut. WORM navigation and actions are hidden for every
  `isDemo: true` company.
- **Creating demo data never switches the active production company** — your
  production company stays active until you explicitly click **Open**.
- **Creating/switching production companies:** `Settings → Companies` lists
  companies with production/demo badges and supports switching plus **Create
  company** (`POST /api/companies`, `system_admin` in auth-active mode; all
  reserved demo IDs and caller-supplied `is_demo` are rejected).
- **Branded demo invoice (`example-company`):** Invoices lists the seeded
  `DEMO-INV-1001` and other documents; selected detail offers **Preview /
  print view**, **Download HTML**, and **Download JSON**. `Settings → Invoice
  Branding` edits branding/logo with sanitized SVG preview and wordmark
  fallback.
- **Mobile:** the demo banner, company switcher, Settings modal tabs, and
  tables are wrapped for narrow viewports (`.sa-table-wrap`) and covered by
  the Playwright matrix.

## What the demo datasets include

### Single Example Company (`example-company`)

Uses `us-small-business-gaap` plus EUR/FX and interest helper accounts:

- **Core GL / periods:** prior fiscal year (`FY<asOfYear-1>`) hard-closed and
  current fiscal year open; 12+ months of posted balanced journals, a
  reversal (`reverses_tx_id`), a voided draft, and a draft journal.
- **AR (subledgers):** 7 customers, 16 posted invoices across all aging
  buckets, partial and full payments, one posted credit note, one draft
  invoice, and one approved-unposted invoice (AR aging ties to GL AR control).
- **AP (subledgers):** 7 vendors including 2 synthetic 1099 vendors
  (`00-000010x` tax IDs), 14 posted bills across aging buckets, partial/full
  payments, a posted payment batch, one bill credit, and one draft bill.
- **Banking:** Business Checking (`1010`), Business Savings (`1020`), card
  liability, prior-period CSV + current-period OFX imports, 2 bank rules,
  matched/unmatched lines, one completed reconciliation, and one open session.
- **FX:** EUR commodity, monthly rate history, partially settled EUR invoice
  and bill, realized FX posting, unrealized revaluation, and consolidation.
- **Budgets / dimensions / schedules:** 2 cost centers, 2 jobs, operating
  budget, tagged transactions, and recurring journals (historical + due).
- **AI (offline, no network):** deterministic pending document-ingestion and
  auto-categorization proposals, sample attachment SHA-256 metadata, and
  read-only Q&A / checklist runs.
- **Branding:** synthetic clean-room inline SVG mark, wordmark, terms/footer,
  and `DEMO-INV-1001` branded invoice document (see
  [INVOICE-BRANDING.md](INVOICE-BRANDING.md)).

### 4-Company Louisiana Demo Suite (`SURE_ACCOUNTING_ENTERPRISE_DEMO=1`)

Deterministic fixtures covering all optional enterprise modules (with
`2026–2027` federal/Louisiana payroll tax-engine support):

- **`example-la-restaurant` (Bayou Table Kitchens LLC):** 68 W-2 employees
  across 4 Louisiana locations (NOLA, Baton Rouge, Lafayette, Metairie),
  tipped FOH make-up & tipped overtime + BOH overtime, 4-location kitchen
  inventory (WAC) with a posted waste/shrinkage cycle count, and posted
  payroll runs.
- **`example-la-retail` (Pelican Goods Retail LLC):** 44 W-2 employees across
  3 stores (Mandeville, Slidell, Shreveport), semi-monthly payroll including
  an Operations Director crossing Social Security and Additional Medicare
  caps, retail commissions, 401(k)/health deductions, 3-store SKU inventory
  with reorder alerts, and an inter-store stock transfer.
- **`example-la-consulting` (Bayou Advisory Consulting LLC):** Solo Schedule C
  owner with `selfEmployedTax: true` and zero W-2 payroll rows, AR invoices,
  Owner Draws, and federal/Louisiana self-employed estimated tax summary
  (`2026–2027` supported).
- **`example-la-mechanical` (Gulf Coast Mechanical Systems LLC):** 40 W-2
  employees across Metairie Warehouse/HQ and 2 service trucks, specific-ID
  serialized HVAC chillers, 4 proposals (draft, sent, won with reserved
  chiller, lost), active projects with unbilled T&E, accrued/approved sales
  commissions, and 3 posted plus 1 draft payroll run.

## Reset and remove

- `reset` deletes all `is_demo = true` demo rows (for `example-company` in
  Flag-OFF/CLI mode, or all 4 Louisiana suite companies in Flag-ON API/UI
  mode) and recreates them deterministically from `asOf`. Production
  companies are never touched.
- `remove` deletes only `is_demo = true` demo rows (and, in Flag-ON mode,
  the synthetic `la-demo-payroll-clerk@example.invalid` user and any legacy
  `example-company` marked `is_demo = true`). Production companies, books,
  accounts, transactions, attachments, and memberships remain untouched.
- Both fail closed with `409 E_CONFLICT` if any reserved demo ID exists with
  `is_demo = false`.

## Production switch checklist

Use this checklist before running real books (and see
[INVOICE-BRANDING.md](INVOICE-BRANDING.md) for branding details):

1. **Back up** the database file (or take a SQLite/Turso/PG snapshot) and
   verify `PRAGMA integrity_check = ok`. Keep backups outside the live data
   directory and back up any payroll PII encryption keys separately.
2. **Create or select the production company** — start a fresh database with
   `sure-accounting init --db ./production.db --modules multi-company,auth,worm,subledgers,advanced-gl,ai`
   or create one via `sure-accounting company.create` / `POST /api/companies`.
   Never reuse any of the five reserved demo IDs (`example-company`,
   `example-la-restaurant`, `example-la-retail`, `example-la-consulting`,
   `example-la-mechanical`). Note that optional modules (`inventory`,
   `payroll`, `projects`, `selfEmployedTax`) default to `false` for all
   production companies even in a Flag-ON binary; enable only what each
   company needs via `Settings → Modules` (`PATCH /api/companies/:id/modules`).
3. **Apply the production chart of accounts** — `sure-accounting coa apply
   <template>` on the production book and review account codes, placeholders,
   archived states, and currency settings.
4. **Set legal/currency/fiscal calendar** — confirm `companies.legal_name`,
   `base_currency_code`, `fiscal_year_start_month`, tax IDs, and opening
   balances. Configure FX rates only from approved sources.
5. **Enable authentication, MFA, and RBAC** — apply/enable `auth`; create
   real users (no shared passwords), assign least-privilege roles
   (`system_admin`, `company_owner`, `controller`, `bookkeeper`,
   `ap_ar_clerk`, `auditor`, scoped AI agents, plus `payroll_clerk` /
   `payroll_approver` if payroll is enabled), set `mfa_policy`, and validate
   separation-of-duties rules.
6. **Configure WORM, S3, and backups** — enable `worm` with the intended
   `worm_mode` (`strict` for server, `outbox` for local-first), Object Lock
   retention, signed key management, and epoch-pinned encrypted backups.
7. **Enter production branding** — set real company details and upload a
   vetted inline SVG logo (`branding.set`, `branding.logo`, or `Settings →
   Invoice Branding`). Do not reuse demo branding text or logos.
8. **Verify reports and opening balances** — run Trial Balance (debits =
   credits), Balance Sheet (A = L + E), Income Statement, Cash Flows, GL
   Detail, Journal Register, AR/AP Aging, Vendor 1099/Tax, Budget Variance,
   and any enabled optional module reports. Confirm WORM certificate
   verification reflects the production chain.
9. **Remove demo data or keep it isolated** — preferably keep demo companies
   in a separate database. If they shared a database, remove them with
   `sure-accounting demo remove --yes` (CLI single demo) or
   `DELETE /api/demo {"confirm":true}` (`Settings → Example Companies →
   Remove`). Verify `GET /api/session` lists no `isDemo: true` companies and
   no demo clerk credentials remain.
10. **Confirm the demo banner is gone** — verify only `isDemo: false`
    companies appear, no demo badge/banner is shown, and the production
    company is selected. Re-run `doctor`, `verify:docs`, backups, and access
    checks before go-live.
