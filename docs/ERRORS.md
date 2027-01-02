<!-- SPDX-License-Identifier: MIT -->
# Error Code Registry — `sure-accounting`

Every public error thrown by `packages/host-node`, `packages/cli`, or
translated from `packages/core` carries a stable `.code` beginning with `E_`.
In `--agent` mode, stdout emits `{ "ok": false, "code": "E_...", "error": "...", "details": ... }`.

## CLI Exit Codes

| Exit Code | Meaning |
|---|---|
| `0` | Success |
| `1` | Domain, accounting, storage, WORM, or runtime error |
| `2` | CLI usage, flag, or `--agent` JSON envelope error |
| `3` | Authentication, MFA, or authorization / RBAC denial |
| `4` | Concurrency conflict (`409`) or active resource lock held by another actor |

## Error Codes

| Code | Owner | HTTP | CLI Exit | Meaning & Recovery |
|---|---|---:|---:|---|
| `E_CLI_AGENT` | `cli` | — | `2` | Invalid `--agent` JSON envelope, non-object `args`, or secret passed in `argv` (use `--agent -` / `--agent-stdin` on stdin or environment variables). |
| `E_CLI_ARGS` | `cli` | — | `2` | Missing or invalid CLI arguments/flags, unexpected positionals/unknown `-x` options, invalid calendar dates, mixed-currency reports without `--currency`, or an export path matching the active DB. |
| `E_CLI_UNSUPPORTED` | `cli` | — | `2` | Unknown command, or interactive/long-running verb (e.g., `serve`) invoked under one-shot `--agent`. |
| `E_WASM_ABI_MISMATCH` | `core` | `500` | `1` | Loaded `core.wasm` ABI version does not match host expectations. |
| `E_NUMERIC_OVERFLOW` | `core` | `400` | `1` | Checked `i64` rational operation overflowed or denominator `<= 0`. |
| `E_UNBALANCED_TX` | `core` | `422` | `1` | Transaction splits do not sum to zero in transaction currency (or `< 2` splits). |
| `E_PLACEHOLDER_ACCOUNT` | `core` | `422` | `1` | Attempted to post a split to a placeholder/grouping account. |
| `E_ACCOUNT_ARCHIVED` | `host` | `422` | `1` | Attempted to post a split to an archived account (including a draft whose account was archived before posting). |
| `E_TX_IMMUTABLE` | `host` | `409` | `1` | Attempted to edit, overwrite, post over, or void a posted/posting-pending/reversed/voided transaction; issue a linked reversing entry (`reverses_tx_id`) instead. |
| `E_PERIOD_CLOSED` | `host` | `409` | `1` | Posting date falls inside a `hard_closed` period (rejected for every role) or a `soft_closed` period without a `controller`/`company_owner` role. |
| `E_TX_NOT_FOUND` | `host` | `404` | `1` | Referenced transaction id does not exist in the active book. |
| `E_PERIOD_NOT_FOUND` | `host` | `404` | `1` | Referenced accounting period id/name/date does not exist in the active book. |
| `E_COA_TEMPLATE_NOT_FOUND` | `host` | `404` | `1` | Requested `catalog/coa/*.json` template id is unknown or invalid. |
| `E_COA_INVALID` | `host` | `422` | `1` | COA template failed shape validation or a conflicting account code exists with a different definition (`E_CONFLICT` for conflicting existing definitions). |
| `E_ACCOUNT_NOT_FOUND` | `host` | `404` | `1` | Referenced account GUID or code does not exist in active book. |
| `E_COMPANY_NOT_FOUND` | `host` | `404` | `1` | Referenced company does not exist or actor is not a member. |
| `E_CONFLICT` | `host` | `409` | `4` | Optimistic version/`expectedVersion` mismatch, idempotency-key payload mismatch or unrelated reversal replay, duplicate account code, period overlap/version conflict, or concurrent double reversal; re-fetch entity and retry. |
| `E_LOCK_HELD` | `host` | `409` | `4` | Resource lease lock is currently held by another active session; retry after expiry or release. |
| `E_LOCK_EXPIRED` | `host` | `409` | `4` | Supplied `fence_token` is stale or lock lease expired before commit. |
| `E_AUTH_UNAUTHENTICATED` | `host` | `401` | `3` | Missing, invalid, or expired session token (when the `auth` module is active, supply it via `SURE_ACCOUNTING_SESSION_TOKEN`/stdin, never argv). |
| `E_AUTH_DENIED` | `host` | `403` | `3` | Authenticated identity lacks required company role/verb/SoD permission, or attempted a self-asserted `--role`/`--actor` override or unprivileged hard-closed period reopen. |
| `E_AUTH_UNAVAILABLE` | `host` | `503` | `3` | Required host authentication/SSO service is unavailable, timed out, or failed closed during strict-mode `sso-check`. |
| `E_MFA_REQUIRED` | `host` | `401` | `3` | Policy requires MFA verification/enrollment before completing this session or sensitive verb, or MFA disable is blocked by `companies.mfa_policy`. |
| `E_MFA_INVALID` | `host` | `401` | `3` | Invalid or already-consumed TOTP code or recovery code. |
| `E_MFA_CONFIG` | `host` | `500` | `1` | MFA encryption key (`SURE_ACCOUNTING_MFA_KEY`) is missing/invalid, or stored `user_mfa` secret envelope is corrupt/legacy plaintext (fail closed). |
| `E_RATE_LIMITED` | `host` | `429` | `1` | Too many failed login/MFA attempts or public-route SQL rate-limit window exceeded; retry after the window or locked session expiry. |
| `E_STORE_UNSUPPORTED` | `host` | `500` | `1` | Configured DB engine/driver missing a required `sure-store` capability (fail closed). |
| `E_WORM_WRITE_FAILED` | `host` | `502` | `1` | S3 WORM `PutObject` failed (network, permissions, or bucket lacks Object Lock). |
| `E_WORM_VERIFY_FAILED` | `host` | `500` | `1` | Provenance verification detected hash mismatch, broken chain, invalid hybrid signature, missing object, or missing Object Lock retention. |
| `E_WORM_PENDING_BLOCKED` | `host` | `409` | `1` | Period close/year-end/proof or WORM policy downgrade/disable refused because unarchived/failed WORM items or `posting_pending_worm` rows exist (`strict` and `outbox` modes); run `worm sync` first. |
| `E_WORM_BACKUP_FAILED` | `host` | `502` | `1` | Epoch-pinned chunked DB snapshot, encryption, upload, offline public-key custody, or restore verification failed. |
| `E_REPORT_GUARD` | `reports` | `500` | `1` | `sure-document` closed-grammar accounting equation guard failed (`E_GUARD`); report refused. `details.guard` is `"E_GUARD"` and `details.rule` names the failed guard. |
| `E_REPORT_NUMERIC` | `reports` | `500` | `1` | Exact report rational could not be converted to a common integer guard scale within JavaScript's safe-integer range (fail closed rather than round). |
| `E_MAIL_DISABLED` | `host` | `503` | `1` | Mail operation requested while `MailPort` is disabled or unconfigured. |
| `E_AI_DISABLED` | `host` | `503` | `1` | AI workflow requested while `sure-gentic` provider is disabled. |
| `E_AI_POLICY_DENIED` | `host` | `403` | `3` | AI agent attempted a direct post or disallowed tool outside its policy allowlist. |
| `E_IMPORT_INVALID` | `host` | `422` | `1` | GnuCash XML/SQLite import failed regular-file/64 MiB safety checks, XML DOCTYPE/character/attribute validation, schema/account/commodity/price/status/reversal validation, or double-entry balance validation (imports are atomic). |
| `E_SUBLEDGER_NOT_FOUND` | `host` | `404` | `1` | Referenced customer, vendor, job, cost center, invoice/bill/credit note, payment, statement, rule, reconciliation session, budget, scheduled transaction/run or AI proposal does not exist in the active company/book scope. |
| `E_SUBLEDGER_IMMUTABLE` | `host` | `409` | `1` | Attempted to void/mutate a posted/paid/approved subledger legal document or a locked bank statement/reconciliation session; issue a credit note/reversal or a new document instead. |
| `E_INVOICE_OVERPAID` | `host` | `409` | `1` | Payment allocation exceeds an invoice or customer open AR balance under `overpaymentPolicy: "reject"`; use `credit_liability` or reduce the amount. |
| `E_PERIOD_CLOSE_BLOCKED` | `host` | `409` | `1` | A registered period-close blocker hook returned a `block` finding for a hard close, year-end close or `strictBlockers` soft close; resolve findings and retry. |
| `E_FX_RATE_MISSING` | `host` | `404` | `1` | No direct/inverse exchange rate between the requested currencies exists on or before the requested date (or an open foreign balance has no rate feed); set a rate or supply an explicit rate for realized FX. |
| `E_BANK_IMPORT_INVALID` | `host` | `422` | `1` | Bank statement import failed fail-closed format/size/UTF-8/control-character/date/weekday/amount/header validation for OFX/QFX/QIF/CSV/MT940 input; no rows are written. |
| `E_RECONCILIATION_MISMATCH` | `host` | `409` | `1` | Bank line/session reconciliation cannot match or close: statement amount differs from the GL split or unmatched lines/difference remain; match or exclude lines and retry. |
| `E_BRANDING_INVALID` | `host` | `422` | `1` | Invalid company branding input: text/contact/color/prefix/pattern validation failure, remote URL/`src`/HTML logo attempt, invalid UTF-8 base64, or missing/unknown assigned user; correct the payload and retry. |
| `E_SVG` | `host` | `422` | `1` | Inline SVG logo rejected by `@shing.wong/sure-document` `sanitizeInlineSvg` (`E_SVG`): malformed XML, non-allowlisted element/attribute, script/event handler/`foreignObject`/nested `<svg>`/CSS `url()`/`@import`/external `href`, invalid options/alt, or over 32 KiB / 512 elements / depth 32; supply safe inline SVG vector markup (`E_ASYNC` for non-empty image `src` remains rejected by the document layer). |
| `E_MODULE_DISABLED` | `host` | `503` | `1` | Optional module operation requested while the build flag is OFF, the module is disabled for the active company, or a required prerequisite module is not installed. |
| `E_MODULE_DEPENDENCY_BLOCKED` | `host` | `409` | `1` | Module disable refused because in-flight mutable documents, active reservations, or a dependent optional module require it; finish or settle the work before disabling. |
| `E_SERVICE_AUTH_FAILED` | `host` | `401` | `3` | Service-principal bearer token is missing, unknown, revoked, expired, or invalid. |
| `E_OUTBOX_DEAD_LETTER` | `host` | `409` | `1` | Vertical outbox entry reached permanent dead-letter state. |
| `E_CAPABILITY_DENIED` | `host` | `403` | `3` | A vertical requested an undeclared or unavailable capability port. |
| `E_NOT_FOUND` | `host` | `404` | `1` | Requested service-journal, outbox, or scope resource was not found. |
| `E_INVENTORY_NOT_FOUND` | `host` | `404` | `1` | Referenced inventory location, item, stock, serial, movement, count or count line does not exist in the active company/book scope. |
| `E_INVENTORY_INSUFFICIENT_STOCK` | `host` | `409` | `1` | Requested inventory issue/reservation exceeds available stock (`qty_on_hand - qty_reserved`) or violates non-negative stock invariants. |
| `E_INVENTORY_SERIAL_CONFLICT` | `host` | `409` | `1` | Serial number already exists for the item or its transition (reserved/issued/returned) is invalid for the requested inventory operation. |
| `E_INVENTORY_IMMUTABLE` | `host` | `409` | `1` | Attempted to mutate a posted/immutable inventory movement, count, or serialized issue; use a reversing movement or new count instead. |
| `E_PAYROLL_NOT_FOUND` | `host` | `404` | `1` | Referenced payroll location, employee, deduction plan, schedule, run or run line does not exist in the active company/book scope. |
| `E_PAYROLL_INVALID_STATE` | `host` | `409` | `1` | Payroll run/line lifecycle transition is invalid for the current `accounting_status`/`payment_status` (for example approving a draft or posting an unapproved run). |
| `E_PAYROLL_SOD_VIOLATION` | `host` | `403` | `3` | Payroll separation-of-duties rule violated: creator cannot approve/post on a non-demo company unless the documented demo-only override is explicitly enabled and audited. |
| `E_PAYROLL_NEGATIVE_NET` | `host` | `422` | `1` | Calculated employee net pay would be negative after taxes and deductions; refuse the run or adjust deductions/inputs. |
| `E_PAYROLL_INVALID_BANK` | `host` | `422` | `1` | Employee bank routing number failed the ABA 9-digit mod-10 checksum or bank account data is invalid. |
| `E_PAYROLL_UNSUPPORTED_SCENARIO` | `host` | `422` | `1` | Payroll input falls outside the controlled preview engine scope (non-LA work state, NRA, statutory employee, multi-state, blended tipped overtime, amended payroll, non-USD, child-support/levy tier). |
| `E_PII_KEY_CONFIG` | `host` | `500` | `1` | Payroll PII encryption key (`SURE_ACCOUNTING_PII_KEY` / `SURE_ACCOUNTING_PII_OLD_KEYS`) is missing, invalid, or the ciphertext envelope cannot be decrypted. |
| `E_PROJECT_NOT_FOUND` | `host` | `404` | `1` | Referenced project proposal, line, time entry, expense, job or commission does not exist in the active company/book scope. |
| `E_PROJECT_INVALID_STATE` | `host` | `409` | `1` | Project/proposal/commission transition is invalid for its current status (for example winning a draft proposal or converting a non-won proposal). |
| `E_PROJECT_ALREADY_BILLED` | `host` | `409` | `1` | Proposal or time/expense row was already converted to an invoice; refuse double-billing. |
| `E_COMMISSION_ALREADY_PAID` | `host` | `409` | `1` | Sales commission was already marked paid by a payroll run or is in recovery pending state; refuse double payment. |


