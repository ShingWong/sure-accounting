<!-- SPDX-License-Identifier: MIT -->
# Server-Hosted Web UI (Phase 4B)

The Phase 4B UI is a **server-hosted, zero-hydration** application built from
the Sure stack:

- `@shing.wong/sure-wasm-helper@0.2.1` (`createLoopbackHost`) serves the static
  UI, the single-port same-origin WebSocket channel and the HTTP API;
- `@shing.wong/sure-factor@0.8.4` generates every generic control module at
  build time (`form`, `data-table`, `menu`, `tree-table`, `split-line-editor`,
  `approval-banner`) into `ui/src/generated/` (gitignored, never hand-edited);
  its `split-line-editor` uses exact BigInt decimal string parsing (no float
  math), supports 3-decimal ISO currencies like KWD/BHD, supplies a
  `submitLabel` override (the journal composer renders "Save draft"), and
  opts in to exact BigInt rational fractions with `allowRationals: true`; its
  `menu` parser hardens caller SVG icons with an explicit SVG namespace/tag/
  attribute allowlist and control-character-stripped scheme checks;
- `@shing.wong/sure-ui@0.6.0` supplies the shared safe DOM factory
  (`h()`/`el()`), seven themes, notifications and opt-in `query-bar`/`sheet`
  component families (pills, money bar, inline/grid forms, `.sure-sheet`,
  `.sure-drawer`) while keeping the frozen 0.1.9 composition byte-identical;
- `@shing.wong/sure-state@0.2.0/core` supplies `createEntityStore` with
  `server-first` sync and version fencing; WebSocket push events feed each
  store's `applyPushEvent`;
- `@shing.wong/sure-state@0.2.0` (main entry, lazy) powers durable SQL sessions,
  RBAC + SoD, TOTP MFA and recovery codes through
  `createAccountingAuth`.

There is no React/Vue/Svelte runtime, no hydration bundle, and no hand-rolled
HTML markup strings. Every product source file imports `h` from
`@shing.wong/sure-ui`; the only committed HTML is the minimal document shell
(`ui/index.html`) that loads the theme/app/skin stylesheets and bundle.

## QuickBooks-grade UX (Stages 3 & 4)

- **Shell chrome:** slim 32px `.sa-demo-strip` (not a primary button), uniform
  32×32 toolbar hit targets with a live `#sa-toolbar-theme` theme/skin popover,
  structured multi-column `+ New` quick-create popover (all 13 kinds wired to
  destination dialogs), sticky scrollable sidebar rails with gradient mask and
  zero bottom glyph clipping across macOS/Windows/Linux skins.
- **Workspace triage:** one-line `Section / Title` headers, hidden-title
  horizontal `.sure-query-bar` forms, Account Register auto-load with 3-tile
  balance `.sure-money-bar`, clickable Invoice/Bill money-bar status filters,
  Journal status `.sure-pills`, and AI Assistant pills + inline
  Approve/Reject confirmations with MFA/RBAC/module gating.
- **Data entry & details:** full-canvas `.sure-sheet` composers for Journal
  Entry, Invoice/Credit Memo, Bill/Bill Credit and Payment Batch (3-column
  metadata band, spreadsheet `.sure-sheet__grid` with Enter-to-add-row, live
  totals, sticky footer with validity-synced save buttons), two-column
  `openFormDialog` defaults with annotated long/decimal fields, and native
  `.sure-drawer` row-click detail panels for Journals, Invoices, Bills,
  Accounts, AR Payments, Payment Batches and Aging while report-level aging
  exports stay on the page.

## Shell, Skins × Layouts × Themes, Dialogs & Settings (Stage 1)

The app HTML route enforces a strict `Content-Security-Policy` with
`style-src 'self'` (no `'unsafe-inline'`); report/print HTML keeps its separate
sandboxed `default-src 'none'; style-src 'unsafe-inline'` document policy.
Theme changes swap `<link id="sure-theme-link">` to `/themes/<name>.css`;
platform skin overlays compile to unlayered `/skins/<id>.css` loaded after
`/app.css` (never inside sure-ui `@layer sure.*`). All seven sure-ui themes
are composed with the explicit non-mail component list so `settings`, `tabs`,
`num`, `tree-table`, `dialog` and `modal` CSS blocks are active inside
`@layer sure.tokens, sure.components, sure.mobile;`.

- **Platform skins (`data-skin`):** `classic` (default Sure Console: 44px top
  bar, top-left accounting dropdown menus, centered company chip, top-right
  monochrome toolbar, 1400px workspace), `macos` (translucent vibrancy toolbar,
  220px expanded / 52px icon-rail collapsible sidebar, rounded sheets),
  `windows` (Fluent header + collapsible NavigationView rail, 4px corners,
  elevation shadows), `linux` (Adwaita flat headerbar, dense tables, monospace
  tabular numbers and focus rings).
- **Layouts (`data-layout` preference + resolved `data-device`):** `auto`
  (responsive), `desktop`, `tablet` (48px bar, drawer toggle, 40px touch icons,
  44px targets, slide-over navigation drawer, top settings tabs) and `phone`
  (48px header, sticky 56px bottom action bar, slide-up sheets, horizontally
  scrollable `.sa-table-wrap` with sticky first column). URL params
  `?skin=<id>&layout=<mode>&theme=<name>` and localStorage keys
  `sure-accounting-skin`, `sure-accounting-layout`, `sure-accounting-theme`
  persist selections and apply with zero reload.
- **Shared dialogs (`ui/src/dialogs.ts`):** native `<dialog class="sure-dialog">`
  primitives `openConfirmDialog()` (Escape/backdrop cancel, Cancel focused by
  default for destructive actions, optional `requirePhrase`, focus restore)
  and `openFormDialog()` (wraps `mountForm`, busy state, inline `role="alert"`
  errors, dirty-guard confirm discard, 409 resync via caller callbacks, focus
  restore). All `window.confirm`/`confirmAction` call sites use
  `openConfirmDialog`; the synchronous helper was removed.
