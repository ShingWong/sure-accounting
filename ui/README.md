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
  source file imports the shared safe DOM factory `h()` from sure-ui. The app
  shell serves strict CSP (`style-src 'self'`), swaps `/themes/<name>.css`
  links live, and loads unlayered platform skin overlays from `/skins/*.css`.
- Stage 1 shell foundation: `classic`/`macos`/`windows`/`linux` skins ×
  `auto`/`desktop`/`tablet`/`phone` layouts × 7 themes with zero-reload
  switching and persistence (`sure-accounting-{skin,layout,theme}` +
  `?skin=&layout=&theme=`); adaptive top-left accounting menus/groups, center
  company switcher + WS dot, top-right monochrome toolbar (`Alt+N/P/A/W/,`),
  default Overview landing screen, shared native `<dialog>` confirm/form
  primitives (`ui/src/dialogs.ts`) replacing every `window.confirm`, and a
  two-pane Settings modal (`Appearance`, `Companies`, `Invoice Branding`,
  `Example Company`, `Security & MFA`, `Users & Roles`, `Modules &
  integrations`).
- Stage 2 list-first workbenches: shared one-line `Section / Screen Title`
  headers with `+ New ...` header triggers, `.sure-num` tabular monetary cells
  and full-width tables on every screen; create/utility forms (`+ New
  Account`/`Apply COA`, customers/vendors, `+ Open Period`, `+ New Company`,
  `+ New User`, bank import/match-reconcile, `+ Record Payment`, budgets/
  dimensions, `+ Set FX Rate`) plus multi-line Journals/Invoices/Bills/Payment
  Batches/Scheduled Journals composers open on demand through the shared
  native `<dialog>` primitives (`openFormDialog` / `openModalDialog`) with
  dirty-guard confirmations and focus restore, while draft row selection
  reopens editable composers and posted/voided documents keep lifecycle
  actions. Quick New routes open the matching create dialog and read-only roles
  retain compact variance/consolidation queries.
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