## HTTP / Web Host Notes (Phase 4B)

- `sure-accounting serve` is a long-running human command; under `--agent` it
  fails closed with `E_CLI_UNSUPPORTED` (exit 2).
- The HTTP API maps `E_*` codes to `httpStatus` from the table above (validation
  codes with CLI status `2` map to HTTP `400`). Cross-origin requests and
  missing/invalid CSRF tokens fail closed with HTTP `403 E_AUTH_DENIED`;
  non-loopback binds without `--allow-remote` and active auth fail closed at
  startup (`E_CLI_ARGS` / `E_AUTH_DENIED`).
- Concurrent optimistic writes return HTTP `409 E_CONFLICT`; the Web UI shows
  the `Conflict detected (409)` banner and resyncs from the server.


## WORM / Backup Notes (Phase 5)

- `E_WORM_PENDING_BLOCKED` (HTTP 409, CLI exit 1) is returned by period
  `close`, `period year-end-close`, and `worm export-proof` in **all** WORM
  modes (`strict` and `outbox`) when unarchived/failed WORM rows exist, and by
  `PATCH /api/worm/policy` for WORM disable or lock-mode downgrade while
  pending rows/pending transactions exist; details include `pending` and
  `operation`. Run `worm sync` (or `recoverPendingWorm`) first. The pending
  check runs inside the period-close transaction after locking `books` and
  fails closed with `E_WORM_VERIFY_FAILED` on database errors.
