<!-- SPDX-License-Identifier: MIT -->
# Web UI (`ui/`)

**Status:** Phase 1 placeholder (implementation starts in Phase 4B).

Built strictly from the Sure UI stack (`CC-STACK-002`..`004`):
- Generic controls (forms, tables, dialogs, menus, auth/MFA, settings,
  notifications) generated via `@shing.wong/sure-factor` and styled by
  `@shing.wong/sure-ui` (all 7 WCAG-AA/AAA themes).
- Real-time multi-user sync via `@shing.wong/sure-state` (`server-first` +
  WebSocket push + 409 conflict resync).
- Hosted by `@shing.wong/sure-wasm-helper` (and packaged for Android via
  `sure-android-helper` in Phase 6B+).
- Zero HTML sinks (`.innerHTML`, etc.) and zero hand-rolled local DOM factories.
