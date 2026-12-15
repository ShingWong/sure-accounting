<!-- SPDX-License-Identifier: MIT -->
# @shing.wong/sure-accounting-cli

**Status:** Phase 3 implemented.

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

## Commands (Phase 3)

| Command | Purpose |
| --- | --- |
| `doctor` | Node, `core.wasm` ABI 1 + zero-I/O + ping, `sure-store` contract, engine availability, optional DB schema. |
| `init` | Simple default minimal 7-table Core GL SQLite profile; opt-in modules/engines on demand. |
| `db migrate` / `db.migrate` | Idempotently apply selected schema modules. |
| `db status` / `db.status` | Report engine, schema version, modules, expected tables. |
| `help.schema` | Machine-readable command catalog + envelope contract. |

Bundled `SKILL.md` documents the agent workflow and is kept in sync with the
command catalog by `node scripts/verify-skill.mjs`. Headless `--agent` cold
start (`doctor`) is gated at `< 150 ms` 5-run median by
`node scripts/bench-cli-cold.mjs`.