- **Navigation & toolbar:** top-left menus/groups **Overview**, **Ledger ▾**
  (Chart of Accounts, Journals, Account Register, Trial Balance, Periods &
  Locks, GnuCash Import/Export), **Receivables ▾**, **Payables ▾**,
  **Treasury ▾** and **Reports ▾** (all financial reports plus deep-links
  pre-selecting Trial Balance / Income Statement / Balance Sheet / Cash Flows,
  WORM and AI) with RBAC/module filtering and keyboard Esc, arrow keys, Home and End +
  outside-click close. Center company switcher chip (`#sa-active-company` with
  `data-company-id`/`data-book-id`/`data-demo`, DEMO badge, switch dropdown and
  one-click production return) and live WS dot `#sa-connection-status`
  (`Live`/`connecting`/`disconnected`). Top-right monochrome toolbar: Quick New
  (`Alt+N`: journal/invoice/bill/account/customer/vendor), Reports/Print
  (`Alt+P`), AI & Approvals (`Alt+A`, live pending proposal badge), WORM
  (`Alt+W`, pending outbox badge), Settings (`Alt+,`) and Sign out (`⎋` when
  auth active); non-Escape shortcuts are ignored inside form fields.
- **Overview (default landing):** four live exact-rational KPI cards (Cash from
  trial-balance cash/bank accounts, Open AR/Open AP from aging reports, Net
  Income YTD from income-statement `ytdNetIncome`), Pending Actions (drafts /
  pending approval, unmatched bank lines, pending AI proposals), Quick Actions
  and empty-book onboarding (COA setup + `renderTryDemoCard` preserving
  `#sa-try-demo-create`/`#sa-try-demo-open` and “Try the Example Company”),
  all computed from existing APIs with RBAC/module guards.
- **Settings modal:** two-pane `.sure-dialog.sure-settings` with a 13rem left
  section list on desktop (top tabs on tablet/phone), Esc/Close, and sections
  **Appearance (Skin · Layout · Theme)**, **Companies**, **Invoice Branding**,
  **Example Company**, **Security & MFA** (including self-service
  **Change password** with current/new/confirm fields), **Users & Roles** (create
  users with `system_admin` available and assign multiple roles per user via
  checkboxes), and **Modules & integrations**. Appearance selects
  (`#sa-skin-select`, `#sa-layout-select`, `#sure-theme-switcher`) apply live
  and persist;
  `navigate("settings")` renders Overview behind the modal while the toolbar
  gear opens it over the current screen.

## List-first workbenches & on-demand dialogs (Stage 2)

Every workbench screen opens with the shared one-line `Section / Screen Title`
header (`screenHeader()` in `ui/src/helpers.ts`): Overview, Chart of Accounts,
Account Register, Trial Balance, Reports & exports, Periods & Locks, GnuCash,
WORM & Backups, Customers, Vendors, Invoices, Bills, Customer Payments,
Payment Batches, AR/AP Aging, Vendor 1099/Tax, Journals, Bank Reconciliation,
Budgets & Dimensions, Scheduled Journals, Multi-Currency FX and AI Assistant.
Primary `+ New ...` actions sit on the right of the header, tables are
full-width inside `.sa-table-wrap`, and monetary columns/cells use `.sure-num`
tabular-nums spans (`numCell()` or explicit `sure-num` classes) for list
totals, detail lines/splits, variance, aging/tax, builder totals and dynamic
report monetary cells.

Short create/utility forms open on demand through `openFormDialog(...)`
(native `<dialog class="sure-dialog">` with busy state, inline `role="alert"`
errors, dirty-guard discard confirm, Escape/backdrop close, focus restore and
single-active-modal enforcement): Accounts `+ New Account` / row edit /
`Apply COA`, Customers/Vendors `+ New Customer`/`+ New Vendor` and row edit,
Periods `+ Open Period` (soft/hard/year-end close and year-end actions use
native confirm dialogs), Settings → Companies `+ New Company`, Settings →
Users & Roles `+ New User`, Bank Reconciliation `+ Import Bank Statement` and
`Match & Reconcile`, Customer Payments `+ Record Payment` (auto-open when
arriving from an invoice Apply payment action), Budgets `+ Add Budget` and
dimension create forms, and FX `+ Set FX Rate` (set-rate/revalue/consolidate).
Multi-line composers (Journals, Invoices/Bills, Payment Batches, Scheduled
Journals) use the shared `openModalDialog(...)` primitive (same header/close,
inline error, dirty-guard, busy and focus-restore behavior) instead of
permanent empty composer walls; clicking a draft row opens the editable
composer while posted/voided documents remain inspectable with lifecycle
actions and native confirmations. The journal composer retains exact `1/3`
rational inputs and balanced split validation; invoice/bill composers retain
real contact/currency/account/dimension pickers and live line totals. Filters
stay inline; pagination, 409 conflict resync, RBAC/module gating, unique DOM
IDs, WS cleanup/guards and `requestFormOpen` Quick New routing (toolbar/
Overview actions navigate and open the destination create dialog) are
preserved. Read-only roles see no mutation forms/dialogs and retain the
compact read-only budget-variance/FX-consolidation query forms. Settings
Invoice Branding logo removal now also routes through `openConfirmDialog`.

Stage 2 tests: `ui/test/ui-stage2.test.mjs` guards header/`.sure-num`/dialog
trigger/Quick New contracts, zero HTML sinks/`window.confirm` and focus
restore primitives; Playwright adds list-first dialog coverage across the
workbenches, native dialog dirty-guard/Escape/focus restore, and a full
`390×844` mobile + `768×1024` tablet sweep over all screens and open dialogs
including nested Settings dialogs, horizontal-overflow checks, scrolling table
wraps and phone sticky first-column behavior.

## Build and run

```sh
npm run build          # includes sure-factor generation + esbuild UI bundle
sure-accounting serve --db ./data/accounting.db --port 8788 --no-open
sure-accounting serve --db ./data/auth.db --auth --no-open
```

`serve` is a long-running human command; under `--agent` it fails closed with
`E_CLI_UNSUPPORTED` (exit 2). The default `init` minimal 7-table Core GL SQLite
profile runs in simple mode with a local owner identity and no login ceremony.
When the `auth` schema module is active, login/registration/MFA/session
cookies are enforced. Non-loopback binds require both `--allow-remote` and the
`auth` module, plus either a CLI/env-seeded owner
(`SURE_ACCOUNTING_ADMIN_EMAIL` / `SURE_ACCOUNTING_ADMIN_PASSWORD`, consumed and
deleted at startup) or `SURE_ACCOUNTING_BOOTSTRAP_SECRET` (then first-run
`POST /api/auth/register` must supply the `x-bootstrap-secret` header). First-run
bootstrap is atomic (one transaction creates the `company_owner` membership in
the server-selected default company and ignores client `role`/`companyId`).

