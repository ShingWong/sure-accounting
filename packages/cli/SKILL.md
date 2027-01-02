---
# SPDX-License-Identifier: MIT
name: sure-accounting
description: Use when initialising, diagnosing, or scripting sure-accounting — the agent-first double-entry accounting system with a zero-I/O WASM core and exact rational arithmetic. Covers the simple 7-table Core GL default, the --agent JSON envelope, opt-in schema modules, General Ledger verbs, MIT COA templates, lazy clean-room GnuCash and QuickBooks import/export, and the stable E_* error/exit-code contract.
---

# sure-accounting

`sure-accounting` is an agent-first double-entry ledger with a zero-I/O
AssemblyScript `core.wasm` (Sure ABI v1) and no floating-point ledger math.
The default `init` is deliberately tiny: a minimal **7-table Core GL SQLite
profile** (`books`, `commodities`, `accounts`, `transactions`, `splits`,
`accounting_periods`, `metadata_slots`) with no multi-company, WORM,
backups, MFA/RBAC ceremony, or AI/Positronic dependency.

Everything advanced is opt-in and lazy-loaded. GnuCash XML/SQLite import and
export live in a separate lazy module loaded only by `gnucash import` /
`gnucash export`. QuickBooks IIF/QBO CSV/ZIP import and export live in a
separate lazy module loaded only by `quickbooks import` / `quickbooks export`.

## The non-obvious rules

1. **Use `--agent` for automation.** The CLI has two faces on one binary:
   - Human: `sure-accounting doctor`, `sure-accounting init --data-dir ./data`,
     `sure-accounting coa apply us-small-business-gaap --db ./data/accounting.db`
   - Agent: `sure-accounting --agent '{"command":"doctor"}'`
   Additional envelope forms: `sure-accounting --agent -` and
   `sure-accounting --agent-stdin` read the JSON envelope from stdin.
   Multi-word commands normalize spaces to dots (`"journal post"` ==
   `"journal.post"`).
2. **Agent mode writes exactly one JSON object to stdout and never prompts.**
   Success: `{ "ok": true, "command", "data", "meta": { "version" } }`.
   Error: `{ "ok": false, "command", "code", "error", "exitCode", "meta" }`.
   Unknown flags/keys, including typos on new GL verbs and unknown keys inside
   split objects, fail closed with `E_CLI_ARGS` (exit 2).
   Exit codes: `0` ok, `1` domain/runtime, `2` CLI/envelope, `3` auth/MFA/RBAC,
   `4` conflict or active lock.
3. **Secrets never travel in argv.** Fields `password`, `passphrase`, `token`,
   `secretKey`, `totpSecret`, `apiKey`, `secretAccessKey`,
   `awsSecretAccessKey`, `privateKey`, `signingKey`, `signingSecretKey`,
   `signingPrivateKey`, `backupPrivateKey` in an inline `--agent` payload are
   rejected with `E_CLI_AGENT` (exit 2). `--backup-secret-key` accepts only an
   offline file path; inline JSON/PEM key material is rejected. Pipe the
   envelope on stdin instead and supply credentials through environment
   variables.
4. **Discover the surface cheaply.** Run
   `sure-accounting --agent '{"command":"help.schema"}'` instead of reading the
   CLI source; it returns the command catalog, envelope schema, and exit codes.
5. **Schema modules are additive.** `core` is always applied. Enable
   `multi-company`, `auth`, `worm`, `advanced-gl`, `ai`, or `subledgers` only
   when needed via `--modules` or the shorthand `--multi-company --auth --worm
   --advanced-gl --ai --subledgers`. `--profile all` applies every module.
   Subledgers adds AR/AP (invoices, bills, payments, aging, vendor 1099/tax),
   bank statements/rules/reconciliation, budgets/dimensions, and scheduled
   runs; FX rates and recurring templates use `advanced-gl` too.
6. **Database credentials come from the environment.** For `--engine postgres`,
   the connection URL is read from `SURE_ACCOUNTING_DB_URL` (or `PGURL` /
   `DATABASE_URL`); it is never accepted as a flag and never logged.
