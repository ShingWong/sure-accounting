// SPDX-License-Identifier: MIT
// Machine-readable command catalog exposed by help.schema and checked against
// the bundled SKILL.md so the agent documentation cannot drift.

export const CLI_VERSION = "0.1.0-alpha.0";
export const PACKAGE_NAME = "@shing.wong/sure-accounting-cli";

export interface CommandInfo {
  summary: string;
  flags: readonly string[];
  defaults?: Record<string, string | boolean>;
}

const DB_FLAGS = ["data-dir", "db", "engine", "book-id", "company-id"] as const;
const SCHEMA_FLAGS = [
  "profile",
  "modules",
  "multi-company",
  "auth",
  "worm",
  "advanced-gl",
  "ai",
] as const;

export const COMMAND_SCHEMA: Record<string, CommandInfo> = {
  doctor: {
    summary:
      "Check Node version, core.wasm ABI/zero-I/O, sure-store contract, engine availability and (optional) database schema health.",
    flags: ["data-dir", "db", "engine"],
  },
  init: {
    summary:
      "Initialise a book. Default is the minimal 7-table Core GL SQLite profile with no multi-company, WORM, backup, MFA/RBAC or AI ceremony.",
    flags: [
      "data-dir",
      "db",
      "engine",
      "book-name",
      "base-currency",
      "legal-name",
      ...SCHEMA_FLAGS,
    ],
    defaults: { engine: "sqlite", profile: "simple" },
  },
  "db.migrate": {
    summary: "Apply the selected schema modules idempotently to an existing database.",
    flags: ["data-dir", "db", "engine", ...SCHEMA_FLAGS],
    defaults: { engine: "sqlite", profile: "simple" },
  },
  "db.status": {
    summary: "Report database engine, schema version and expected tables for the selected modules.",
    flags: ["data-dir", "db", "engine", "profile", "modules"],
  },
  "coa.list": {
    summary: "List the clean-room MIT sample Chart of Accounts templates available in the catalog.",
    flags: [...DB_FLAGS],
  },
  "coa.apply": {
    summary:
      "Apply a sample COA template idempotently to the active book, creating its hierarchy atomically on SQLite, Turso or PostgreSQL.",
    flags: [...DB_FLAGS, "template", "role", "actor"],
  },
  "account.add": {
    summary:
      "Add a hierarchical account (code, name, account type, optional parent, normal balance, placeholder flag) to the active book.",
    flags: [
      ...DB_FLAGS,
      "code",
      "name",
      "type",
      "parent",
      "description",
      "placeholder",
      "hidden",
      "normal-balance",
      "currency",
      "commodity",
      "scu",
      "non-std-scu",
      "role",
      "actor",
    ],
  },
  "account.list": {
    summary: "List accounts in the active book with optional code, type and archived filters.",
    flags: [...DB_FLAGS, "include-archived", "type", "code"],
  },
  "account.tree": {
    summary: "Return the active book chart of accounts as a parent/child hierarchy tree.",
    flags: [...DB_FLAGS, "include-archived"],
  },
  "account.update": {
    summary:
      "Update mutable account metadata (name, code, type, parent, description, placeholder/hidden/normal balance) with optimistic version fencing.",
    flags: [
      ...DB_FLAGS,
      "id",
      "account",
      "code",
      "name",
      "type",
      "parent",
      "description",
      "placeholder",
      "hidden",
      "normal-balance",
      "expected-version",
      "role",
      "actor",
    ],
  },
  "account.archive": {
    summary: "Archive an account so it can no longer receive new journal splits; historical entries remain intact.",
    flags: [...DB_FLAGS, "id", "account", "expected-version", "role", "actor"],
  },
  "journal.draft": {
    summary:
      "Create a balanced draft journal entry with exact rational multi-split lines, optional idempotency key and multi-currency trading validation.",
    flags: [
      ...DB_FLAGS,
      "id",
      "date",
      "post-date",
      "description",
      "num",
      "currency",
      "idempotency-key",
      "created-by",
      "attachments",
      "splits",
      "role",
      "actor",
    ],
  },
  "journal.approve": {
    summary: "Approve a draft journal entry, moving it to pending_approval without posting it yet.",
    flags: [...DB_FLAGS, "id", "approved-by", "role", "actor", "expected-version"],
  },
  "journal.post": {
    summary:
      "Post a draft journal entry by id or create-and-post an inline balanced entry; enforces closed-period and immutability invariants.",
    flags: [
      ...DB_FLAGS,
      "id",
      "date",
      "post-date",
      "description",
      "num",
      "currency",
      "idempotency-key",
      "created-by",
      "approved-by",
      "posted-by",
      "role",
      "actor",
      "attachments",
      "splits",
      "expected-version",
    ],
  },
  "journal.reverse": {
    summary:
      "Create a linked reversing entry (reverses_tx_id) without mutating or deleting the original posted transaction.",
    flags: [
      ...DB_FLAGS,
      "id",
      "date",
      "post-date",
      "description",
      "num",
      "idempotency-key",
      "created-by",
      "posted-by",
      "role",
      "actor",
    ],
  },
  "journal.void": {
    summary: "Void an unposted draft or pending_approval entry; posted entries must be reversed and return E_TX_IMMUTABLE.",
    flags: [...DB_FLAGS, "id", "actor", "role", "expected-version"],
  },
  "journal.list": {
    summary: "List journal transactions in the active book with optional status, date range and limit filters.",
    flags: [...DB_FLAGS, "status", "from", "to", "limit"],
  },
  "journal.get": {
    summary: "Fetch one journal transaction with its exact rational splits and lifecycle metadata.",
    flags: [...DB_FLAGS, "id"],
  },
  register: {
    summary:
      "Show an account register with exact running balance, optional date range and reconcile-state filters (account id or code as positional or --account).",
    flags: [...DB_FLAGS, "account", "from", "to", "reconcile", "statuses"],
  },
  "trial-balance": {
    summary:
      "Return a trial balance with exact rational debit/credit columns, as-of date filter and a zero-sum balanced proof.",
    flags: [...DB_FLAGS, "as-of", "include-zero", "include-pending", "statuses", "currency", "commodity"],
  },
  report: {
    summary:
      "Render a deterministic print-ready GL report (trial-balance, gl-detail, income-statement, balance-sheet, cash-flow, journal-register, worm-certificate) as sure-document HTML, exact JSON or CSV using closed-grammar E_GUARD checks.",
    flags: [
      ...DB_FLAGS,
      "type",
      "format",
      "out",
      "currency",
      "commodity",
      "as-of",
      "from",
      "to",
      "from-date",
      "to-date",
      "period",
      "basis",
      "comparative",
      "comparative-as-of",
      "comparative-from",
      "comparative-to",
      "fiscal-year-start",
      "include-zero",
      "include-pending",
      "account",
      "accounts",
      "status",
      "statuses",
      "generated-at",
      "title",
    ],
    defaults: { format: "html" },
  },
  "period.list": {
    summary: "List accounting periods and their open, soft_closed or hard_closed status.",
    flags: [...DB_FLAGS],
  },
  "period.open": {
    summary: "Create a new open accounting period (or explicitly reopen an existing closed period with --reopen).",
    flags: [...DB_FLAGS, "id", "name", "start", "end", "reopen", "actor", "role", "expected-version"],
  },
  "period.close": {
    summary:
      "Close an accounting period as hard_closed (default) or soft_closed; soft_closed permits only controller/company_owner adjustments.",
    flags: [...DB_FLAGS, "id", "period", "name", "date", "mode", "status", "actor", "role", "expected-version"],
  },
  "period.soft-close": {
    summary: "Soft-close an accounting period; postings in it require a controller or company_owner role.",
    flags: [...DB_FLAGS, "id", "period", "name", "date", "actor", "role", "expected-version"],
  },
  "period.hard-close": {
    summary: "Hard-close an accounting period; all postings by any role are rejected with E_PERIOD_CLOSED.",
    flags: [...DB_FLAGS, "id", "period", "name", "date", "actor", "role", "expected-version"],
  },
  "period.year-end-close": {
    summary:
      "Close a fiscal period at year-end with generated closing entries that zero income/expense accounts into retained earnings; enforced by period rules and the WORM outbox zero-pending gate.",
    flags: [
      ...DB_FLAGS,
      "id",
      "period",
      "name",
      "date",
      "closing-account",
      "closing-account-id",
      "actor",
      "role",
      "expected-version",
    ],
  },
  "worm.status": {
    summary:
      "Report per-company WORM configuration, backend, chain head, pending outbox count and signing/backup key ids (lazy sure-worm).",
    flags: [...DB_FLAGS],
  },
  "worm.sync": {
    summary:
      "Flush pending/failed WORM outbox entries in seqNo order to S3 Object Lock and promote strict posting_pending_worm transactions to posted.",
    flags: [...DB_FLAGS],
  },
  "worm.verify": {
    summary:
      "Verify the SHA-256 WORM hash chain and hybrid Ed25519 + ML-DSA-65 signatures from S3 only or against the local DB (detects local tampering and missing objects).",
    flags: [...DB_FLAGS, "mode", "s3-only", "full", "check-retention", "check-last-modified"],
  },
  "worm.export-proof": {
    summary:
      "Export a verifiable WORM provenance proof (hybrid signatures, chain link, S3 retention receipt) for a posted/voided transaction GUID.",
    flags: [...DB_FLAGS, "tx-guid", "id"],
  },
  "worm.backup": {
    summary:
      "Create an epoch-pinned chunked encrypted DB backup (AES-256-GCM + X25519 + ML-KEM-768, signed chain-anchored manifest) as full/baseline or incremental.",
    flags: [
      ...DB_FLAGS,
      "mode",
      "granularity",
      "epoch",
      "date",
      "retention-days",
      "chunk-size",
      "backup-id",
      "lock-mode",
    ],
  },
  "worm.keygen-backup": {
    summary:
      "Generate an offline hybrid X25519 + ML-KEM-768 backup key pair into an explicit offline directory (public key only is copied to the live host).",
    flags: ["out-dir", "force"],
  },
  "worm.restore": {
    summary:
      "Restore a signed encrypted DB backup manifest in one step (offline hybrid private key) and optionally replay verified post-snapshot WORM events.",
    flags: [
      ...DB_FLAGS,
      "manifest-id",
      "backup-secret-key",
      "verify-key",
      "replay",
    ],
  },
  "gnucash.import": {
    summary:
      "Lazily import GnuCash XML (.gnucash) or SQLite accounts, commodities, transactions/splits and prices with exact rational validation.",
    flags: [...DB_FLAGS, "file", "format", "dry-run", "role", "actor"],
  },
  "gnucash.export": {
    summary:
      "Lazily export the active book to standard GnuCash XML or SQLite format with exact rational values and GUID mapping.",
    flags: [...DB_FLAGS, "file", "format", "include-non-posted"],
  },
  serve: {
    summary:
      "Start the server-hosted Web UI, JSON API and WebSocket push on a loopback-safe bind using sure-wasm-helper (long-running human command; not available under --agent).",
    flags: [
      "data-dir",
      "db",
      "engine",
      ...SCHEMA_FLAGS,
      "book-name",
      "base-currency",
      "host",
      "port",
      "ui-dir",
      "no-open",
      "allow-remote",
      "secure-cookies",
      "trust-proxy",
    ],
    defaults: { host: "127.0.0.1", port: "0", profile: "simple" },
  },
  "help.schema": {
    summary: "Return this machine-readable command catalog and --agent envelope contract.",
    flags: [],
  },
};