**MFA encryption key:** TOTP state in `user_mfa.totp_secret_encrypted` is
AES-256-GCM encrypted (`v1:<iv>:<tag>:<ct>`, AAD=userId). Set
`SURE_ACCOUNTING_MFA_KEY` (32 bytes as 64 hex chars or base64) whenever MFA is
used; enrollment/read fail closed with `E_MFA_CONFIG` if unset or if a legacy
plaintext row is encountered. `SURE_ACCOUNTING_MFA_OLD_KEYS` accepts
comma-separated decrypt-only keys for rotation.

**Transport hardening:** loopback binds reject HTTP/WS requests whose `Host` is
not `127.0.0.1:<port>`, `localhost:<port>`, or `[::1]:<port>` (403; malformed
Host 400). `X-Forwarded-Proto` is ignored unless `--trust-proxy` is explicitly
enabled. Cookies default to `Secure` under `--allow-remote` /
`--secure-cookies` and when trust-proxy sees `X-Forwarded-Proto: https`.
Login attempts are rate-limited per IP/account (429 `E_RATE_LIMITED`) and
MFA verification revokes the pre-MFA session after 5 failed codes.

## Screens

Navigation is grouped into the Overview landing screen plus **Ledger**
(Chart of Accounts, Journals, Account Register, Trial Balance, Periods & Locks,
GnuCash Import/Export), **Receivables** (Customers, Invoices & Credit Notes,
Customer Payments, AR Aging), **Payables** (Vendors, Bills & Bill Credits,
Payment Batches, AP Aging, Vendor 1099/Tax), **Treasury** (Bank Reconciliation,
Budgets & Dimensions, Scheduled Journals, Multi-Currency FX) and **Reports**
(All Financial Reports, report deep-links, WORM, AI) plus the toolbar Settings
modal. Every route is guarded by module flags and active-company RBAC in
`navigate()`/`refreshSession()`; unauthorized items are omitted and redirect
safely to Overview. When the active company is a demo company (`isDemo: true`,
either `example-company` or one of the 4 Louisiana suite companies), WORM is
hidden entirely, a DEMO badge appears on the company chip, and a persistent
demo banner is shown under the header.

All workbenches share the same data-entry UX: filtered/paginated master list
with status badges and totals → selected detail with a `renderApprovalBanner`
action bar/approval banner (state-driven actions, RBAC/SoD disabled reasons) →
generated edit form, real record pickers populated from stores/APIs (no raw
ID/JSON inputs in normal flows), server-first refresh + WebSocket reload
subscriptions, 409 conflict resync, dirty-edit preservation, single toast
errors, accessible labels and `.sa-table-wrap` responsive tables/forms.

