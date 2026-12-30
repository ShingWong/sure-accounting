<!-- SPDX-License-Identifier: MIT -->
# Schema Design — `sure-accounting`

## 1. Clean-Room MIT Lineage & GnuCash Compatibility

**Licensing Boundary (`HUB-LIC-002`, `HUB-LIC-003`):**
GnuCash is licensed under the **GPL (GPL-2.0 / GPL-3.0-or-later)**, whereas
`sure-accounting` is **MIT**. Therefore, **no GnuCash source code, SQL DDL
files, or `.gnucash-xea` XML templates are copied into this repository.**

Instead:
1. Our relational schema is authored **100% clean-room under MIT** following
   proven double-entry accounting relational modeling (the same domain concepts
   popularized by GnuCash: GUID primary keys, commodities + prices, hierarchical
   accounts with placeholder flags, transactions + balanced splits, lots,
   scheduled recurrences, extensible typed metadata slots, and business
   subledger tables).
2. We extend the model natively for modern multi-company, multi-user,
   agentic, and compliance needs: `companies`, `accounting_periods`,
   `users` / `company_memberships` / `user_mfa`, `sure_state_leases`,
   `worm_archives`, `audit_events`, `attachments`, and `ai_proposals`.
3. In Phase 4A, we ship a clean-room **GnuCash Import/Export Bridge** that
   parses and emits standard GnuCash XML (`.gnucash`) and SQLite files for
   interoperability and data migration.

---

## 2. Exact Numeric & Portable Type Rules (`sure-store`)

To behave identically across **SQLite**, **Turso**, and **PostgreSQL** with
**zero floating-point drift**:

- **Primary Keys:** 32-char lowercase hex UUIDv7 / random GUID (`TEXT` /
  `CHAR(32)`), generated application-side — avoids SQLite vs Postgres
  autoincrement divergence and enables deterministic offline/WORM receipts.
- **Monetary & Quantity Amounts:** Stored as exact rational integer pairs:
  `value_num BIGINT NOT NULL` and `value_denom BIGINT NOT NULL` (and
  `quantity_num BIGINT`, `quantity_denom BIGINT`), with `denom > 0`.
  - Example: `$123.45` → `value_num = 12345, value_denom = 100`.
  - Example: `0.125000 BTC` → `quantity_num = 125000, quantity_denom = 1000000`.
  - All arithmetic runs inside `packages/core` (`core.wasm`) using checked
    64-bit integer GCD reduction (`i64`).
- **Timestamps:** Stored as UTC ISO-8601 strings (`YYYY-MM-DDTHH:MM:SS.sssZ`,
  `TEXT`) for cross-engine parity (avoiding SQLite `CURRENT_TIMESTAMP`
  second-only / non-TZ vs Postgres `TIMESTAMPTZ` mismatch documented in
  `sure-store/contracts/engines.json`).
- **Booleans:** Canonical `INTEGER` (`0`/`1`) on SQLite/Turso and `BOOLEAN` on
  PostgreSQL via `sure-store` dialect mapping.
- **Optimistic Concurrency:** Every mutable entity carries
  `version INTEGER NOT NULL DEFAULT 1`.

---

## 3. Modular Schema Profiles — Simple Default + Opt-In Modules

To keep onboarding, examples, and agentic extensions fast and uncluttered, the
schema is split into a **minimal Core GL profile (default)** plus **additive
opt-in feature modules** (applied only when enabled):

| Profile / Module | Default | Tables Included |
|---|---|---|
| **Core GL (`core`)** | **Enabled** | `books`, `commodities`, `accounts`, `transactions`, `splits`, `accounting_periods`, `metadata_slots` |
| **Multi-Company (`multi-company`)** | Opt-in (`false`) | `companies` (in simple mode, `company_id = 'default'` implicitly without tenant setup) |
| **Multi-User Auth, MFA & Locks (`auth`)** | Opt-in (`false`) | `users`, `user_mfa`, `company_memberships`, `user_role_scopes`, `vertical_schema_migrations`, `vertical_public_rate_limits`, `vertical_public_nonces`, `service_principals`, `service_journal_postings`, `vertical_accounting_outbox`, `sure_state_sessions`, `sure_state_leases`, `audit_events` |
| **WORM & Epoch Backups (`worm`)** | Opt-in (`false`) | `worm_archives`, `worm_backup_epochs`, `worm_backup_manifests`, `attachments` |
| **Prices, Lots & Recurrences (`advanced-gl`)** | Opt-in (`false`) | `prices`, `lots`, `scheduled_transactions`, `recurrences` |
| **AI Workflows (`ai`)** | Opt-in (`false`) | `ai_proposals` |
| **Business Subledgers (`subledgers`)** | Opt-in (`false`) | 16 tables: `company_branding`, `customers`, `vendors`, `jobs`, `cost_centers`, `invoices`, `invoice_entries`, `payment_batches`, `invoice_payments`, `payment_allocations`, `bank_statements`, `bank_statement_lines`, `bank_rules`, `reconciliation_sessions`, `budgets`, `budget_amounts`, `scheduled_runs` |

