<!-- SPDX-License-Identifier: MIT -->
# Browser matrix (Phase 4B)

`e2e/` is the committed `sure-web-testing` Playwright matrix for the
server-hosted Web UI. It drives the real CLI host (HTTP API + WebSocket push +
SQLite), not a mocked server:

```bash
npm ci
npm run build
python3 e2e/run_tests.py
```

The runner starts:

```bash
node packages/cli/bin/sure-accounting.mjs serve --db <tmp>/ledger.db --port 0 --no-open --auth
```

with a throw-away data directory and runtime-generated credentials. The UI and
relay URLs are parsed from the host's stdout; the process group is stopped on
every path. No test reaches the public network and no credential is stored in
the tree.

The matrix uses `sure-web-testing`'s `BrowserManager` (the same package used by
`sure-agent-term` and `sure-examples`) and is pinned in CI to commit
`d18a3de18528f43271096125b33d0108c0d5008a` with `playwright==1.58.0`.

## Matrix

| Area | What is asserted |
| --- | --- |
| Auth | first-run owner registration, login/logout, HttpOnly session cookie, Settings user creation, unique DOM IDs |
| Accounts / COA | apply MIT COA template, hierarchical tree-table, add/edit account, live WS push between two sessions, dirty-edit preservation across store refreshes |
| 409 resync | stale client update receives 409 `E_CONFLICT`, persistent conflict banner appears, fresh form resyncs to latest state and the next submit succeeds (no 409 loop) |
| Journals | balanced split-line-editor composer (live balance gate, "Save draft" submit label), exact `1.005` USD rejection + 3-decimal KWD acceptance, draft/approve/post/void/reverse lifecycle with SoD across two users |
| Reports | account register and exact trial balance (balanced debit == credit proof); Reports screen built from the generated form/table/approval-banner + sure-ui `h()` with metadata discovery, server-scoped preview and HTML (@page)/CSV/JSON download flows |
| Periods | open, hard close, reopen with real table row status assertion, active lock inspector |
| GnuCash | clean-room export download and real re-import from a non-Latin filename via the UI (no temp path leak) |
| WORM | status (strict mode), sync, full DB-vs-S3 verify, transaction proof export, encrypted epoch backup and restore via generated Sure catalog forms/tables |
| MFA | real TOTP enroll/confirm, pending-MFA state surviving reload, TOTP verification, recovery-code disable |
| Settings | theme switcher across all 7 sure-ui themes, user/role administration, MFA controls |
| Mobile / tablet | 390x844 and 768x1024 sweeps over all screens and open workbench/Settings dialogs, scrolling `.sa-table-wrap` tables, phone sticky first column and zero horizontal overflow |
| Stage 2 dialogs | list-first `Section / Title` headers, `.sure-num` monetary cells, `+ New` dialog triggers across every workbench (including Settings/Quick New), single active modal, Escape/focus restore, dirty-guard discard confirm and zero `window.confirm` |