- `E_WORM_WRITE_FAILED` wraps S3/mock/FS write failures, missing S3 settings,
  unconfigured backend (no implicit fs fallback; opt in explicitly with
  `SURE_ACCOUNTING_WORM_SIMULATOR=fs|memory`), and idempotent flush failures.
  Archive status update and `posting_pending_worm -> posted` promotion commit
  atomically in one transaction and promote regardless of mode; `worm sync`
  also runs a recovery sweep for archived rows left un-promoted (including
  after a `strict -> outbox` switch). Retry with `worm sync` (recovery
  recognizes an identical existing immutable object as already archived).
- `E_WORM_VERIFY_FAILED` includes `details.report` with per-entry error codes
  (`E_CHAIN_*`, `E_SIG_*`, `E_DB_MISMATCH`, `E_DB_ROGUE_TX`,
  `E_DB_MISSING_S3`, `E_S3_MISSING_DB`, `E_RETENTION_*`,
  `E_LAST_MODIFIED_ORDER`) and is raised by `worm verify`, proof export on
  corrupt/tampered chains, or DB-vs-S3 ledger/accounting-period/account/
  attachment/void/book-head tampering. DB checks always run in `db-vs-s3` mode
  even when S3-only errors are already present. Object Lock mode must match the
  configured lock mode and `retainUntil` must cover the configured retention
  window. Host paths and raw `last_error` values are redacted/never returned in
  status or HTTP error payloads.
