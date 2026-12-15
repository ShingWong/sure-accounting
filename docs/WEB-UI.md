<!-- SPDX-License-Identifier: MIT -->
# Server-Hosted Web UI (Phase 4B)

The Phase 4B UI is a **server-hosted, zero-hydration** application built from
the Sure stack:

- `@shing.wong/sure-wasm-helper@0.2.0` (`createLoopbackHost`) serves the static
  UI, the single-port same-origin WebSocket channel and the HTTP API;
- `@shing.wong/sure-factor@0.8.0` generates every generic control module at
  build time (`form`, `data-table`, `menu`, `tree-table`, `split-line-editor`,
  `approval-banner`) into `ui/src/generated/` (gitignored, never hand-edited);
- `@shing.wong/sure-ui@0.5.0` supplies the shared safe DOM factory
  (`h()`/`el()`), seven themes and notifications;
- `@shing.wong/sure-state@0.2.0/core` supplies `createEntityStore` with
  `server-first` sync and version fencing; WebSocket push events feed each
  store's `applyPushEvent`;
- `@shing.wong/sure-state@0.2.0` (main entry, lazy) powers durable SQL sessions,
  RBAC + SoD, TOTP MFA and recovery codes through
  `createAccountingAuth`.

There is no React/Vue/Svelte runtime, no hydration bundle, and no hand-rolled
HTML markup strings. Every product source file imports `h` from
`@shing.wong/sure-ui`; the only committed HTML is the minimal document shell
(`ui/index.html`) that loads the generated stylesheet and bundle.

## Build and run

```sh
npm run build          # includes sure-factor generation + esbuild UI bundle
sure-accounting serve --db ./data/accounting.db --port 8788 --no-open
sure-accounting serve --db ./data/auth.db --auth --no-open
```

`serve` is a long-running human command; under `--agent` it fails closed with
`E_CLI_UNSUPPORTED` (exit 2). The default `init` minimal 7-table Core GL SQLite
profile runs in simple mode with a local owner identity and no login ceremony.
When the `auth` schema module is active, login/registration/MFA/session
cookies are enforced. Non-loopback binds require both `--allow-remote` and the
`auth` module.

## Screens

| Screen | Stack components | Verbs / flows |
| --- | --- | --- |
| Sign in / Register / MFA | generated `form`, generated menu switch | first-run owner registration, login, TOTP/recovery verification, logout |
| Accounts / COA | generated `tree-table`, generated `form`, generated `approval-banner` | apply any of the 7 MIT COA templates, tree view, add/edit/archive accounts with optimistic version |
| Journals | generated `form`, `split-line-editor`, `data-table`, `approval-banner` | live debit=credit balance gate, draft, approve, post, void, reverse, attachment metadata count |
| Register | generated `form`, generated `data-table` | account running balance with date filters |
| Trial Balance | generated `form`, generated `data-table` | exact rational debit/credit columns, balanced proof, currency/as-of/include-zero/pending |
| Periods & Locks | generated `form`, `data-table`, `approval-banner` | open, soft/hard close, reopen; active lease-lock inspector |
| GnuCash | generated `form` + product-domain `ui/src/gnucash-panel.ts` | lazy clean-room XML/SQLite export download and import file upload (dry-run supported) |
| Settings | sure-ui `mountThemeSwitcher` + generated `form`/`data-table`/`approval-banner` | all 7 themes, company switch, TOTP MFA enroll/confirm/disable, users/roles/status, module status |

`ui/src/gnucash-panel.ts` is the only product-domain component: GnuCash file
selection/download semantics are accounting-specific. It uses the shared
sure-ui `h()` factory and contains no HTML sinks. All generic form, table,
tree, split-line editor, approval banner, menu and theme controls come from
the Sure stack catalog.

## HTTP API

All API routes are same-origin JSON under `/api`, never emit wildcard CORS
headers, refuse cross-origin `Origin` requests, and enforce a double-submit CSRF
token (`sure_accounting_csrf` cookie + `x-csrf-token` header) on every mutation
(`POST`/`PATCH`/`PUT`/`DELETE`). Session tokens live in an `HttpOnly`,
`SameSite=Strict` cookie (`sure_accounting_session`), never in `localStorage`.
The response envelope is `{ ok: true, data }` or
`{ ok: false, code, error, details }` with the `docs/ERRORS.md` HTTP mapping.

