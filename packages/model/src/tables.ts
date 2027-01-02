// SPDX-License-Identifier: MIT
// Clean-room MIT relational model definition. The table specs are the single
// source for DDL rendering (via @shing.wong/sure-store engine contracts),
// SchemaInfo (sure-factor compatible), and the canonical JSON Schemas.

export type CanonicalType = "text" | "bigint" | "integer" | "boolean" | "json" | "timestamp";

export interface ColumnSpec {
  name: string;
  type: CanonicalType;
  nullable?: boolean;
  primaryKey?: boolean;
  unique?: boolean;
  default?: string | number | boolean;
  references?: { table: string; column: string; onDelete?: "CASCADE" | "RESTRICT" | "SET NULL" };
  check?: string;
  enumValues?: string[];
  comment?: string;
  group?: string | null;
}

export interface IndexSpec {
  columns: string[];
  unique?: boolean;
  where?: string;
  name?: string;
  kind?: "btree" | "partial" | "expression" | "fts";
}

export interface ForeignKeySpec {
  name?: string;
  columns: string[];
  references: { table: string; columns: string[] };
  onDelete?: "CASCADE" | "RESTRICT" | "SET NULL";
}

export interface UniqueConstraintSpec {
  name?: string;
  columns: string[];
}

export type CheckSpec =
  | string
  | Readonly<{
      sqlite?: string;
      turso?: string;
      postgres?: string;
      sql?: string;
    }>;

export interface TableSpec {
  name: string;
  module: ModuleName;
  columns: ColumnSpec[];
  primaryKey?: string[];
  indexes?: IndexSpec[];
  description: string;
  foreignKeys?: readonly ForeignKeySpec[];
  uniqueConstraints?: readonly UniqueConstraintSpec[];
  checks?: readonly CheckSpec[];
}

export type ModuleName = "core" | "multi-company" | "auth" | "worm" | "advanced-gl" | "ai" | "subledgers";

export const CORE_MODULES: readonly ModuleName[] = ["core"];

export const ALL_MODULES: readonly ModuleName[] = [
  "core",
  "multi-company",
  "auth",
  "worm",
  "advanced-gl",
  "ai",
  "subledgers",
];

export const SCHEMA_VERSION = 1;

const nowColumns = (): ColumnSpec[] => [
  { name: "created_at", type: "text", comment: "UTC ISO-8601 timestamp" },
  { name: "updated_at", type: "text", comment: "UTC ISO-8601 timestamp" },
];

const versionColumn = (): ColumnSpec => ({
  name: "version",
  type: "integer",
  default: 1,
  comment: "Optimistic concurrency version stamp",
});

const T = (name: string, extra: Partial<ColumnSpec> = {}): ColumnSpec => ({
  name,
  type: "text",
  ...extra,
});
const BIG = (name: string, extra: Partial<ColumnSpec> = {}): ColumnSpec => ({
  name,
  type: "bigint",
  ...extra,
});
const INT = (name: string, extra: Partial<ColumnSpec> = {}): ColumnSpec => ({
  name,
  type: "integer",
  ...extra,
});
const BOOL = (name: string, extra: Partial<ColumnSpec> = {}): ColumnSpec => ({
  name,
  type: "boolean",
  ...extra,
});
const JSONT = (name: string, extra: Partial<ColumnSpec> = {}): ColumnSpec => ({
  name,
  type: "json",
  ...extra,
});
const PK = (): ColumnSpec => ({ name: "id", type: "text", primaryKey: true });

