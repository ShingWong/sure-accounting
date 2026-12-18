<!-- SPDX-License-Identifier: MIT -->
# @shing.wong/sure-accounting-cli

**Status:** Release Candidate 4 (`0.1.0-rc.4`, 2026-12-18) — Phase 6B offline flagship implemented plus company/demo/branding/draft-update/filter support and RC2 review remediation (auth-active GL/subledger/branding session/MFA/RBAC authorization before book/target lookup, `system_admin` global operations, centralized token/MFA/`batch-id` flags and schema-flag coverage, demo status scoping) (GL + COA + GnuCash + WORM + 11 reports + branded invoice document + AR/AP/bank/FX/budgets/schedules/AI/company/demo/branding CLI + `serve` Web UI host; **116 documented commands**). Published on npm with default UI and COA assets resolved from the installed workspace packages.

Dual-mode command-line interface matching the Sure stack `--agent` contract
(identical envelope semantics to `sure-agent-term`):

- Human mode: `sure-accounting <domain> <verb> [args] [--flags]`
- Agent mode: `sure-accounting --agent '{"command":"doctor"}'`,
  `sure-accounting --agent -`, or `sure-accounting --agent-stdin`
- One JSON object to stdout in `--agent` mode
  (`{ ok: true, command, data, meta }` or
  `{ ok: false, command, code, error, exitCode, meta }`); zero interactive
  prompts; non-zero exit code on error.
- Secrets (`password`, `passphrase`, `token`, `secretKey`, `totpSecret`,
  `apiKey`) are rejected in `argv` with `E_CLI_AGENT` (exit 2); use stdin/env.
- Stable exit codes: `0` ok, `1` domain/runtime, `2` CLI/envelope, `3`
  auth/MFA/RBAC, `4` conflict/lock.

## Commands (Phase 4A)

| Command | Purpose |
| --- | --- |
| `doctor` | Node, `core.wasm` ABI 1 + zero-I/O + ping, `sure-store` contract, engine availability, optional DB schema. |
| `init` | Simple default minimal 7-table Core GL SQLite profile; opt-in modules/engines on demand. |
| `db migrate` / `db.migrate` | Idempotently apply selected schema modules. |
| `db status` / `db.status` | Report engine, schema version, modules, expected and actual tables. |
| `coa list` / `coa apply` | List and apply the 7 MIT COA templates (alias `coa seed`). |
| `account add\|list\|tree\|update\|archive` | Chart of accounts CRUD/archive with hierarchy and version fencing. |
| `journal draft\|approve\|post\|reverse\|void\|list\|get` | Exact rational journal lifecycle with idempotency, immutability and linked reversals. |
| `register` | Account register with running balance and date/reconcile filters. |
| `trial-balance` | Exact trial balance with as-of filter and zero-sum proof. |
| `report <type>` | Lazy sure-document renderer: `trial-balance`, `gl-detail`, `income-statement`, `balance-sheet`, `cash-flow`, `journal-register`, `worm-certificate`, `ar-aging`, `ap-aging`, `vendor-tax`, `budget-variance`, plus branded `invoice` (`--invoice-id`); `--format html\|json\|csv`, `--out <path>`, `--currency`, `--as-of`, `--from`, `--to`, `--basis`, `--comparative`, `--budget-id`, `--year`, filters; fails closed with `E_REPORT_GUARD` (`E_GUARD`) on imbalance. |
| `period list\|open\|close\|soft-close\|hard-close\|year-end-close` | Accounting period lifecycle and closed-period enforcement. |
| `worm status\|sync\|verify\|export-proof\|backup\|restore\|keygen-backup` | Lazy S3 WORM chain, hybrid PQC proofs and epoch-pinned encrypted backups. |
| `gnucash import\|export` | Lazily loaded clean-room GnuCash XML/SQLite bridge. |
| `serve` | Start the server-hosted Web UI + JSON API + WebSocket push on a loopback-safe bind (`--host`, `--port`, `--ui-dir`, `--no-open`, `--auth`; long-running human command; `--agent serve` fails `E_CLI_UNSUPPORTED`). |
| `customer.*`, `vendor.*` | Contacts (add/list/update/archive/1099 filter) scoped to company/book. |
| `invoice.*`, `bill.*` | AR invoices/credit notes and AP bills/credits: create (idempotent), get/list/filter, update drafts (exact recomputation), approve (SoD), post (exact GL + WORM seal, tenant scope), void drafts; optional email via lazy mail adapter. |
| `company.list`, `company.create` | Discover (including demo flags/orphaned book companies) and create validated companies (`id`, `slug`, `legalName`, `baseCurrency`, `fiscalYearStartMonth`). |
| `demo.status\|create\|reset\|remove` | Optional synthetic Example Company (`example-company`, `us-small-business-gaap`, `worm_enabled=false`); guarded non-destructive create/reset/remove with explicit confirmation. |
| `branding.show\|set\|logo\|clear-logo` | Company branding text/logo with optimistic versions and inline-SVG-only sanitization (`E_BRANDING_INVALID`/`E_SVG`, 32 KiB cap). |
| `payment.apply`, `payment-batch.*` | Exact-rational payment application, batch create/approve/post with SoD/RBAC and GL settlement. |
| `bank.*` | Offline OFX/QFX/QIF/CSV/MT940 import (bounded/clean-room), list, rule creation/match, manual line reconciliation, reconciliation sessions start/complete. |
| `fx.*` | Exchange rate set/get (direct/inverse rational), unrealized revaluation, realized FX gain/loss, consolidation report over `prices`. |
| `dimension.*`, `budget.*` | Cost centers/jobs, transaction dimension tagging, budgets/amounts and budget-variance report. |
| `scheduled.*` | Recurring journal create/list/get/pause/resume/run with idempotent scheduled runs. |
| `ai.*` | Optional document ingestion (SHA-256 + attachment seal), categorization/anomaly proposals, MFA/RBAC/SoD-gated approval/rejection, read-only Q&A, month-end checklist, mailbox ingestion (`--mail-file` offline fixture) and invoice email. |
| `help.schema` | Machine-readable command catalog + envelope contract. |

Bundled `SKILL.md` documents the agent workflow and is kept in sync with the
command catalog by `node scripts/verify-skill.mjs`. Headless `--agent` cold
start (`doctor`) is gated at `< 150 ms` 5-run median by
`node scripts/bench-cli-cold.mjs`. `sure-accounting-reports` / `sure-document`
are imported dynamically only inside the `report` handler; extended
subledger/AI verbs dynamically import `@shing.wong/sure-accounting-host-node/subledgers`,
`./ai-workflows` and `./bank-import`, so default `doctor`/`init`/GL boot stays
on the tiny lazy path. All 116 commands are documented in `SKILL.md` and
verified by `npm run verify:skill`.
