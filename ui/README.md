<!-- SPDX-License-Identifier: MIT -->
# Web UI (`ui/`)

**Status:** Phase 4B implemented (server-hosted, zero hydration).

Built strictly from the Sure UI stack (`CC-STACK-002`..`004`):
- Generic controls (form, table, tree-table, split-line editor, approval
  banner, menu, auth/settings, notifications) are generated at build time by
  `@shing.wong/sure-factor@0.8.0` from the shared catalog into
  `src/generated/` (gitignored; never hand-edited).
- Styled by `@shing.wong/sure-ui@0.5.0` across all 7 themes; every product
  source file imports the shared safe DOM factory `h()` from sure-ui.
- Real-time multi-user sync via `@shing.wong/sure-state@0.2.0` server-first
  stores with version fencing + WebSocket push and a 409 conflict resync banner.
- Hosted by `@shing.wong/sure-wasm-helper@0.2.0` single-port loopback host and
  packaged into the SEA binary.
- Zero HTML sinks (`.innerHTML`, etc.) and zero local DOM factories. The only
  product-domain component is `src/gnucash-panel.ts` (GnuCash file semantics).

See [`docs/WEB-UI.md`](../docs/WEB-UI.md) for the screen/API/WS contract.