| Screen | Stack components | Verbs / flows |
| --- | --- | --- |
| Sign in / Register / MFA | generated `form` | first-run owner registration, login, TOTP/recovery verification, logout |
| Accounts / COA | generated `tree-table`, generated `form`, generated `approval-banner`, `sure-ui h()` | apply any of the 9 MIT COA templates, searchable/filterable tree (status/type), add/edit/archive accounts with optimistic version + inline validation, Open register shortcut; non-blocking “Try the Example Company” empty-state card when no accounts/transactions and no demo company |
| Journals | generated `form`, generated `data-table`, `approval-banner`, product-domain `ui/src/journal-lines.ts` (reuses generated split math) | filtered/paginated list (status/account/date/search), composer with real account pickers + balanced exact split lines, edit existing draft (`PATCH` + `expectedVersion`), create/update draft, approve/post/reverse/void/copy, attachment metadata count/digest display, closed-period warning + `E_PERIOD_CLOSED` mapping, sure-document journal-register voucher print/download |
| Register | generated `form`, generated `data-table` | account running balance with account picker, date/status filters and journal drill-down rows |
| Trial Balance | generated `form`, generated `data-table`, generated `approval-banner` | exact rational debit/credit columns, balanced proof, currency/as-of/include-zero/pending, HTML/CSV/JSON download + scoped print view/Reports link |
| Periods & Locks | generated `form`, `data-table`, `approval-banner` | open, soft/hard close, year-end close (closing entries), reopen; active lease-lock inspector |
| WORM | generated `form`, `data-table`, `approval-banner`, `sure-ui h()` | Hidden from nav when `modules.worm=false`, the active company role lacks `worm:verify`, or the active company is a demo company (`isDemo: true`); read-only roles see verify/proof but no Sync/Create backup/Restore controls; status/mode/head/pending, sync, DB-vs-S3/S3-only verify, transaction proof export, encrypted epoch backup, gated restore + replay with optional offline key input; server-first status store with WS `worm` reload push and company-switch refresh |
| Reports | generated `form`, generated `data-table`, generated `approval-banner`, `sure-ui h()` | Server-scoped report query form (type, currency, dates, basis, comparative, budget id/year) populated from `GET /api/reports` (live `defaultCurrency`, hides `worm-certificate` without the worm module or `worm:verify`), preview table from deterministic single-format JSON, exact guard status/totals summary, and export actions to download print-ready HTML (`@page` + CSP sandbox), JSON or CSV or open the standalone print view carrying `companyId`/`bookId` query scope; hidden for roles without `report:read` (redirects to Overview on company switch if role loses access) |
| Customers / Vendors | generated `form`, `data-table`, `approval-banner`, `sure-ui h()` | search/status/1099-filtered paginated lists, create/edit/archive customers (email/billing address/currency/terms/tax id) and vendors (`is_1099`, tax id, terms, default expense account picker) with expectedVersion and WS `subledger` refresh |
| Invoices (AR) | generated `form`, `data-table`, `approval-banner`, product-domain `ui/src/document-lines.ts` | filtered/paginated list (docType invoice/credit_note, status, customer, dates, search, client-side aging), detail with line table/actions, draft editor with customer/currency pickers, number suggestion, dates, terms/memo and reusable exact-rational line editor (description/account/qty/unit price/tax/cost center/job, live subtotal/tax/total), create/update draft, approve/post/void, copy to new draft, create credit note from invoice, apply payment shortcut, email action (disabled hint unless `mail` module configured), branded invoice preview/print view + HTML/JSON download with query scope |
| Payments (AR) | generated `form`, `data-table`, `approval-banner` | open-invoice picker with exact outstanding balances (blank amount applies full outstanding), overpayment validation, date/method/reference/idempotency key, payment list with filters/details; pre-selected when arriving from an invoice “Apply payment” action |
| Payment Batches (AP/AR) | `sure-ui h()` batch builder, generated `data-table`, `approval-banner` | currency/document-set picker, multi-select eligible posted bills/invoices with live exact total, duplicate/overpayment guard, create draft batch, approve/post with creator SoD disabled reasons, batch detail with line items and print button |
| AR Aging / AP Aging | generated `form`, `data-table`, `approval-banner` | as-of/currency filtered server report, bucket summary + open-item table, row drill-down into Invoices/Bills, HTML/CSV/JSON download, scoped print view and Open in Reports link |
| Vendor 1099/Tax | generated `form`, `data-table`, `approval-banner` | tax-year/currency filtered vendor summary, tax-id-last-4/billed/paid table, row detail drill-down, exports/print view/Reports link |
| Bank Reconciliation | generated `form`, `data-table`, `approval-banner` | statement filters, CSV/OFX/QFX/QBO/QIF/MT940 import with account picker, statements + line detail with match status, statement/account/session pickers for match/start/complete reconciliation actions, sessions and bank rules tables |
| Budgets & Dimensions | generated `form`, `data-table`, `approval-banner` | budget list/details, create budget, amount entry and variance table with budget/account pickers, cost center and job creation with customer picker |
| Scheduled Journals | generated `form`, `data-table`, `approval-banner`, product-domain `ui/src/journal-lines.ts` | recurring journal composer with real account pickers and balanced split template lines (no raw JSON textarea), currency/date pickers, create/run due occurrences, schedule detail pause/resume, runs table |
| Multi-Currency FX | generated `form`, `data-table` | currency pickers for FX rate set, revaluation and consolidation date/base currency, status summary and result table |
| AI (optional) | generated `form`, `data-table`, `approval-banner` | proposal list with live All/Pending/Approved/Rejected `.sure-pills` filters and inline Approve/Reject buttons (confirm dialog with optional post-to-GL checkbox; MFA/RBAC/SoD server-enforced), header-modal Ingestion and Q&A/checklist dialogs, visible only with `modules.ai` + `ai:read` |
| GnuCash | generated `form` + product-domain `ui/src/gnucash-panel.ts` | lazy clean-room XML/SQLite export download and import file upload (dry-run supported) |
| QuickBooks | generated `form` + product-domain `ui/src/quickbooks-panel.ts` | lazy clean-room IIF/QBO CSV/ZIP export download and raw import upload with all import formats, Dry Run enabled by default, L1–L4 status badges and plan-fingerprint-confirmed commit (`account:manage` + `journal:post`; export requires `report:export`; hides when `modules.quickbooks=false`) |
| Overview | sure-ui `h()` + generated `data-table`, product-domain `ui/src/overview-screen.ts` | default landing; 4 live exact-rational KPI cards (Cash, Open AR, Open AP, Net Income YTD); Pending Actions (drafts/pending approval, unmatched bank lines, pending AI proposals) and Quick Actions; RBAC/module-guarded; empty-book onboarding with COA setup and Example Company prompt (`#sa-try-demo-create`/`#sa-try-demo-open`) |
| Settings modal | sure-ui `h()` + generated `form`/`data-table`/`approval-banner`, product-domain `ui/src/settings-screen.ts`, `ui/src/demo-panel.ts`, `ui/src/branding-panel.ts` | two-pane `.sure-dialog.sure-settings` (13rem desktop left list, top tabs tablet/phone, Esc/Close); Appearance (Skin/Layout/Theme live selectors persisted with zero reload); Companies (table + switch + Create company); Example Company / Example Companies (status, counts, NO WORM, Create/Open/confirmed Reset/Remove, plus 4-company Louisiana table and one-time clerk notice when Flag-ON); Invoice Branding preview/edit/logo; Security & MFA (TOTP + self-service password change); Users & Roles; Modules & integrations |

Product-domain UI modules (all markup still comes from generated sure-factor
components or shared `sure-ui` `h()`; no HTML strings, HTML sinks or local DOM
factories): `ui/src/gnucash-panel.ts`, `ui/src/quickbooks-panel.ts`,
`ui/src/branding-panel.ts` (branding form/logo preview), `ui/src/demo-panel.ts`
(demo card and empty-state promo), `ui/src/document-lines.ts` (invoice/bill
line-item editor), `ui/src/journal-lines.ts` (journal split-line composer
reusing generated split math), `ui/src/contacts-payments-screens.ts`,
`ui/src/document-workbench.ts`, `ui/src/journals-screen.ts`,
`ui/src/settings-screen.ts`, `ui/src/treasury-screens.ts`,
`ui/src/workbench.ts` and `ui/src/rational.ts` (shared product-domain
workbench/rational helpers). These are documented for hub stack policy; where a
generic control is missing upstream, the hub/catalog extension path is the
preferred follow-up rather than additional product-local wrappers.

**Demo banner and company switching:** when the active company has
`isDemo: true`, a persistent banner “Example Company — synthetic training
data” renders with **Return to production company** (one-click switch to the
last non-demo company, falling back to the first non-demo company) and a
Demo & training settings button, and WORM navigation/actions are hidden.
Company creation/switching refreshes the session, core stores, WebSocket scope
and screen route safely (preserving the current screen when still authorized,
otherwise redirecting to Overview).

## HTTP API

All API routes are same-origin JSON under `/api`, never emit wildcard CORS
headers, refuse cross-origin `Origin` requests, and enforce a double-submit CSRF
token (`sure_accounting_csrf` cookie + `x-csrf-token` header) on every mutation
(`POST`/`PATCH`/`PUT`/`DELETE`). Session tokens live in an `HttpOnly`,
`SameSite=Strict` cookie (`sure_accounting_session`), never in `localStorage`.
The response envelope is `{ ok: true, data }` or
`{ ok: false, code, error, details }` with the `docs/ERRORS.md` HTTP mapping.