### 3.1 Multi-Company (Opt-In) & Books (Core)
- **`companies`**: `id`, `slug` (unique), `legal_name`, `tax_id_encrypted`,
  `base_currency_code` (ISO 4217), `fiscal_year_start_month` (`1..12`),
  `mfa_policy`, `sod_threshold_num`, `sod_threshold_denom`, `worm_enabled`,
  `worm_mode` (`strict | outbox`), `worm_bucket`, `worm_prefix`,
  `worm_lock_mode`, `worm_retention_days`, `worm_backup_policy_json`,
  `status` (`active | archived`), `is_demo` (immutable through public company
  APIs; internal demo lifecycle only), `enabled_modules_json` (nullable
  per-company optional-module opt-in; `NULL`/omitted fails closed to all
  disabled), `version`, `created_at`, `updated_at`.
- **`books`**: `id`, `company_id` (FK), `name`, `root_account_id`,
  `root_template_id`, `worm_seq_no` (monotonic `BIGINT` counter),
  `worm_head_hash` (64-hex SHA-256), `version`, `created_at`, `updated_at`.
- **`accounting_periods`**: `id`, `company_id`, `book_id`, `name` (e.g.
  `2026-01`), `start_date`, `end_date`, `status`
  (`open | soft_closed | hard_closed`), `closed_by`, `closed_at`,
  `closing_tx_id`, `version`.

### 3.1a Optional Inventory Module (`inventory`, 7 tables, build flag OFF by default)
- **`inventory_locations`**, **`inventory_items`**, **`inventory_stock`**,
  **`inventory_serials`**, **`inventory_movements`**, **`inventory_counts`**,
  **`inventory_count_lines`** are created only when the optional inventory
  package is compiled in and enabled for a company (`enabled_modules_json`),
  while core/subledger references remain additive (books, accounts, vendors,
  jobs, cost_centers, invoices). All quantity/cost columns are exact BigInt
  rational pairs with positive-denominator checks; `inventory_movements` is an
  immutable ledger with a partial unique `(book_id, idempotency_key)` index and
  serialized equipment `returned` is an out-of-stock terminal state excluded
  from valuation.

### 3.1b Optional Payroll Module (`payroll`, 8 tables, build flag OFF by default)
- **`payroll_locations`**, **`payroll_employees`**, **`payroll_deduction_plans`**,
  **`payroll_employee_deductions`**, **`payroll_schedules`**, **`payroll_runs`**,
  **`payroll_run_lines`**, **`payroll_run_tax_lines`** are created only when the
  optional payroll package is compiled in and enabled for a company.
  Employee records persist full 2020+ W-4 fields, encrypted PII (`ssn_enc`,
  `bank_routing_enc`, `bank_account_enc`) and masked last-4 columns. Runs carry
  separate `accounting_status` and `payment_status`, immutable
  `tax_rule_version = '2026-us-la-v1'`, `tax_params_snapshot_json`, NACHA hash/
  export metadata and exact BigInt rational pay/tax/deduction columns.

### 3.1c Optional Projects Module (`projects`, 5 tables, build flag OFF by default)
- **`project_proposals`**, **`project_proposal_lines`**, **`project_time_entries`**,
  **`project_expenses`**, **`sales_commissions`** are created only when the
  optional projects package is compiled in and enabled for a company.
  Proposals carry workflow status (`draft`/`sent`/`won`/`lost`/`billed`),
  commission basis points, exact rational subtotal/tax/total/estimated cost,
  converted invoice links and a partial unique `(book_id, idempotency_key)`
  index. Time and expense rows preserve job/employee links, billable and
  reimbursement flags, billed invoice links and payroll run links; commissions
  are authoritative here (`equipment`/`service`/`retail`/`manual`) with
  `accrued`/`approved`/`paid`/`recovery_pending`/`voided` lifecycle and payroll
  run linkage.

### 3.2 Commodities & Prices
- **`commodities`**: `id`, `company_id`, `namespace` (`CURRENCY`, `STOCK`,
  `CRYPTO`, etc.), `mnemonic` (`USD`, `EUR`, …), `fullname`, `cusip`,
  `fraction` (default `100`), `quote_flag`, `quote_source`, `version`.
  - Unique on `(company_id, namespace, mnemonic)`.
- **`prices`**: `id`, `company_id`, `commodity_id`, `currency_id`,
  `price_date`, `source`, `type` (`bid | ask | last | nav | transaction`),
  `value_num`, `value_denom`, `created_at`.

