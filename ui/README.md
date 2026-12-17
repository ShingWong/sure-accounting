<!-- SPDX-License-Identifier: MIT -->
# Web UI (`ui/`)

**Status:** Release Candidate 3 (`0.1.0-rc.3`, 2026-12-17) — server-hosted zero-hydration UI with grouped GL/AR/AP/Planning data-entry workbenches, Demo & Training card/banner/company switch, Invoice branding and branded invoice preview/print/download, plus RC2 review remediation (exact BigInt client rational/currency-fraction formatting, live line amounts, split-editor validation alerts, load-sequence/disposed/dirty-form guards, ID-stripped allowlisted SVG previews, RBAC/picker/logout cleanup and mobile polish); built `dist/` assets published on npm as `@shing.wong/sure-accounting-ui`.

Published package usage:

```js
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
const require = createRequire(import.meta.url);
const uiDir = join(dirname(require.resolve("@shing.wong/sure-accounting-ui/package.json")), "dist");
```

Built strictly from the Sure UI stack (`CC-STACK-002`..`004`):
- Generic controls (form, table, tree-table, split-line editor, approval
  banner, menu, auth/settings, notifications) are generated at build time by
  `@shing.wong/sure-factor@0.8.3` from the shared catalog into
  `src/generated/` (gitignored; never hand-edited).
- Styled by `@shing.wong/sure-ui@0.5.0` across all 7 themes; every product
  source file imports the shared safe DOM factory `h()` from sure-ui.
- Real-time multi-user sync via `@shing.wong/sure-state@0.2.0` server-first
  stores with version fencing + WebSocket push and a 409 conflict resync banner.
- Hosted by `@shing.wong/sure-wasm-helper@0.2.0` single-port loopback host and
  packaged into the SEA binary.
- Zero HTML sinks (`.innerHTML`, etc.) and zero local DOM factories. Product-
  domain modules (`gnucash-panel`, `branding-panel`, `demo-panel`,
  `document-lines`, `journal-lines`, workbench/screen helpers) are documented
  in `docs/WEB-UI.md`; generic controls still come from generated sure-factor
  components and shared `sure-ui` `h()`.
- RC2 Playwright E2E matrix covers 36 flows including demo lifecycle, company
  create/switch, branding logo upload/409/`E_SVG`/fallback, branded invoice
  preview/download/print scope, GL/AR/AP draft editing, payments/batches,
  aging/1099 exports, bank/budget/scheduled/FX/AI pickers, mobile and RBAC.

See [`docs/WEB-UI.md`](../docs/WEB-UI.md) for the screen/API/WS contract.