| Route | Purpose |
| --- | --- |
| `GET /api/health` | zero-I/O `core.wasm` ABI/import proof, SQLite/engine and auth status |
| `GET /api/session` | session/CSRF bootstrap, active company/book, base currency, module flags |
| `GET /api/auth/status` | auth mode, first-run registration state, CSRF token |
| `POST /api/auth/register`, `/api/auth/login`, `/api/auth/logout`, `/api/auth/mfa/verify` | auth lifecycle (first registration is closed after bootstrap) |
| `POST /api/auth/password` | self-service password change for the signed-in user: verifies `currentPassword`, validates the new password policy, keeps the current session active, and revokes all other sessions/WS clients for the account |
| `POST /api/mfa/enroll`, `/api/mfa/confirm`, `/api/mfa/disable` | TOTP + recovery-code MFA management (encrypted secrets; policy may block disable) |
| `GET/POST /api/roster`, `PATCH /api/roster/:id/role`, `PATCH /api/roster/:id/status` | company-scoped user/role administration; user creation and `PATCH .../role` accept either legacy `role` or a multi-role `roles[]` array (one membership row per role; `PATCH` replaces the company role set); creating global users requires `system_admin` in auth-active multi-company mode (and never accepts a demo-company scope as authorization); `system_admin` escalation/modification is protected and `users.is_system_admin` is synchronized with the `system_admin` role |
| `GET /api/coa`, `POST /api/coa/apply` | COA catalog + atomic template apply |
| `GET/POST /api/accounts`, `GET/PATCH /api/accounts/:id`, `POST /api/accounts/:id/archive` | COA CRUD with `expectedVersion` fencing (409 `E_CONFLICT`) |
| `GET/POST /api/transactions`, `GET/PATCH /api/transactions/:id`, `POST /api/transactions/:id/{approve,post,reverse,void}` | exact-rational journal lifecycle with RBAC/SoD; draft `PATCH` supports description/num/date/currency/idempotency/attachments/splits with closed-period, immutability and `expectedVersion` guards; list supports status/date/account/currency/`q`/`limit`/`cursor` filters with `nextCursor` |
| `GET /api/register`, `GET /api/trial-balance` | exact register and trial-balance reports |
| `GET /api/reports`, `GET /api/reports/:type` | Phase 6A report metadata/preview/export: `GET /api/reports` returns role/module-visible report types, currencies and live database `defaultCurrency`; `GET /api/reports/:type` accepts `format=json` (preview envelope, no JSON round-trip) or `format=html\|csv\|json&download=1` (raw file with `Content-Disposition`, `X-Sure-Report-*` headers, strict CSP + `X-Frame-Options: DENY` + `Referrer-Policy: no-referrer` + `Cross-Origin-Opener-Policy: same-origin` for HTML). Optional membership/book-validated `companyId`/`bookId` query params support header-less print views; header/query conflicts return 400. All routes require the resolved `{companyId, bookId}` scope and `report:read` RBAC; `worm-certificate` requires both `report:read` and `worm:verify` plus the `worm` schema module and fails closed on tampered/wiped/unverified chains with `E_REPORT_GUARD` (`E_GUARD`) |
| `GET/POST /api/customers`, `/api/vendors`; `PATCH /api/{customers,vendors}/:id`; `POST /api/{customers,vendors}/:id/archive` | Contact management with `q`/`status`/`limit`/`cursor` list filters and `nextCursor`, optimistic `expectedVersion` updates and archive (`report:read` list, `customer:manage`/`vendor:manage` mutations) scoped to active company/book |
| `GET/POST /api/invoices`, `/api/bills`; `GET/PATCH /api/{invoices,bills}/:id`; `POST /api/{invoices,bills}/:id/{approve,post,void,email}` | AR/AP legal documents with draft/approve/post workflow, SoD/creator checks, immutability errors, optional email, draft header/line `PATCH` with exact server-side rational recomputation and optimistic fencing, and docType/status/contact/date/currency/`q`/`limit`/`cursor` filters; `payment:manage`/`invoice:manage`/`bill:manage` + `journal:post` RBAC |
| `GET/POST /api/payments`, `/api/payment-batches`; `GET /api/payment-batches/:id`; `POST /api/payment-batches/:id/{approve,post}` | Exact-rational payment application and batches with SoD/RBAC, GL settlement and WORM events; payment/batch list filters (`invoiceId`/`batchId`/status/date/`q`/`limit`/`cursor`) and single-batch fetch |
| `GET/POST /api/companies` | Company discovery (including `isDemo` and orphaned book-company discovery; archived companies are never resurrected) and validated creation (`id`/`slug`/`legalName`/`baseCurrency`/`fiscalYearStartMonth`) without overwriting existing companies; requires `system_admin` in auth-active mode (never authorized from a demo-company scope or caller-chosen `X-Company-Id`), rejects reserved `example-company` |
| `GET /api/demo/status`, `POST /api/demo/create`, `POST /api/demo/reset`, `DELETE /api/demo` | Demo lifecycle (single `example-company` when Flag-OFF; 4-company Louisiana demo suite `152 W-2 + 1 Solo` with one-time runtime `payroll_clerk` password when built with `SURE_ACCOUNTING_ENTERPRISE_DEMO=1`) with CSRF, auth/RBAC (`system_admin` for create/reset/remove; status requires `system_admin` or report-read membership on a demo company; simple local mode allowed), explicit `confirm:true` for reset/remove, bounded `asOf`/`assignEmail` (assigned roles capped below `company_owner`), DELETE body allowlist/cleanup/WS invalidation, and audit events (`demo.seeded`/`demo.reset`/`demo.removed`) under a non-demo audit company; see `docs/DEMO-COMPANY.md` |
| `GET/PUT /api/branding`, `POST/DELETE /api/branding/logo` | Company-scoped branding text and sanitized inline SVG logo (`E_BRANDING_INVALID`/`E_SVG`), optimistic `expectedVersion`, CSRF, RBAC (`report:read` / `company:manage`) and audit events; see `docs/INVOICE-BRANDING.md` |
| `GET /api/invoices/:id/document`, `GET /api/bills/:id/document`, `GET /api/reports/invoice` | Deterministic branded invoice/credit-note/bill document HTML/JSON (inline SVG logo + wordmark fallback, flowing line table, `E_GUARD` totals checks, CSP sandbox; no external resources). Document routes accept membership/book-validated `companyId`/`bookId` query scope for header-less print/new-tab previews (header/query conflicts return 400) |
| `POST /api/bank/import`, `GET /api/bank/statements`, `GET /api/bank/sessions`, `/api/bank/statements/:id/match`, `POST /api/bank/sessions`, `POST /api/bank/sessions/:id/complete` | Clean-room bank import, rule/candidate matching and reconciliation sessions with statement locks and fail-closed mismatch checks; `GET /api/bank/sessions` lists company/book-scoped reconciliation sessions for pickers |
| `GET/POST /api/fx/rates`, `POST /api/fx/{revalue,realized}`, `GET /api/fx/consolidation` | Exchange rate feed, unrealized/realized FX postings and exact consolidation over `advanced-gl` prices |
| `GET/POST /api/dimensions/{cost-centers,jobs}`, `POST /api/dimensions/tag`, `GET/POST /api/budgets`, `POST /api/budgets/:id/amounts`, `GET /api/budgets/:id/variance` | Cost centers/jobs tagging, budget amounts and exact variance projections |
| `GET/POST /api/scheduled`, `POST /api/scheduled/run`, `GET /api/scheduled/runs`, `POST /api/scheduled/:id/{pause,resume}` | Recurring journals with idempotent scheduled runs through `advanced-gl` recurrences |
| `GET /api/ai/proposals`, `POST /api/ai/{ingest,categorize,anomalies,qa}`, `GET /api/ai/checklist`, `POST /api/ai/proposals/:id/{approve,reject}` | Optional AI workflows (`ai:read`/`ai:manage`/`ai:approve`) with MFA/SoD approval, policy-gated GL posting and WORM `ai.decision_sealed` events; forbidden when the AI module is disabled |
| `GET/POST /api/periods`, `POST /api/periods/:id/{close,reopen,year-end-close}`, `GET /api/locks` | period lifecycle (authorization before period lookup; year-end-close accepts `closingAccountId`), and company-scoped active lease locks (unfiltered only for `system_admin`) |
| `GET /api/gnucash/export`, `POST /api/gnucash/import` | lazy clean-room GnuCash bridge (64 MiB cap, temp-file isolation; import requires `account:manage` + `journal:post`, passes actor roles into period/SoD gates, omits temp path) |
| `GET /api/quickbooks/export`, `POST /api/quickbooks/import` | lazy clean-room QuickBooks bridge (`report:export` for read-only ZIP/IIF/CSV export with `nosniff`/`no-store`; 16 MiB raw import requires `account:manage` + `journal:post`, authenticated company/book scope, CSRF and `x-quickbooks-*` headers including plan hash and optional source id/encoding; returns full counts, `planFingerprint`, `importBatchId`, `reconciliation`, `trialBalancePreview`, `warnings`; rejects `format=iif&includeNonPosted=true` with 400 `E_CLI_ARGS`) |
| `POST /api/periods/:id/year-end-close` | year-end closing entries into retained earnings with period/WORM-gate rules |
| `GET /api/worm/status`, `POST /api/worm/sync`, `POST /api/worm/verify`, `GET /api/worm/proof/:tx`, `POST /api/worm/backup`, `POST /api/worm/restore`, `PATCH /api/worm/policy` | WORM status/sync/verify/proof/encrypted epoch backup/restore+replay/policy, company-scoped and RBAC-gated (`worm:verify`, `worm:configure`, `backup:run`). In auth-active multi-company mode global backup/restore and bucket/prefix policy changes additionally require `system_admin`; HTTP restore is disabled unless `SURE_ACCOUNTING_ALLOW_HTTP_RESTORE=1` + `system_admin` + request-provided offline `secretKey` (never server-disk private key), and after restore all sessions/leases are cleared and WS clients invalidated. All backup inputs (`chunkSize` 65536..64 MiB, `retentionDays` 1..36500, `backupId`/`bucket`/`prefix` regexes) are validated and status/errors redact host paths/last_error. |