### 3.3 Chart of Accounts
- **`accounts`**: `id`, `company_id`, `book_id`, `code` (e.g. `1010`),
  `name`, `account_type` (`ROOT | ASSET | BANK | CASH | RECEIVABLE |
  LIABILITY | CREDIT | PAYABLE | EQUITY | INCOME | EXPENSE | TRADING`),
  `commodity_id`, `commodity_scu`, `non_std_scu`, `parent_id` (self-FK),
  `description`, `hidden`, `placeholder`, `normal_balance` (`DEBIT | CREDIT`),
  `archived`, `version`, `created_at`, `updated_at`.
  - Unique on `(book_id, code)` where `code IS NOT NULL`.
  - Invariant: `placeholder = 1` accounts cannot accept direct splits.

### 3.4 Transactions, Splits & Lots
- **`transactions`**: `id`, `company_id`, `book_id`, `currency_id`, `num`
  (reference/check #), `post_date`, `enter_date`, `description`, `status`
  (`draft | pending_approval | posting_pending_worm | posted | reversed | voided`),
  `idempotency_key` (unique per `book_id` when non-null), `reverses_tx_id`,
  `created_by`, `approved_by`, `posted_by`, `posted_at`, `period_id`,
  `version`, `created_at`, `updated_at`.
  - Unique partial index on `(book_id, reverses_tx_id)` where
    `reverses_tx_id IS NOT NULL AND status <> 'voided'` prevents concurrent
    double reversals.
  - **Immutability Invariant:** Once `status` enters `posting_pending_worm` or
    `posted`, monetary fields, splits, dates, and accounts cannot be mutated;
    corrections create a linked reversing/adjusting entry.
- **`splits`**: `id`, `company_id`, `tx_id` (FK), `account_id` (FK), `memo`,
  `action`, `reconcile_state` (`n | c | y`), `reconcile_date`, `value_num`,
  `value_denom`, `quantity_num`, `quantity_denom`, `lot_id` (FK nullable),
  `line_order`.
  - **Double-Entry Invariant (enforced in `core.wasm` + service):** For every
    posted transaction, `SUM(value_num / value_denom) == 0` in the transaction
    currency, with at least 2 splits.
- **`lots`**: `id`, `company_id`, `account_id`, `is_closed`, `title`, `notes`,
  `version`.

### 3.5 Extensible Metadata, Recurrences & Attachments
- **`metadata_slots`**: `id`, `company_id`, `obj_type`, `obj_id`, `slot_key`,
  `slot_type` (`integer | numeric | string | timestamp | json | guid`),
  `int_val`, `num_val`, `denom_val`, `string_val`, `json_val`, `guid_val`.
- **`scheduled_transactions`** & **`recurrences`**: Template transactions
  with frequency/interval rules for Phase 6B+ recurring journals.
- **`attachments`**: `id`, `company_id`, `obj_type`, `obj_id`, `filename`,
  `mime_type`, `byte_size`, `sha256`, `storage_uri`, `worm_key`, `source`
  (`upload | mail | cli`), `created_by`, `created_at`.

---

## 4. Governance, Auth, Locks, Audit & WORM Tables (Phase 3 & Phase 5)

- **`users`**: `id`, `email` (unique lowercase), `display_name`,
  `password_hash` (`scrypt`), `is_system_admin`, `status`
  (`active | locked | disabled`), `version`, `created_at`, `updated_at`.
- **`user_mfa`**: `user_id` (PK/FK), `enabled`, `totp_secret_encrypted`,
  `recovery_codes_hash_json`, `enrolled_at`, `last_verified_at`.
- **`company_memberships`**: `id`, `company_id`, `user_id`, `role`
  (`system_admin | company_owner | controller | bookkeeper | ap_ar_clerk |
  auditor | agent_scoped | payroll_clerk | payroll_approver`), `policy_json`
  (optional verb allowlist / amount cap for agents), `version`, `created_at`.
  A user may hold multiple roles in the same company (one row per role;
  uniqueness is on `(company_id, user_id, role)`); `system_admin` rows keep the
  global `users.is_system_admin` flag in sync through the roster API. Existing
  databases with the legacy 7-role CHECK constraint are rebuilt transactionally
  on schema application (SQLite/Turso with `PRAGMA foreign_keys` toggled
  outside the transaction and restored in `finally`; PostgreSQL drops/re-adds
  the role CHECK).
- **`sure_state_sessions`** (aligned with `sure-state@0.2.0` SQL session
  store): `token_hash` (PK), `session_json`, `identity_id`, `expires_at`.
- **`sure_state_leases`** (aligned with `sure-state@0.2.0` SQL lease-lock
  store): `lock_key` (PK), `owner_id`, `fence_token`, `acquired_at`,
  `expires_at`.
- **`worm_archives`**: `id`, `company_id`, `book_id`, `seq_no` (unique per
  `book_id`), `event_type` (`tx.posted | tx.voided | period.* |
  attachment.sealed | account.mutated | coa.applied | policy.changed |
  key.rotated | ai.decision_sealed | subledger.*`), `obj_id`, `payload_sha256`,
  `prev_entry_hash`, `entry_hash`, `occurred_at`, `entry_json` (canonical
  `WormEntry` with payload/provenance/signatures for exact S3 write and
  DB-vs-S3 verification), `signatures_json` (crypto-agile array: `ed25519` +
  `ml-dsa-65`), `s3_bucket`, `s3_key`, `s3_version_id`, `s3_etag`,
  `s3_last_modified`, `retention_mode`, `retain_until`, `status`
  (`pending | archived | verified | failed`), `last_error`, `archived_at`,
  `verified_at`.
- **`worm_backup_epochs`**: `id`, `epoch_key` (e.g. `epoch-2026-12`),
  `db_engine`, `s3_bucket`, `s3_prefix`, `retention_mode`, `retain_until`,
  `created_at`.
- **`worm_backup_manifests`**: `id`, `epoch_id` (FK), `snapshot_kind`
  (`full | incremental`), `schema_version`, `worm_head_seq_json` (per-book
  head `seq_no` + `entry_hash`), `chunk_count`, `uploaded_chunk_count`,
  `plaintext_sha256`, `ciphertext_sha256`, `s3_manifest_key`, `s3_version_id`,
  `signatures_json`, `retain_until`, `status`, `created_at`, `verified_at`.
- **`audit_events`** (append-only): `id`, `company_id`, `actor_user_id`,
  `actor_role`, `event_type`, `obj_type`, `obj_id`, `summary_json`,
  `prev_audit_hash`, `audit_hash`, `created_at`.
- **`ai_proposals`** (optional AI workflow queue): `id`, `company_id`,
  `book_id` (nullable for legacy rows, indexed with `company_id`/`status`
  and enforced on every read/mutation), `skill_name`, `source_attachment_id`,
  `source_mail_id`, `confidence_num`/`confidence_denom`, immutable
  `proposed_payload_json` (never rewritten after creation),
  `status` (`pending | approved | rejected | applied`), `created_by`,
  `reviewed_by`, `reviewed_at`, `resulting_tx_id`, `resulting_invoice_id`,
  `created_at`. `created_by` records the human/agent that queued the proposal
  so MFA/RBAC/SoD approval rejects creator self-approval (`E_AUTH_DENIED`)
  and auth-active approval fails closed when `created_by` is null.
  Proposal claiming uses a compare-and-swap on the `reviewed_by` token; the
  `approved -> applied` transition records `resulting_tx_id`/
  `resulting_invoice_id` without mutating the original payload or adding a
  new CHECK-breaking status value. `applySchema` idempotently adds missing
  `created_by`/`resulting_invoice_id`/`book_id` columns to pre-Phase-6B
  databases before creating indexes.

---

## 5. Business Subledger Tables (Phase 6B — Implemented 2026-12-16)

Clean-room MIT schemas aligned conceptually with GnuCash business entities so
invoices, bills, payments, bank reconciliations, budgets and scheduled journals
post cleanly to AR/AP GL accounts. Every table is explicitly scoped by
`(company_id, book_id)`, uses exact rational `(num, denom)` columns for money
and quantities, UTC ISO-8601 timestamps, optimistic `version` stamps where
mutable, and fail-closed SQL/domain validation:

- **Contacts and dimensions:** `customers` and `vendors` (email/phone/address,
  currency/terms, vendor `is_1099` + `tax_id`, optional default expense
  account); `jobs` (customer-scoped projects); `cost_centers` (parent/archive
  hierarchy).
- **Legal documents:** `invoices` covers AR `invoice`/`credit_note` and AP
  `bill`/`bill_credit` (`contact_type`, `contact_id`, `issue_date`, `due_date`,
  `currency_id`, `memo`, exact `subtotal`/`tax`/`total`, status
  `draft | approved | posted | paid | voided`, `gl_tx_id`,
  `created_by`/`approved_by`/`posted_by`/`posted_at`, `idempotency_key`).
  `invoice_entries` stores `line_no`, `description`, `account_id`, exact
  quantity/unit-price/amount/tax rationals, `tax_code` and optional
  `cost_center_id`/`job_id`. Posted/paid legal documents are immutable
  (`E_SUBLEDGER_IMMUTABLE`); corrections use credit notes/reversals.
- **Payments:** `invoice_payments` (`invoice_id`, `payment_date`, exact amount,
  `method`/`reference`, optional `batch_id`, GL settlement `gl_tx_id`,
  idempotency key, `created_by`); `payment_batches` (`batch_date`, status,
  exact total, `gl_tx_id`, `created_by`/`approved_by`, `memo`) with SoD
  approval and atomic batch posting to invoice payments + GL.
- **Bank reconciliation:** `bank_statements` (`account_id`, `source_format`,
  `filename`, `sha256`, statement start/end dates, beginning/ending balances,
  import metadata, status); unique
  `(company_id, book_id, account_id, sha256)` prevents duplicate file imports
  and FITID dedup is account-scoped. `bank_statement_lines` (`line_no`,
  `post_date`, description/reference/FITID, exact amount, reconcile state
  `unmatched | matched | excluded`, matched GL tx/split, rule id, memo) with
  unique `(company_id, matched_split_id) WHERE matched_split_id IS NOT NULL`
  plus partial unique `(statement_id, fitid)` so one GL split cannot be
  double-matched and duplicate FITIDs are rejected. `bank_rules`
  (description/memo/reference/FITID pattern, account, memo, priority/active);
  `reconciliation_sessions` (`account_id`, optional `statement_id`, status
  `open | locked | completed`, started/closed actors/timestamps, exact
  difference) with one active (`open`/`locked`) session per account and
  completed sessions releasing the account for the next period.
- **Budgets and schedules:** `budgets` (`name`, `fiscal_year`, status,
  `created_by`); `budget_amounts` (`budget_id`, `account_id`, `period`
  `YYYY`/`YYYY-MM` within fiscal year, exact amount, optional
  cost-center/job dimensions) with partial unique indexes covering each
  dimension combination; `scheduled_runs` (`scheduled_tx_id`, `run_date`,
  `tx_id`, `status`, unique `(scheduled_tx_id, run_date)` idempotency key)
  linking `advanced-gl` `scheduled_transactions`/`recurrences` to posted
  journals without a cross-module foreign key so subledgers can be installed
  without `advanced-gl` on PostgreSQL. `recurrences.scheduled_tx_id` keeps
  its FK to `scheduled_transactions.id` (same module).
- **Migration/DDL integrity:** `applySchema` creates tables first, applies
  idempotent `ALTER TABLE` column upgrades for legacy `ai_proposals`, then
  creates indexes inside one transaction; ADD COLUMN migrations add the
  minimal column on SQLite/Turso/PostgreSQL while fresh schemas receive the
  full referenced definition.

WORM Tier 2 events (`subledger.*`, `ai.decision_sealed`) are appended in the
same transaction as the legal-document/payment/bank/schedule/decision change
(and strict-mode flush is awaited) so provenance chains cover subledger
lineage; callers compute `store.hasWormSchema()` before opening the
transaction and pass the guard flag to `appendWormEventSafe` so books without
the optional `worm` tables still post cleanly when WORM env is configured.
`advanced-gl` `prices` supplies FX rate history; foreign-currency
invoices/bills require matching-commodity control/revenue/expense accounts or
explicit trading accounts because signed splits enforce per-account commodity
quantity invariants. FX revaluation posts the rate delta only
(`sum(foreign_split * (asOf_rate - historical_rate)) - prior_revaluation`),
stores cumulative revaluation in `metadata_slots` atomically with the GL
entry, and consolidation reports principal translation separately from
`revaluationAdjustments`; unrealized/realized gain/loss splits carry the
normal non-zero base-currency quantity plus a zero-value same-account
quantity offset (not a zero-quantity split) so `core.wasm` per-commodity
quantity zero-sum checks hold.

---

## 6. FTS Search Surface (`sure-store`)

Full-text search across transactions, accounts, memos, and counterparties is
rendered exclusively through `@shing.wong/sure-store` (`renderFtsDdl` /
`renderSearch`):
- SQLite: external-content FTS5 + triggers (`unicode61`) — tables keep
  implicit `rowid` (never `WITHOUT ROWID`).
- Turso: `CREATE INDEX ... USING fts` + `fts_match`.
- PostgreSQL: generated `tsvector` + GIN (`simple` default config for parity).

---

## 7. Phase 3 Implementation Status

The schema is implemented in `packages/model` as the single source for both
DDL and `SchemaInfo`:

- **Canonical JSON Schemas v1:** `CANONICAL_SCHEMAS` exports 15 JSON Schema
  draft 2020-12 objects (`Company`, `Book`, `Commodity`, `Account`,
  `Transaction`, `Split`, `Lot`, `AccountingPeriod`, `Price`, `MetadataSlot`,
  `User`, `RoleAssignment`, `LeaseLock`, `WormReceipt`, `AuditEvent`), mirrored
  as inspectable `packages/model/schemas/*.schema.json` files with exact int64
  and rational-amount definitions.
- **Minimal Core GL default (7 tables):** `books`, `commodities`, `accounts`,
  `accounting_periods`, `transactions`, `splits`, `metadata_slots` — applied by
  `sure-accounting init` on embedded SQLite with zero ceremony.
- **Opt-in modules (50 tables total with core; 7 modules):** `multi-company`
  (1 table), `auth` (`users`, `user_mfa`, `company_memberships`,
  `user_role_scopes`, `vertical_schema_migrations`, `vertical_public_rate_limits`,
  `vertical_public_nonces`, `service_principals`, `service_journal_postings`,
  `vertical_accounting_outbox`, `sure_state_sessions`, `sure_state_leases`,
  `audit_events`), `worm`
  (`worm_archives`, `worm_backup_epochs`, `worm_backup_manifests`,
  `attachments`), `advanced-gl` (`prices`, `lots`, `scheduled_transactions`,
  `recurrences`), `ai` (`ai_proposals`), and Phase 6B `subledgers` (17 tables
  listed in §5). The minimal default profile remains exactly **7 tables** and
  loads no opt-in module.
- **DDL rendering:** `renderSchemaDdl(engine, options)` reads identifier
  quoting, boolean mapping (`INTEGER`/`BOOLEAN`), JSON mapping (`TEXT`/`JSONB`),
  and schema-version handling from the `@shing.wong/sure-store` 0.6.0 contract.
  Timestamps remain UTC ISO-8601 `TEXT` on every engine for parity.
- **Identity ids are external-friendly:** `company_memberships.user_id` is
  intentionally not a hard FK to the local `users` table because identity ids
  can originate from `sure-state`'s `SimpleAuth` or an external IdP.
- **`SchemaInfo`:** `buildSchemaInfo()` / `CORE_SCHEMA_INFO` emit the
  `@shing.wong/sure-factor`-compatible `SchemaInfo`/`IndexInfo` shape from the
  same table specs, so the UI generator and database cannot drift.

## 8. Phase 4A Implementation & Clean-Room GnuCash Bridge Scope

- **COA catalog (`catalog/coa/*.json`):** 9 MIT clean-room templates
  (`us-small-business-gaap`, `us-saas-tech`, `us-retail-inventory`,
  `us-nonprofit-501c3`, `us-freelancer-sole-prop`, `personal-common`,
  `holding-multi-entity`, `us-premium-finance-gaap`, `us-payment-settlement-gaap`) carrying `id`, name, description, optional currency,
  and hierarchical `accounts[]` (`code`, `name`, `accountType`, `parentCode`,
  `normalBalance`, `placeholder`, `hidden`, `description`). Every template is
  validated in `packages/host-node/src/coa.ts` and applied atomically and
  idempotently on SQLite, Turso, and PostgreSQL; re-applying an identical
  template skips existing rows, while a conflicting code definition fails with
  `E_CONFLICT`.
- **Ledger invariants enforced by the store/service layer:**
  - **Immutability:** `transactions` in `posted`, `posting_pending_worm`,
    `reversed`, or `voided` status reject edits, post-over, overwrite, and
    void with `E_TX_IMMUTABLE`. Voiding is restricted to draft/pending entries.
    Reversals always create a new posted transaction carrying
    `reverses_tx_id = original.id` (with signs negated on every split) and never
    mutate or delete the original; a second active reversal without an
    idempotent replay fails with `E_CONFLICT`.
  - **Closed periods:** posting checks `accounting_periods` for the workbook
    date range. `hard_closed` rejects every role with `E_PERIOD_CLOSED`;
    `soft_closed` rejects unless the caller supplies a `controller`,
    `company_owner`, or `system_admin` role. Drafts may be prepared in closed
    periods but posting them enforces the same gate. Reversal `post_date`
    (defaulting to the original date) is checked identically. Period dates may
    not overlap within a book (`E_CONFLICT`).
  - **Idempotency:** `transactions.book_id + idempotency_key` has a partial
    unique index. Replayed draft/post/reverse requests verify payload/split/
    attachment equivalence (and `reverses_tx_id === original.id` on reversal)
    and return the existing transaction record only when identical; payload
    mismatches fail with `E_CONFLICT`. Concurrent races are serialized per
    connection on SQLite/Turso and resolved through unique-violation replay
    lookup on PostgreSQL/any engine so a retry never double-posts.
  - **Currency-safe reports:** `accountBalances`/`trialBalance`/
    `trialBalanceReport` accept an explicit `currencyId` filter and reject
    mixed transaction-currency aggregation without one; `getRegister` running
    balances use account-commodity quantities.
  - **Multi-currency exactness:** split `value` lines all sum to zero in the
    transaction currency, and account-commodity quantity groups each
    independently sum to zero (trading accounts included) via `core.wasm`;
    floating-point values are rejected at the CLI and never used in storage.
  - **Trial balance:** debit-positive balances aggregate through core rational
    arithmetic; `totalDebit == totalCredit`, `difference == 0`, and `total == 0`
    are reported and property/fuzz tested on all three engines.
  - **Attachments by SHA-256:** journal draft/post accept optional 64-hex
    SHA-256 digests stored in core `metadata_slots`
    (`obj_type='transaction'`, `slot_key='attachment.sha256.<digest>'`) and
    returned on transaction reads; invalid digests fail closed with
    `E_CLI_ARGS`.
- **Clean-room GnuCash XML/SQLite bridge (`packages/host-node/src/gnucash/`):**
  authored 100% under MIT with zero GnuCash source, SQL DDL, or `.gnucash-xea`
  assets. It is exported only at the lazy subpath
  `@shing.wong/sure-accounting-host-node/gnucash` and dynamic-imported solely by
  `gnucash import|export`.
  - **XML:** parses and emits the standard `gnc-v2` namespace structure for
    books, commodities, accounts (hierarchy, type, placeholder, slots),
    transactions/splits (exact `num/denom` values and quantities, dates,
    reconcile state), and prices. A small MIT XML tokenizer handles comments,
    CDATA, processing instructions, DOCTYPE skipping, and built-in/numeric
    entities; custom `<!ENTITY>` declarations are rejected (`E_IMPORT_INVALID`)
    and files are capped at 64 MiB.
  - **SQLite:** our own clean-room DDL emits/reads interoperable tables
    `books`, `commodities`, `accounts`, `transactions`, `splits`, `prices`,
    `slots`, `versions` (documented scope). Standard 32-hex GnuCash GUIDs are
    derived deterministically for non-GUID ids, and original ids/status/
    reversal links/metadata are preserved in `slots` (`sure-*` keys). Prices are
    optional: core-only books without a `prices` table skip them with
    `pricesSkipped` reported.
  - **Import semantics:** commodities and accounts are mapped/created
    parent-first; transactions are validated through the same `core.wasm`
    balance/period/immutability checks and mapped branches to
    `E_IMPORT_INVALID`; reversal targets are linked; re-importing the same file
    into a fresh book is idempotent/skipped. Export defaults to `posted`
    transactions (`--include-non-posted` opts in).
- **Additional error codes:** `E_TX_NOT_FOUND`, `E_PERIOD_NOT_FOUND`,
  `E_COA_TEMPLATE_NOT_FOUND`, and `E_COA_INVALID` (see `docs/ERRORS.md`).


## 9. Phase 5 WORM & Backup Schema Notes (2026-12-15)

- `worm_archives` adds nullable `occurred_at` and `entry_json` columns so the
  exact signed canonical `WormEntry` (including payload, provenance and hybrid
  signatures) can be written idempotently to S3 and compared byte-for-byte in
  `worm verify` DB-vs-S3 mode. Chain heads continue to live on
  `books.worm_seq_no` / `books.worm_head_hash`; row insertion and head advance
  occur in the same transaction as the ledger mutation (outbox/`strict`
  pending) or posting transition.
- `worm_backup_epochs` records one uniform `retain_until = epochEnd +
  retentionDays` per UTC weekly/monthly epoch; `worm_backup_manifests` records
  the signed manifest key, hybrid signatures, per-book WORM anchors in
  `worm_head_seq_json` (every book in the snapshot), plaintext/ciphertext
  digests, chunk counts, retention and verification timestamp. Snapshots are
  read in one repeatable-read/serialized transaction and exclude ephemeral
  `sure_state_sessions` / `sure_state_leases`; restoration validates
  table/column names and row widths, clears all present tables in reverse
  dependency order without swallowing errors, nulls self-referential FKs
  (`accounts.parent_id`, `transactions.reverses_tx_id`) before delete/reinsert,
  enforces restore byte/chunk caps, and invalidates every session/lease/WS
  client. Multi-book restore replay verifies and replays every anchored book.
- Chunk dedup is scoped by recipient public-key configuration; rotated signing
  keys are verified through the full keyring (`signing-keys-old.json`,
  `SURE_ACCOUNTING_WORM_OLD_KEYS`, or explicit verify-key paths), and signing
  key rotation is atomic with rollback if event append fails.
- `companies.worm_mode` (`strict | outbox`), `worm_enabled`, `worm_bucket`,
  `worm_prefix`, `worm_lock_mode`, `worm_retention_days` and
  `worm_backup_policy_json` remain the per-company policy source; `worm` module
  without `multi-company` defaults `enabled: false` and rejects policy updates
  with a clear error. `worm_*` schema module stays opt-in so the default Core
  GL profile remains exactly 7 tables when `worm_enabled=false`.
- `period.year-end-close` is fully transactional: it groups/closes P&L per
  transaction currency into Retained Earnings (archived P&L accounts included),
  uses `year-end-close:<company>:<book>:<period>:v<period.version>:<currency>`
  idempotency keys, preserves a non-null `closing_tx_id` on reopen/no-P&L,
  keeps auto-created retained-earnings codes inside `3900..3999`, sets
  `accounting_periods.status='hard_closed'` and `closing_tx_id`, and records
  `period.year_end_closed` in the same transaction.


## 10. Phase 6A Reports & Guard Conventions (2026-12-15)

- **No new tables or DDL:** Phase 6A reports are read-only projections over the
  existing core tables (`books`, `accounts`, `transactions`, `splits`,
  `accounting_periods`, `metadata_slots`, `commodities`) plus the optional worm
  tables (`worm_archives` and `books.worm_seq_no`/`worm_head_hash`). Every
  report query filters explicitly by `company_id` and `book_id`; book lookup
  also verifies company ownership so cross-tenant book ids fail with
  `E_COMPANY_NOT_FOUND`.
- **Trial-balance basis classification:** closing transactions are the union
  of `accounting_periods.closing_tx_id` and scoped
  `transactions.idempotency_key LIKE 'year-end-close:%'` rows (covering every
  currency created by multi-currency year-end close). For `adjusted`/
  `unadjusted`, only closing entries belonging to the current fiscal year or
  the period ending at the report date are excluded, so prior-year closes stay
  closed; `post-closing` includes closing entries. `unadjusted` additionally
  excludes only explicit adjusting entries tagged in `metadata_slots`
  (`obj_type='transaction'`, `slot_key IN
  ('report.adjustment','reporting.adjustment','adjustment')` with string value
  `true/1/yes/on` or non-zero `int_val`) scoped to the active book and current
  period; ordinary `reverses_tx_id` reversals remain included. Every basis
  sums each split's exact rational `(value_num, value_denom)` and requires the
  ledger to net to zero via exact BigInt assertions and the closed-grammar
  `E_GUARD` checks.
- **Cash-flow classification:** GAAP defaults route cash (`CASH`/`BANK`) out
  of activity sections, current operating assets (`RECEIVABLE`, codes
  1000-1499, inventory/prepaid and contra-assets such as accumulated
  depreciation) to operating adjustments, long-term assets to investing, and
  equity/long-term debt (codes 2500-2999 or long-term/mortgage/bond/note names)
  to financing. Per-account metadata overrides in `metadata_slots`
  (`obj_type='account'`, keys such as `report.cashflow.section` /
  `cash_flow.section` with string or JSON value `operating|investing|financing`)
  override defaults; currency detection for cash flow covers the full date
  history so prior-period beginning-cash currencies are visible.
- **Exactness & currency:** report arithmetic uses BigInt rationals with no
  floats. Multi-currency transaction sets fail closed with `E_CLI_ARGS` unless
  an explicit currency filter is provided; no report converts or sums across
  currencies. Commodity `fraction` determines deterministic decimal places
  (e.g. USD 2, KWD 3). Exact JSON exposes `{num, denom}` pairs; HTML/CSV are
  formatted deterministically (`(1,234.56)` accounting negatives in
  HTML/JSON display, plain signed decimals in CSV).
- **Metadata/document contracts:** `sure-factor` document-part YAMLs live in
  `packages/reports/catalog/components/` and are validated/generated at build
  time; golden fixtures live under `packages/reports/test/fixtures|goldens/`.
  Closed-grammar guard strings (for example `totals.total_assets ==
  totals.total_liabilities + totals.total_equity`,
  `totals.total_debit == totals.total_credit`,
  `count(rows.account) == 0 or totals.total_debit == sum(rows.debitGuard)`)
  are the single source of truth for fail-closed validation.
- **WORM certificate scope:** the certificate reads company
  `worm_enabled` and canonical `worm_archives.entry_json` plus row columns and
  verifies valid canonical JSON, row-vs-canonical equality, contiguous
  `seq_no`, SHA-256 `prev_entry_hash` links, 64-hex hashes, both `ed25519` and
  `ml-dsa-65` signature algorithm entries, archived/verified status, complete
  S3 receipt fields (`s3_bucket`/`s3_key`/`s3_version_id`/`s3_etag`),
  retention mode/date receipts, chain range and
  `books.worm_seq_no`/`worm_head_hash`. `wormVerify` is required and must
  return `ok === true` whenever the book is WORM-enabled or has archive rows/
  head sequence; omitted callbacks fail closed with `E_WORM_UNVERIFIED`,
  missing enabled tables fail with `E_WORM_TABLE_MISSING`, and caught callback
  errors are path-sanitized. Per-row errors are keyed by row index.
- **Report input/output hardening:** `generatedAt` requires strict ISO-8601
  date/timestamp syntax, titles are capped at 200 control-free characters,
  GL `accounts` filters at 100, and transaction/row ceilings are configurable
  (`SURE_ACCOUNTING_REPORT_MAX_TRANSACTIONS`/`_MAX_ROWS`). Only the requested
  output format is materialized; the standalone HTML shell preserves
  sure-document `<style>`/@page CSS with compact print cell padding, doctype
  and utf-8 meta/title; CSV neutralizes spreadsheet formula prefixes while
  emitting plain signed decimals for money.