- `E_WORM_BACKUP_FAILED` covers epoch/backup creation, manifest signature/hash
  verification (with rotated-key keyrings), chunk decryption/hash mismatches,
  wrong recipient key, missing/incorrectly placed offline backup keys,
  restore validation/size/chunk limits, snapshot restore failures, and replay
  failures. The live host keeps only `backup-public-key.json` (never
  auto-generates private keys); HTTP restore is disabled unless
  `SURE_ACCOUNTING_ALLOW_HTTP_RESTORE=1` + `system_admin` with offline key
  material; timeout/rollback failures restore prior signing key files.
  `details.replay` reports replay progress when post-snapshot replay fails.

## Subledger, Bank & AI Workflow Notes (Phase 6B)

- Subledger, bank-import, FX, budget, scheduled and AI workflow services are
  opt-in/lazy and scope every query by `(company_id, book_id)`. Running them
  without the schema module fails closed with `E_CLI_ARGS` (missing
  `subledgers` tables) or `E_AI_DISABLED` (missing `ai_proposals` table);
  missing `advanced-gl` tables fail for FX/scheduled operations. Cross-tenant
  or cross-book references return `E_COMPANY_NOT_FOUND`/
  `E_SUBLEDGER_NOT_FOUND`/`E_ACCOUNT_NOT_FOUND` and never disclose foreign
  records.