Every data request resolves `{ companyId, bookId }` from the authenticated
identity and optional `x-company-id` / `x-book-id` headers using indexed
`auth.getUser` / `auth.membershipsForUser` lookups. The server verifies
membership in `company_memberships` and book ownership before calling any store
method with explicit `{ companyId, bookId }` scope; cross-tenant headers fail
closed with `E_COMPANY_NOT_FOUND`. Lock/disable removes active SQL sessions and
each request re-checks live user status/roles (cached `system_admin` is never
trusted); `companies.mfa_policy` (`required-admin` / `required-all`) blocks
data routes with `E_MFA_REQUIRED` until enrollment and blocks MFA disable. The
same scope is embedded in each WS connection's `hello` handshake; broadcasts
fail closed without a company scope, revalidate session/membership, and skip
`period` events for roles without `period:read` (such as `agent_scoped`).

## WebSocket push and 409 resync

The browser connects to `ws(s)://<same-origin>/ws` (same port as the UI; the
`createLoopbackHost` single-port mode). On open it sends
`{ type: "hello", companyId, bookId }`; the server authenticates the session
cookie, verifies company/book membership, and accepts push messages only for
that scope. Mutations broadcast `{ entityType, type, entity, companyId, bookId }`
to matching connections; the client feeds `created`/`updated` events into
`sure-state`'s `createEntityStore.applyPushEvent` (version-fenced) and handles
`reload` invalidations by re-fetching.

Entity stores use `sync: "server-first"` and `versioning: true`. A stale
mutation (for example editing an account from a client that missed the latest
update) sends its old `expectedVersion`; the server fails with HTTP 409
`E_CONFLICT`, the UI displays the persistent conflict banner
`Conflict detected (409): … Resynced to the latest server state.`, and calls
`fetch()` to replace local state with authoritative server data.

## Packaging and performance gates

`scripts/package-sea.mjs` uses `@shing.wong/sure-wasm-helper/packager` to build
the real single-file SEA binary (`linux-x64` and, when run on Windows,
`win32-x64` / `sure-accounting.exe`) bundling the CLI/server, `core.wasm`, the
SQLite built-in, `sure-store`'s contract JSON, all 8 `catalog/coa/*.json`
templates, and the built UI assets. The packaged prelude extracts assets to a
content-addressed cache and exports `SURE_APP_UI_DIR` / `SURE_APP_CORE_WASM`;
`sea-entry.mjs` maps server flags to `serve`, points `SURE_STORE_CONTRACTS` at
the extracted contract, and sets `SURE_ACCOUNTING_COA_DIR` to the extracted
COA catalog.