7. **The core is zero-I/O.** `core.wasm` imports **zero host functions** and
   performs exact checked `i64` rational `(num, denom)` arithmetic. `doctor`
   verifies ABI 1, zero imports, and the `sure_*` effect handshake.
8. **Lazy imports are a contract.** Default SQLite boot does not load
   `pg`, `@tursodatabase/database`, `sure-state`, `sure-worm`, `sure-mail`,
   `sure-gentic`, `positronic`, `sure-document`, `sure-accounting-reports`,
   `sure-factor`, or the GnuCash XML/SQLite bridge. Cold-start budget for
   `doctor` is `< 150 ms` (5-run median).
9. **Ledger invariants fail closed.**
   - Posted entries are immutable: editing, posting over, overwriting, or
     voiding them returns `E_TX_IMMUTABLE`. Corrections use `journal reverse`.
   - Reversals create a new posted entry with `reversesTxId` pointing at the
     original; the original row is never mutated or deleted.
   - `hard_closed` periods reject every posting with `E_PERIOD_CLOSED`;
     `soft_closed` periods reject postings unless the request carries
     `--role controller` or `--role company_owner`.
   - `idempotencyKey` on draft/post/reverse returns the original transaction on
     identical retry (including concurrent retries) without double-posting;
     reusing a key with a different payload or unrelated reversal target fails
     with `E_CONFLICT`.
   - When the `auth` module is active, mutations require a verified session
     token via `SURE_ACCOUNTING_SESSION_TOKEN` or stdin (never argv);
     self-asserted `--role`/`--actor` overrides are rejected with
     `E_AUTH_DENIED` and RBAC/SoD is enforced. Reopening a closed period
     requires a controller/company_owner/system_admin role.
   - Mixed-currency trial balances require `--currency <ISO4217>`; otherwise
     they fail closed with `E_CLI_ARGS`.
10. **WORM archival is opt-in, lazy and mode-aware.** With `worm_enabled=false`
    (the default simple profile) nothing loads `@shing.wong/sure-worm` and no
    WORM ceremony runs. Per-company `worm_mode`:
    - `strict` (server default): posting writes a `posting_pending_worm` row
      with a reserved seqNo/entryHash in DB, writes the immutable Object Lock
      object, then promotes to `posted`; `worm sync` recovers interrupted
      pending writes idempotently.
    - `outbox` (local/offline default): posting commits `posted` plus a
      pending WORM outbox row in one ACID transaction; flush with `worm sync`.
      A hard zero-pending gate refuses `period close` / `period year-end-close`
      / `worm export-proof` with `E_WORM_PENDING_BLOCKED` while pending > 0.
    Every entry is signed with hybrid Ed25519 + ML-DSA-65 and linked by SHA-256
    hash chain. `worm verify` supports `--s3-only` and DB-vs-S3 (detects local
    tampering) and checks Object Lock retention. `worm backup` creates
    epoch-pinned chunked encrypted backups (AES-256-GCM + X25519 + ML-KEM-768)
    with signed chain-anchored manifests. Generate the hybrid X25519 +
    ML-KEM-768 key pair offline with `worm keygen-backup --out-dir <offline>`,
    copy only `backup-public-key.json` to the live host, and keep
    `backup-secret-key.json` offline. `worm backup` never auto-generates keys.
    `worm restore <id> --replay` restores and replays verified post-snapshot
    WORM events using the explicitly supplied offline backup secret key file
    (never the live key directory). HTTP restore is disabled by default and
    requires explicit `SURE_ACCOUNTING_ALLOW_HTTP_RESTORE=1` + `system_admin`
    plus offline key material in the request.
