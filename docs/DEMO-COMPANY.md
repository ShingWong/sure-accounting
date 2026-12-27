<!-- SPDX-License-Identifier: MIT -->
# Example Company (Demo & Training)

`sure-accounting` ships a opt-in, synthetic **Example Company (Demo & Training)**
dataset for onboarding, training and UI development. It is generated offline
with a fixed internal seed and dates relative to `--as-of` (default: today),
using exact rational amounts and deterministic `demo-`-prefixed ids and
idempotency keys.

> **Synthetic data warning:** every customer, vendor, person, email
> (`@example.invalid`), address, tax id, document number and transaction is
> fictional. Do not mix demo records with production books. The demo company
> is marked `companies.is_demo = true` and is always created with
> `worm_enabled = false`.

## Reserved identity and safety

| Field | Value |
| --- | --- |
| Company id / slug | `example-company` |
| Legal name | `Example Company (Demo & Training)` |
| Base currency | `USD` |
| Chart of accounts | `us-small-business-gaap` (plus EUR/FX helper accounts) |
| Marker | `companies.is_demo = true` |
| WORM | `worm_enabled = false`, `worm_mode = outbox`; no WORM rows or S3 calls |

Safety guarantees:

- **Never overwrites production data.** If the reserved id/slug already exists
  without `is_demo = true`, `create`, `reset` and `remove` fail closed with
  `E_CONFLICT`. Existing production tables are not modified; only additive
  schema modules are applied.
- **Module allowlist.** `create` detects/applies only `multi-company`,
  `subledgers`, `advanced-gl` and `ai` (plus core). It never applies `auth` or
  `worm`. If an existing database already has `auth`/`worm` tables, they are
  left intact, demo never writes `worm_archives` rows and never contacts S3.
- **Scoped deletion.** `reset` and `remove` delete only rows scoped to
  `example-company` (and its books/currencies) in FK-safe order. Cleanup runs
  inside a transaction that verifies `companies.is_demo = true` (with a row
  lock on PostgreSQL), only rows created by the failing invocation are rolled
  back, and demo lifecycle mutations are serialized. `createCompany` rejects
  the reserved `example-company` id/slug so a production company can never be
  created under the demo identity.
- **Confirmation required.** `reset` and `remove` require `--yes` on the CLI or
  `{"confirm": true}` on the API; otherwise they fail closed with `E_CLI_ARGS`.
- **Auth-active authorization.** When the `auth` schema is active, demo
  `create`/`reset`/`remove` and global company creation are restricted to
  `system_admin` identities (resolved from the live user/memberships, never
  from an `is_demo = true` company or a caller-chosen `X-Company-Id`).
  `demo status` requires `system_admin` or report-read membership on
  `example-company` specifically. The creating system_admin receives a
  `company_owner` membership on the demo company; `--assign <email>` /
  `assignEmail` grants an existing user a non-admin membership capped below
  `company_owner` and never escalates a read-only `auditor` beyond `auditor`.
  Demo never creates users or shared/default passwords. Simple no-auth local
  mode works without memberships.

## Recommended usage (isolated database)

Running the demo in its own SQLite file keeps production and training data
separate:

```sh
# Creates core + multi-company/subledgers/advanced-gl/ai, the demo company,
# its book and the full synthetic dataset (10 non-WORM reports are validated).
sure-accounting demo create --db ./example-company.db --as-of 2026-12-16
sure-accounting demo status --db ./example-company.db
sure-accounting serve --db ./example-company.db --no-open
```

The server session payload exposes `isDemo: true` on the example company entry
so the UI can show a demo badge/banner and offer production-switch guidance.
The demo can also be created in an existing database; existing production
companies remain discoverable via both `companies` rows and orphaned
`books.company_id` backfill, and are flagged `isDemo: false`.

### Agent/API usage