export const TABLES: readonly TableSpec[] = [
  // ------------------------------------------------------------------ core
  {
    name: "books",
    module: "core",
    description: "Accounting books; one default book in simple mode.",
    columns: [
      PK(),
      T("company_id", { default: "default", comment: "Implicit tenant id; companies table is opt-in" }),
      T("name"),
      T("root_account_id", { nullable: true }),
      T("root_template_id", { nullable: true }),
      BIG("worm_seq_no", { default: 0 }),
      T("worm_head_hash", { default: "0000000000000000000000000000000000000000000000000000000000000000" }),
      versionColumn(),
      ...nowColumns(),
    ],
    indexes: [{ columns: ["company_id"] }],
  },
  {
    name: "commodities",
    module: "core",
    description: "Currencies, securities and other commodities.",
    columns: [
      PK(),
      T("company_id", { default: "default" }),
      T("namespace"),
      T("mnemonic"),
      T("fullname", { nullable: true }),
      T("cusip", { nullable: true }),
      BIG("fraction", { default: 100 }),
      BOOL("quote_flag", { default: false }),
      T("quote_source", { nullable: true }),
      versionColumn(),
    ],
    indexes: [{ columns: ["company_id", "namespace", "mnemonic"], unique: true }],
  },
  {
    name: "accounts",
    module: "core",
    description: "Hierarchical chart of accounts.",
    columns: [
      PK(),
      T("company_id", { default: "default" }),
      T("book_id", { references: { table: "books", column: "id" } }),
      T("code", { nullable: true }),
      T("name"),
      T("account_type", {
        enumValues: [
          "ROOT",
          "ASSET",
          "BANK",
          "CASH",
          "RECEIVABLE",
          "LIABILITY",
          "CREDIT",
          "PAYABLE",
          "EQUITY",
          "INCOME",
          "EXPENSE",
          "TRADING",
        ],
      }),
      T("commodity_id", { references: { table: "commodities", column: "id" } }),
      BIG("commodity_scu", { default: 100 }),
      BOOL("non_std_scu", { default: false }),
      T("parent_id", { nullable: true, references: { table: "accounts", column: "id" } }),
      T("description", { nullable: true }),
      BOOL("hidden", { default: false }),
      BOOL("placeholder", { default: false, comment: "Placeholder accounts cannot accept direct splits" }),
      T("normal_balance", { enumValues: ["DEBIT", "CREDIT"] }),
      BOOL("archived", { default: false }),
      versionColumn(),
      ...nowColumns(),
    ],
    indexes: [
      { columns: ["book_id", "code"], unique: true, where: "code IS NOT NULL", kind: "partial" },
      { columns: ["book_id", "parent_id"] },
    ],
  },
  {
    name: "accounting_periods",
    module: "core",
    description: "Accounting periods and close state.",
    columns: [
      PK(),
      T("company_id", { default: "default" }),
      T("book_id", { references: { table: "books", column: "id" } }),
      T("name"),
      T("start_date"),
      T("end_date"),
      T("status", { enumValues: ["open", "soft_closed", "hard_closed"], default: "open" }),
      T("closed_by", { nullable: true }),
      T("closed_at", { nullable: true }),
      T("closing_tx_id", { nullable: true }),
      versionColumn(),
    ],
    indexes: [
      { columns: ["book_id", "name"], unique: true },
      { columns: ["book_id", "start_date", "end_date"] },
    ],
  },
  {
    name: "transactions",
    module: "core",
    description: "Double-entry transaction headers.",
    columns: [
      PK(),
      T("company_id", { default: "default" }),
      T("book_id", { references: { table: "books", column: "id" } }),
      T("currency_id", { references: { table: "commodities", column: "id" } }),
      T("num", { nullable: true }),
      T("post_date"),
      T("enter_date"),
      T("description", { nullable: true }),
      T("status", {
        enumValues: [
          "draft",
          "pending_approval",
          "posting_pending_worm",
          "posted",
          "reversed",
          "voided",
        ],
        default: "draft",
      }),
      T("idempotency_key", { nullable: true }),
      T("reverses_tx_id", { nullable: true, references: { table: "transactions", column: "id" } }),
      T("created_by", { nullable: true }),
      T("last_edited_by", { nullable: true }),
      T("approved_by", { nullable: true }),
      T("posted_by", { nullable: true }),
      T("posted_at", { nullable: true }),
      T("period_id", { nullable: true }),
      versionColumn(),
      ...nowColumns(),
    ],
    indexes: [
      { columns: ["book_id", "idempotency_key"], unique: true, where: "idempotency_key IS NOT NULL", kind: "partial" },
      { columns: ["book_id", "post_date"] },
      { columns: ["book_id", "status"] },
      {
        columns: ["book_id", "reverses_tx_id"],
        unique: true,
        where: "reverses_tx_id IS NOT NULL AND status <> 'voided'",
        kind: "partial",
      },
    ],
  },
  {
    name: "splits",
    module: "core",
    description: "Balanced debit/credit lines linking transactions and accounts.",
    columns: [
      PK(),
      T("company_id", { default: "default" }),
      T("tx_id", { references: { table: "transactions", column: "id" } }),
      T("account_id", { references: { table: "accounts", column: "id" } }),
      T("memo", { nullable: true }),
      T("action", { nullable: true }),
      T("reconcile_state", { default: "n" }),
      T("reconcile_date", { nullable: true }),
      BIG("value_num"),
      BIG("value_denom", { check: "value_denom > 0" }),
      BIG("quantity_num"),
      BIG("quantity_denom", { check: "quantity_denom > 0" }),
      T("lot_id", { nullable: true }),
      INT("line_order", { default: 0 }),
    ],
    indexes: [
      { columns: ["tx_id"] },
      { columns: ["account_id"] },
    ],
  },
  {
    name: "metadata_slots",
    module: "core",
    description: "Extensible typed metadata attached to any object.",
    columns: [
      PK(),
      T("company_id", { default: "default" }),
      T("obj_type"),
      T("obj_id"),
      T("slot_key"),
      T("slot_type", { enumValues: ["integer", "numeric", "string", "timestamp", "json", "guid"] }),
      BIG("int_val", { nullable: true }),
      BIG("num_val", { nullable: true }),
      BIG("denom_val", { nullable: true }),
      T("string_val", { nullable: true }),
      JSONT("json_val", { nullable: true }),
      T("guid_val", { nullable: true }),
    ],
    indexes: [{ columns: ["obj_type", "obj_id", "slot_key"], unique: true }],
  },

  // ---------------------------------------------------------- multi-company
  {
    name: "companies",
    module: "multi-company",
    description: "Opt-in multi-company tenant record.",
    columns: [
      PK(),
      T("slug", { unique: true }),
      T("legal_name"),
      T("tax_id_encrypted", { nullable: true }),
      T("base_currency_code"),
      INT("fiscal_year_start_month", { default: 1 }),
      T("mfa_policy", { default: "off", enumValues: ["off", "optional", "required-admin", "required-all"] }),
      BIG("sod_threshold_num", { default: 0 }),
      BIG("sod_threshold_denom", { default: 1 }),
      BOOL("worm_enabled", { default: false }),
      T("worm_mode", { default: "outbox", enumValues: ["strict", "outbox"] }),
      T("worm_bucket", { nullable: true }),
      T("worm_prefix", { nullable: true }),
      T("worm_lock_mode", { nullable: true }),
      INT("worm_retention_days", { nullable: true }),
      JSONT("worm_backup_policy_json", { nullable: true }),
      T("status", { default: "active", enumValues: ["active", "archived"] }),
      BOOL("is_demo", { default: false, comment: "Reserved synthetic demo/training company marker" }),
      JSONT("enabled_modules_json", {
        nullable: true,
        comment: "Per-company optional module enablement (fail-closed when NULL or omitted)",
      }),
      versionColumn(),
      ...nowColumns(),
    ],
  },

  // ------------------------------------------------------------------ auth
  {
    name: "users",
    module: "auth",
    description: "Opt-in local users.",
    columns: [
      PK(),
      T("email", { unique: true }),
      T("display_name"),
      T("password_hash"),
      BOOL("is_system_admin", { default: false }),
      T("status", { default: "active", enumValues: ["active", "locked", "disabled"] }),
      versionColumn(),
      ...nowColumns(),
    ],
  },
  {
    name: "user_mfa",
    module: "auth",
    description: "Opt-in TOTP MFA enrollment per user.",
    columns: [
      T("user_id", { primaryKey: true, references: { table: "users", column: "id" } }),
      BOOL("enabled", { default: false }),
      T("totp_secret_encrypted", { nullable: true }),
      JSONT("recovery_codes_hash_json", { nullable: true }),
      T("enrolled_at", { nullable: true }),
      T("last_verified_at", { nullable: true }),
    ],
  },
  {
    name: "company_memberships",
    module: "auth",
    description: "Company-scoped role assignments.",
    columns: [
      PK(),
      T("company_id"),
      // Identity ids may come from sure-state's SimpleAuth or an external IdP,
      // so this is deliberately not a hard FK to the local users table.
      T("user_id"),
      T("role", {
        check: "length(role) >= 2 AND length(role) <= 64",
        comment: "Core or vertical role id; full identifier pattern validated by auth policy",
      }),
      T("vertical_id", { nullable: true, comment: "NULL for core roles; manifest id for vertical roles" }),
      T("assigned_by", { nullable: true }),
      T("revoked_at", { nullable: true }),
      T("revoked_by", { nullable: true }),
      JSONT("policy_json", { nullable: true }),
      versionColumn(),
      T("created_at"),
    ],
    indexes: [
      { columns: ["company_id", "user_id", "role"], unique: true },
      { columns: ["company_id", "user_id", "vertical_id"] },
    ],
  },
  {
    name: "user_role_scopes",
    module: "auth",
    description: "Assignment-level vertical row scopes (bound to company_memberships.id).",
    columns: [
      PK(),
      T("membership_id", { references: { table: "company_memberships", column: "id", onDelete: "CASCADE" } }),
      T("company_id"),
      T("user_id"),
      T("vertical_id"),
      T("scope_key"),
      T("scope_value"),
      T("created_by", { nullable: true }),
      T("created_at"),
    ],
    indexes: [
      { columns: ["membership_id", "scope_key", "scope_value"], unique: true },
      { columns: ["company_id", "user_id", "vertical_id", "membership_id"] },
    ],
  },
  {
    name: "vertical_schema_migrations",
    module: "auth",
    description: "Host-owned vertical schema migration registry with checksums.",
    columns: [
      T("vertical_id"),
      INT("schema_version"),
      T("checksum_sha256"),
      T("applied_at"),
      T("app_version"),
    ],
    primaryKey: ["vertical_id", "schema_version"],
  },
  {
    name: "vertical_public_rate_limits",
    module: "auth",
    description: "Host-owned public-route rate limit buckets across engines.",
    columns: [
      T("bucket_key", { primaryKey: true }),
      T("vertical_id"),
      T("window_start"),
      INT("hit_count"),
      T("expires_at"),
    ],
    indexes: [{ columns: ["expires_at"] }, { columns: ["vertical_id", "expires_at"] }],
  },
  {
    name: "vertical_public_nonces",
    module: "auth",
    description: "Host-owned public-route replay/duplicate nonce hashes.",
    columns: [
      T("nonce_hash", { primaryKey: true }),
      T("vertical_id"),
      T("expires_at"),
    ],
    indexes: [{ columns: ["expires_at"] }],
  },
  {
    name: "sso_replay_cache",
    module: "auth",
    description: "Host-owned SSO assertion jti and signed callback nonce replay cache.",
    columns: [
      T("jti", { primaryKey: true }),
      T("issuer"),
      T("audience"),
      T("expires_at"),
      T("consumed_at"),
    ],
    indexes: [{ columns: ["expires_at"] }],
  },
  {
    name: "sso_exchange_codes",
    module: "auth",
    description: "Short-lived single-use backend SSO code exchanges (never placed in URLs).",
    columns: [
      T("code_hash", { primaryKey: true }),
      T("vertical_id"),
      T("company_id"),
      T("user_id"),
      T("assertion_jws"),
      T("expires_at"),
      T("consumed_at", { nullable: true }),
      T("created_at"),
    ],
    indexes: [
      { columns: ["expires_at"] },
      { columns: ["company_id", "user_id", "vertical_id"] },
    ],
  },
  {
    name: "sso_revocation_outbox",
    module: "auth",
    description: "Durable Ed25519-signed push revocation callback outbox and retry queue.",
    columns: [
      PK(),
      T("company_id"),
      T("user_id"),
      T("vertical_id", { nullable: true }),
      T("target_url"),
      T("event_type", { enumValues: ["user.revoked", "role.revoked", "session.revoked"] }),
      JSONT("payload_json"),
      T("status", { default: "pending", enumValues: ["pending", "sending", "delivered", "failed", "dead_letter"] }),
      INT("attempts", { default: 0 }),
      T("next_attempt_at"),
      T("lease_owner", { nullable: true }),
      T("lease_expires_at", { nullable: true }),
      T("last_error", { nullable: true }),
      T("delivered_at", { nullable: true }),
      T("created_at"),
      T("updated_at"),
    ],
    indexes: [
      { columns: ["status", "next_attempt_at"] },
      { columns: ["status", "lease_expires_at"] },
      { columns: ["company_id", "user_id"] },
    ],
  },
  {
    name: "service_principals",
    module: "auth",
    description: "Company-scoped non-interactive service principals for Mode B GL posting.",
    columns: [
      PK(),
      T("company_id"),
      T("name"),
      T("key_id"),
      T("secret_hash"),
      JSONT("allowed_vertical_ids_json"),
      T("status", { default: "active", enumValues: ["active", "revoked"] }),
      T("rotated_from_id", { nullable: true }),
      T("expires_at", { nullable: true }),
      T("created_by", { nullable: true }),
      T("created_at"),
      T("revoked_at", { nullable: true }),
      T("revoked_by", { nullable: true }),
    ],
    indexes: [
      { columns: ["company_id", "status"] },
      { columns: ["key_id"], unique: true },
    ],
  },
  {
    name: "service_journal_postings",
    module: "auth",
    description: "Ledger-side 1-to-1 identity record linking vertical source events to posted GL transactions.",
    columns: [
      PK(),
      T("company_id"),
      T("book_id"),
      T("vertical_id"),
      T("source_event_id"),
      T("idempotency_key"),
      T("payload_sha256"),
      T("transaction_id", { references: { table: "transactions", column: "id" } }),
      T("service_principal_id", { nullable: true }),
      T("worm_entry_hash", { nullable: true }),
      T("created_at"),
    ],
    indexes: [
      { columns: ["company_id", "book_id", "idempotency_key"], unique: true },
      { columns: ["company_id", "book_id", "vertical_id", "source_event_id"], unique: true },
      { columns: ["company_id", "book_id", "vertical_id", "created_at"] },
      { columns: ["transaction_id"] },
    ],
  },
  {
    name: "vertical_accounting_outbox",
    module: "auth",
    description: "Durable transactional outbox and crash-recovery queue for Mode B vertical GL delivery.",
    columns: [
      PK(),
      T("company_id"),
      T("book_id"),
      T("vertical_id"),
      T("source_event_id"),
      T("idempotency_key"),
      T("payload_sha256"),
      JSONT("payload_json"),
      T("status", { default: "pending", enumValues: ["pending", "sending", "posted", "failed", "dead_letter"] }),
      INT("attempts", { default: 0 }),
      T("next_attempt_at"),
      T("lease_owner", { nullable: true }),
      T("lease_expires_at", { nullable: true }),
      T("remote_tx_id", { nullable: true }),
      T("last_error_code", { nullable: true }),
      T("last_error_message", { nullable: true }),
      T("posted_at", { nullable: true }),
      T("created_at"),
      T("updated_at"),
    ],
    indexes: [
      { columns: ["company_id", "book_id", "idempotency_key"], unique: true },
      { columns: ["company_id", "book_id", "vertical_id", "source_event_id"], unique: true },
      { columns: ["status", "next_attempt_at"] },
      { columns: ["status", "lease_expires_at"] },
      { columns: ["company_id", "book_id", "vertical_id", "status"] },
    ],
  },
  {
    name: "sure_state_sessions",
    module: "auth",
    description: "Hashed session tokens persisted by sure-state@0.2.0 (no shadow table).",
    columns: [
      T("token_hash", { primaryKey: true }),
      T("session_json"),
      T("identity_id"),
      BIG("expires_at"),
    ],
    indexes: [{ columns: ["expires_at"], name: "sure_state_sessions_expires_idx" }],
  },
  {
    name: "sure_state_leases",
    module: "auth",
    description: "Portable resource leases persisted by sure-state@0.2.0 (no shadow table).",
    columns: [
      T("lock_key", { primaryKey: true }),
      T("owner_id"),
      BIG("fence_token"),
      BIG("acquired_at"),
      BIG("expires_at"),
    ],
    indexes: [{ columns: ["expires_at"], name: "sure_state_leases_expires_idx" }],
  },
  {
    name: "audit_events",
    module: "auth",
    description: "Append-only audit log with a hash chain.",
    columns: [
      PK(),
      T("company_id"),
      T("actor_user_id", { nullable: true }),
      T("actor_role", { nullable: true }),
      T("event_type"),
      T("obj_type", { nullable: true }),
      T("obj_id", { nullable: true }),
      JSONT("summary_json", { nullable: true }),
      T("prev_audit_hash", { nullable: true }),
      T("audit_hash"),
      T("created_at"),
    ],
    indexes: [{ columns: ["company_id", "created_at"] }],
  },

  // ------------------------------------------------------------------ worm
  {
    name: "worm_backup_epochs",
    module: "worm",
    description: "Epoch-pinned backup retention windows.",
    columns: [
      PK(),
      T("epoch_key", { unique: true }),
      T("db_engine"),
      T("s3_bucket", { nullable: true }),
      T("s3_prefix", { nullable: true }),
      T("retention_mode", { nullable: true }),
      T("retain_until", { nullable: true }),
      T("created_at"),
    ],
  },
  {
    name: "worm_backup_manifests",
    module: "worm",
    description: "Signed backup manifests anchored to the WORM chain head.",
    columns: [
      PK(),
      T("epoch_id", { references: { table: "worm_backup_epochs", column: "id" } }),
      T("snapshot_kind", { enumValues: ["full", "incremental"] }),
      INT("schema_version"),
      JSONT("worm_head_seq_json", { nullable: true }),
      INT("chunk_count"),
      INT("uploaded_chunk_count"),
      T("plaintext_sha256"),
      T("ciphertext_sha256"),
      T("s3_manifest_key", { nullable: true }),
      T("s3_version_id", { nullable: true }),
      JSONT("signatures_json", { nullable: true }),
      T("retain_until", { nullable: true }),
      T("status"),
      T("created_at"),
      T("verified_at", { nullable: true }),
    ],
    indexes: [{ columns: ["epoch_id"] }],
  },
  {
    name: "worm_archives",
    module: "worm",
    description: "Immutable WORM chain entries and S3 retention receipts.",
    columns: [
      PK(),
      T("company_id", { default: "default" }),
      T("book_id"),
      BIG("seq_no"),
      T("event_type"),
      T("obj_id", { nullable: true }),
      T("payload_sha256"),
      T("prev_entry_hash", { nullable: true }),
      T("entry_hash"),
      T("occurred_at", { nullable: true }),
      JSONT("entry_json", { nullable: true }),
      JSONT("signatures_json", { nullable: true }),
      T("s3_bucket", { nullable: true }),
      T("s3_key", { nullable: true }),
      T("s3_version_id", { nullable: true }),
      T("s3_etag", { nullable: true }),
      T("s3_last_modified", { nullable: true }),
      T("retention_mode", { nullable: true }),
      T("retain_until", { nullable: true }),
      T("status", { enumValues: ["pending", "archived", "verified", "failed"], default: "pending" }),
      T("last_error", { nullable: true }),
      T("archived_at", { nullable: true }),
      T("verified_at", { nullable: true }),
    ],
    indexes: [
      { columns: ["book_id", "seq_no"], unique: true },
      { columns: ["status"] },
    ],
  },
  {
    name: "attachments",
    module: "worm",
    description: "Content-addressed attachments linked to ledger objects.",
    columns: [
      PK(),
      T("company_id", { default: "default" }),
      T("obj_type"),
      T("obj_id"),
      T("filename"),
      T("mime_type"),
      BIG("byte_size"),
      T("sha256"),
      T("storage_uri", { nullable: true }),
      T("worm_key", { nullable: true }),
      T("source", { enumValues: ["upload", "mail", "cli"] }),
      T("created_by", { nullable: true }),
      T("created_at"),
    ],
    indexes: [
      { columns: ["obj_type", "obj_id"] },
      { columns: ["company_id", "sha256"] },
    ],
  },

  // ----------------------------------------------------------- advanced-gl
  {
    name: "prices",
    module: "advanced-gl",
    description: "Commodity price quotes as exact rationals.",
    columns: [
      PK(),
      T("company_id", { default: "default" }),
      T("commodity_id", { references: { table: "commodities", column: "id" } }),
      T("currency_id", { references: { table: "commodities", column: "id" } }),
      T("price_date"),
      T("source", { nullable: true }),
      T("type", { enumValues: ["bid", "ask", "last", "nav", "transaction"], default: "last" }),
      BIG("value_num"),
      BIG("value_denom", { check: "value_denom > 0" }),
      T("created_at"),
    ],
    indexes: [{ columns: ["commodity_id", "price_date"] }],
  },
  {
    name: "lots",
    module: "advanced-gl",
    description: "Lots for cost basis tracking.",
    columns: [
      PK(),
      T("company_id", { default: "default" }),
      T("account_id", { references: { table: "accounts", column: "id" } }),
      BOOL("is_closed", { default: false }),
      T("title", { nullable: true }),
      T("notes", { nullable: true }),
      versionColumn(),
    ],
    indexes: [{ columns: ["account_id"] }],
  },
  {
    name: "scheduled_transactions",
    module: "advanced-gl",
    description: "Recurring transaction templates.",
    columns: [
      PK(),
      T("company_id", { default: "default" }),
      T("book_id", { references: { table: "books", column: "id" } }),
      T("name"),
      JSONT("template_json"),
      T("next_date", { nullable: true }),
      T("status", { default: "active", enumValues: ["active", "paused", "ended"] }),
      versionColumn(),
      ...nowColumns(),
    ],
  },
  {
    name: "recurrences",
    module: "advanced-gl",
    description: "Scheduling rules for recurring transactions.",
    columns: [
      PK(),
      T("scheduled_tx_id", {
        comment: "Template id in scheduled_transactions (advanced-gl module)",
        references: { table: "scheduled_transactions", column: "id" },
      }),
      T("frequency"),
      INT("interval_count", { default: 1 }),
      INT("day_of_month", { nullable: true }),
      T("start_date"),
      T("end_date", { nullable: true }),
      T("next_run_date", { nullable: true }),
      versionColumn(),
    ],
    indexes: [{ columns: ["scheduled_tx_id"] }],
  },

  // -------------------------------------------------------------------- ai
  {
    name: "ai_proposals",
    module: "ai",
    description: "Draft-first AI proposals awaiting human approval.",
    columns: [
      PK(),
      T("company_id", { default: "default" }),
      T("book_id", { nullable: true, references: { table: "books", column: "id" } }),
      T("skill_name"),
      T("source_attachment_id", { nullable: true }),
      T("source_mail_id", { nullable: true }),
      BIG("confidence_num", { nullable: true }),
      BIG("confidence_denom", { nullable: true }),
      JSONT("proposed_payload_json"),
      T("status", { default: "pending", enumValues: ["pending", "approved", "rejected", "applied"] }),
      T("reviewed_by", { nullable: true }),
      T("reviewed_at", { nullable: true }),
      T("resulting_tx_id", { nullable: true }),
      T("resulting_invoice_id", { nullable: true }),
      T("created_by", { nullable: true }),
      T("created_at"),
    ],
    indexes: [
      { columns: ["company_id", "status"] },
      { columns: ["company_id", "book_id", "status"] },
    ],
  },

  // ----------------------------------------------------------- subledgers
  {
    name: "company_branding",
    module: "subledgers",
    description: "Company-scoped invoice/credit-note branding, footer/terms and sanitized inline SVG logo.",
    columns: [
      PK(),
      T("company_id", { default: "default" }),
      T("display_name", { nullable: true }),
      T("legal_name", { nullable: true }),
      JSONT("address_lines", { nullable: true }),
      T("email", { nullable: true }),
      T("phone", { nullable: true }),
      T("website", { nullable: true }),
      T("tax_id", { nullable: true }),
      T("invoice_footer", { nullable: true }),
      T("invoice_terms", { nullable: true }),
      T("payment_instructions", { nullable: true }),
      T("invoice_prefix", { default: "INV-" }),
      T("invoice_number_pattern", { default: "{prefix}{year}-{seq}" }),
      T("accent_color", { default: "#1f5f8b" }),
      T("logo_svg", { nullable: true }),
      T("logo_sha256", { nullable: true }),
      T("logo_alt", { nullable: true }),
      INT("logo_max_height_pt", { default: 48 }),
      BOOL("logo_monochrome", { default: false }),
      versionColumn(),
      ...nowColumns(),
    ],
    indexes: [{ columns: ["company_id"], unique: true }],
  },
  {
    name: "customers",
    module: "subledgers",
    description: "AR customers (clean-room business subledger counterparties).",
    columns: [
      PK(),
      T("company_id", { default: "default" }),
      T("book_id", { references: { table: "books", column: "id" } }),
      T("name"),
      T("email", { nullable: true }),
      T("phone", { nullable: true }),
      T("billing_address", { nullable: true }),
      T("currency_id", { nullable: true, references: { table: "commodities", column: "id" } }),
      INT("terms_days", { default: 30 }),
      T("tax_id", { nullable: true }),
      T("status", { default: "active", enumValues: ["active", "archived"] }),
      versionColumn(),
      ...nowColumns(),
    ],
    indexes: [
      { columns: ["book_id", "name"] },
      { columns: ["company_id", "status"] },
    ],
  },
  {
    name: "vendors",
    module: "subledgers",
    description: "AP vendors and 1099/tax reporting flags.",
    columns: [
      PK(),
      T("company_id", { default: "default" }),
      T("book_id", { references: { table: "books", column: "id" } }),
      T("name"),
      T("email", { nullable: true }),
      T("phone", { nullable: true }),
      T("address", { nullable: true }),
      T("currency_id", { nullable: true, references: { table: "commodities", column: "id" } }),
      INT("terms_days", { default: 30 }),
      BOOL("is_1099", { default: false }),
      T("tax_id", { nullable: true }),
      T("default_expense_account_id", { nullable: true, references: { table: "accounts", column: "id" } }),
      T("status", { default: "active", enumValues: ["active", "archived"] }),
      versionColumn(),
      ...nowColumns(),
    ],
    indexes: [
      { columns: ["book_id", "name"] },
      { columns: ["company_id", "is_1099"] },
    ],
  },
  {
    name: "jobs",
    module: "subledgers",
    description: "Projects/jobs used as an optional dimensional tag on subledger lines.",
    columns: [
      PK(),
      T("company_id", { default: "default" }),
      T("book_id", { references: { table: "books", column: "id" } }),
      T("code"),
      T("name"),
      T("customer_id", { nullable: true, references: { table: "customers", column: "id" } }),
      T("status", { default: "active", enumValues: ["active", "archived"] }),
      versionColumn(),
      ...nowColumns(),
    ],
    indexes: [
      { columns: ["book_id", "code"], unique: true },
    ],
  },
  {
    name: "cost_centers",
    module: "subledgers",
    description: "Department/cost-center dimensions for budgets and subledger lines.",
    columns: [
      PK(),
      T("company_id", { default: "default" }),
      T("book_id", { references: { table: "books", column: "id" } }),
      T("code"),
      T("name"),
      T("parent_id", { nullable: true, references: { table: "cost_centers", column: "id" } }),
      BOOL("archived", { default: false }),
      versionColumn(),
      ...nowColumns(),
    ],
    indexes: [
      { columns: ["book_id", "code"], unique: true },
    ],
  },
  {
    name: "invoices",
    module: "subledgers",
    description: "AR invoices/credit notes and AP bills/credits in one legal-document table.",
    columns: [
      PK(),
      T("company_id", { default: "default" }),
      T("book_id", { references: { table: "books", column: "id" } }),
      T("doc_type", { enumValues: ["invoice", "credit_note", "bill", "bill_credit"] }),
      T("number"),
      T("contact_type", { enumValues: ["customer", "vendor"] }),
      T("contact_id"),
      T("issue_date"),
      T("due_date"),
      T("currency_id", { references: { table: "commodities", column: "id" } }),
      T("memo", { nullable: true }),
      BIG("subtotal_num"),
      BIG("subtotal_denom", { check: "subtotal_denom > 0" }),
      BIG("tax_num", { default: 0 }),
      BIG("tax_denom", { default: 1, check: "tax_denom > 0" }),
      BIG("total_num"),
      BIG("total_denom", { check: "total_denom > 0" }),
      T("status", {
        default: "draft",
        enumValues: ["draft", "pending_approval", "approved", "posted", "paid", "voided"],
      }),
      T("gl_tx_id", { nullable: true }),
      T("created_by", { nullable: true }),
      T("last_edited_by", { nullable: true }),
      T("approved_by", { nullable: true }),
      T("posted_by", { nullable: true }),
      T("posted_at", { nullable: true }),
      T("idempotency_key", { nullable: true }),
      versionColumn(),
      ...nowColumns(),
    ],
    indexes: [
      { columns: ["book_id", "doc_type", "number"], unique: true },
      { columns: ["book_id", "status"] },
      { columns: ["company_id", "contact_id"] },
      { columns: ["book_id", "idempotency_key"], unique: true, where: "idempotency_key IS NOT NULL", kind: "partial" },
    ],
  },
  {
    name: "invoice_entries",
    module: "subledgers",
    description: "AR/AP legal-document lines with exact rational amounts, tax and optional dimensions.",
    columns: [
      PK(),
      T("company_id", { default: "default" }),
      T("invoice_id", { references: { table: "invoices", column: "id" } }),
      INT("line_no", { default: 0 }),
      T("description"),
      T("account_id", { references: { table: "accounts", column: "id" } }),
      BIG("quantity_num", { default: 1 }),
      BIG("quantity_denom", { default: 1, check: "quantity_denom > 0" }),
      BIG("unit_price_num"),
      BIG("unit_price_denom", { check: "unit_price_denom > 0" }),
      BIG("amount_num"),
      BIG("amount_denom", { check: "amount_denom > 0" }),
      T("tax_code", { nullable: true }),
      BIG("tax_amount_num", { default: 0 }),
      BIG("tax_amount_denom", { default: 1, check: "tax_amount_denom > 0" }),
      T("cost_center_id", { nullable: true, references: { table: "cost_centers", column: "id" } }),
      T("job_id", { nullable: true, references: { table: "jobs", column: "id" } }),
    ],
    indexes: [{ columns: ["invoice_id"] }],
  },
  {
    name: "payment_batches",
    module: "subledgers",
    description: "AP/AR payment batches approved before posting to the GL.",
    columns: [
      PK(),
      T("company_id", { default: "default" }),
      T("book_id", { references: { table: "books", column: "id" } }),
      T("batch_date"),
      T("status", { default: "draft", enumValues: ["draft", "approved", "posted", "voided"] }),
      BIG("total_num", { default: 0 }),
      BIG("total_denom", { default: 1, check: "total_denom > 0" }),
      T("gl_tx_id", { nullable: true }),
      T("approved_by", { nullable: true }),
      T("created_by", { nullable: true }),
      T("memo", { nullable: true }),
      versionColumn(),
      ...nowColumns(),
    ],
    indexes: [
      { columns: ["book_id", "status"] },
    ],
  },
  {
    name: "invoice_payments",
    module: "subledgers",
    description: "Payment applications against invoices/bills with optional batch and GL linkage.",
    columns: [
      PK(),
      T("company_id", { default: "default" }),
      T("book_id", { references: { table: "books", column: "id" } }),
      T("invoice_id", { references: { table: "invoices", column: "id" } }),
      T("payment_date"),
      BIG("amount_num"),
      BIG("amount_denom", { check: "amount_denom > 0" }),
      T("method", { nullable: true }),
      T("reference", { nullable: true }),
      T("batch_id", { nullable: true, references: { table: "payment_batches", column: "id" } }),
      T("gl_tx_id", { nullable: true }),
      T("idempotency_key", { nullable: true }),
      T("created_by", { nullable: true }),
      T("created_at"),
    ],
    indexes: [
      { columns: ["invoice_id"] },
      { columns: ["book_id", "idempotency_key"], unique: true, where: "idempotency_key IS NOT NULL", kind: "partial" },
    ],
  },
  {
    name: "payment_allocations",
    module: "subledgers",
    description: "Immutable payment allocation provenance for invoice, credit, direct-sale and reversal entries.",
    columns: [
      PK(),
      T("company_id", { default: "default" }),
      T("book_id", { references: { table: "books", column: "id" } }),
      T("allocation_group_id"),
      INT("allocation_seq", { default: 0 }),
      T("allocation_kind", { enumValues: ["invoice_payment", "unapplied_credit", "direct_sale", "reversal"] }),
      T("invoice_id", { nullable: true, references: { table: "invoices", column: "id" } }),
      T("invoice_payment_id", { nullable: true, references: { table: "invoice_payments", column: "id" } }),
      T("reversal_of_allocation_id", { nullable: true, references: { table: "payment_allocations", column: "id" } }),
      BIG("amount_num"),
      BIG("amount_denom", { check: "amount_denom > 0" }),
      T("currency_id", { nullable: true, references: { table: "commodities", column: "id" } }),
      T("payment_date"),
      T("external_ref", { nullable: true }),
      T("idempotency_key", { nullable: true }),
      T("request_hash", { nullable: true }),
      T("actor_id", { nullable: true }),
      T("gl_tx_id", { nullable: true }),
      T("created_at"),
    ],
    indexes: [
      { columns: ["invoice_id"] },
      { columns: ["allocation_group_id"] },
      {
        columns: ["book_id", "idempotency_key", "allocation_seq"],
        unique: true,
        where: "idempotency_key IS NOT NULL",
        kind: "partial",
      },
      {
        columns: ["company_id", "reversal_of_allocation_id"],
        unique: true,
        where: "reversal_of_allocation_id IS NOT NULL",
        kind: "partial",
      },
    ],
  },
  {
    name: "bank_statements",
    module: "subledgers",
    description: "Imported bank/card statements with source digest and statement lock.",
    columns: [
      PK(),
      T("company_id", { default: "default" }),
      T("book_id", { references: { table: "books", column: "id" } }),
      T("account_id", { references: { table: "accounts", column: "id" } }),
      T("source_format", { enumValues: ["ofx", "qfx", "qbo", "qif", "csv", "mt940"] }),
      T("filename"),
      T("sha256"),
      T("statement_start", { nullable: true }),
      T("statement_end", { nullable: true }),
      BIG("beginning_balance_num", { default: 0 }),
      BIG("beginning_balance_denom", { default: 1, check: "beginning_balance_denom > 0" }),
      BIG("ending_balance_num", { default: 0 }),
      BIG("ending_balance_denom", { default: 1, check: "ending_balance_denom > 0" }),
      T("imported_at"),
      T("imported_by", { nullable: true }),
      T("status", { default: "imported", enumValues: ["imported", "reconciled", "locked"] }),
      versionColumn(),
    ],
    indexes: [
      { columns: ["book_id", "account_id"] },
      { columns: ["company_id", "sha256"] },
      { columns: ["company_id", "book_id", "account_id", "sha256"], unique: true },
    ],
  },
  {
    name: "bank_statement_lines",
    module: "subledgers",
    description: "Bank/card statement transaction lines for rule and manual matching.",
    columns: [
      PK(),
      T("company_id", { default: "default" }),
      T("statement_id", { references: { table: "bank_statements", column: "id" } }),
      INT("line_no", { default: 0 }),
      T("post_date"),
      T("description", { nullable: true }),
      T("reference", { nullable: true }),
      T("fitid", { nullable: true }),
      BIG("amount_num"),
      BIG("amount_denom", { check: "amount_denom > 0" }),
      T("reconcile_state", { default: "unmatched", enumValues: ["unmatched", "matched", "excluded"] }),
      T("matched_tx_id", { nullable: true }),
      T("matched_split_id", { nullable: true }),
      T("rule_id", { nullable: true }),
      T("memo", { nullable: true }),
    ],
    indexes: [
      { columns: ["statement_id", "line_no"] },
      { columns: ["statement_id", "fitid"], unique: true, where: "fitid IS NOT NULL", kind: "partial" },
      {
        columns: ["company_id", "matched_split_id"],
        unique: true,
        where: "matched_split_id IS NOT NULL",
        kind: "partial",
      },
    ],
  },
  {
    name: "bank_rules",
    module: "subledgers",
    description: "Deterministic rule-based bank line match/categorization rules.",
    columns: [
      PK(),
      T("company_id", { default: "default" }),
      T("book_id", { references: { table: "books", column: "id" } }),
      T("name"),
      T("pattern"),
      T("match_field", { default: "description", enumValues: ["description", "memo", "reference", "fitid"] }),
      T("account_id", { nullable: true, references: { table: "accounts", column: "id" } }),
      T("memo", { nullable: true }),
      INT("priority", { default: 100 }),
      BOOL("active", { default: true }),
      versionColumn(),
      ...nowColumns(),
    ],
    indexes: [{ columns: ["book_id", "priority"] }],
  },
  {
    name: "reconciliation_sessions",
    module: "subledgers",
    description: "Bank reconciliation sessions with statement lock and ownership.",
    columns: [
      PK(),
      T("company_id", { default: "default" }),
      T("book_id", { references: { table: "books", column: "id" } }),
      T("account_id", { references: { table: "accounts", column: "id" } }),
      T("statement_id", { nullable: true, references: { table: "bank_statements", column: "id" } }),
      T("status", { default: "open", enumValues: ["open", "locked", "completed"] }),
      T("started_by", { nullable: true }),
      T("started_at"),
      T("closed_by", { nullable: true }),
      T("closed_at", { nullable: true }),
      BIG("difference_num", { default: 0 }),
      BIG("difference_denom", { default: 1, check: "difference_denom > 0" }),
      versionColumn(),
    ],
    indexes: [
      { columns: ["book_id", "account_id"] },
      {
        columns: ["book_id", "account_id"],
        unique: true,
        where: "status IN ('open', 'locked')",
        kind: "partial",
      },
    ],
  },
  {
    name: "budgets",
    module: "subledgers",
    description: "Budget headers for annual/periodic budget-vs-actual reporting.",
    columns: [
      PK(),
      T("company_id", { default: "default" }),
      T("book_id", { references: { table: "books", column: "id" } }),
      T("name"),
      INT("fiscal_year"),
      T("status", { default: "active", enumValues: ["draft", "active", "archived"] }),
      T("created_by", { nullable: true }),
      versionColumn(),
      ...nowColumns(),
    ],
    indexes: [
      { columns: ["book_id", "name"], unique: true },
    ],
  },
  {
    name: "budget_amounts",
    module: "subledgers",
    description: "Budget amounts per account/period with optional cost-center and job dimensions.",
    columns: [
      PK(),
      T("company_id", { default: "default" }),
      T("budget_id", { references: { table: "budgets", column: "id" } }),
      T("account_id", { references: { table: "accounts", column: "id" } }),
      T("period"),
      BIG("amount_num"),
      BIG("amount_denom", { check: "amount_denom > 0" }),
      T("cost_center_id", { nullable: true, references: { table: "cost_centers", column: "id" } }),
      T("job_id", { nullable: true, references: { table: "jobs", column: "id" } }),
    ],
    indexes: [
      { columns: ["budget_id", "account_id", "period"] },
      {
        columns: ["budget_id", "account_id", "period"],
        unique: true,
        where: "cost_center_id IS NULL AND job_id IS NULL",
        kind: "partial",
      },
      {
        columns: ["budget_id", "account_id", "period", "cost_center_id"],
        unique: true,
        where: "cost_center_id IS NOT NULL AND job_id IS NULL",
        kind: "partial",
      },
      {
        columns: ["budget_id", "account_id", "period", "job_id"],
        unique: true,
        where: "cost_center_id IS NULL AND job_id IS NOT NULL",
        kind: "partial",
      },
      {
        columns: ["budget_id", "account_id", "period", "cost_center_id", "job_id"],
        unique: true,
        where: "cost_center_id IS NOT NULL AND job_id IS NOT NULL",
        kind: "partial",
      },
    ],
  },
  {
    name: "scheduled_runs",
    module: "subledgers",
    description: "Idempotent executed runs of recurring journal templates.",
    columns: [
      PK(),
      T("company_id", { default: "default" }),
      T("book_id", { references: { table: "books", column: "id" } }),
      T("scheduled_tx_id", { comment: "Template id in scheduled_transactions (advanced-gl module)" }),
      T("run_date"),
      T("tx_id", { nullable: true }),
      T("status", { default: "posted", enumValues: ["posted", "skipped"] }),
      T("idempotency_key"),
      T("created_at"),
    ],
    indexes: [
      { columns: ["scheduled_tx_id", "run_date"], unique: true },
    ],
  },
];

/** Tables belonging to the minimal default Core GL profile. */
export const CORE_TABLES: readonly TableSpec[] = TABLES.filter((t) => t.module === "core");

export function tablesForModules(modules: readonly ModuleName[]): TableSpec[] {
  const enabled = new Set<ModuleName>(modules);
  return TABLES.filter((table) => enabled.has(table.module));
}

export function resolveModuleSelection(options: {
  profile?: "simple" | "all";
  modules?: readonly string[];
} = {}): ModuleName[] {
  if (options.modules && options.modules.length > 0) {
    const selected = new Set<ModuleName>(["core"]);
    for (const name of options.modules) {
      if (!ALL_MODULES.includes(name as ModuleName)) {
        throw new Error(`unknown schema module "${name}" (known: ${ALL_MODULES.join(", ")})`);
      }
      selected.add(name as ModuleName);
    }
    return ALL_MODULES.filter((module) => selected.has(module));
  }
  if (options.profile === "all") return [...ALL_MODULES];
  return [...CORE_MODULES];
}

export function effectivePrimaryKey(table: TableSpec): string[] {
  if (table.primaryKey && table.primaryKey.length > 0) return [...table.primaryKey];
  return table.columns.filter((c) => c.primaryKey).map((c) => c.name);
}