11. **Amounts are exact rationals.** Split lines accept decimal strings
    (`"100.50"`), rational strings (`"100/3"`), or raw
    `valueNum`/`valueDenom` exact integers. `splits` is an array of objects:
    `{ "account": "1010", "debit": "100.50", "memo": "..." }` (or `credit`,
    `amount`, or `value`). `account` may be an account id or code. Optional
    `quantity` / `quantityNum`+`quantityDenom` carry account-commodity
    quantities; every commodity quantity group must independently net to zero
    for multi-currency trading transactions. Optional `attachments` (array of
    64-char SHA-256 hex digests) are stored as `metadata_slots` attachment
    links on draft/post creation.

## Commands

| Command | What it does |
| --- | --- |
| `doctor` | Check Node, `core.wasm` ABI/zero-I/O/ping, `sure-store` contract, engine availability, and optional DB schema. |
| `init` | Create the minimal 7-table Core GL SQLite book (or selected modules/engine). |
| `db.migrate` | Apply selected schema modules idempotently to an existing database. |
| `db.status` | Report engine, schema version, modules, expected tables and actual introspected tables. |
| `company.list` | List active companies (including orphaned book companies and the `isDemo` flag) visible to the session. |
| `company.create` | Create a company with validated id/slug, legal name, base currency and fiscal-year start month without overwriting existing companies. |
| `coa.list` | List the 9 clean-room MIT sample COA templates in `catalog/coa/`. |
| `coa.apply` | Idempotently apply a COA template to the active book (atomic hierarchy creation). |
| `account.add` | Add an account with code, name, type, parent, normal balance, placeholder/hidden flags. |
| `account.list` | List accounts in the active book with code/type/archived filters. |
| `account.tree` | Return the chart of accounts as a parent/child hierarchy tree. |
| `account.update` | Update account metadata with optimistic version fencing. |
| `account.archive` | Archive an account so new splits reject it with `E_ACCOUNT_ARCHIVED`. |
| `journal.draft` | Create a balanced draft entry (exact splits, idempotency key). |
| `journal.update` | Update a draft journal entry (description/date/num/currency/idempotency/attachments/splits) with period, immutability and optimistic version rules. |
| `journal.approve` | Move a draft to `pending_approval` and record `approvedBy`. |
| `journal.post` | Post a draft by id, or create-and-post an inline balanced entry; enforces closed periods and immutability. |
| `journal.reverse` | Create a linked reversal via `reversesTxId` without mutating the original. |
| `journal.void` | Void an unposted draft/pending entry; posted entries return `E_TX_IMMUTABLE`. |
| `journal.list` | List transactions with optional status/date/limit filters. |
| `journal.get` | Fetch one transaction with exact rational splits and lifecycle metadata. |
| `register` | Account register with exact running balance, date range and reconcile-state filter. |
| `trial-balance` | Exact debit/credit trial balance with `--as-of`, zero-sum total and `balanced` proof. |
| `report` | Render a deterministic sure-document report (`trial-balance`, `gl-detail`, `income-statement`, `balance-sheet`, `cash-flow`, `journal-register`, `worm-certificate`, `ar-aging`, `ap-aging`, `vendor-tax`, `budget-variance`) with `--format html\|json\|csv` and optional `--out`; `report invoice --invoice-id <id> --format html\|json` renders a branded invoice document with inline SVG logo/wordmark fallback; closed-grammar guards fail with `E_REPORT_GUARD` (`E_GUARD`). |
| `period.list` | List accounting periods and their status. |
| `period.open` | Create an open accounting period (or reopen a closed one with `--reopen`). |
| `period.close` | Close a period as `hard_closed` (default) or `soft_closed` via `--mode`. |
| `period.soft-close` | Soft-close a period; postings require controller/company_owner. |
| `period.hard-close` | Hard-close a period; all postings reject with `E_PERIOD_CLOSED`. |
| `period.year-end-close` | Close a fiscal period with generated closing entries into retained earnings; WORM outbox gate applies. |
| `worm.status` | Report WORM config/mode/backend/head/pending count and key ids. |
| `worm.sync` | Flush pending/failed outbox entries to S3 Object Lock and promote strict pending postings. |
| `worm.verify` | Verify hash chain + both hybrid signatures from S3 only or DB-vs-S3 (with retention). |
| `worm.export-proof` | Export a verifiable provenance proof for a transaction GUID. |
| `worm.backup` | Create epoch-pinned chunked encrypted DB backup (`full`/`incremental`) using the public key only. |
| `worm.keygen-backup` | Generate an offline hybrid X25519 + ML-KEM-768 backup key pair into an explicit offline directory. |
| `worm.restore` | Restore a signed manifest in one step with an explicit offline private key path and optionally `--replay` post-snapshot events. |
| `branding.show` | Show company invoice/credit-note branding with display/legal name fallbacks and sanitized logo hash. |
| `branding.set` | Update company branding text (names, address, contact, tax id, invoice footer/terms/payment instructions, prefix/pattern, accent color) with optimistic concurrency. |
| `branding.logo` | Upload an inline SVG logo (file/stdin/base64, <=32 KiB, sanitized by sure-document) with alt/monochrome/max-height and optimistic concurrency. |
| `branding.clear-logo` | Clear the logo so invoice documents render the wordmark fallback. |
| `demo.status` | Report whether the synthetic Example Company demo/training company is installed, seeded, safe and WORM-disabled. |
| `demo.create` | Create the synthetic Example Company dataset idempotently (only multi-company/subledgers/advanced-gl/ai; never auth or worm). |
| `demo.reset` | Delete and recreate only demo rows with explicit `--yes` confirmation. |
| `demo.remove` | Remove only demo rows (production companies untouched) with explicit `--yes` confirmation. |
| `gnucash.import` | Lazily import GnuCash XML or SQLite accounts, commodities, transactions/splits and prices. |
| `gnucash.export` | Lazily export accounts/transactions/splits/prices to GnuCash XML or SQLite. |
| `quickbooks.import` | Lazily import QuickBooks Desktop IIF or QuickBooks Online CSV/ZIP exports with exact rationals, provenance and L1-L4 reconciliation. |
| `quickbooks.export` | Lazily export QuickBooks Desktop IIF, Sure QBO Accountant Bundle ZIP or individual QBO CSV files. |
| `customer.add` | Create an AR customer (subledgers module). |
| `customer.list` | List AR customers. |
| `customer.update` | Update an AR customer (name/contact/address/currency/terms/tax id) with optimistic version fencing. |
| `customer.archive` | Archive an AR customer. |
| `vendor.add` | Create an AP vendor with 1099/tax flags and optional default expense account. |
| `vendor.list` | List AP vendors (optional `--only-1099`). |
| `vendor.update` | Update an AP vendor (including 1099 flag and default expense account) with optimistic version fencing. |
| `vendor.archive` | Archive an AP vendor. |
| `invoice.create` | Create a draft AR invoice/credit note with exact rational lines, tax and dimensions. |
| `invoice.list` | List AR invoices/credit notes. |
| `invoice.update` | Update a draft AR invoice/credit note header/lines with server-side exact rational recomputation and optimistic version fencing. |
| `invoice.get` | Fetch one AR invoice/credit note. |
| `invoice.approve` | Approve an invoice with maker-checker separation of duties. |
| `invoice.post` | Post an approved invoice to GL (AR control, revenue/tax) with Tier 2 WORM seal. |
| `invoice.void` | Void an unposted invoice; posted documents are immutable. |
| `invoice.email` | Email an approved/posted invoice through an env-gated/injected `MailPort` (no SMTP duplication); optional `--include-payment-link` adds a generic invoice payment URL. |
| `bill.create` | Create a draft AP bill/bill credit with exact rational lines, tax and dimensions. |
| `bill.list` | List AP bills/bill credits. |
| `bill.update` | Update a draft AP bill/bill credit header/lines with server-side exact rational recomputation and optimistic version fencing. |
| `bill.approve` | Approve a bill with maker-checker separation of duties. |
| `bill.post` | Post an approved bill to GL (AP control, expense/tax) with Tier 2 WORM seal. |
| `bill.void` | Void an unposted bill; posted bills are immutable. |
| `payment.list` | List payment applications with invoice/batch/date/search/cursor filters. |
| `payment.apply` | Apply payment to a posted invoice/bill and post the GL settlement entry. |
| `payment-batch.list` | List payment batches with status/date/search/cursor filters. |
| `payment-batch.get` | Fetch one payment batch with its payment applications. |
| `payment-batch.create` | Create a draft payment batch (`--items` JSON or `--invoice-ids`). |
| `payment-batch.approve` | Approve a draft payment batch (maker-checker). |
| `payment-batch.post` | Post an approved payment batch to the GL and apply payments. |
| `bank.import` | Import bounded OFX/QFX/QIF/CSV/MT940 statements with SHA-256 provenance. |
| `bank.statement.list` | List imported bank statements. |
| `bank.statement.get` | Fetch one bank statement with lines. |
| `bank.rule.add` | Create a deterministic matching rule. |
| `bank.rule.list` | List bank matching rules. |
| `bank.match` | Run rule-based matching of statement lines against posted bank splits. |
| `bank.reconcile` | Manually reconcile one statement line to an exact posted split. |
| `bank.session.start` | Start an exclusive reconciliation session. |
| `bank.session.complete` | Complete/lock a reconciliation session when balanced. |
| `fx.rate.set` | Record an exact exchange rate in `prices` for a pair/date. |
| `fx.rate.get` | Resolve the latest rate on/before a date (direct or inverse). |
| `fx.revalue` | Post unrealized FX revaluation gains/losses. |
| `fx.realized` | Post realized FX gain/loss for a foreign-currency invoice/bill. |
| `fx.consolidation` | Translate account balances into a base currency. |
| `dimension.cost-center.add` | Create a cost-center dimension. |
| `dimension.cost-center.list` | List cost centers. |
| `dimension.job.add` | Create a job/project dimension. |
| `dimension.job.list` | List jobs. |
| `dimension.tag` | Tag a transaction with cost-center/job metadata. |
| `budget.create` | Create a fiscal-year budget. |
| `budget.list` | List budgets. |
| `budget.amount.set` | Set an exact rational budget amount per account/period/dimensions. |
| `budget.variance` | Return budget-vs-actual rows/totals (JSON). |
| `scheduled.create` | Create a recurring balanced journal template. |
| `scheduled.list` | List recurring journal templates. |
| `scheduled.run` | Idempotently run due schedule occurrences through period/WORM gates. |
| `scheduled.pause` | Pause a recurring template. |
| `scheduled.resume` | Resume a paused template. |
| `scheduled.runs` | List executed schedule-run audit rows. |
| `ai.ingest` | Ingest a receipt/invoice into a pending AI proposal with source SHA-256 and WORM attachment seal. |
| `ai.mail.ingest` | Ingest inbound mail attachments from an offline fixture/MailPort into pending proposals. |
| `ai.categorize` | Propose account categorization using optional BrainPort memory (draft only). |
| `ai.anomalies` | Queue duplicate-payment anomaly proposals. |
| `ai.proposals` | List AI proposals. |
| `ai.approve` | MFA-verified human approve a proposal (optionally post the draft bill/invoice) and seal `ai.decision_sealed`. |
| `ai.reject` | Reject a pending AI proposal. |
| `ai.qa` | Read-only natural-language financial Q&A with exact-rational citations. |
| `ai.checklist` | Read-only month-end close checklist. |
| `serve` | Start the server-hosted Web UI, JSON API and WebSocket push on a loopback-safe bind (`--host`, `--port`, `--ui-dir`, `--allow-remote`, `--secure-cookies`, `--trust-proxy`; long-running human command; `--agent serve` fails with `E_CLI_UNSUPPORTED`). |
| `help.schema` | Return the machine-readable command catalog and envelope contract. |