- Legal documents are immutable once posted: draft voiding is allowed, posted
  documents reject void/update with `E_SUBLEDGER_IMMUTABLE` (HTTP 409);
  posted/paid documents also reject duplicate edit/posting and enforce
  idempotency keys (`E_CONFLICT` on payload mismatch). GL posting, document
  state transitions, payment balance checks and WORM appends execute in one
  database transaction with row/version checks (`createTransactionInTransaction`);
  duplicate/excess batch amounts, mixed AR/AP batches and affected-row races
  fail closed. Invoice/bill/payment-batch approval additionally requires
  upfront `journal:approve` with cross-user creator SoD; GL-posting routes and
  CLI verbs require upfront `journal:post`; payment batches enforce
  `createdBy !== postedBy` separation of duties (`E_AUTH_DENIED`).
- Bank import is clean-room and bounded (file-size/line/field limits,
  hoisted lowercasing, UTF-8/`i64` parse errors mapped to
  `E_BANK_IMPORT_INVALID`, OFX `<BALAMT>`/`<BAL>`, exact-rational amounts, ISO
  dates and real calendar validation) with `E_BANK_IMPORT_INVALID` on malformed
  input; duplicate file SHA-256 or account-scoped FITID conflicts return
  `E_CONFLICT`; double-matching a split/line or rational-unequal amount is
  rejected (`E_RECONCILIATION_MISMATCH`); reconciliation sessions validate
  completeness/difference and cleared splits (`reconcile_state = 'y'` up to
  statement end) before mutating state or sealing WORM, then transition to
  `completed` so the next period can reconcile; locked statements/sessions
  reject mutation with `E_SUBLEDGER_IMMUTABLE`; active reconciliation
  sessions conflict with `E_LOCK_HELD`; unmatched/difference closing returns
  `E_RECONCILIATION_MISMATCH`.
