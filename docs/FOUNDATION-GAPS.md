<!-- SPDX-License-Identifier: MIT -->
# Foundational Package Gaps & Phase 2 Work Orders

Per `sure-master/spec/CROSS-CUTTING.md` (`CC-STACK-001`..`005`) and
`STACK-REUSE.md` (**compose, don't fork**), generic storage, auth, lock, UI,
document, and platform capabilities belong in their owning Sure stack packages
before `sure-accounting` builds product code on top of them.

This table captures the exact measured baseline as of 2026-12-15 and the
targeted Phase 2 enhancements required.

> **Release Candidate 7 consumption note (2027-01-01):** root and all nine
> workspace packages are versioned at `0.1.0-rc.7`, adding clean-room QuickBooks
> Desktop/Online/Web Connect import/export, universal CLI `--dry-run`, and
> Vertical Host API v1.1.0 on unchanged upstream ranges (`sure-ui@^0.6.0`,
> `sure-factor@^0.8.4`, `sure-document@^0.4.0`, `sure-worm@^0.1.3`). GitHub tag
> `v0.1.0-rc.7` pushed; npm `latest` remains `0.1.0-rc.6` pending npm publish.
>
> **Release Candidate 6 consumption note (2026-12-27):** root and all nine
> workspace packages are versioned at `0.1.0-rc.6`, packaging the post-RC5
> rational consolidation, constructive-receipt tax-year guards and 2027
> federal/Louisiana tax-table support on unchanged upstream ranges
> (`sure-ui@^0.6.0`, `sure-factor@^0.8.4`, `sure-document@^0.4.0`,
> `sure-worm@^0.1.3`). GitHub tag `v0.1.0-rc.6` pushed; six public scoped
> packages published on npm at `0.1.0-rc.6` (`latest`).
>
> **Release Candidate 5 consumption note (2026-12-27):** root and all nine
> workspace packages are versioned at `0.1.0-rc.5`, adding optional
> inventory/payroll/projects modules and the tree-shaken optional UI on
> unchanged upstream ranges (`sure-ui@^0.6.0`, `sure-factor@^0.8.4`,
> `sure-document@^0.4.0`, `sure-worm@^0.1.3`). GitHub tag `v0.1.0-rc.5` pushed;
> npm publication pending. Superseded by RC6 (`v0.1.0-rc.6`).
>
> **Release Candidate 4 consumption note (2026-12-18):** root and all six
> `@shing.wong/sure-accounting-*` packages are versioned at `0.1.0-rc.4`,
> packaging QuickBooks-grade UX Stages 3 & 4, review fixes and UI polish on
> unchanged upstream ranges (`sure-ui@^0.6.0`, `sure-factor@^0.8.4`,
> `sure-document@^0.4.0`, `sure-worm@^0.1.3`). Superseded by RC5 (`v0.1.0-rc.5`).
>
> **Release Candidate 3 consumption note (2026-12-17):** all six
> `@shing.wong/sure-accounting-*` packages are published at `0.1.0-rc.3`,
> packaging the completed RC2 review remediation (all 22 `REV-ACC-RC2-001`..`022`
> findings) with unchanged upstream ranges (`sure-worm@^0.1.3`,
> `sure-document@^0.3.1`). The upstream `sure-factor` menu regex issue was
> fixed upstream in `sure-factor@0.8.3` (PR #51); Part B consumes `^0.8.3`
> with `split-line-editor` rational opt-in and hardened `menu` SVG parsing.
>
> **Release Candidate 2 consumption note (2026-12-16):** all six
> `@shing.wong/sure-accounting-*` packages are published at `0.1.0-rc.2` (first
> public MIT publication was Release Candidate 1 at `0.1.0-rc.1`); upstream
> `@shing.wong/sure-worm` is consumed at `^0.1.3`, and
> `@shing.wong/sure-document` is consumed at `^0.3.1` for `sanitizeInlineSvg`
> logo sanitization and the branded invoice document flow layout.
>
> **Phase 5 review remediation consumption note (2026-12-15):** the host now
> consumes published `@shing.wong/sure-worm@^0.1.3` (multi-key `verifyKeys`
> keyring across verify/chain/manifest/restore/replay + recipient-keyId-scoped
> chunk dedup and CLI `--verify-key`/keyring support) and
> `@shing.wong/sure-wasm-helper@^0.2.1` (SEA `minify: true` +
> `useCodeCache: true`, recovering comfortable `< 300 ms` cold-start headroom).
>
> **Phase 4B consumption note (2026-12-15, review remediation):** the UI host
> consumes the published `sure-factor@0.8.1` (exact BigInt decimal split-line
> editor + auth-login/auth-register classification fix), `sure-ui@0.5.0`,
> `sure-state@0.2.0`, `sure-wasm-helper@0.2.0`, and the published
> `@shing.wong/sure-store@^0.6.1` (accounting catalog YAMLs +
> `SURE_STORE_CONTRACTS` packaged-host path; commits `6018415`, `bdfd3dd`,
> `01e8a2d`). The temporary `vendor/shing.wong-sure-store-0.6.1.tgz` artifact
> and `.gitignore` exception were removed (`HUB-VER-002`); CI installs the
> published package reproducibly via `npm install` / `package-lock.json`.
>
> **Phase 3 consumption note (2026-12-15):** Phase 2 code is complete and the
> published packages consumed now include `@shing.wong/sure-store@^0.6.1`,
> `@shing.wong/sure-state@0.2.0`, `@shing.wong/sure-ui@0.5.0`,
> `@shing.wong/sure-factor@^0.8.1`, and `@shing.wong/sure-wasm-helper@0.2.0`.
> `@shing.wong/sure-document@0.2.0`, `@shing.wong/sure-mail-model@0.2.0`,
> `@shing.wong/sure-worm@0.1.0`, and separate `sure-store-driver-*` packages are
> not yet published on npm. `sure-accounting` therefore keeps
> `sure-document` at `^0.1.0` and implements its host-node `StoreDriver`
> adapters directly against the published `sure-store@0.6.0` contract
> (`StoreDriver`, `assertBindingFacts`, `transactionStatements`,
> `readSchemaVersion`/`writeSchemaVersion`, `renderPlaceholder`) without
> vendoring unpublished driver code. Upstream-first follow-up: swap to the
> published `sure-store-driver-*` packages once they reach npm, and wire
> `sure-worm` / `sure-mail-model@0.2.0` / `sure-document@0.2.0` in Phases 5–6A.

---

## 1. Existing Stack Assets (Verified Baselines)

| Package | Verified Version | Ready Today for `sure-accounting` | Phase 2 Enhancement Needed |
|---|---|---|---|
| `@shing.wong/sure-store` | `0.5.0` | Measured dialect tables (`sqlite`, `turso`, `postgres`), FTS joins/filters, introspection, `drivers/node-sqlite`, shared `components/` catalog | Add `drivers/pg` and `drivers/turso` uniform runtime drivers; verify `BIGINT` + upsert lease lock SQL across all 3 engines |
| `@shing.wong/sure-state` | `0.1.10` | `createEntityStore`, `server-first` sync, WebSocket push, `stampFor`/`ConflictError` (409), `SimpleAuth` (`crypto.scrypt`), `withAuth`, MCP agent tools | Persistent `SessionStore` adapter, scoped hierarchical RBAC + SoD helpers, optional zero-dep TOTP MFA + recovery codes, portable `LeaseLock` helper |
| `@shing.wong/sure-factor` | `0.7.0` | DDL/live introspection, `SchemaInfo.indexes`, 15 YAML types, 5 core UI components, document parts + closed guard grammar, client/server generators | Accounting catalog types (`money-minor`, `iso-currency`, `account-code`, `fiscal-period`, `journal-ref`); reusable `tree-table` & `split-line-editor` components |
| `@shing.wong/sure-ui` | `0.4.0` | 7 WCAG-AA/AAA themes, `SURE_TYPOGRAPHY`, notification runtime, tabs, CRT console, mobile/touch layer | Shared DOM element factory (closing `EXC-UI-001`/`003`), tabular numeric CSS tokens (`tabular-nums`), right-aligned currency cell helpers |
| `@shing.wong/sure-document` | `0.1.0` | Deterministic point-accurate HTML + `@page` + 3-zone header/footer + `Page N of M` + closed expression grammar, zero runtime deps | Flow-mode multi-page tables with repeated headers + carried-forward subtotals; accounting negative formatting `(1,234.56)` |
| `@shing.wong/sure-wasm-helper` | `0.2.0` | `mountWasmCore` (ABI v1 + `sure_alloc`), `createLoopbackHost` (COOP/COEP + WS), `sure-pack` SEA, self-updater, installers, cold-start bench | Optional TLS-proxy / multi-user server bind helpers (keeping loopback `127.0.0.1` as strict default) |
| `@shing.wong/sure-gentic` | `0.1.2` | `Agent`, `BaseSkill`, `ToolRegistryService`, bounded `runToolLoop`, multimodal `Message.content`, swappable providers + keyless `mock` | Structured JSON output schema validation helper for reliable document extraction (optional quality-of-life upgrade) |
| `@shing.wong/sure-mail` + `sure-mail-model` + `sure-wasm-core` | `0.2.0` / `0.1.0` / `0.1.0` | Local-first WASM mail client, canonical `MessageRecord`/`DraftRecord`, `sure-mime` RFC 5322/MIME parser | Expose clean programmatic send/ingest adapter surface so `sure-accounting` consumes `sure-mail` without duplicating IMAP/SMTP |
| `@shing.wong/sure-web-testing` | `0.2.0` | Persistent Playwright MCP server + 36 browser tools + REPL CLI | Ready as-is for Phase 4B/6 E2E suites |
| `@shing.wong/sure-worm` *(new)* | `0.1.0` (planned) | *(Not created yet)* | New upstream MIT package: Hybrid PQC signing (`Ed25519 + ML-DSA-65`) & encryption (`AES-256-GCM + X25519 + ML-KEM-768`), S3 Object Lock client, hash-chain verifier, and epoch-pinned chunked DB backup/restore engine |
| `sure-android-helper` | `0.1.0` (pre-release) | Hardened WebView shell, origin-pinned bridge, Keystore, bundled SQLite, HTTP, `sure-apk` CLI | Unblock release: physical-arm64 perf evidence + owner signing secrets (required before Phase 6B+ Android APK) |
| `positronic` (optional) | AGPL/commercial | Local/federated brain recall/ask/ingest, PEEP transport | Close `HUB-SEC-001` (PEEP JWT auth + safe bind/CORS), `HUB-SEC-002` (org scoping), `HUB-SEC-003` (`capture_user=false`) before enterprise multi-user integration |

---

## 2. Detailed Phase 2 Work Orders

### WO-2.1 — `sure-store` `0.6.0`: Multi-DB Runtime Drivers & Accounting Verification
- **Why:** `sure-store` currently measures SQLite, Turso, and PostgreSQL in
  `contracts/engines.json`, but only ships `drivers/node-sqlite` as a packaged
  driver. `sure-accounting` must run cleanly on all three without hand-coding
  dialect conditionals in product code.
- **Scope:**
  - Define minimal `StoreDriver` interface (`query`, `execute`,
    `withTransaction`, `schemaVersion`, `close`, `engineName`).
  - Package `drivers/turso` (`@tursodatabase/database`) and `drivers/pg` (`pg`,
    enforcing single-connection binding for transactions per the measured
    `engines.json` trap).
  - Add `verification/live/` probes verifying:
    - Exact 64-bit signed integer (`BIGINT`) storage and retrieval (no JS
      precision loss beyond `Number.MAX_SAFE_INTEGER` — document `BigInt` /
      string serialization boundary across all three bindings!).
    - Portable atomic lease-lock upsert (`INSERT ... ON CONFLICT DO UPDATE
      WHERE expires_at <= ?`) on all three engines.
- **License:** MIT.

### WO-2.2 — `sure-state` `0.2.0`: Persistent Sessions, Hierarchical RBAC, Optional TOTP MFA & Lease Locks
- **Why:** Accounting requires multi-company RBAC, optional MFA, separation of
  duties, and cooperative resource locks alongside existing optimistic version
  fencing.
- **Scope:**
  - Export a persistent `SessionStore` interface + SQL-backed reference helper
    (keeping `MemorySessionStore` as default for zero-config single-user runs).
  - Extend `AuthAdapter.can()` with scoped context (`{ companyId, resource,
    amountMinor?, creatorId? }`) and a declarative RBAC + SoD policy builder.
  - Add zero-dependency RFC 6238 TOTP generator/verifier (`node:crypto`) +
    hashed recovery codes + MFA challenge state on `Session`.
  - Add a generic `LeaseLockManager` contract (acquire, renew, release,
    verifyFenceToken) mirroring `sure-agent-term`'s `WriteFence` pattern for
    durable multi-user locking.
- **License:** MIT (zero new runtime dependencies).

### WO-2.3 — `sure-factor` `0.8.0` & `sure-ui` `0.5.0`: Accounting Types, Shared DOM Factory & Tree/Split Components
- **Why:** Prevents `sure-accounting` from needing `EXC-UI-*` exceptions or
  hand-built generic controls (`CC-STACK-002`..`004`).
- **Scope:**
  - `sure-ui`:
    - Ship the shared safe DOM element factory (`h()` / `el()` using
      `textContent` and safe attributes, zero HTML sinks) — closes `EXC-UI-001`
      and `EXC-UI-003` stack-wide.
    - Add `.sure-num` (`font-variant-numeric: tabular-nums; text-align: right`)
      and `.sure-tree-table__*` styles across all 7 themes.
  - `sure-factor` + `sure-store/components`:
    - Add catalog types: `money-minor`, `iso-currency`, `account-code`,
      `fiscal-period`, `journal-ref`.
    - Contribute generic `tree-table` and `split-line-editor` component YAML +
      fixtures + goldens to `sure-store/components/` and wire them in
      `sure-factor`.
- **License:** MIT.

### WO-2.4 — `sure-document` `0.2.0`: Multi-Page Flowing Financial Tables
- **Why:** Phase 6A GL Detail and Trial Balance reports routinely span dozens
  of pages; fixed single-sheet tables cannot project unbounded ledger rows.
- **Scope:**
  - Implement roadmap flow mode for `table` elements: automatic sheet breaks
    respecting physical point margins, repeated `<thead>` on every continued
    sheet, optional carried-forward / brought-forward subtotal bands, and
    accounting negative formatting (`(1,234.56)`).
  - Preserve zero runtime dependencies and deterministic sub-millisecond
    projection guarantees.
- **License:** MIT.

### WO-2.5 — `sure-mail` Programmatic Mail Port (Optional Integration)
- **Why:** `sure-accounting` needs to send invoices/statements/alerts and
  ingest emailed receipts/bills without duplicating IMAP/SMTP logic.
- **Scope:**
  - Document and export a clean programmatic boundary from `sure-mail` /
    `sure-mail-model` (or a thin bridge consuming `sure-mail --agent` / host
    API) for outbound message submission and read-only inbound attachment
    retrieval.
- **License:** MIT.

### WO-2.6 — `positronic` Security Blockers (Optional AI Memory Integration)
- **Why:** `sure-master/spec/CROSS-CUTTING.md` marks `HUB-SEC-001`..`003` as
  enterprise blockers.
- **Scope (owned by `positronic` repos, AGPL/commercial — consumed over HTTP
  PEEP only, never vendored in `sure-accounting`):**
  - `HUB-SEC-001`: Authenticated PEEP transport (JWT / bearer token, safe
    default bind, explicit CORS allowlist).
  - `HUB-SEC-002`: Tenant/company membership enforcement on every org verb.
  - `HUB-SEC-003`: Enforce `capture_user=false` in the ingestion pipeline.

### WO-2.7 — `sure-android-helper` `0.1.0` Release Unblock (Phase 6B+ Target)
- **Scope:** Physical-arm64 performance evidence + owner signing secrets so
  `sure-accounting` can target a published `@shing.wong/sure-android-helper`
  package in Phase 6B+.

### WO-2.8 — New Upstream Package `@shing.wong/sure-worm` `0.1.0` (Ahead of Phase 5)
- **Why:** Hybrid post-quantum signing, post-quantum backup encryption, S3
  Object Lock writes/verification, and epoch-pinned chunked DB backups are
  reusable across `sure-accounting`, `sure-mail`, and future Sure products —
  building them upstream enforces our upstream-first rule.
- **Scope:**
  - **Crypto-agile Hybrid PQC module:**
    - Signatures: **Hybrid `Ed25519 + ML-DSA-65` (FIPS 204)** over SHA-256
      canonical digests, serialized in `signatures[]` array (both must verify).
    - Key wrapping & backup encryption: **AES-256-GCM** + **Hybrid
      `X25519 + ML-KEM-768` (FIPS 203)** so live servers hold public backup
      keys only (zero decryption keys on live host).
    - Portable runtime: `@noble/post-quantum` (MIT, zero-dep) on Node 22 /
      browsers / Android WebView; automatically prefers native `node:crypto` on
      Node `>=24.7`.
  - **S3 Object Lock client:** Minimal MIT SigV4 client over `fetch` supporting
    path-style custom endpoints, `x-amz-checksum-sha256`, `If-None-Match: *`,
    `x-amz-object-lock-mode` (`COMPLIANCE`/`GOVERNANCE`), `retain-until`,
    `HeadObject`, `GetObject`, `GetObjectRetention`, plus offline mock/FS
    simulator for CI tests.
  - **Chain & Epoch Backup Engine:** Generic per-stream hash-chain sealer +
    verifier (`S3-only` + `DB-vs-S3`), plus engine-agnostic **Epoch-Pinned
    Chunked Snapshots** (weekly/monthly epoch baselines, daily deduplicated
    chunk incrementals, uniform per-epoch `retainUntil`, signed manifests,
    1-step restore, and post-snapshot event replay).
- **License:** MIT.
