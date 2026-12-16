<!-- SPDX-License-Identifier: MIT -->
# @shing.wong/sure-accounting-cli

**Status:** Phase 6A implemented (GL + COA + GnuCash + WORM + `report` CLI + `serve` Web UI host).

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
| `report <type>` | Lazy sure-document report renderer: `trial-balance`, `gl-detail`, `income-statement`, `balance-sheet`, `cash-flow`, `journal-register`, `worm-certificate`; `--format html\|json\|csv`, `--out <path>`, `--currency`, `--as-of`, `--from`, `--to`, `--basis`, `--comparative`, filters; fails closed with `E_REPORT_GUARD` (`E_GUARD`) on imbalance. |
| `period list\|open\|close\|soft-close\|hard-close\|year-end-close` | Accounting period lifecycle and closed-period enforcement. |
| `worm status\|sync\|verify\|export-proof\|backup\|restore\|keygen-backup` | Lazy S3 WORM chain, hybrid PQC proofs and epoch-pinned encrypted backups. |
| `gnucash import\|export` | Lazily loaded clean-room GnuCash XML/SQLite bridge. |
| `serve` | Start the server-hosted Web UI + JSON API + WebSocket push on a loopback-safe bind (`--host`, `--port`, `--ui-dir`, `--no-open`, `--auth`; long-running human command; `--agent serve` fails `E_CLI_UNSUPPORTED`). |
| `help.schema` | Machine-readable command catalog + envelope contract. |

Bundled `SKILL.md` documents the agent workflow and is kept in sync with the
command catalog by `node scripts/verify-skill.mjs`. Headless `--agent` cold
start (`doctor`) is gated at `< 150 ms` 5-run median by
`node scripts/bench-cli-cold.mjs`. `sure-accounting-reports` / `sure-document`
are imported dynamically only inside the `report` handler, so default
`doctor`/`init`/GL boot stays on the tiny lazy path.
