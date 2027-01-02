<!-- SPDX-License-Identifier: MIT -->
# QuickBooks Migration Guide

This guide covers the clean-room `sure-accounting` QuickBooks Desktop/Online import and export bridge (`packages/host-node/src/quickbooks/`), the standalone CLI verbs and the Mode A Web UI panel.

## What It Imports and Exports

Supported import inputs:

- **QuickBooks Desktop `.iif`** — tab-delimited sections (`!ACCNT`, `!CUST`, `!VEND`, `!INVITEM`, `!TRNS`, `!SPL`, `!ENDTRNS`) with dynamic column mapping from each section header.
- **QuickBooks Online CSV bundle (directory or ZIP)** — `chart-of-accounts.csv`, `customers.csv`, `vendors.csv`, `journal.csv`, `invoices.csv`, `bills.csv`, `trial-balance.csv`.
- **Individual QBO CSV exports** — chart of accounts, customers, vendors, journal, invoices, bills or trial balance.
- **QuickBooks Web Connect bank feeds (`.qbo`)** — parsed by the bank statement importer alongside OFX/QFX/QIF/CSV/MT940.

Supported export profiles:

| Compatibility profile | Output | Contents |
|---|---|---|
| `qb_desktop_iif_v1` | QuickBooks Desktop `.IIF` | Posted transactions only, chart of accounts, contacts and trial balance. `includeNonPosted: true` is rejected with `E_CLI_ARGS` so draft journals can never silently become posted entries. |
| `sure_qbo_archive_v1` | QBO Accountant Bundle `.zip` | Chart of accounts, contacts, journal, invoices, bills, payments, credit notes, trial balance and a `manifest.json` that distinguishes Sure-to-Sure round-trip compatibility from individual QBO import CSVs. Guaranteed lossless Sure-to-Sure round-trip. |
| `qbo_import_csv_v1` | Individual QBO CSV files | Customer/vendor/journal/invoice/bill/trial-balance/COA exports with CSV formula-injection neutralization on text cells only (numeric amount columns are never altered). |

All money parsing, arithmetic, comparison and serialization uses exact `BigInt` rationals (`num`/`denom`); no floating-point money math is used. Raw card numbers/CVV are rejected by the PAN guard and are never accepted by the import pipeline.

## Setup and First Dry Run

Build the repository and create/select a book as described in the main [README](../README.md). For Mode A UI use, ensure the server reports `modules.quickbooks === true` (it is enabled alongside `modules.gnucash`). The QuickBooks bridge is lazily imported through `@shing.wong/sure-accounting-host-node/quickbooks`; default CLI/GL startup paths do not load it.

Always preview first:

```sh
sure-accounting quickbooks import --dry-run --db ./data/accounting.db --file ./bayou-hardware-desktop.iif
sure-accounting quickbooks import --dry-run --db ./data/accounting.db --file ./bayou-hardware-qbo-csv
sure-accounting quickbooks import --dry-run --db ./data/accounting.db --file ./bayou-hardware-qbo.zip
sure-accounting quickbooks export --db ./data/accounting.db --file ./export.zip --format qbo-zip --as-of 2026-01-31
```

`--dry-run` executes the same planner in a pinned transaction and rolls it back with zero persisted DB/audit changes. Use the returned `planFingerprint` with `--expected-plan-hash` on the live import to fail closed if the target book changed between preview and commit:

```sh
sure-accounting quickbooks import --db ./data/accounting.db --file ./export.iif \
  --expected-plan-hash <planFingerprint>
```

Useful flags:

- `--file <path>` — `.iif`, `.zip`, directory of QBO CSVs, or an individual CSV.
- `--format <format>` — `auto`, `iif`, `qbo-csv`, `qbo-zip`, `qbo-dir`, or an individual `qbo-coa` / `qbo-customers` / `qbo-vendors` / `qbo-journal` / `qbo-invoices` / `qbo-bills` / `qbo-trial-balance`.
- `--source-id <id>` — stable source namespace for positional fallback identities when the source has no native transaction ID.
- `--encoding utf-8|windows-1252` — strict UTF-8 is the default; legacy Windows-1252 `.IIF` requires explicit opt-in.
- `--expected-plan-hash <sha256>` — live import stale-plan guard.
- `--as-of <YYYY-MM-DD>` — export trial-balance cutoff date.
- Human mode prefixes dry-run output with `[DRY RUN — no changes written]`; `--agent` returns the single JSON envelope.

