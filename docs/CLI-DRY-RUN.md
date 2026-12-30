# SPDX-License-Identifier: MIT
# Universal CLI `--dry-run` Contract

> **Stage D1 Active Status:** Universal `--dry-run` is now active across all **116** `sure-accounting` commands in `COMMAND_SCHEMA`, exposed in `help.schema`, and implemented in the standalone `sure-premium-finance` CLI using the same canonical modes and envelopes (`rollback_tx`, `plan_only`, `read_noop`, `preflight`). All commands declare `dryRunMode`, `declaredSideEffects`, and where applicable `planPrecision`/`planMechanism`.

## Modes

| Mode | Semantics |
|---|---|
| `rollback_tx` | Command runs on one pinned connection inside an explicit outer transaction; nested `withTransaction` calls map to savepoints; handlers and suppressed sink hooks run with preview capture; outer transaction is unconditionally rolled back through `DryRunRollbackSentinel`. |
| `plan_only` | Command validates arguments/auth/RBAC/state and emits a structured plan without writing DB/disk or calling external sinks. `planMechanism` is `pure_plan` (shared validation/plan function; real stubs never invoked) or `suppressed_exec` (runs against suppressed recording transports/transaction rollback). |
| `read_noop` | Read-only command executes normally with zero mutations. |
| `preflight` | Long-running daemon (`serve`/`preview`) validates prerequisites and exits without staying open. |

## Normative Rules (`DRY-R01`–`DRY-R07`)

- **DRY-R01** — Every command is enumerated dynamically from `Object.keys(COMMAND_SCHEMA)` (116 entries today) and audited from source code in `packages/cli/src/dry-run-inventory.ts` and `docs/CLI-DRY-RUN-INVENTORY.md`.
- **DRY-R02** — `rollback_tx` runs on one pinned single-connection context exposing `begin`, `savepoint`, `rollbackToSavepoint`, `releaseSavepoint`, `rollback`; all nontransactional sinks (WORM/S3, mail, HTTP/LLM, filesystem, outbox, cache) are replaced or suppressed before handler execution via additive `host-node` hooks.
- **DRY-R03** — Schema-driven sequence audit scans rendered DDL for SERIAL/BIGSERIAL/SMALLSERIAL/IDENTITY/AUTOINCREMENT/`nextval`; any command targeting a sequence-bearing table is rejected from `rollback_tx` by `assertRollbackTxEligible` and falls back to `plan_only`. PostgreSQL `pg_sequences` snapshots verify no sequence movement.
- **DRY-R04** — Every `plan_only` output declares `planPrecision: "deterministic" | "estimated"`.
- **DRY-R05** — `plan_only` achieves pre-sink error parity through shared `validate*`/`plan*` functions (`pure_plan`) or suppressed execution (`suppressed_exec`). Explicit parity exceptions: errors from suppressed external systems (SMTP/S3/LLM/HTTP) and missing local SQLite/Turso `--db` paths, where dry-run fails closed early with `E_DB_NOT_FOUND` and creates zero files/directories.
- **DRY-R06** — Tests prove identical sorted canonical logical DB state across SQLite/Turso/PostgreSQL, unchanged `pg_sequences`, zero files created/modified in output/export/new-data directories (excluding pre-existing DB files and `-wal`/`-shm`/`-journal` sidecars), zero external calls, zero WORM/outbox/audit appends, and zero timers/config mutations.
- **DRY-R07** — Any command that cannot strictly guarantee DRY-R02 + DRY-R03 uses `plan_only`.

## Canonical Output Envelope

- `rollback_tx`: `{ dryRun: true, dryRunMode: "rollback_tx", wouldMutate: true, rolledBack: true, sideEffectsSuppressed: [...], preview: <result> }`
- `plan_only`: `{ dryRun: true, dryRunMode: "plan_only", planPrecision: "deterministic" | "estimated", planMechanism: "pure_plan" | "suppressed_exec", wouldMutate: true, sideEffectsSuppressed: [...], plan: { command, actions: [{ action, target, summary? }], ...commandSpecificFields }, warnings: [...] }`
- `read_noop`: `{ dryRun: true, dryRunMode: "read_noop", wouldMutate: false, ... }`
- `preflight`: `{ dryRun: true, dryRunMode: "preflight", ready: true, ... }`

Human mode prints `[DRY RUN — no changes written]`.

## Host-Node Additive Hooks (D0)

- `createAccountingStore(driver, { dryRunCollector })` and `store.ts` WORM suppression: in dry-run mode WORM runtime is disabled (`enabled: false`), external S3/filesystem archival is never reached, and a `{ kind: "worm", action: "archive_suppressed" }` record is emitted.
- `ai-workflows.ts`: shared pure `planEmailInvoice(store, input)` reuses all invoice/recipient/header/attachment/auth validation from live `emailInvoice` without calling mailPort or WORM; live `emailInvoice` also accepts injectable `mailPort`/provider hooks.
- `schema.ts`: pure `renderSchema(engine, options)` wraps `renderSchemaDdl` and validates selected modules without touching drivers or filesystem.
- `errors.ts`: `E_DB_NOT_FOUND` registered with `{ httpStatus: 404, exitCode: 1 }`.
- `openHost(flags, ctx, { dryRun })`: refuses missing SQLite/Turso file paths (`E_DB_NOT_FOUND`) before `mkdirSync`/`openDriver`; never creates directories or DB files in dry-run.

## Rollout Status

`--dry-run` is enabled for every `sure-accounting` command and every `sure-premium-finance` CLI route. `sure-accounting` uses `packages/cli/src/dry-run.ts`; `sure-premium-finance` uses its standalone `packages/cli/src/dry-run.ts` with zero dependency on `sure-accounting` runtime packages. Both implement the same modes, envelopes, fail-closed transaction semantics, PostgreSQL depth-1 micro-savepoints, logical DB snapshots, `pg_sequences` checks, and sequence guards.