## Examples

```sh
# Human mode: simple default init (7 core tables, SQLite)
sure-accounting init --data-dir ./data

# Agent mode: discover commands
sure-accounting --agent '{"command":"help.schema"}'

# Agent mode: doctor with structured facts
sure-accounting --agent '{"command":"doctor"}'

# Agent mode: init with explicit options
sure-accounting --agent '{"command":"init","args":{"data-dir":"./data","book-name":"Books"}}'

# Agent mode: list and apply a COA template
sure-accounting --agent '{"command":"coa.list"}'
sure-accounting --agent '{"command":"coa.apply","args":{"db":"./data/accounting.db","template":"us-small-business-gaap"}}'

# Human mode: account management
sure-accounting account add --db ./data/accounting.db --code 1990 --name "Petty Cash" --type CASH --parent 1000
sure-accounting account list --db ./data/accounting.db
sure-accounting account tree --db ./data/accounting.db
sure-accounting account update --db ./data/accounting.db --account 1990 --name "Till"
sure-accounting account archive --db ./data/accounting.db --account 1990

# Agent mode: balanced draft -> approve -> post
sure-accounting --agent '{"command":"journal.draft","args":{"db":"./data/accounting.db","date":"2026-01-15","description":"Sale","idempotency-key":"sale-1","splits":[{"account":"1010","debit":"100.00"},{"account":"4020","credit":"100.00"}]}}'
sure-accounting --agent '{"command":"journal.post","args":{"db":"./data/accounting.db","date":"2026-01-16","description":"Expense","splits":[{"account":"5100","debit":"25.50"},{"account":"1010","credit":"25.50"}]}}'
sure-accounting --agent '{"command":"journal.reverse","args":{"db":"./data/accounting.db","id":"<tx-id>","idempotency-key":"reverse-1"}}'
sure-accounting --agent '{"command":"journal.list","args":{"db":"./data/accounting.db","status":"posted"}}'
sure-accounting --agent '{"command":"journal.get","args":{"db":"./data/accounting.db","id":"<tx-id>"}}'

# Register and trial balance
sure-accounting register 1010 --db ./data/accounting.db
sure-accounting --agent '{"command":"trial-balance","args":{"db":"./data/accounting.db","as-of":"2026-12-31"}}'

# Reports (lazy sure-document; deterministic HTML/JSON/CSV with closed-grammar guards)
sure-accounting report trial-balance --db ./data/accounting.db --as-of 2026-12-31 --comparative --currency USD --format html --out ./data/trial-balance.html
sure-accounting report gl-detail --db ./data/accounting.db --from 2026-01-01 --to 2026-12-31 --currency USD --format csv --out ./data/gl-detail.csv
sure-accounting --agent '{"command":"report","args":{"db":"./data/accounting.db","type":"income-statement","from":"2026-01-01","to":"2026-12-31","currency":"USD","comparative":true,"format":"json","out":"./data/income-statement.json"}}'
sure-accounting report worm-certificate --db ./data/accounting.db --format html --out ./data/worm-certificate.html

# Periods and closed-period enforcement
sure-accounting --agent '{"command":"period.open","args":{"db":"./data/accounting.db","name":"2026-01","start":"2026-01-01","end":"2026-01-31"}}'
sure-accounting --agent '{"command":"period.soft-close","args":{"db":"./data/accounting.db","name":"2026-01"}}'
sure-accounting --agent '{"command":"period.hard-close","args":{"db":"./data/accounting.db","name":"2026-01"}}'
sure-accounting --agent '{"command":"period.close","args":{"db":"./data/accounting.db","name":"2026-01","mode":"hard_closed"}}'

# WORM archival, proofs, epoch backups and restore/replay
sure-accounting worm status --db ./data/accounting.db
sure-accounting worm verify --db ./data/accounting.db --full
sure-accounting worm export-proof <tx-id> --db ./data/accounting.db
sure-accounting worm keygen-backup --out-dir ./offline-keys
#   copy only ./offline-keys/backup-public-key.json to the live host key dir; keep backup-secret-key.json offline
sure-accounting --agent '{"command":"worm.backup","args":{"db":"./data/accounting.db","mode":"full","granularity":"monthly"}}'
sure-accounting worm restore <manifest-id> --replay --db ./data/accounting.db --backup-secret-key ./offline-keys/backup-secret-key.json

# Period year-end close (closing entries + WORM zero-pending gate)
sure-accounting --agent '{"command":"period.year-end-close","args":{"db":"./data/accounting.db","name":"2026-12"}}'

# GnuCash clean-room bridge (lazy-loaded)
sure-accounting --agent '{"command":"gnucash.export","args":{"db":"./data/accounting.db","file":"./data/export.gnucash","format":"xml"}}'
sure-accounting --agent '{"command":"gnucash.import","args":{"db":"./data/accounting.db","file":"./data/export.gnucash","format":"auto"}}'
sure-accounting --agent '{"command":"quickbooks.import","args":{"db":"./data/accounting.db","file":"./data/export.iif","dry-run":true}}'
sure-accounting --agent '{"command":"quickbooks.import","args":{"db":"./data/accounting.db","file":"./data/export.iif","expected-plan-hash":"<planFingerprint>"}}'
sure-accounting --agent '{"command":"quickbooks.export","args":{"db":"./data/accounting.db","file":"./data/export.zip","format":"qbo-zip"}}'

# Read a larger envelope from stdin
echo '{"command":"db.status","args":{"db":"./data/accounting.db"}}' | sure-accounting --agent -

# Synthetic Example Company demo (WORM disabled; isolated DB recommended)
sure-accounting demo status --db ./data/accounting.db
sure-accounting demo create --db ./data/accounting.db --as-of 2026-12-16
sure-accounting --agent '{"command":"demo.create","args":{"db":"./data/accounting.db","as-of":"2026-12-16"}}'
sure-accounting demo reset --db ./data/accounting.db --yes
sure-accounting demo remove --db ./data/accounting.db --yes
sure-accounting report invoice --db ./data/accounting.db --invoice-id demo-inv-01 --format html --out ./data/invoice.html
sure-accounting branding show --db ./data/accounting.db
sure-accounting branding logo --db ./data/accounting.db --file ./logo.svg --alt "Example Company"
sure-accounting branding clear-logo --db ./data/accounting.db

# Extended subledgers (opt-in modules)
sure-accounting db migrate --db ./data/accounting.db --subledgers --advanced-gl --ai --worm
sure-accounting customer add --db ./data/accounting.db --name "Acme Corp"
sure-accounting --agent '{"command":"invoice.create","args":{"db":"./data/accounting.db","doc-type":"invoice","number":"INV-1","customer-id":"<customer-id>","issue-date":"2026-01-10","currency":"USD","lines":[{"account":"4020","quantity":"1","unitPrice":"100.00"}]}}'
sure-accounting report ar-aging --db ./data/accounting.db --as-of 2026-12-31 --currency USD --format html --out ./data/ar-aging.html
sure-accounting report ap-aging --db ./data/accounting.db --as-of 2026-12-31 --currency USD --format csv --out ./data/ap-aging.csv
sure-accounting report vendor-tax --db ./data/accounting.db --year 2026 --currency USD --format html --out ./data/vendor-tax.html
sure-accounting report budget-variance --db ./data/accounting.db --budget-id "<budget-id>" --format html --out ./data/budget-variance.html

# Opt-in modules on an existing database
sure-accounting db migrate --db ./data/accounting.db --auth --worm

# Stdin form without a dash
sure-accounting --agent-stdin < envelope.json
```

