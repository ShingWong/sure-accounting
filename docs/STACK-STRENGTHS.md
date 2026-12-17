<!-- SPDX-License-Identifier: MIT -->
# Stack Strengths & Strategic Positioning — `sure-accounting`

`sure-accounting` does not compete as a bloated SaaS clone or heavyweight ERP.
Its competitive advantage comes directly from the **measured engineering
properties of the Sure stack and Positronic** — every foundational layer is
lean, deterministic, sovereign, and **agent-first by design**.

---

## 1. Strategic Positioning: Sovereign, Verifiable, Agent-Native Accounting

- **Verifiable System of Record:** Exact integer/rational accounting inside a
  zero-I/O WASM core (`core.wasm`), backed by **Hybrid Post-Quantum WORM
  provenance** (`@shing.wong/sure-worm`: `Ed25519 + ML-DSA-65` hash chains +
  `AES-256-GCM / X25519 + ML-KEM-768` epoch-chunked DB backups).
- **Runs Anywhere — Even on a $20 Edge Box (Zero Hydration, Hard Speed Gates):**
  Zero JVM, zero Electron, zero React/Next.js hydration bundles, zero headless
  Chromium report pools, zero cloud lock-in. Enforced CI budgets: **`< 300 ms`**
  packaged SEA server cold start, **`< 150 ms`** headless `--agent` CLI cold
  start (all opt-in modules lazy-loaded), and **`< 10 ms`** `sure-document`
  Trial Balance projection — lean enough for a $20 M8S Android TV box, a laptop
  single-file binary, an Android phone, or a multi-user PostgreSQL server.
