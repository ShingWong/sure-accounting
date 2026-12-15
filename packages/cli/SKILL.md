---
# SPDX-License-Identifier: MIT
name: sure-accounting
description: Use when initialising, diagnosing, or scripting sure-accounting — the agent-first double-entry accounting system with a zero-I/O WASM core and exact rational arithmetic. Covers the simple 7-table Core GL default, the --agent JSON envelope, opt-in schema modules, and the stable E_* error/exit-code contract.
---

# sure-accounting

`sure-accounting` is an agent-first double-entry ledger with a zero-I/O
AssemblyScript `core.wasm` (Sure ABI v1) and no floating-point ledger math.
The default `init` is deliberately tiny: a minimal **7-table Core GL SQLite
profile** (`books`, `commodities`, `accounts`, `transactions`, `splits`,
`accounting_periods`, `metadata_slots`) with no multi-company, WORM,
backups, MFA/RBAC ceremony, or AI/Positronic dependency.

Everything advanced is opt-in and lazy-loaded.

## The non-obvious rules

1. **Use `--agent` for automation.** The CLI has two faces on one binary:
   - Human: `sure-accounting doctor`, `sure-accounting init --data-dir ./data`
   - Agent: `sure-accounting --agent '{"command":"doctor"}'`
   Additional envelope forms: `sure-accounting --agent -` and
   `sure-accounting --agent-stdin` read the JSON envelope from stdin.
2. **Agent mode writes exactly one JSON object to stdout and never prompts.**
   Success: `{ "ok": true, "command", "data", "meta": { "version" } }`.
   Error: `{ "ok": false, "command", "code", "error", "exitCode", "meta" }`.
   Exit codes: `0` ok, `1` domain/runtime, `2` CLI/envelope, `3` auth/MFA/RBAC,
   `4` conflict or active lock.
3. **Secrets never travel in argv.** Fields `password`, `passphrase`, `token`,
   `secretKey`, `totpSecret`, `apiKey` in an inline `--agent` payload are
   rejected with `E_CLI_AGENT` (exit 2). Pipe the envelope on stdin instead and
   supply credentials through environment variables.
4. **Discover the surface cheaply.** Run
   `sure-accounting --agent '{"command":"help.schema"}'` instead of reading the
   CLI source; it returns the command catalog, envelope schema, and exit codes.
5. **Schema modules are additive.** `core` is always applied. Enable
   `multi-company`, `auth`, `worm`, `advanced-gl`, or `ai` only when needed via
   `--modules` or the shorthand `--multi-company --auth --worm --advanced-gl
   --ai`. `--profile all` applies every module.
6. **Database credentials come from the environment.** For `--engine postgres`,
   the connection URL is read from `SURE_ACCOUNTING_DB_URL` (or `PGURL` /
   `DATABASE_URL`); it is never accepted as a flag and never logged.
7. **The core is zero-I/O.** `core.wasm` imports **zero host functions** and
   performs exact checked `i64` rational `(num, denom)` arithmetic. `doctor`
   verifies ABI 1, zero imports, and the `sure_*` effect handshake.
8. **Lazy imports are a contract.** Default SQLite boot does not load
   `pg`, `@tursodatabase/database`, `sure-state`, `sure-worm`, `sure-mail`,
   `sure-gentic`, or Positronic. Cold-start budget for `doctor` is `< 150 ms`
   (5-run median).

## Commands

| Command | What it does |
| --- | --- |
| `doctor` | Check Node, `core.wasm` ABI/zero-I/O/ping, `sure-store` contract, engine availability, and optional DB schema. |
| `init` | Create the minimal 7-table Core GL SQLite book (or selected modules/engine). |
| `db.migrate` | Apply selected schema modules idempotently to an existing database. |
| `db.status` | Report engine, schema version, modules, and expected tables. |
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

# Agent mode: read a larger envelope from stdin
echo '{"command":"db.status","args":{"db":"./data/accounting.db"}}' | sure-accounting --agent -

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
import { openAccountingHost, initCoreBook } from "@shing.wong/sure-accounting-host-node";
```

- `packages/model` — canonical JSON Schemas, `SchemaInfo`, rational value
  objects, and deterministic DDL rendered through `@shing.wong/sure-store`.
- `packages/core` — zero-I/O `core.wasm` + JS wrapper for checked rational
  arithmetic, split validation, normal-balance rules, and trial-balance sums.
- `packages/host-node` — SQLite/Turso/PostgreSQL `StoreDriver` adapters,
  `AccountingStore`, lazy opt-in auth/MFA/RBAC/locks, and pluggable ports.
- `packages/cli` — this dual human/`--agent` interface and this `SKILL.md`.

## Error codes you will see most

`E_CLI_AGENT` (bad envelope/secret in argv), `E_CLI_UNSUPPORTED` (unknown
command), `E_CLI_ARGS` (bad flag), `E_WASM_ABI_MISMATCH`, `E_NUMERIC_OVERFLOW`,
`E_UNBALANCED_TX`, `E_PLACEHOLDER_ACCOUNT`, `E_ACCOUNT_NOT_FOUND`,
`E_CONFLICT`, `E_LOCK_HELD`, `E_AUTH_DENIED`, `E_MFA_INVALID`.