## Deterministic Identity, Provenance and GL Linkage

- **Three-layer identity:** source record identity (native ID when present, otherwise `migrationSourceId + fileKey + occurrence`), content fingerprint (`SHA-256` of canonical date/number/description/sorted splits), and import batch identity (`importBatchId` + `sourceFileHash`).
- **Conflict policy:** same identity + same content skips as an exact replay; same identity + different content fails `E_CONFLICT`; different identity + same content in the same batch is allowed; overlap with a prior committed batch or across formats (`iif` vs `qbo-csv`, edited/reordered occurrence identity) fails closed with `E_CONFLICT` and rich diagnostics.
- **Provenance:** every imported account, customer, vendor, transaction, invoice, bill, credit note and payment gets a book-scoped `metadata_slots` `migration.provenance` slot; each batch gets `migration_batch` summary provenance and a `migration_fingerprint` one-to-many content index. Live imports also append a `quickbooks.import` `audit_events` row when the auth module is present; dry-run and all exports are strictly read-only.
- **No double-posting:** imported journal transactions own the GL postings. Subledger invoice/bill rows are inserted directly in the same pinned transaction with deterministic `gl_tx_id` links to the matching posted GL transaction and the matching payment/credit transactions. `postInvoice()`/`applyPayment()` are not called during import.
- **Face amounts preserved:** canonical invoice/bill records retain `originalAmount`, `appliedPayments`, `appliedCredits` and `remainingBalance` with exact validation `originalAmount - appliedPayments - appliedCredits === remainingBalance`. Credit notes/bill credits are matched as separate linked rows and side-normalized (non-negative) amounts; ambiguous or wrong-sign credit splits fail closed.

## L1–L4 Reconciliation

Every import result (including dry-run) reports:

```json
{
  "reconciliation": {
    "journalBalance": "PASS | FAIL",
    "trialBalance": "PASS | FAIL | NOT_CHECKED",
    "accountsReceivable": "PASS | FAIL | NOT_CHECKED",
    "accountsPayable": "PASS | FAIL | NOT_CHECKED",
    "sourceCompleteness": "PASS | FAIL"
  }
}
```

- **L1 `journalBalance`** — every imported transaction balances exactly (`sum(splits) === 0` in `BigInt` rationals).
- **L2 `trialBalance`** — requires a reference `{ asOfDate, accountingBasis: "accrual", currency }` from `trial-balance.csv` or an explicit option. The full-book ending balances through `asOfDate` are compared account-by-account using exact rationals. Post-`asOfDate` transactions are preserved in the book and excluded from L2 (`excludedAfterAsOfCount`); `requireFullPeriodCoverage: true` fails closed when any exist. Cash basis, currency mismatch or a missing `TOTAL` footer fail closed. `trialBalance` is `NOT_CHECKED` only when no reference is supplied.
- **L3 `accountsReceivable` / `accountsPayable`** — compares the full-book GL control balances through the cutoff against the native subledger aging report (`invoiceAgingReport`) plus explicit `legacyAdjustments`. Cash-basis/closed-period or unexplained GL-vs-subledger deltas fail closed; explicit reviewed `legacyAdjustments` are persisted in the batch summary.
- **L4 `sourceCompleteness`** — per-entity-kind counts (`accounts`, `customers`, `vendors`, `transactions`, `invoices`, `bills`, plus derived credit notes and payments), persisted provenance slot parity for newly created entities, total absolute debit volume and min/max post dates. Auto-created implicit parent accounts have their own synthetic provenance and are tracked separately.

Any `FAIL` rolls back the entire import transaction.

## Web UI and HTTP API