## Programmatic use

The packages are plain ESM modules — no tool-schema catalogue is needed:

```js
import { renderSchemaDdl, CORE_SCHEMA_INFO, rational } from "@shing.wong/sure-accounting-model";
import { loadCore } from "@shing.wong/sure-accounting-core";
import { openAccountingHost, initCoreBook, applyCoaTemplate } from "@shing.wong/sure-accounting-host-node";

// GnuCash bridge is a separate lazy subpath export:
const gnucash = await import("@shing.wong/sure-accounting-host-node/gnucash");
```

- `packages/model` — canonical JSON Schemas, `SchemaInfo`, rational value
  objects, and deterministic DDL rendered through `@shing.wong/sure-store`.
- `packages/core` — zero-I/O `core.wasm` + JS wrapper for checked rational
  arithmetic, split validation, normal-balance rules, and trial-balance sums.
- `packages/host-node` — SQLite/Turso/PostgreSQL `StoreDriver` adapters,
  `AccountingStore` (accounts, journal lifecycle, periods, register, trial
  balance), COA catalog loader/applier, lazy opt-in auth/MFA/RBAC/locks,
  pluggable ports, and the lazy `./gnucash` XML/SQLite and `./quickbooks` IIF/QBO CSV/ZIP bridges.
- `packages/cli` — this dual human/`--agent` interface and this `SKILL.md`.