Three real gates run in CI (Linux x64, 5-run median):

- headless `--agent doctor` CLI: **< 150 ms** (`npm run bench:cold`);
- packaged SEA server spawn → `core.wasm` + SQLite ready + HTTP 200 UI:
  **< 300 ms** (`npm run package:sea && npm run bench:sea`), with isolated
  `XDG_CACHE_HOME`/`LOCALAPPDATA` and a fresh SQLite DB per run;
- isolated SEA smoke (`npm run smoke:sea`) outside the checkout: COA GET/apply,
  accounts, UI assets, GnuCash export/import dry-run (no temp path leak),
  packaged `coa` CLI in human + `--agent` form and packaged `report` export;
- report projection (`npm run bench:reports`): 5-run median **< 10 ms** for
  100-row Trial Balance and 100-row GL Detail (sure-document HTML).

## Upstream extension notes

The published `@shing.wong/sure-store@^0.6.1` package ships the contributed
generic catalog YAMLs (`tree-table`, `split-line-editor`, `approval-banner`)
and the `SURE_STORE_CONTRACTS` override for packaged hosts (upstream commits
`6018415`, `bdfd3dd`, `01e8a2d`). `sure-accounting` consumes it directly from
npm; the temporary `vendor/` tarball was removed (`HUB-VER-002`).

The published `@shing.wong/sure-factor@^0.8.4` generator adds the Stage 2
`layout`/`hideTitle`/`span`/`inputMode`/`numeric` APIs and retains the earlier
0.8.3 fixes:
`auth-login`/`auth-register` classification heuristic, emits an exact
string→BigInt decimal `split-line-editor` (no IEEE-754 `Number` math), adds
opt-in exact reduced BigInt rational totals via `allowRationals: true`, and
hardens the `horizontal-icon-menu` `parseSvgIcon` path with an explicit SVG
namespace/tag/attribute allowlist plus `^\s*` scheme stripping (0.8.3,
resolving the earlier `/^s*/` regex typo). `ui/src/journal-lines.ts` now
delegates totals directly to generated `splitTotals(mapped, { currency,
allowRationals: true })` and retains only product line-level validation.

## Review hardening notes (Phase 4B remediation)

`REV-ACC-4B-001`..`025` remediation hardened tenant-scoped roster/role grants,
session revocation on lock/disable/MFA changes, AES-256-GCM TOTP storage,
GnuCash import authorization/period enforcement, DNS-rebinding Host allowlist +
`trustProxy`, atomic remote-safe first-run bootstrap, SEA COA asset bundling,
`mountForm` generation-token resync, exact split editor metadata/decimal
handling, PostgreSQL `getRegister` placeholders, login/MFA rate limiting +
async scrypt, company MFA policy, WS revalidation/filtering, company-scoped
locks, secure-cookie CLI wiring, O(1) auth lookups, UI WS/store/theme/MFA
lifecycle fixes, mobile split-editor scroll wrapping, real TOTP/GnuCash E2E
coverage, isolated SEA benchmarks, CSRF/session rotation + atomic MFA
anti-replay, 500 redaction/path/digit caps, fail-closed startup edges, and the
UI polish/a11y bundle. See `session-state.md` §9 for the per-finding map.

## Reports screen (Phase 6A)

`ui/src/screens.ts` `reportsScreen()` composes only Sure catalog/generated
pieces: the shared sure-ui `h()`/`replaceChildren()` factory, the generated
`form` (metadata-driven report query), generated `data-table` (server JSON
preview) and generated `approval-banner` (HTML/CSV/JSON download + print-view
actions). No local DOM factory or HTML sink was added and no generated file was
edited by hand; the build regenerates the same six sure-factor components.
RBAC/module visibility comes from `GET /api/reports` (server filters
`worm-certificate` unless the `worm` module and `worm:verify` are present) and
`canReportRead()`/`canWormVerify()` helpers; the active `{companyId, bookId}`
scope is sent on every request header, and print-view popups carry the same
scope as validated `companyId`/`bookId` query parameters. The query snapshot is
committed only after the preview API succeeds. See `docs/WEB-UI.md` for the API
contract and `session-state.md` §12 for gate evidence.


## Focused AR/AP/treasury workbenches (RC2 Work Order B)

The previous single Subledgers page (`ui/src/subledgers-screen.ts`) was
replaced by focused, role/module-gated screens: Customers, Vendors, Invoices,
Bills, AR Payments, Payment Batches, AR/AP Aging, Vendor 1099/Tax, Bank
Reconciliation, Budgets & Dimensions, Scheduled Journals, Multi-Currency FX
and optional AI. They are composed exclusively from generated sure-factor
`form`/`data-table`/`approval-banner` renderers and the shared sure-ui `h()`
safe DOM factory (zero HTML strings/sinks or local DOM factories). AR/AP and
treasury nav groups appear only when `session.modules.subledgers` and the role
can read reports; scheduled/FX additionally require `advanced-gl`; AI requires
`modules.ai` + `ai:read`; WORM is hidden for the Example Company;
`navigate()`/`refreshSession()` guard every route so disabled modules/roles
never fetch. Every section, fetch and mutation form is gated by active-company
RBAC predicates: read-only roles (for example `auditor`) see read lists but
zero mutation forms; mutation buttons show disabled RBAC/SoD reasons. Forms use
`mountForm` with exact field validation labels and generated controls;
record pickers are populated from stores/APIs (accounts, customers, vendors,
currencies, open invoices, statements, budgets, schedules, dimensions,
proposals) with no raw ID/JSON textarea inputs in normal flows; tables and
line editors are wrapped in `.sa-table-wrap` so mobile viewports do not
overflow. Mutations call the same-origin `/api/*` client with CSRF tokens and
active company/book scope, surface server errors as toasts (including
`E_PERIOD_CLOSED`/`E_SVG`/`E_BRANDING_INVALID`), resync through
`isConflictError`/`ctx.resync` on `E_CONFLICT` 409s (fresh form state, no
resync loop), preserve dirty edits across WS reloads where applicable, and
subscribe to WebSocket `subledger`/`transaction`/`ai` reload events so another
authenticated session's changes refresh live.

