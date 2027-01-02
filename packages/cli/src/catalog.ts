// SPDX-License-Identifier: MIT
// Machine-readable command catalog exposed by help.schema and checked against
// the bundled SKILL.md so the agent documentation cannot drift.

export const CLI_VERSION = "0.1.0-rc.6";
export const PACKAGE_NAME = "@shing.wong/sure-accounting-cli";

import { DRY_RUN_INVENTORY } from "./dry-run-inventory.js";
import type { DryRunMode, PlanMechanism, PlanPrecision } from "./dry-run.js";

export interface CommandInfo {
  summary: string;
  flags: readonly string[];
  defaults?: Record<string, string | boolean>;
  dryRunMode?: DryRunMode;
  planPrecision?: PlanPrecision;
  planMechanism?: PlanMechanism;
  declaredSideEffects?: readonly string[];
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
  "subledgers",
] as const;

const RECORD_FLAGS = [
  "name",
  "email",
  "phone",
  "address",
  "billing-address",
  "terms-days",
  "tax-id",
  "is-1099",
  "default-expense-account",
  "doc-type",
  "number",
  "contact-type",
  "contact-id",
  "customer-id",
  "vendor-id",
  "issue-date",
  "due-date",
  "date",
  "memo",
  "lines",
  "amount",
  "quantity",
  "unit-price",
  "tax-amount",
  "tax-code",
  "cost-center",
  "job",
  "account-id",
  "account",
  "code",
  "expected-version",
  "id",
  "role",
  "actor",
  "created-by",
  "approved-by",
  "posted-by",
  "invoice-id",
  "payment-date",
  "method",
  "reference",
  "bank-account",
  "batch-date",
  "items",
  "invoice-ids",
  "budget-id",
  "fiscal-year",
  "year",
  "period",
  "statement-id",
  "statement",
  "filename",
  "format",
  "content",
  "file",
  "line-id",
  "split-id",
  "tx-id",
  "session-id",
  "priority",
  "pattern",
  "match-field",
  "rule-id",
  "from-currency",
  "to-currency",
  "base-currency",
  "rate",
  "as-of",
  "settlement-date",
  "settlement-rate",
  "issue-rate",
  "frequency",
  "interval-count",
  "start-date",
  "end-date",
  "day-of-month",
  "template",
  "scheduled-id",
  "proposal-id",
  "question",
  "description",
  "attachment-id",
  "mail-file",
  "from",
  "to",
  "subject",
  "body",
  "currency",
] as const;