- FX revaluation/realized actions and CLI verbs require upfront `journal:post`
  as well as `fx:manage`; unauthorized account creation is refused and
  pre-existing gain/loss accounts (or explicit `account:manage`) are required.
  Realized FX signs/labels are correct for credit notes/bill credits
  (`controlDebit = invoice|bill_credit`) and emit `subledger.fx.realized`.
  Scheduled runs use an optimistic-versioned cursor/reservation with
  idempotent unique-conflict replay, cap iterations per run at 366, guard all
  read/status helpers with `tableExists`, and fail without mutating on missing
  `advanced-gl`/`subledgers` tables.
- AI workflow actions require the `ai` schema module and RBAC (`ai:read`,
  `ai:manage`, `ai:approve`). Approval always requires a verified MFA session
  (`E_MFA_REQUIRED`); when auth is active it specifically requires an enrolled
  MFA user and a session with real MFA attestation
  (`mfaAuthenticated === true` set only for `mfaMethod` `totp`/`recovery`;
  `getSession()`/HTTP session expose `mfaAuthenticated` and `mfaMethod`), so
  password-only sessions cannot approve or seal `mfaVerified: true`.
  Approval rejects creator self-approval (`E_AUTH_DENIED`) and auth-active
  approval with null `created_by`, scopes every proposal/checklist operation
  by `(company_id, book_id)`, validates `subtotal = total - tax` and account
  type/placeholder with escaped `LIKE`, and posting additionally requires an
  explicit `controller`/`company_owner`/`system_admin` role and policy
  authorization; malformed/unknown proposal status/payload fails closed with
  `E_CLI_ARGS`/`E_SUBLEDGER_NOT_FOUND`. `BrainPort.recall`/`ask` require
  `{ companyId, bookId? }` and enforce tenant filtering. Mail operations with
  `MailPort` unconfigured fail with `E_MAIL_DISABLED`; all email headers,
  mailboxes and MIME metadata reject CR/LF/control bytes, non-controller
  recipients are restricted to the customer's registered email, file/attachment
  reads enforce regular-file/no-symlink/16 MiB/32-attachment bounds, invoice
  emailing emits `subledger.invoice.emailed`, and `sure-mail-model` is imported
  lazily only when an enabled mail action or adapter is invoked.
- Auth-active HTTP/CLI order authorizes before resolving tenant/book targets,
  avoiding 404/409 existence oracles; rejected targets never mutate state.
  CLI rejects self-asserted auth flags (`mfa-verified`, `started-by`,
  `closed-by`, `reviewed-by`) and compound secret keys, and command schemas
  enforce per-command flag allowlists (including `idempotency-key`/`base64`).
- HTTP hardening rejects malformed JSON on all mutation routes as `E_CLI_ARGS`
  (400), decodes path params safely, validates `fiscalYear`, checks line/split
  caps before SQL lookups, enforces `docType` route compatibility, restricts
  `POST /api/invoices/:id/email` to invoices, and gates WebSocket
  `subledger`/`ai` broadcasts on read permissions. Subledger reports exclude
  closing entries and include posted credit notes/bill credits as negative
  aging items only when GL transactions are `posted`; vendor 1099/tax summary
  uses cash-basis `payment_date` within the calendar year with `bill_credit`
  netting and posted joins; budget variance uses class-aware favorable signs
  (`INCOME`: `actual - budget`, others: `budget - actual`), fiscal-year start
  month, date intersection, company/book/currency/metadata filters and
  closing-entry exclusion. Mixed-currency aging fails closed without an
  explicit currency filter.

## Reports Notes (Phase 6A)