## Error codes you will see most

`E_CLI_AGENT` (bad envelope/secret in argv), `E_CLI_UNSUPPORTED` (unknown
command), `E_CLI_ARGS` (bad flag/unknown key/invalid split), `E_WASM_ABI_MISMATCH`,
`E_NUMERIC_OVERFLOW`, `E_UNBALANCED_TX`, `E_PLACEHOLDER_ACCOUNT`,
`E_ACCOUNT_ARCHIVED`, `E_TX_IMMUTABLE`, `E_PERIOD_CLOSED`, `E_TX_NOT_FOUND`,
`E_PERIOD_NOT_FOUND`, `E_ACCOUNT_NOT_FOUND`, `E_COA_TEMPLATE_NOT_FOUND`,
`E_COA_INVALID`, `E_IMPORT_INVALID`, `E_CONFLICT`, `E_LOCK_HELD`,
`E_AUTH_DENIED`, `E_AUTH_UNAVAILABLE`, `E_MFA_INVALID`, `E_MFA_REQUIRED`, `E_MFA_CONFIG`,
`E_RATE_LIMITED`, `E_WORM_WRITE_FAILED`, `E_WORM_VERIFY_FAILED`,
`E_WORM_PENDING_BLOCKED`, `E_WORM_BACKUP_FAILED`, `E_REPORT_GUARD`
(closed-grammar `E_GUARD` accounting equation failure), `E_REPORT_NUMERIC`,
`E_SUBLEDGER_NOT_FOUND`, `E_SUBLEDGER_IMMUTABLE`, `E_FX_RATE_MISSING`,
`E_BANK_IMPORT_INVALID`, `E_RECONCILIATION_MISMATCH`, `E_BRANDING_INVALID`,
`E_SVG`, `E_MAIL_DISABLED`, `E_AI_DISABLED`, `E_AI_POLICY_DENIED`.

