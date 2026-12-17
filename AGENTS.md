<!-- SPDX-License-Identifier: MIT -->
# AGENTS.md — working on sure-accounting

`sure-accounting` is an agentic-friendly, multi-platform, double-entry
accounting system built on the Sure stack. It is a **public MIT repository** at
Release Candidate 2 (`0.1.0-rc.2`; first public under MIT at Release Candidate 1
`0.1.0-rc.1`), with `v1.0.0` stable and independent security audit still ahead,
and enforces public-repo security hygiene from commit 1.

## Non-negotiable rules

1. **MIT only (`HUB-LIC-001`..`003`).** Every tracked source, script, test,
   YAML, and Markdown file carries an `SPDX-License-Identifier: MIT` header.
   Never copy GPL/AGPL code, XML templates, or SQL DDL verbatim (including from
   GnuCash or Positronic AGPL components). All schemas, COA templates, and
   importers are authored clean-room under MIT.
2. **Exact integer/rational arithmetic only.** Floating-point (`number`/`f64`)
   values are forbidden for ledger balances, split amounts, exchange rates, and
   totals. All monetary values use exact rational integers `(num, denom)` or
   `BigInt` minor units validated inside the core.
3. **Zero-I/O headless core.** `packages/core` compiles to WASM (`core.wasm`,
   ABI v1) and has zero Node, filesystem, network, clock, or environment
   imports. Storage, auth, locks, S3 WORM, mail, and AI ports live in
   `packages/host-node`.
4. **Upstream-first enhancement — compose, don't fork (`CC-STACK-001`..`005`).**
   - Whenever a needed feature is generic or reusable (multi-DB drivers,
     persistent sessions, RBAC/SoD, TOTP MFA, lease locks, accounting field
     types, tree/split-line UI controls, DOM element factory, multi-page
     flowing document tables, programmatic mail port, PEEP auth/scoping),
     **enhance the upstream Sure stack package or Positronic first** rather
     than building a local workaround in `sure-accounting`.
   - Every table and dialect query conforms to `@shing.wong/sure-store`
     (SQLite, Turso, PostgreSQL). Engine-specific SQL surfaces update
     `sure-store` first.
   - **No hand-rolled HTML.** Zero hand-written HTML templates, markup strings,
     or generic DOM factories in product code. All web UI screens and controls
     come from `@shing.wong/sure-factor` and `@shing.wong/sure-ui` (following
     the `sure-master` catalog rule: *check → use → extend with YAML + fixture
     + golden → contribute → regenerate*; never hand-edit generated output).
   - No HTML sinks (`.innerHTML`, `.outerHTML`, `insertAdjacentHTML`,
     `document.write`, `dangerouslySetInnerHTML`).
   - Print financial statements use `@shing.wong/sure-document` exclusively.
5. **Follow `sure-master` governance & update policy.**
   - Keep per-repo docs, `README.md`, and `docs/` synchronized with code
     (`npm run verify:docs`).
   - After upstream or product milestones, update `sure-master` hub records
     (`stack-registry.json`, `docs/SURE-STACK-OVERVIEW.md` via
     `sync-stack-overview.mjs --write --review`, `docs/SURE-STACK-INVENTORY.md`,
     `spec/parts.yaml`, `spec/stack-policy.json`) and run
     `check-stack-reuse.mjs`.
   - Enforce `HUB-VER-001`..`004` (tested dependency ranges, zero vendored
     copies, version bumps + fixtures on contract changes).
   - Query this repo's dedicated Positronic brain (`sure-accounting`, never
     mixed with another product's private context per `HUB-BRAIN-001`..`004`).
5. **Agent-first CLI parity.** Every non-interactive verb works via both human
   flags and `--agent '<json>'` / `--agent -` / `--agent-stdin` using the same
   envelope contract as `sure-agent-term`. Secrets never travel in `argv` and
   are never logged.
6. **AI safety boundary.** Optional `sure-gentic` / Positronic workflows never
   post final General Ledger entries without explicit policy authorization; by
   default they emit `draft` or `pending_approval` entries linked to source
   document SHA-256 hashes.
7. **WORM & Audit integrity.** Posted entries are immutable — corrections are
   reversing/adjusting entries. When WORM archival is enabled, every posted
   entry chains onto the previous book hash and records a verifiable S3 Object
   Lock receipt.
8. **No secrets, real accounts, private IPs, or local host paths.** Tests use
   `tmpdir()`, synthetic fixtures, and environment variables (never hardcoded
   LAN IPs or developer paths). `.positronic/`, `*.db`, and `.env*` stay
   gitignored.
9. **Performance gates & lazy-import discipline.**
   - All opt-in modules (`@shing.wong/sure-worm`/PQC, `pg`, `turso`,
     `sure-gentic`, `sure-mail`, `sure-mail-model`,
     `@shing.wong/sure-accounting-host-node/{subledgers,ai-workflows,bank-import}`,
     Positronic, `sure-accounting-reports`/`sure-document`) MUST be lazy-imported
     only when enabled so the default Core GL boot path never absorbs their
     startup cost.
   - CI enforces hard 5-run median budgets (Linux x64, via
     `@shing.wong/sure-wasm-helper/bench-cold` and `scripts/bench-reports.mjs`):
     - Packaged SEA server cold start (spawn → HTTP 200 UI + `core.wasm` +
       SQLite ready): **`< 300 ms`**
     - Headless `--agent` CLI cold start (`doctor`): **`< 150 ms`**
     - `sure-document` GL report projection (100-row Trial Balance and
       100-row GL Detail): **`< 10 ms`** (`npm run bench:reports`)
10. **Session state discipline.** Update `./session-state.md` after every
   milestone with phase status, decisions, test evidence, cold-start medians,
   and open risks.

## Layout

```text
packages/model/       Canonical JSON Schemas, SchemaInfo, rational money types, repo contracts
packages/core/        Zero-I/O AssemblyScript WASM accounting core (ABI v1)
packages/host-node/   Node host: sure-store multi-DB, RBAC/MFA, lease locks, S3 WORM, subledgers/bank/FX/budgets/AI workflows, server
packages/cli/         Dual human + --agent JSON envelope CLI
packages/reports/     sure-document declarative GL, subledger aging/tax/budget report layouts
catalog/coa/          MIT-licensed sample Charts of Accounts catalog
ui/                   Server-hosted & client web UI (sure-factor + sure-ui + sure-state)
docs/                 Architecture, schema design, foundation gaps, error codes, master plan
scripts/              Build, docs gate, packaging (sure-pack), cold-start bench
session-state.md      Live milestone and handoff state
```
