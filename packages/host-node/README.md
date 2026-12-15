<!-- SPDX-License-Identifier: MIT -->
# @shing.wong/sure-accounting-host-node

**Status:** Phase 1 skeleton (implementation starts in Phase 3).

Host application layer over `@shing.wong/sure-wasm-helper`,
`@shing.wong/sure-store`, and `@shing.wong/sure-state`:
- Multi-database store (SQLite, Turso, PostgreSQL).
- Multi-company tenancy, hierarchical RBAC, separation of duties, and optional TOTP MFA.
- Three-layer locking (accounting periods, portable lease locks, optimistic row versions).
- Pluggable ports with offline fakes: `WormArchivePort` (S3 Object Lock), `MailPort` (`sure-mail`), `AiProviderPort` (`sure-gentic`), `BrainPort` (Positronic).
- Loopback/server HTTP + WebSocket host.