- **Web UI panel:** Ledger → QuickBooks Import/Export mirrors the GnuCash panel with `report:export` for export and `account:manage` + `journal:post` for import, plus `modules.quickbooks` visibility. Uses `sure-ui` `h()`/`replaceChildren` and the generated `sure-factor` form renderer with zero HTML sinks and zero private DOM factories. Import format dropdown includes all backend formats; Dry Run is checked by default; L1–L4 status badges and the plan fingerprint are shown; "Confirm & Commit Plan" submits `x-quickbooks-plan-hash`.
- **Bank statement picker:** Bank Reconciliation → Import bank statement accepts format `qbo` for `.qbo` Web Connect files in addition to CSV/OFX/QFX/QIF/MT940.
- **HTTP API:**
  - `POST /api/quickbooks/import` — raw body up to 16 MiB; RBAC `account:manage` + `journal:post`; CSRF required; tenant/book resolved strictly from the authenticated scope. Headers: `x-quickbooks-filename`, `x-quickbooks-format`, `x-quickbooks-dry-run`, `x-quickbooks-source-id`, `x-quickbooks-plan-hash`, `x-quickbooks-encoding`. Returns counts, `planFingerprint`, `importBatchId`, `reconciliation`, `trialBalancePreview` and `warnings`.
  - `GET /api/quickbooks/export` — read-only; RBAC `report:export`; `cache-control: no-store` and `x-content-type-options: nosniff`; returns `text/tab-separated-values; charset=utf-8` for IIF, `application/zip` for the QBO Accountant Bundle, or `text/csv; charset=utf-8` for individual CSVs. `format=iif&includeNonPosted=true` returns `400 E_CLI_ARGS`.

## Limits and Intentional Fail-Closed Behavior

- ZIP archives: maximum 16 MiB archive, 32 MiB total uncompressed, 64 entries, 50:1 streaming decompression ratio, STORE or DEFLATE only.
- **ZIP data-descriptor bit 3 is intentionally rejected.** Many streaming ZIP writers emit general-purpose bit 3 (sizes in a trailing data descriptor); the clean-room reader requires local and central-directory headers to agree and therefore fails closed on such archives. Re-zip with a conventional header-writing tool before importing.
- ZIP64, multi-disk archives, encrypted entries, unsupported Unix symlink/special file types, duplicate normalized filenames, local/central mismatches, path traversal, trailing garbage and CRC mismatches are rejected with `E_IMPORT_INVALID`.
- `qbo-dir` imports accept only the seven allowlisted CSV filenames, regular non-symlink files, max 64 files and 16 MiB total; unknown CSV filenames fail closed.
- `.qbo` Web Connect bank feed imports are stored with the wire-compatible `ofx` source format so existing RC.6 databases remain compatible without a schema migration.

## Troubleshooting

| Error | Resolution |
|---|---|
| `E_DB_NOT_FOUND` | The `--db` path does not exist; dry-run never creates files. Run live `db.migrate`/`init` or correct the path. |
| `E_IMPORT_INVALID` (`unknown_qb_account_type`) | Add a supported QuickBooks account type mapping or export standard QB types. |
| `E_IMPORT_INVALID` (`unlinked_subledger_gl_tx`, `unlinked_payment_gl_tx`) | Ensure journal transactions with matching `Num` values and the correct AR/AP control-account splits exist before the invoice/bill rows. |
| `E_IMPORT_INVALID` (`ambiguous_credit_memo_splits`) | A credit memo must have one side-normalized revenue/expense line plus optional tax split; fix the credit transaction. |
| `E_IMPORT_INVALID` (trial balance) | Confirm the `trial-balance.csv` banner has an `As of` date, `Accrual Basis`, matching currency and a correct `TOTAL` footer; fix `asOfDate` cutoffs. |
| `E_CONFLICT` (`stale_plan_fingerprint`) | Re-run dry-run preview and use the new `planFingerprint`. |
| `E_CONFLICT` (`source_identity_content_mismatch`) | The source record changed without a new source id; reconcile or import into a fresh book/source id. |
| `E_CONFLICT` (`cross_format_overlap`, `ambiguous_content_overlap`) | The same transaction already exists from another format/batch; avoid double importing the same economic transactions. |
| `E_CLI_ARGS` on `.IIF` export | `--include-non-posted` is not allowed for `qb_desktop_iif_v1`; export posted entries only or use the Sure QBO ZIP/csv profile. |