## Universal `--dry-run` contract

Every command accepts `--dry-run` (and `--agent` accepts `dry-run: true` / `dryRun: true`). Modes:

- `rollback_tx` — single pinned transaction with savepoints; handler preview returned after unconditional rollback (`{ dryRun: true, dryRunMode: "rollback_tx", wouldMutate: true, rolledBack: true, sideEffectsSuppressed, preview }`).
- `plan_only` — validates inputs/state read-only and returns `{ dryRun: true, dryRunMode: "plan_only", planPrecision: "deterministic" | "estimated", planMechanism: "pure_plan" | "suppressed_exec", wouldMutate: true, sideEffectsSuppressed, plan: { command, actions, ... }, warnings }`.
- `read_noop` — read-only execution with `{ dryRun: true, dryRunMode: "read_noop", wouldMutate: false }`.
- `preflight` — daemon preflight (`serve --dry-run`) validates configuration and DB target without binding/listening or creating files (`ready: true`).

Rules: `help.schema` exposes `dryRunMode`, `planPrecision`, `planMechanism`, and `declaredSideEffects` for every command. Missing local SQLite/Turso `--db` paths fail closed with `E_DB_NOT_FOUND` and create zero directories/files. Human mode prefixes `[DRY RUN — no changes written]`. `plan_only` commands never call external sinks or write files; external-system errors are outside parity. `rollback_tx` commands preserve exact error parity for validation errors and leave logical DB state and PostgreSQL sequences unchanged.