export const AGENT_ENVELOPE = {
  forms: [
    "--agent '<json>'",
    "--agent -",
    "--agent-stdin",
  ],
  request: {
    command: "string (required)",
    args: "object (optional; keys are flags in kebab-case or camelCase)",
  },
  success: "{ ok: true, command, data, meta: { version } }",
  error: "{ ok: false, command, code, error, details, exitCode, meta: { version } }",
  secretFieldsRejectedInArgv: [
    "password",
    "passphrase",
    "token",
    "secretKey",
    "totpSecret",
    "apiKey",
    "secretAccessKey",
    "awsSecretAccessKey",
    "privateKey",
    "signingKey",
    "signingSecretKey",
    "signingPrivateKey",
    "backupPrivateKey",
  ],
  notes: [
    "No interactive prompts; stdout is exactly one JSON object.",
    "Secrets must never travel in argv; pipe the envelope on stdin and use env vars where supported.",
    "Non-zero exit code on error.",
  ],
} as const;

export const EXIT_CODES = {
  0: "success",
  1: "domain, accounting, storage, or runtime error",
  2: "CLI usage, flag, or --agent JSON envelope error",
  3: "authentication, MFA, or authorization/RBAC denial",
  4: "concurrency conflict (409) or active resource lock held by another actor",
} as const;