```sh
sure-accounting --agent '{"command":"demo.create","args":{"db":"./example-company.db","as-of":"2026-12-16"}}'
sure-accounting --agent '{"command":"demo.status","args":{"db":"./example-company.db"}}'
sure-accounting --agent '{"command":"demo.reset","args":{"db":"./example-company.db","as-of":"2026-12-16","yes":true}}'
sure-accounting --agent '{"command":"demo.remove","args":{"db":"./example-company.db","yes":true}}'
```

HTTP API (same-origin session + CSRF token; `x-company-id` selects scope):

- `GET /api/demo/status`
- `POST /api/demo/create` — `{ "asOf": "YYYY-MM-DD", "assignEmail"?: "..." }`
- `POST /api/demo/reset` — `{ "asOf": "YYYY-MM-DD", "confirm": true, "assignEmail"?: "..." }`
- `DELETE /api/demo` — `{ "confirm": true }`

Each create/reset/remove writes an audit event (`demo.seeded`, `demo.reset`,
`demo.removed`). Deterministic writes mean identical `--as-of` values produce
the same ids, dates, amounts, invoice numbers and branding hash after reset.

## Using the Example Company in the Web UI

- **Settings → Demo & Training** shows live `/api/demo/status` (`absent`,
  `demo`, `conflict`, etc.), the synthetic dataset counts, a prominent
  synthetic-data warning and a **NO WORM** note (`worm_enabled=false`; no WORM
  rows, UI actions or S3 calls). Buttons are **Create Example Company**,
  **Open Example Company**, **Reset demo data** and **Remove Example Company**;
  reset/remove require explicit confirmation (browser confirm dialog), and all
  four mutations are disabled with a reason for roles other than
  `system_admin` (auth-active mode).
- **Empty-state prompt:** when the active book has no accounts/transactions and
  no demo company exists, Accounts shows a non-blocking **Try the Example
  Company** card with explicit **Create Example Company** / **Open Example
  Company** actions. Nothing is ever created automatically.
- **Open Example Company** switches the active company to `example-company`
  (the company switcher shows demo/production badges and `[DEMO]` labels). A
  persistent banner **“Example Company — synthetic training data”** appears
  above navigation with **Return to production company** (one-click return to
  the last non-demo company) and **Demo & training settings**. WORM navigation
  and actions are hidden for the demo company.
- **Creating the demo never switches the active production company** — the
  production company stays active until you explicitly click Open Example
  Company. **Reset demo data** and **Remove Example Company** delete/recreate
  only `example-company` rows; production companies, books, accounts,
  transactions, report screens and the company switcher remain intact.
- **Creating/switching production companies in the UI:** Settings → Company
  lists companies with production/demo badges and supports switching plus
  **Create company** (`id`/`slug`/`legalName`/`baseCurrency`/
  `fiscalYearStartMonth` via `POST /api/companies`, with validation and
  session/scope refresh). Company creation requires `system_admin` in
  auth-active mode; the reserved `example-company` id/slug is rejected.
  Creating a company switches to it; switching from demo to production works
  entirely in the UI (or via the banner button).
- **Branded demo invoice:** Invoices lists the seeded `DEMO-INV-1001` and
  other documents; selected document detail offers **Preview / print view**
  (scoped new tab carrying `companyId`/`bookId` query params), **Download
  HTML** and **Download JSON**. Settings → Invoice branding edits the demo
  branding/logo and shows live sanitized light/print + monochrome/currentColor
  previews plus wordmark fallback after **Remove logo**.
- **Mobile:** the demo banner, company switcher, demo/branding settings cards
  and AR/AP workbench forms are wrapped for narrow viewports
  (`.sa-table-wrap`) and covered by the Playwright matrix.

## What the demo dataset includes

All data is synthetic and uses the `us-small-business-gaap` COA plus a small
number of helper accounts (e.g. `5750 Interest Expense`, EUR bank/AR/AP/revenue
and expense accounts). Ledger math stays exact rational/BigInt.

- **Core GL / periods:** prior fiscal year (`FY<asOfYear-1>`) hard-closed and
  current fiscal year open via normal period APIs; 12+ months of posted
  balanced journals (sales + sales tax, inventory purchase, COGS, rent,
  payroll, utilities, insurance, depreciation, loan principal/interest, owner
  equity/draw, marketing, bank fees), a reversal (`reverses_tx_id`), a voided
  draft example and a draft journal for training.