| Route | Purpose |
| --- | --- |
| `GET /api/health` | zero-I/O `core.wasm` ABI/import proof, SQLite/engine and auth status |
| `GET /api/session` | session/CSRF bootstrap, active company/book, base currency, module flags |
| `GET /api/auth/status` | auth mode, first-run registration state, CSRF token |
| `POST /api/auth/register`, `/api/auth/login`, `/api/auth/logout`, `/api/auth/mfa/verify` | auth lifecycle (first registration is closed after bootstrap) |
| `POST /api/mfa/enroll`, `/api/mfa/confirm`, `/api/mfa/disable` | TOTP + recovery-code MFA management |
| `GET/POST /api/roster`, `PATCH /api/roster/:id/role`, `PATCH /api/roster/:id/status` | company-owner user/role administration |
| `GET /api/coa`, `POST /api/coa/apply` | COA catalog + atomic template apply |
| `GET/POST /api/accounts`, `GET/PATCH /api/accounts/:id`, `POST /api/accounts/:id/archive` | COA CRUD with `expectedVersion` fencing (409 `E_CONFLICT`) |
| `GET/POST /api/transactions`, `GET/PATCH /api/transactions/:id`, `POST /api/transactions/:id/{approve,post,reverse,void}` | exact-rational journal lifecycle with RBAC/SoD |
| `GET /api/register`, `GET /api/trial-balance` | exact register and trial-balance reports |
| `GET/POST /api/periods`, `POST /api/periods/:id/{close,reopen}`, `GET /api/locks` | period lifecycle and active lease locks |
| `GET /api/gnucash/export`, `POST /api/gnucash/import` | lazy clean-room GnuCash bridge (64 MiB upload cap, temp-file isolation) |

Every data request resolves `{ companyId, bookId }` from the authenticated
identity and optional `x-company-id` / `x-book-id` headers. The server verifies
membership in `company_memberships` and book ownership before calling any store
method with explicit `{ companyId, bookId }` scope; cross-tenant headers fail
closed with `E_COMPANY_NOT_FOUND`. The same scope is embedded in each WS
connection's `hello` handshake, and broadcasts are filtered by company/book.

## WebSocket push and 409 resync

The browser connects to `ws(s)://<same-origin>/ws` (same port as the UI; the
`createLoopbackHost` single-port mode). On open it sends
`{ type: "hello", companyId, bookId }`; the server authenticates the session
cookie, verifies company/book membership, and accepts push messages only for
that scope. Mutations broadcast `{ entityType, type, entity, companyId, bookId }`
to matching connections; the client feeds `created`/`updated` events into
`sure-state`'s `createEntityStore.applyPushEvent` (version-fenced) and handles
`reload` invalidations by re-fetching.

Entity stores use `sync: "server-first"` and `versioning: true`. A stale
mutation (for example editing an account from a client that missed the latest
update) sends its old `expectedVersion`; the server fails with HTTP 409
`E_CONFLICT`, the UI displays the persistent conflict banner
`Conflict detected (409): … Resynced to the latest server state.`, and calls
`fetch()` to replace local state with authoritative server data.

## Packaging and performance gates

`scripts/package-sea.mjs` uses `@shing.wong/sure-wasm-helper/packager` to build
the real single-file SEA binary (`linux-x64` and, when run on Windows,
`win32-x64` / `sure-accounting.exe`) bundling the CLI/server, `core.wasm`, the
SQLite built-in, `sure-store`'s contract JSON and the built UI assets. The
packaged prelude extracts assets to a content-addressed cache and exports
`SURE_APP_UI_DIR` / `SURE_APP_CORE_WASM`; `sea-entry.mjs` maps bare server flags
to `serve` and points `SURE_STORE_CONTRACTS` at the extracted contract.

Two real cold-start gates run in CI (Linux x64, 5-run median):

- headless `--agent doctor` CLI: **< 150 ms** (`npm run bench:cold`);
- packaged SEA server spawn → `core.wasm` + SQLite ready + HTTP 200 UI:
  **< 300 ms** (`npm run package:sea && npm run bench:sea`).

`scripts/bench-sea-cold.mjs` spawns the real binary with a temporary
`SURE_ACCOUNTING_DATA_DIR`; it no longer skips when no binary exists.

## Upstream extension notes

The published `@shing.wong/sure-store@0.6.0` tarball predated the contributed
generic catalog YAMLs (`tree-table`, `split-line-editor`, `approval-banner`)
and read `contracts/engines.json` only relative to the installed package. The
upstream repository was extended and pushed:

- `6018415` — release `0.6.1` ships the accounting generic components on npm;
- `bdfd3dd` — `prepare` script so git-source consumers build `dist/`;
- `01e8a2d` — `SURE_STORE_CONTRACTS` override for packaged single-file hosts.

npm `0.6.1` publication is staged awaiting registry approval; until approved
the repository pins the exact built MIT tarball in `vendor/` and records the
upstream commits. Replace the `file:` dependency with `^0.6.1` once the npm
release is available.

The `sure-factor` client generator's `auth-login`/`auth-register` catalog
entries are rendered through the generic `form` generator instead of the
table-heuristic path (which mistakes those components' `header` label class
for a table); the UI still uses the stack's catalog form module and all
Sure-stack class tokens.
