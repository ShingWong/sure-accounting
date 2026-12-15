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
| `E_MFA_REQUIRED` | `host` | `401` | `3` | Policy requires MFA verification/enrollment before completing this session or sensitive verb, or MFA disable is blocked by `companies.mfa_policy`. |
| `E_MFA_INVALID` | `host` | `401` | `3` | Invalid or already-consumed TOTP code or recovery code. |
| `E_MFA_CONFIG` | `host` | `500` | `1` | MFA encryption key (`SURE_ACCOUNTING_MFA_KEY`) is missing/invalid, or stored `user_mfa` secret envelope is corrupt/legacy plaintext (fail closed). |
| `E_RATE_LIMITED` | `host` | `429` | `3` | Too many failed login/MFA attempts; retry after the window or locked session expiry. |
| `E_STORE_UNSUPPORTED` | `host` | `500` | `1` | Configured DB engine/driver missing a required `sure-store` capability (fail closed). |
| `E_WORM_WRITE_FAILED` | `host` | `502` | `1` | S3 WORM `PutObject` failed (network, permissions, or bucket lacks Object Lock). |
| `E_WORM_VERIFY_FAILED` | `host` | `500` | `1` | Provenance verification detected hash mismatch, broken chain, invalid hybrid signature, missing object, or missing Object Lock retention. |
| `E_WORM_PENDING_BLOCKED` | `host` | `409` | `1` | Period close or audit certificate refused because outbox has unarchived WORM items (`pending > 0`); run `worm sync` first. |
| `E_WORM_BACKUP_FAILED` | `host` | `502` | `1` | Epoch-pinned chunked DB snapshot, encryption, upload, or restore verification failed. |
| `E_REPORT_GUARD` | `reports` | `500` | `1` | `sure-document` closed-grammar accounting equation guard failed (`E_GUARD`); report refused. |
| `E_MAIL_DISABLED` | `host` | `503` | `1` | Mail operation requested while `MailPort` is disabled or unconfigured. |
| `E_AI_DISABLED` | `host` | `503` | `1` | AI workflow requested while `sure-gentic` provider is disabled. |
| `E_AI_POLICY_DENIED` | `host` | `403` | `3` | AI agent attempted a direct post or disallowed tool outside its policy allowlist. |
| `E_IMPORT_INVALID` | `host` | `422` | `1` | GnuCash XML/SQLite import failed regular-file/64 MiB safety checks, XML DOCTYPE/character/attribute validation, schema/account/commodity/price/status/reversal validation, or double-entry balance validation (imports are atomic). |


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