- **AR (subledgers):** 7 customers, 16 posted invoices across all aging buckets
  (current/1–30/31–60/61–90/90+), partial and full payments, one posted credit
  note, one draft invoice and one approved-unposted invoice, multi-line and
  dimension-tagged lines. AR aging ties to the GL AR control account.
- **AP (subledgers):** 7 vendors including 2 synthetic 1099 vendors (`00-000010x`
  tax ids), 14 posted bills across aging buckets, partial/full payments and a
  posted payment batch, one bill credit and one draft bill. Vendor 1099/tax
  summary is populated and aging ties to the GL AP control account.
- **Banking:** Business Checking (`1010`) and Business Savings (`1020`) plus
  card liability setup; synthetic prior-period CSV and current-period OFX
  imports via `importBankStatement`, 2 bank rules, matched and unmatched lines,
  one completed reconciliation session/statement and one open session.
- **FX:** EUR commodity, monthly rate history in `advanced-gl.prices`, a EUR
  invoice and EUR bill partially settled, realized FX posting, unrealized FX
  revaluation (`fx-revaluation:...`) and a populated consolidation report.
- **Budgets / dimensions / schedules:** 2 cost centers, 2 jobs, current-year
  operating budget with monthly amounts for four accounts, tagged
  transactions, one recurring journal with historical scheduled runs
  (`scheduled_runs`) and one due recurring journal.
- **AI (offline, no network):** deterministic document-ingestion and
  auto-categorization proposals left `pending` for review, sample attachment
  metadata/SHA-256 hash, plus read-only Q&A and month-end checklist runs.
- **Branding:** synthetic clean-room inline SVG mark + “Example Company”
  wordmark, address/contact/tax id, invoice prefix/pattern, accent color,
  terms, footer and payment instructions. `DEMO-INV-1001` renders as a branded
  invoice document (see [INVOICE-BRANDING.md](INVOICE-BRANDING.md)).

## Reset and remove

- `reset` deletes all `example-company` demo rows (and its book/currencies)
  and recreates them deterministically from `--as-of`. It does not touch any
  other company. If seeding fails partway, the demo rows are cleaned up so a
  retry starts from a consistent state.
- `remove` deletes only `example-company` demo rows. Production companies,
  books, accounts, transactions, attachments and memberships are untouched.
- Both fail with `E_CONFLICT` if the reserved identity exists without
  `is_demo = true`.

## Production switch checklist

Use this checklist before running real books (and see
[INVOICE-BRANDING.md](INVOICE-BRANDING.md) for branding details):

1. **Back up** the database file (or take a SQLite/Turso/PG snapshot). Keep the
   backup outside the live data directory; configure WORM/epoch backups if
   required by policy.
2. **Create or select the production company** — either start a fresh database
   with `sure-accounting init --db ./production.db --modules multi-company,auth,worm,subledgers,advanced-gl,ai`
   or create it via `sure-accounting company.create` / `POST /api/companies`.
   Use a non-reserved id/slug, real legal name, base currency and
   `fiscalYearStartMonth` (1–12). Never reuse `example-company`.
3. **Apply the production chart of accounts** — `sure-accounting coa apply
   <template>` on the production book; review account codes, placeholders,
   archived states and commodity/currency settings.
4. **Set legal/currency/fiscal calendar** — confirm `companies.legal_name`,
   `base_currency_code`, `fiscal_year_start_month`, tax ids and opening
   balances. Configure FX rates only from approved sources.
5. **Enable authentication, MFA and RBAC** — apply/enable `auth`; create real
   users (no shared passwords), assign least-privilege roles (`company_owner`,
   `controller`, `bookkeeper`, `ap_ar_clerk`, `auditor`, scoped agents), set
   `mfa_policy` as required, and validate separation-of-duties rules.
