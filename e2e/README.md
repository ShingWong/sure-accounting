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
| Auth | first-run owner registration, login/logout, HttpOnly session cookie, Settings user creation |
| Accounts / COA | apply MIT COA template, hierarchical tree-table, add/edit/archive account, live WS push between two sessions |
| 409 resync | stale client update receives 409 `E_CONFLICT`, persistent conflict banner appears, server-first store resyncs to latest state |
| Journals | balanced split-line-editor composer (live balance gate), draft/approve/post/void/reverse lifecycle with SoD across two users |
| Reports | account register and exact DMT trial balance (balanced debit == credit proof) |
| Periods | open, hard close, reopen, active lock inspector |
| GnuCash | clean-room export download and lazy bridge status |
| Settings | theme switcher across all 7 sure-ui themes, user/role administration, MFA controls |
| Mobile | 390x844 viewport login and primary GL screens with no horizontal overflow |