- `E_REPORT_GUARD` (HTTP 500, CLI exit 1) is raised by the report surface when
  any `sure-document` closed-grammar guard fails (`E_GUARD`) or an exact BigInt
  accounting identity assertion fails before rendering; `details.guard` is
  `"E_GUARD"` and `details.rule` is the failed expression. Missing or
  unbalanced rows, tampered WORM chain entries/head, incomplete/missing S3
  receipts, missing canonical JSON, wiped enabled books and failed or omitted
  WORM verification callbacks all fail closed before HTML/JSON/CSV is produced;
  certificate `chain.errors` may carry `E_WORM_UNVERIFIED`,
  `E_WORM_TABLE_MISSING`, `E_RETENTION_MISSING`, `E_DB_MISMATCH` etc.
- Report query errors reuse the existing domain codes: unknown report
  types/flags/formats/dates, malformed strict `generatedAt` timestamps, titles
  over 200 chars or with control chars, more than 100 `accounts` filters,
  configured transaction/row ceilings, mixed-currency reports without an
  explicit `currency` filter, query/header scope conflicts and `--out`
  targeting the active database, SQLite sidecars or symlinks return
  `E_CLI_ARGS` (HTTP 400, CLI exit 2); cross-company book probes return
  `E_COMPANY_NOT_FOUND` (404); missing accounts/periods in scope return
  `E_ACCOUNT_NOT_FOUND` / `E_PERIOD_NOT_FOUND` (404); `worm-certificate`
  requires both `report:read` and `worm:verify` (and the `worm` schema module,
  else `E_CLI_ARGS` HTTP 400), returning `E_AUTH_DENIED` (HTTP 403) when
  unauthorized. `E_REPORT_NUMERIC` (HTTP 500, CLI exit 1) fails closed for
  malformed wire rationals or exact rationals exceeding the bounded common
  guard scale (`sum(|scaled_i|) > Number.MAX_SAFE_INTEGER`).
- Report HTTP HTML responses emit `Content-Security-Policy: default-src
  'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none';
  frame-ancestors 'none'; sandbox`, `X-Frame-Options: DENY`,
  `Referrer-Policy: no-referrer`, `Cross-Origin-Opener-Policy: same-origin`
  and `X-Content-Type-Options: nosniff`; only the requested format is
  materialized. `GET /api/reports/:type` accepts membership-validated
  `companyId`/`bookId` query scope for header-less print views.

## RC2 Review Remediation Notes

- Global instance operations (`POST /api/companies`, `/api/demo/*` mutations,
  global `users` creation and `assignEmail` role grants in auth-active
  multi-company mode) require `system_admin` resolved from the live user and
  non-demo memberships; a demo-company scope or `X-Company-Id` never grants
  global authority (`E_AUTH_DENIED`). `GET /api/demo/status` requires
  `system_admin` or `report:read` membership on `example-company`.
- Separation of duties on draft updates: `transactions` and `invoices` track
  `last_edited_by`; approve/post paths reject self-approval/self-posting
  against both the creator and the last editor (`E_AUTH_DENIED`), and
  `subledger.invoice.updated` WORM events record the authenticated editor.
- Auth-active CLI GL read commands (`journal.list`, `account.list/tree`,
  `journal.get`, `register`, `trial-balance`, `period.list`,
  `gnucash.export`, `quickbooks.import`, `quickbooks.export`) authenticate
  with `assertCliSession`, authorize the requested company before `resolveBook()`,
  and enforce RBAC; unauthorized tenants fail with exit code 3 `E_AUTH_DENIED`
  before book/target existence lookups.
- Archived contacts reject edits with `E_SUBLEDGER_IMMUTABLE`; archived
  accounts reject edits with `E_ACCOUNT_ARCHIVED`. `cleanupDemoRows` verifies
  `is_demo = true` inside its transaction and rolls back only rows created by
  the failing invocation; `createCompany` rejects the reserved demo identity
  with `E_CONFLICT`.
- Invoice documents fail closed with `E_REPORT_GUARD` (`E_GUARD`) as a
  wrapped `ReportError` for tampered lines/totals, coprime-denominator guard
  bypass attempts and empty line arrays; guard evaluation errors (`E_EXPR`)
  are never surfaced raw. Branding invalid URL credentials/address lines/
  `expectedVersion` fail `E_BRANDING_INVALID`; concurrent logo insert
  conflicts return `E_CONFLICT` (HTTP 409).