const RECORD_BOOL_FLAGS = [
  "include-archived",
  "only-1099",
  "base64",
  "post",
  "mfa-verified",
  "approved",
  "replayed",
  "include-payment-link",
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
    flags: ["data-dir", "db", "engine", "dry-run", ...SCHEMA_FLAGS],
    defaults: { engine: "sqlite", profile: "simple" },
  },
  "db.status": {
    summary: "Report database engine, schema version and expected tables for the selected modules.",
    flags: ["data-dir", "db", "engine", "profile", "modules"],
  },
  "demo.status": {
    summary: "Report whether the synthetic Example Company demo/training company is installed, seeded, safe and WORM-disabled.",
    flags: [...DB_FLAGS],
  },
  "demo.create": {
    summary: "Create the synthetic Example Company (Demo & Training) dataset idempotently, adding only multi-company/subledgers/advanced-gl/ai modules (never auth or worm).",
    flags: [...DB_FLAGS, "as-of", "assign", "role", "actor"],
  },
  "demo.reset": {
    summary: "Delete and recreate only the synthetic Example Company demo rows with explicit --yes confirmation and deterministic --as-of data.",
    flags: [...DB_FLAGS, "as-of", "assign", "yes", "role", "actor"],
  },
  "demo.remove": {
    summary: "Remove only the synthetic Example Company demo rows (never production companies) with explicit --yes confirmation.",
    flags: [...DB_FLAGS, "yes", "role", "actor"],
  },
  "branding.show": {
    summary: "Show company invoice/credit-note branding with text fallbacks to the company legal name.",
    flags: [...DB_FLAGS],
  },
  "branding.set": {
    summary: "Update company branding text (display/legal name, address, contact, tax id, invoice footer/terms/payment instructions, prefix/pattern, accent color) with optimistic concurrency.",
    flags: [...DB_FLAGS, "display-name", "legal-name", "address", "email", "phone", "website", "tax-id", "footer", "terms", "payment-instructions", "invoice-prefix", "invoice-number-pattern", "color", "expected-version", "role", "actor"],
  },
  "branding.logo": {
    summary: "Upload an inline SVG company logo (file/stdin/base64, <=32 KiB, sanitized by sure-document with alt/monochrome/max-height) with optimistic concurrency.",
    flags: [...DB_FLAGS, "file", "content", "base64", "alt", "max-height", "monochrome", "expected-version", "role", "actor"],
  },
  "branding.clear-logo": {
    summary: "Clear the company logo so invoice documents fall back to the brand wordmark.",
    flags: [...DB_FLAGS, "expected-version", "role", "actor"],
  },
  "company.list": {
    summary: "List active companies (including orphaned book companies and the isDemo flag) available to the session.",
    flags: [...DB_FLAGS],
  },
  "company.create": {
    summary: "Create a company with a validated slug/id, legal name, base currency and fiscal-year start month without overwriting existing companies.",
    flags: [...DB_FLAGS, "id", "slug", "legal-name", "name", "base-currency", "book-name", "fiscal-year-start-month", "role", "actor"],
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
  "journal.update": {
    summary: "Update a draft journal entry (description, date, num, currency, idempotency key, attachments, splits) with period/immutability and optimistic version rules.",
    flags: [...DB_FLAGS, "id", "date", "post-date", "description", "num", "currency", "idempotency-key", "attachments", "splits", "expected-version", "role", "actor"],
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
      "dry-run",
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
    summary: "List journal transactions in the active book with status/date/account/currency/search and cursor filters.",
    flags: [...DB_FLAGS, "status", "from", "to", "to-date", "from-date", "account", "currency", "q", "limit", "cursor"],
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
      "Render a deterministic print-ready GL report (trial-balance, gl-detail, income-statement, balance-sheet, cash-flow, journal-register, worm-certificate, ar-aging, ap-aging, vendor-tax, budget-variance) or a branded invoice document (type invoice with --invoice-id) as sure-document HTML, exact JSON or CSV using closed-grammar E_GUARD checks.",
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
      "budget-id",
      "year",
      "invoice-id",
      "id",
    ],
    defaults: { format: "html" },
  },
  "customer.add": {
    summary: "Create an AR customer in the active book (subledgers module).",
    flags: [...DB_FLAGS, "name", "email", "phone", "address", "billing-address", "terms-days", "tax-id", "currency", "role", "actor"],
  },
  "customer.list": {
    summary: "List AR customers in the active book with optional search, status and cursor pagination.",
    flags: [...DB_FLAGS, "include-archived", "status", "q", "limit", "cursor"],
  },
  "customer.update": {
    summary: "Update an AR customer with optimistic version fencing.",
    flags: [...DB_FLAGS, "id", "name", "email", "phone", "address", "billing-address", "terms-days", "tax-id", "currency", "expected-version", "role", "actor"],
  },
  "customer.archive": {
    summary: "Archive an AR customer with optimistic version fencing.",
    flags: [...DB_FLAGS, "id", "expected-version", "role", "actor"],
  },
  "vendor.add": {
    summary: "Create an AP vendor with optional 1099/tax flags and default expense account.",
    flags: [...DB_FLAGS, "name", "email", "phone", "address", "currency", "terms-days", "tax-id", "is-1099", "default-expense-account", "role", "actor"],
  },
  "vendor.list": {
    summary: "List AP vendors in the active book with search, status, 1099 flag and cursor pagination.",
    flags: [...DB_FLAGS, "include-archived", "only-1099", "status", "q", "limit", "cursor"],
  },
  "vendor.update": {
    summary: "Update an AP vendor (including 1099 status/default expense account) with optimistic version fencing.",
    flags: [...DB_FLAGS, "id", "name", "email", "phone", "address", "terms-days", "tax-id", "is-1099", "default-expense-account", "currency", "expected-version", "role", "actor"],
  },
  "vendor.archive": {
    summary: "Archive an AP vendor with optimistic version fencing.",
    flags: [...DB_FLAGS, "id", "expected-version", "role", "actor"],
  },
  "invoice.create": {
    summary: "Create a draft AR invoice or credit note with exact rational lines, tax and optional dimensions.",
    flags: [...DB_FLAGS, "doc-type", "number", "customer-id", "contact-id", "issue-date", "due-date", "currency", "memo", "lines", "created-by", "idempotency-key", "role", "actor"],
  },
  "invoice.list": {
    summary: "List AR invoices/credit notes in the active book with doc-type/status/contact/date/currency/search and cursor filters.",
    flags: [...DB_FLAGS, "doc-type", "status", "contact-id", "from", "to", "from-date", "to-date", "currency", "q", "limit", "cursor"],
  },
  "invoice.update": {
    summary: "Update a draft AR invoice/credit note header or lines with exact server-side rational recomputation and optimistic version fencing.",
    flags: [...DB_FLAGS, "id", "number", "customer-id", "contact-id", "issue-date", "due-date", "currency", "memo", "lines", "expected-version", "role", "actor"],
  },
  "invoice.get": {
    summary: "Fetch one AR invoice/credit note with exact lines and lifecycle status.",
    flags: [...DB_FLAGS, "id"],
  },
  "invoice.approve": {
    summary: "Approve a draft invoice/credit note with maker-checker separation of duties.",
    flags: [...DB_FLAGS, "id", "approved-by", "expected-version", "role", "actor"],
  },
  "invoice.post": {
    summary: "Post an approved invoice/credit note to the GL (AR control, revenue and tax lines) with WORM seal.",
    flags: [...DB_FLAGS, "id", "posted-by", "ar-account", "tax-account", "role", "actor"],
  },
  "invoice.void": {
    summary: "Void an unposted invoice/credit note; posted documents are immutable.",
    flags: [...DB_FLAGS, "id", "expected-version", "role", "actor"],
  },
  "invoice.email": {
    summary: "Email an approved/posted invoice through an injected/env-gated MailPort (no SMTP duplication).",
    flags: [...DB_FLAGS, "id", "from", "to", "subject", "body", "include-payment-link", "role", "actor", "dry-run"],
  },
  "bill.create": {
    summary: "Create a draft AP bill or bill credit with exact rational lines, tax and optional dimensions.",
    flags: [...DB_FLAGS, "doc-type", "number", "vendor-id", "contact-id", "issue-date", "due-date", "currency", "memo", "lines", "created-by", "idempotency-key", "role", "actor"],
  },
  "bill.list": {
    summary: "List AP bills/bill credits in the active book with doc-type/status/contact/date/currency/search and cursor filters.",
    flags: [...DB_FLAGS, "doc-type", "status", "contact-id", "from", "to", "from-date", "to-date", "currency", "q", "limit", "cursor"],
  },
  "bill.update": {
    summary: "Update a draft AP bill/bill credit header or lines with exact server-side rational recomputation and optimistic version fencing.",
    flags: [...DB_FLAGS, "id", "number", "vendor-id", "contact-id", "issue-date", "due-date", "currency", "memo", "lines", "expected-version", "role", "actor"],
  },
  "bill.approve": {
    summary: "Approve a draft AP bill with maker-checker separation of duties.",
    flags: [...DB_FLAGS, "id", "approved-by", "expected-version", "role", "actor"],
  },
  "bill.post": {
    summary: "Post an approved AP bill to the GL (AP control, expense and tax lines) with WORM seal.",
    flags: [...DB_FLAGS, "id", "posted-by", "ap-account", "tax-account", "role", "actor"],
  },
  "bill.void": {
    summary: "Void an unposted AP bill; posted bills are immutable.",
    flags: [...DB_FLAGS, "id", "expected-version", "role", "actor"],
  },
  "payment.list": {
    summary: "List payment applications in the active book with invoice/batch/date/search and cursor filters.",
    flags: [...DB_FLAGS, "invoice-id", "batch-id", "from-date", "to-date", "from", "to", "q", "limit", "cursor"],
  },
  "payment.apply": {
    summary: "Apply a customer receipt or vendor payment to a posted invoice/bill and post the GL settlement entry.",
    flags: [
      ...DB_FLAGS,
      "invoice-id",
      "payment-date",
      "amount",
      "method",
      "reference",
      "bank-account",
      "idempotency-key",
      "created-by",
      "posted-by",
      "role",
      "actor",
    ],
  },
  "payment-batch.list": {
    summary: "List payment batches in the active book with status/date/search and cursor filters.",
    flags: [...DB_FLAGS, "status", "from-date", "to-date", "from", "to", "q", "limit", "cursor"],
  },
  "payment-batch.get": {
    summary: "Fetch one payment batch with its payment applications.",
    flags: [...DB_FLAGS, "id"],
  },
  "payment-batch.create": {
    summary: "Create a draft payment batch for one or more posted invoices/bills with exact amounts.",
    flags: [...DB_FLAGS, "batch-date", "items", "invoice-ids", "created-by", "memo", "role", "actor"],
  },
  "payment-batch.approve": {
    summary: "Approve a draft payment batch with maker-checker separation of duties.",
    flags: [...DB_FLAGS, "id", "approved-by", "expected-version", "role", "actor"],
  },
  "payment-batch.post": {
    summary: "Post an approved payment batch to the GL and apply its payments to invoices/bills.",
    flags: [...DB_FLAGS, "id", "posted-by", "bank-account", "role", "actor"],
  },
  "bank.import": {
    summary: "Import a bounded OFX/QFX/QBO/QIF/CSV/MT940 bank statement into the active book with SHA-256 provenance.",
    flags: [...DB_FLAGS, "account", "account-id", "file", "format", "filename", "content", "base64", "created-by", "role", "actor"],
  },
  "bank.statement.list": {
    summary: "List imported bank statements with account/status/date/search and cursor filters.",
    flags: [...DB_FLAGS, "account", "account-id", "status", "from", "to", "from-date", "to-date", "q", "limit", "cursor"],
  },
  "bank.statement.get": {
    summary: "Fetch one bank statement with its lines and match state.",
    flags: [...DB_FLAGS, "id"],
  },
  "bank.rule.add": {
    summary: "Create a deterministic bank matching rule (description/reference/fitid substring).",
    flags: [...DB_FLAGS, "name", "pattern", "match-field", "account", "account-id", "memo", "priority", "role", "actor"],
  },
  "bank.rule.list": {
    summary: "List deterministic bank matching rules in the active book.",
    flags: [...DB_FLAGS],
  },
  "bank.match": {
    summary: "Run deterministic rule-based matching of a bank statement against posted bank splits.",
    flags: [...DB_FLAGS, "statement-id", "id", "role", "actor"],
  },
  "bank.reconcile": {
    summary: "Manually reconcile one bank statement line to an exact posted bank split.",
    flags: [...DB_FLAGS, "line-id", "tx-id", "split-id", "role", "actor"],
  },
  "bank.session.start": {
    summary: "Start an exclusive bank reconciliation session for an account/statement.",
    flags: [...DB_FLAGS, "account", "account-id", "statement-id", "started-by", "role", "actor"],
  },
  "bank.session.complete": {
    summary: "Complete and lock a reconciliation session when differences and unmatched lines are zero.",
    flags: [...DB_FLAGS, "session-id", "id", "closed-by", "role", "actor"],
  },
  "fx.rate.set": {
    summary: "Record an exact rational exchange rate in the prices table for a pair and date.",
    flags: [...DB_FLAGS, "from-currency", "to-currency", "rate", "date", "source", "role", "actor"],
  },
  "fx.rate.get": {
    summary: "Resolve the latest exchange rate on/before a date from the prices table (direct or inverse).",
    flags: [...DB_FLAGS, "from-currency", "to-currency", "date"],
  },
  "fx.revalue": {
    summary: "Post unrealized FX revaluation adjustments for foreign-currency monetary accounts at exact rates.",
    flags: [...DB_FLAGS, "as-of", "base-currency", "created-by", "role", "actor"],
  },
  "fx.realized": {
    summary: "Post realized FX gain/loss for a foreign-currency invoice/bill at settlement.",
    flags: [...DB_FLAGS, "invoice-id", "settlement-date", "settlement-rate", "issue-rate", "base-currency", "created-by", "role", "actor"],
  },
  "fx.consolidation": {
    summary: "Translate all account balances into a base currency with explicit rates (multi-currency consolidation).",
    flags: [...DB_FLAGS, "as-of", "base-currency"],
  },
  "dimension.cost-center.add": {
    summary: "Create a cost-center dimension in the active book.",
    flags: [...DB_FLAGS, "code", "name", "parent", "role", "actor"],
  },
  "dimension.cost-center.list": {
    summary: "List cost-center dimensions in the active book.",
    flags: [...DB_FLAGS, "include-archived"],
  },
  "dimension.job.add": {
    summary: "Create a job/project dimension in the active book.",
    flags: [...DB_FLAGS, "code", "name", "customer-id", "role", "actor"],
  },
  "dimension.job.list": {
    summary: "List job/project dimensions in the active book.",
    flags: [...DB_FLAGS],
  },
  "dimension.tag": {
    summary: "Tag a transaction with cost-center and/or job dimension metadata for budget-vs-actual reporting.",
    flags: [...DB_FLAGS, "tx-id", "cost-center", "job", "role", "actor"],
  },
  "budget.create": {
    summary: "Create a budget header for a fiscal year.",
    flags: [...DB_FLAGS, "name", "fiscal-year", "status", "created-by", "role", "actor"],
  },
  "budget.list": {
    summary: "List budgets in the active book, optionally filtered by fiscal year.",
    flags: [...DB_FLAGS, "fiscal-year"],
  },
  "budget.amount.set": {
    summary: "Set an exact rational budget amount for an account/period and optional dimensions.",
    flags: [...DB_FLAGS, "budget-id", "account", "account-id", "period", "amount", "cost-center", "job", "role", "actor"],
  },
  "budget.variance": {
    summary: "Return budget vs actual variance rows and totals (use report budget-variance for sure-document output).",
    flags: [...DB_FLAGS, "budget-id", "from-date", "to-date", "currency"],
  },
  "scheduled.create": {
    summary: "Create a recurring journal template (advanced-gl + subledgers) with exact balanced splits.",
    flags: [...DB_FLAGS, "name", "template", "frequency", "interval-count", "start-date", "end-date", "day-of-month", "created-by", "role", "actor"],
  },
  "scheduled.list": {
    summary: "List recurring journal templates and their next run dates.",
    flags: [...DB_FLAGS, "status"],
  },
  "scheduled.run": {
    summary: "Idempotently execute due recurring journal occurrences up to --as-of through period/WORM gates.",
    flags: [...DB_FLAGS, "as-of", "created-by", "posted-by", "role", "actor"],
  },
  "scheduled.pause": {
    summary: "Pause a recurring journal template.",
    flags: [...DB_FLAGS, "id", "role", "actor"],
  },
  "scheduled.resume": {
    summary: "Resume a paused recurring journal template.",
    flags: [...DB_FLAGS, "id", "role", "actor"],
  },
  "scheduled.runs": {
    summary: "List executed scheduled-run audit rows.",
    flags: [...DB_FLAGS, "scheduled-id"],
  },
  "ai.ingest": {
    summary: "Ingest a receipt/invoice document into a pending draft AI proposal with source SHA-256 and WORM attachment seal.",
    flags: [...DB_FLAGS, "file", "filename", "format", "content", "attachment-id", "mail-file", "created-by", "currency", "role", "actor"],
  },
  "ai.mail.ingest": {
    summary: "Ingest inbound mail attachments (from an offline MailPort fixture file or configured outbox) into pending AI proposals.",
    flags: [...DB_FLAGS, "mail-file", "created-by", "currency", "role", "actor"],
  },
  "ai.categorize": {
    summary: "Propose an account categorization for a description/contact using optional BrainPort memory (draft only).",
    flags: [...DB_FLAGS, "description", "contact-id", "amount", "created-by", "role", "actor"],
  },
  "ai.anomalies": {
    summary: "Scan posted invoices/bills for duplicate-payment anomalies and queue pending proposals.",
    flags: [...DB_FLAGS, "as-of", "created-by", "role", "actor"],
  },
  "ai.proposals": {
    summary: "List AI proposals with status/skill filters.",
    flags: [...DB_FLAGS, "status", "limit"],
  },
  "ai.approve": {
    summary: "Approve a pending AI proposal with MFA-verified human review; optionally create/approve/post the draft bill or invoice.",
    flags: [...DB_FLAGS, "proposal-id", "id", "approved-by", "post", "mfa-verified", "role", "actor"],
  },
  "ai.reject": {
    summary: "Reject a pending AI proposal.",
    flags: [...DB_FLAGS, "proposal-id", "id", "reviewed-by", "role", "actor"],
  },
  "ai.qa": {
    summary: "Answer a natural-language financial question from read-only exact ledger data with citations.",
    flags: [...DB_FLAGS, "question", "role", "actor"],
  },
  "ai.checklist": {
    summary: "Run the read-only month-end close checklist (unposted entries, ledger balance, bank lines, overdue, AI/WORM pending).",
    flags: [...DB_FLAGS, "as-of", "role", "actor"],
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
  "quickbooks.import": {
    summary:
      "Lazily import QuickBooks Desktop IIF or QuickBooks Online CSV/ZIP exports with exact rationals, book-scoped provenance and L1-L4 reconciliation.",
    flags: [
      ...DB_FLAGS,
      "file",
      "format",
      "content",
      "filename",
      "source-id",
      "expected-plan-hash",
      "encoding",
      "role",
      "actor",
    ],
  },
  "quickbooks.export": {
    summary:
      "Lazily export the active book to QuickBooks Desktop IIF, a Sure QBO Accountant Bundle ZIP or individual QBO CSV files with read-only reconciliation.",
    flags: [...DB_FLAGS, "file", "format", "include-non-posted", "as-of"],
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

for (const command of Object.keys(COMMAND_SCHEMA)) {
  const info = COMMAND_SCHEMA[command]!;
  const inv = DRY_RUN_INVENTORY[command];
  if (!inv) throw new Error(`dry-run inventory missing command ${command}`);
  COMMAND_SCHEMA[command] = Object.freeze({
    ...info,
    flags: Object.freeze([...new Set([...info.flags, "dry-run"])]),
    dryRunMode: inv.dryRunMode,
    ...(inv.dryRunMode === "plan_only"
      ? { planPrecision: inv.planPrecision, planMechanism: inv.planMechanism }
      : {}),
    declaredSideEffects: inv.declaredSideEffects,
  });
}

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