- **Proven Agent-First Velocity & Quality:** Prior Sure stack deliveries
  (`sun-portal`, `sure-document`, `sure-mail`, `sure-agent-term`, and
  `sure-benchmark`'s measured contract benchmarks) demonstrate that
  spec-driven, agent-first packages dramatically cut build time while raising
  correctness, accessibility, and test determinism.

---

## 2. Strengths of Every Foundational Package We Build On

| Package | Core Strengths | What It Gives `sure-accounting` |
|---|---|---|
| **Positronic** *(optional)* + **`sure-gentic`** | **Indexed polytemporal episodic memory — NOT flat vector search.** Distills **persons, companies, vendors, accounts, and objects** into structured episodic summaries (`ask` entity dossiers, `recall --consolidation`, tau-decay salience). `sure-gentic` (~800-line core, lazy optional peers, bounded allowlisted tool loop) swaps local Qwen/BGE or cloud LLMs via config. | True institutional financial memory: recalls *why* a vendor was coded to COGS vs. R&D, tracks entity-level terms/policy history across sessions, and automates local sovereign document ingestion with human-in-the-loop approval — without fuzzy RAG hallucination. |
| **`sure-document`** | **Ultra-light (~228 KB dist), zero runtime deps, zero headless browser.** Pure point-accurate forward projection (`0.06–0.18 ms` median renders; ~16,000 renders/sec) with `@page`, `Page N of M`, closed expression grammar, and mathematical `E_GUARD` assertions. | Instant, deterministic financial statements (Trial Balance, GL Detail, P&L, Balance Sheet, Cash Flows, WORM Provenance Certificates) even on $20 ARM hardware, failing closed if accounting equations do not balance. |
| **`sure-store`** | **Measured engine-agnostic storage contract** (`contracts/engines.json`) with live probes across **SQLite, Turso, and PostgreSQL**, plus shared MIT UI component definitions (`components/`). | Write one accounting schema (`packages/model`) and run seamlessly from local SQLite desktop/Android to Turso edge to enterprise PostgreSQL with zero hidden dialect traps. |
| **`sure-state`** | **~800-line core, zero runtime deps.** Server-authoritative sync (`server-first` / `client-first`), WebSocket push, optimistic version-stamp fencing (`409 Conflict`), action inspector, Prometheus/OTEL metrics, `AuthAdapter`, and built-in agent MCP tools. | Real-time multi-user collaboration, conflict-safe edits, full action auditability, and Phase 2 upstream upgrades for persistent sessions, scoped RBAC/SoD, optional TOTP MFA, and portable lease locks. |
| **`sure-factor`** | **Spec-is-authority UI & document compiler** (`0.8.3` adds `split-line-editor` `allowRationals` exact fractions and hardened `menu` SVG allowlist parsing; `0.8.2` added the `submitLabel` override). Introspects SQL/`SchemaInfo`, matches typed YAML catalog definitions, enforces multi-stage sanitization, i18n, WCAG a11y, and closed guard grammars. | Zero hand-rolled HTML; agents edit the schema/catalog and regenerate validated, sanitized, internationalized accounting screens in seconds rather than hand-coding brittle forms and tables. |
| **`sure-ui`** | **Zero peer deps, 7 WCAG-AA/AAA themes** (including high-contrast vision themes + vendored Atkinson fonts), `SURE_TYPOGRAPHY` paper metrics, notification runtime, tabs, console layer, and touch/mobile parity. | Consistent, accessible, fast browser & mobile presentation with zero heavy frontend framework tax. |
| **`sure-wasm-helper`** *(published `0.2.1`)* | **One runtime dep (`ws`), Node `>=22`.** Generic ABI v1 WASM reactor host (`mountWasmCore`), COOP/COEP loopback HTTP/WS host, single-file Node SEA packager (`sure-pack`, minified entry + V8 code cache), verified self-updater, and cold-start gate. | Same zero-I/O `core.wasm` accounting engine runs identically in a server host, single-file desktop binary (Linux/Windows), or browser — with verified offline-safe updates. |
| **`sure-android-helper`** | **Zero GMS/Firebase/Termux.** Hardened WebView shell, origin-pinned JS ↔ native bridge, Android Keystore AES-256-GCM, bundled modern SQLite, `FLAG_SECURE`, and `sure-apk` CLI. | Standalone, private Android accounting APK reusing the exact same `core.wasm` and UI bundle. |
| **`sure-mail` + `sure-mail-model` + `sure-wasm-core` (`sure-mime`)** | **Headless WASM mail client + bounded zero-dep Rust MIME parser + canonical storage-agnostic mail records.** | Native outbound invoicing/statements/alerts and inbound receipt/bill attachment ingestion without duplicating IMAP/SMTP/MIME infrastructure. |
| **`sure-worm`** *(published `0.1.3`, consumed at RC1)* | **Hybrid PQC (`Ed25519 + ML-DSA-65`, `X25519 + ML-KEM-768`), SHA-256 hash chain, S3 Object Lock, multi-key verification keyrings, recipient-keyId-scoped chunk dedup, and Epoch-Pinned Chunked DB Backups.** | Cryptographic proof of authenticity/provenance for every posted event and ransomware-proof daily incremental + full WORM backups reusable across the Sure stack. |
| **`sure-web-testing`** | **Persistent Playwright browser session behind an MCP server (36 tools) + CLI.** | Agents drive and visually verify real multi-user browser flows, mobile viewports, and conflict-handling E2E matrices automatically. |

---

## 3. Code Mode First, Simple by Default & Zero Black Boxes

1. **Code Mode first — no context-draining MCP bloat:** Aligned with
   `sure-master/docs/CODE-MODE-RESEARCH.md`, the Sure stack exposes plain
   importable packages, progressive-disclosure `SKILL.md` guides, and compact
   `--agent` CLI contracts rather than dumping dozens of MCP tool schemas into
   every prompt. (A thin opt-in MCP shim stays strictly optional for legacy
   MCP-only hosts.)
2. **Simple by default, advanced on demand:** Out of the box, `sure-accounting`
   runs on a minimal Core GL SQLite schema — **no multi-company, no WORM, no
   backups, no MFA ceremony, no AI/Positronic required** — so examples and
   integrations work in seconds. Multi-company, RBAC/MFA/locks, Hybrid PQC
   WORM/backups, Postgres/Turso, mail, and AI/Positronic are clean additive
   opt-in modules.
3. **Zero black boxes (glass-box transparency):** From schema (`JSON Schema` /
   `SchemaInfo`) to database (`sure-store` SQL) to state machine (`core.wasm`)
   to event bus/inspector (`sure-state`) to UI catalog (`sure-factor` /
   `sure-ui`) to print layouts (`sure-document`), **nothing is hidden from
   agents**. Extending or integrating `sure-accounting` into another product
   agentically is straightforward because every boundary is plain, inspectable
   data.
4. **Generated code is a cache:** Adding a field or accounting rule updates the
   model/catalog and regenerates UI, validation, sanitization, and store
   bindings cleanly.
5. **Fail-closed machine envelopes (`E_*` + `--agent`):** Every CLI verb, WASM
   invariant, storage capability, report guard, and WORM check emits stable
   machine-readable diagnostics — allowing autonomous agents to detect, verify,
   and recover safely without silent corruption.
6. **Upstream-first compounding:** Every Phase 2 improvement to `sure-store`,
   `sure-state`, `sure-factor`, `sure-ui`, `sure-document`, `sure-worm`, and
   Positronic strengthens *every* application in the Sure ecosystem at once.