6. **Configure WORM, S3 and backups** — enable `worm` with the correct
   `worm_mode` (`strict` for server, `outbox` for local-first), bucket/prefix/
   Object Lock retention, signed key management, and epoch-pinned encrypted
   backup policy. Verify `worm status`/`worm verify` against the intended
   bucket.
7. **Enter production branding** — set real company details and upload a
   vetted inline SVG logo (`branding.set`, `branding.logo` or API/UI). Confirm
   the logo is sanitized (stored canonical SVG + SHA-256) and the wordmark
   fallback works. Demo branding text/logo must not be reused.
8. **Verify reports and opening balances** — run Trial Balance (debits =
   credits), Balance Sheet (A = L + E), Income Statement, Cash Flows, GL Detail,
   Journal Register, AR/AP Aging, Vendor 1099/Tax and Budget Variance, and check
   the invoice document with the production branding. Confirm WORM certificate
   verification now reflects the production chain, not demo.
9. **Remove the demo or keep it isolated** — preferably keep the demo in its
   own `--db ./example-company.db`. If it shared a database, remove it with
   `sure-accounting demo remove --yes` or `DELETE /api/demo {"confirm":true}`.
   Verify `GET /api/session` no longer lists `example-company` and no
   `isDemo: true` company remains.
10. **Confirm the demo banner is gone** — the UI should show only
    `isDemo: false` companies, no demo badge/banner, and the production
    company should be the selected scope. Re-run `doctor`, `verify:docs`,
    backups and access checks before go-live.

## Louisiana 4-Company Demo Suite (`SURE_ACCOUNTING_ENTERPRISE_DEMO=1`)

When the optional enterprise demo flag is compiled ON, `POST /api/demo/create`
creates the deterministic 4-company Louisiana training suite instead of the
single legacy Example Company:

| Company ID | Legal name | Enabled modules | Headcount |
| --- | --- | --- | --- |
| `example-la-restaurant` | Bayou Table Kitchens LLC | inventory, payroll | 68 W-2 across 4 locations (NOLA 20 / BR 18 / Lafayette 16 / Metairie 14) |
| `example-la-retail` | Pelican Goods Retail LLC | inventory, payroll | 44 W-2 across 3 stores (Mandeville 16 / Slidell 15 / Shreveport 13) |
| `example-la-consulting` | Bayou Advisory Consulting LLC | selfEmployedTax only | 1 Solo owner (no payroll rows) |
| `example-la-mechanical` | Gulf Coast Mechanical Systems LLC | inventory, payroll, projects | 40 W-2 |

Safety and credential rules:

- Every company is created with `is_demo = true`, `worm_enabled = false`, and
  the exact `enabled_modules_json` shown above. Production companies
  (`is_demo = 0`) are never touched; create/reset fail closed with
  `409 E_CONFLICT` if any reserved demo ID already exists as production data.
- Create/reset generates a runtime random `payroll_clerk` password returned
  once in the API response (and in Settings → Example Companies via
  `#sa-demo-clerk-notice`). Only the auth password hash is stored; plaintext
  is never written to logs, audit events, metadata or WORM. The demo clerk is
  a member of the three payroll demo companies only and cannot see or access
  production companies.
- `DELETE /api/demo` removes all four Louisiana demo companies, demo
  credentials and any legacy `example-company` marked `is_demo = 1`, while
  leaving production companies intact. Reset/remove require `confirm: true`.
- Deterministic fixtures include restaurant tipped FOH/BOH OT, kitchen
  inventory and a posted waste count; retail semi-monthly payroll with the
  Operations Director crossing Social Security/Additional Medicare caps,
  retail commissions, 401k/health deductions, 3-store SKU stock with reorder
  alerts and an inter-store transfer; consulting Schedule C AR invoices,
  Owner Draws and 2026 SE tax data; and mechanical serialized HVAC chillers,
  four proposals (draft/sent/won/lost with a reserved chiller), active
  projects with unbilled T&E, accrued/approved commissions and three posted
  plus one draft payroll run.