The workbenches cover customer/vendor create/edit/archive (including 1099,
tax id, terms, default expense account), multi-line invoice/bill/credit-note
draft editing with the reusable exact BigInt line-item editor
(`ui/src/document-lines.ts`), draft `PATCH` updates with `expectedVersion`,
approve/post/void/copy, master list filters/search/status/aging filters and
cursor pagination, invoice payment pre-selection and standalone apply-payment
(blank amount = full outstanding, overpayment guard, idempotency), credit
note/bill-credit prefill from source documents, payment batches with live
exact totals, duplicate/overpayment guards, SoD approve/post, AR/AP aging and
vendor 1099/tax with drill-down and export/print, bank import/match/reconcile
with statement/account/session pickers, budget setup/variance/dimensions,
scheduled journals with balanced template lines (no JSON textarea), FX
currency pickers, and optional AI ingestion/review/approval/Q&A/checklist.
Settings adds the Demo & Training card, empty-state Try the Example Company
prompt, company create/switch with demo/production badges and the Invoice
branding panel (sanitized SVG previews, validation, 409 resync, wordmark
fallback). Branded invoice/bill documents open in query-scoped print views or
download HTML/JSON. All authorization remains
server-side: auth-active sessions must satisfy RBAC (`invoice:manage`,
`bill:manage`, `payment:manage`, `bank:import`, `reconciliation:manage`,
`fx:manage`, `budget:manage`, `scheduled:manage`, `ai:manage`, `ai:approve`,
etc.), MFA verification, separation of duties (cross-user invoice/bill/AI
approval, batch poster separation) and tenant/book scope; auth-active AI
approval specifically requires an enrolled MFA user with a real
`mfaAuthenticated` TOTP/recovery session, never a password-only session. API
clients see `401`/`403`/`404`/`409` fail-closed responses and the UI surfaces
the corresponding error toast; auth-active routes authorize before resolving
targets so foreign IDs do not leak via 404/409 oracles. Route `docType` is
checked (`/api/invoices` vs `/api/bills`), email is invoice-only, malformed
JSON/path params return 400 `E_CLI_ARGS`, and WebSocket `subledger`/`ai`
broadcasts are gated by read permissions. The Phase 6B E2E matrix includes a
dedicated subledger RBAC denial step (auditor sees zero mutation forms and
`POST /api/customers` returns 403 `E_AUTH_DENIED`), real-TOTP MFA controller
approval of AI proposals, mobile workbench/demo-banner/forms viewport
coverage, and a packaged SEA `--subledgers` smoke over customer → invoice →
approve → post → aging. Work Order B extends the committed Playwright matrix
to 36 flows including demo lifecycle, company create/switch, branding
upload/replace/clear/409/E_SVG, branded invoice preview/download/print scope
isolation, GL draft edit/filter/closed-period/voucher, AR/AP draft lifecycle,
payments, credit notes, payment batches, aging/tax exports, bank/budget/
schedule/FX/AI pickers and auditor RBAC denial.

## RC2 review remediation notes

The RC2 review remediation hardens the server-hosted UI and API as follows:
auth-active company/demo/global-user operations require a live `system_admin`
(never derived from demo-company scope roles or caller-chosen `X-Company-Id`);
`GET /api/demo/status` requires `system_admin` or `report:read` membership on
`example-company`; draft journal/invoice/bill updates record `last_edited_by`
and enforce separation of duties against both creator and last editor (server,
CLI and direct store paths); CLI GL/subledger/branding reads and writes
authenticate and authorize before book/target resolution; auth-active CLI reads
enforce RBAC/MFA; `company.list`/`company.create` share a centralized token
lookup and MFA policy; `POST /api/companies` and demo mutations require
`system_admin` in CLI as well. UI state fixes add load-sequence/disposed guards
across async loaders, dirty-form remount gating, live per-line amount updates,
split-line editor error alerts, currency-aware decimal formatting, exact
BigInt half-away-from-zero client formatting, ID-stripped SVG logo previews
with explicit attribute allowlists, RBAC-gated GL/period/account mutations and
read-only auditor variance/consolidation forms, logout/scope/CSRF/pending
drill-down cleanup, account-store picker subscriptions, duplicate filter field
name fixes, and mobile header wrapping. Branding validates website URLs
(http/https, no credentials), string address lines, empty-string clearing,
`expectedVersion` on logo clearing and maps concurrent logo insert conflicts to
409. The invoice document renderer runs exact BigInt assertions inside
`renderInvoiceDocumentPayload`, adds the generated tax-sum guard, wraps guard
evaluation errors as `ReportError`, renders multi-page panels with summaries
only on the final sheet and corrects credit-note/bill-credit/voided
presentation. See `session-state.md` §20 for per-finding evidence.

## Optional Enterprise UI (Stage 4, tree-shaken)

When any optional build flag is enabled, the generated `ui/src/generated/optional-ui.ts`
imports `ui/src/optional/index.ts`; Flag-OFF builds emit no optional imports,
no optional inputs in `ui/dist/app.metafile.json` and no optional sentinel
strings in `ui/dist/app.js`.

- **Navigation:** Portfolio (owner rollup when ≥2 visible companies and any
  optional build flag), Inventory (items, movements/serials, counts/waste,
  valuation/reorder report presets), Projects (proposals, T&E, commissions,
  profitability preset) and Payroll or Self-Employed Tax.
- **11 primary screens:** portfolio, inventory-items, inventory-movements,
  inventory-counts, proposals, project-te, commissions, payroll-runs (both
  `accounting_status` and `payment_status` badges), payroll-employees,
  payroll-settings and self-employed-tax, each with stable `#sa-*` DOM IDs.
- **Settings extensions:** `Settings → Modules` adds company optional-module
  toggles (`#sa-mod-inventory`, `#sa-mod-payroll`, `#sa-mod-projects`,
  `#sa-mod-self-employed`); `Settings → Example Companies` adds the 4-company
  Louisiana suite panel (`#sa-demo-create`, `#sa-demo-reset`,
  `#sa-demo-remove`, `[data-demo-open]`, one-time `#sa-demo-clerk-notice`).
- **Roles & Forms:** `payroll_clerk` and `payroll_approver` are appended to
  the role picker only when `__SURE_PAYROLL_ENABLED__` is compiled ON; all 17
  `sure-factor` FormSpecs live in `ui/src/optional/optional-forms.ts` and are
  rendered through the generated form renderer with strict CSP and token-only
  CSS.
