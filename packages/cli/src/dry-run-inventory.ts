// SPDX-License-Identifier: MIT
// Audited Stage D0 side-effect inventory. Every entry is derived from handler
// inspection; the source command list must equal Object.keys(COMMAND_SCHEMA).

import type { DryRunMode, PlanMechanism, PlanPrecision } from "./dry-run.js";

export interface DryRunInventoryEntry {
  readonly command: string;
  readonly dryRunMode: DryRunMode;
  readonly planPrecision?: PlanPrecision;
  readonly planMechanism?: PlanMechanism;
  readonly declaredSideEffects: readonly string[];
  readonly targetTables?: readonly string[];
  readonly justification?: string;
}

export const PF_DRY_RUN_INVENTORY: readonly {
  readonly command: string;
  readonly dryRunMode: DryRunMode;
  readonly planPrecision?: PlanPrecision;
  readonly planMechanism?: PlanMechanism;
  readonly declaredSideEffects: readonly string[];
}[] = Object.freeze([
  { command: "preview", dryRunMode: "preflight", declaredSideEffects: ["http.listen", "filesystem.read"] },
  { command: "schema apply", dryRunMode: "plan_only", planPrecision: "estimated", planMechanism: "pure_plan", declaredSideEffects: ["db.ddl", "db.write"] },
  { command: "demo seed", dryRunMode: "plan_only", planPrecision: "deterministic", planMechanism: "suppressed_exec", declaredSideEffects: ["db.write", "audit.write"] },
  { command: "quote calc", dryRunMode: "read_noop", declaredSideEffects: [] },
  { command: "reconcile", dryRunMode: "read_noop", declaredSideEffects: [] },
  { command: "quote create", dryRunMode: "plan_only", planPrecision: "deterministic", planMechanism: "pure_plan", declaredSideEffects: ["db.write", "audit.write"] },
  { command: "contract create/convert/submit/fund/cancel/payoff", dryRunMode: "plan_only", planPrecision: "estimated", planMechanism: "pure_plan", declaredSideEffects: ["db.write", "audit.write", "worm.archive"] },
  { command: "contract get/list", dryRunMode: "read_noop", declaredSideEffects: [] },
  { command: "payment post/reverse", dryRunMode: "plan_only", planPrecision: "deterministic", planMechanism: "pure_plan", declaredSideEffects: ["db.write", "audit.write", "worm.archive"] },
  { command: "disbursement list", dryRunMode: "read_noop", declaredSideEffects: [] },
  { command: "disbursement approve/pay/void", dryRunMode: "plan_only", planPrecision: "deterministic", planMechanism: "pure_plan", declaredSideEffects: ["db.write", "audit.write", "worm.archive", "external.payment"] },
  { command: "notice issue/render", dryRunMode: "plan_only", planPrecision: "estimated", planMechanism: "pure_plan", declaredSideEffects: ["db.write", "documents.render", "filesystem.write"] },
  { command: "report", dryRunMode: "read_noop", declaredSideEffects: ["documents.render"] },
  { command: "pii rotate", dryRunMode: "plan_only", planPrecision: "estimated", planMechanism: "pure_plan", declaredSideEffects: ["db.write", "filesystem.write", "key.rotate"] },
  { command: "retention redact", dryRunMode: "plan_only", planPrecision: "estimated", planMechanism: "pure_plan", declaredSideEffects: ["db.write", "audit.write"] },
  { command: "license/help/version", dryRunMode: "read_noop", declaredSideEffects: [] },
]);

const readNoop = [
  "doctor", "help.schema", "db.status", "company.list", "branding.show", "coa.list",
  "account.list", "account.tree", "journal.list", "journal.get", "register", "trial-balance",
  "customer.list", "vendor.list", "invoice.list", "invoice.get", "bill.list",
  "payment.list", "payment-batch.list", "payment-batch.get", "bank.statement.list", "bank.statement.get",
  "bank.rule.list", "fx.rate.get", "fx.consolidation", "dimension.cost-center.list", "dimension.job.list",
  "budget.list", "budget.variance", "scheduled.list", "scheduled.runs", "ai.proposals", "period.list",
  "worm.status", "demo.status",
];

const rollbackCoreTables = ["companies", "books", "commodities", "accounts", "transactions", "splits", "accounting_periods", "company_memberships"];
const rollbackSubledgerTables = ["transactions", "splits", "invoices", "invoice_lines", "payments", "payment_allocations", "bank_statement_lines", "fx_rates", "budgets", "scheduled_transactions", "audit_events"];

const rollbackTx: Record<string, readonly string[]> = {
  "company.create": rollbackCoreTables,
  "branding.set": ["companies", "branding", "audit_events"],
  "branding.logo": ["companies", "branding"],
  "branding.clear-logo": ["companies", "branding"],
  "coa.apply": ["accounts", "commodities", "audit_events"],
  "account.add": ["accounts", "audit_events"],
  "account.update": ["accounts", "audit_events"],
  "account.archive": ["accounts", "audit_events"],
  "journal.draft": ["transactions", "splits"],
  "journal.update": ["transactions", "splits"],
  "journal.approve": ["transactions", "splits"],
  "journal.post": ["transactions", "splits", "accounting_periods", "audit_events", "worm_archives"],
  "journal.reverse": ["transactions", "splits", "worm_archives"],
  "journal.void": ["transactions", "splits", "audit_events"],
  "customer.add": ["customers"],
  "customer.update": ["customers"],
  "customer.archive": ["customers"],
  "vendor.add": ["vendors"],
  "vendor.update": ["vendors"],
  "vendor.archive": ["vendors"],
  "invoice.create": ["invoices", "invoice_lines"],
  "invoice.update": ["invoices", "invoice_lines"],
  "invoice.approve": ["invoices"],
  "invoice.post": ["invoices", "transactions", "splits"],
  "invoice.void": ["invoices"],
  "bill.create": ["invoices", "invoice_lines"],
  "bill.update": ["invoices", "invoice_lines"],
  "bill.approve": ["invoices"],
  "bill.post": ["invoices", "transactions", "splits"],
  "bill.void": ["invoices"],
  "payment.apply": rollbackSubledgerTables,
  "payment-batch.create": ["payment_batches", "payment_batch_items"],
  "payment-batch.approve": ["payment_batches"],
  "payment-batch.post": ["payment_batches", "transactions", "splits"],
  "bank.rule.add": ["bank_rules"],
  "bank.match": ["bank_statement_lines"],
  "bank.reconcile": ["bank_statement_lines", "bank_reconciliations"],
  "bank.session.start": ["bank_reconciliation_sessions"],
  "bank.session.complete": ["bank_reconciliation_sessions"],
  "fx.rate.set": ["fx_rates"],
  "fx.revalue": ["transactions", "splits"],
  "fx.realized": ["transactions", "splits", "invoices"],
  "dimension.cost-center.add": ["dimensions"],
  "dimension.job.add": ["dimensions"],
  "dimension.tag": ["dimension_tags"],
  "budget.create": ["budgets"],
  "budget.amount.set": ["budget_amounts"],
  "scheduled.create": ["scheduled_transactions"],
  "scheduled.run": ["scheduled_transactions", "scheduled_runs", "transactions", "splits"],
  "scheduled.pause": ["scheduled_transactions"],
  "scheduled.resume": ["scheduled_transactions"],
  "period.open": ["accounting_periods", "worm_archives"],
  "period.close": ["accounting_periods"],
  "period.soft-close": ["accounting_periods"],
  "period.hard-close": ["accounting_periods"],
  "period.year-end-close": ["accounting_periods", "transactions", "splits", "worm_archives"],
  "ai.approve": ["ai_proposals", "transactions", "splits"],
  "ai.reject": ["ai_proposals"],
};

interface PlanSpec {
  readonly planPrecision: PlanPrecision;
  readonly planMechanism: PlanMechanism;
  readonly declaredSideEffects: readonly string[];
}

const planOnly: Record<string, PlanSpec> = {
  "db.migrate": { planPrecision: "estimated", planMechanism: "pure_plan", declaredSideEffects: ["db.ddl", "filesystem.create"] },
  init: { planPrecision: "estimated", planMechanism: "pure_plan", declaredSideEffects: ["db.ddl", "db.write", "filesystem.create"] },
  "demo.create": { planPrecision: "deterministic", planMechanism: "suppressed_exec", declaredSideEffects: ["db.write", "audit.write"] },
  "demo.reset": { planPrecision: "deterministic", planMechanism: "suppressed_exec", declaredSideEffects: ["db.delete", "db.write", "audit.write"] },
  "demo.remove": { planPrecision: "deterministic", planMechanism: "suppressed_exec", declaredSideEffects: ["db.delete", "audit.write"] },
  "invoice.email": { planPrecision: "estimated", planMechanism: "pure_plan", declaredSideEffects: ["mail.smtp", "worm.archive", "audit.write"] },
  "gnucash.import": { planPrecision: "deterministic", planMechanism: "pure_plan", declaredSideEffects: ["filesystem.read", "db.write", "transactions.import"] },
  "gnucash.export": { planPrecision: "deterministic", planMechanism: "pure_plan", declaredSideEffects: ["filesystem.write", "filesystem.read"] },
  "quickbooks.import": { planPrecision: "deterministic", planMechanism: "pure_plan", declaredSideEffects: ["filesystem.read", "db.write", "transactions.import"] },
  "quickbooks.export": { planPrecision: "deterministic", planMechanism: "pure_plan", declaredSideEffects: ["filesystem.write", "filesystem.read"] },
  "bank.import": { planPrecision: "deterministic", planMechanism: "pure_plan", declaredSideEffects: ["filesystem.read", "db.write"] },
  "worm.sync": { planPrecision: "estimated", planMechanism: "suppressed_exec", declaredSideEffects: ["worm.archive", "s3.write", "db.write"] },
  "worm.verify": { planPrecision: "estimated", planMechanism: "pure_plan", declaredSideEffects: ["s3.read", "worm.verify"] },
  "worm.export-proof": { planPrecision: "estimated", planMechanism: "pure_plan", declaredSideEffects: ["s3.read", "filesystem.write"] },
  "worm.backup": { planPrecision: "estimated", planMechanism: "suppressed_exec", declaredSideEffects: ["filesystem.write", "s3.write", "worm.backup"] },
  "worm.keygen-backup": { planPrecision: "deterministic", planMechanism: "pure_plan", declaredSideEffects: ["filesystem.write", "key.generate"] },
  "worm.restore": { planPrecision: "estimated", planMechanism: "suppressed_exec", declaredSideEffects: ["db.write", "filesystem.read", "worm.restore"] },
  "ai.ingest": { planPrecision: "estimated", planMechanism: "suppressed_exec", declaredSideEffects: ["filesystem.read", "llm.call", "db.write", "worm.archive"] },
  "ai.mail.ingest": { planPrecision: "estimated", planMechanism: "suppressed_exec", declaredSideEffects: ["filesystem.read", "mail.read", "llm.call", "db.write"] },
  "ai.categorize": { planPrecision: "estimated", planMechanism: "suppressed_exec", declaredSideEffects: ["llm.call", "db.write"] },
  "ai.anomalies": { planPrecision: "estimated", planMechanism: "suppressed_exec", declaredSideEffects: ["llm.call", "db.write"] },
  "ai.qa": { planPrecision: "estimated", planMechanism: "suppressed_exec", declaredSideEffects: ["llm.call", "http.call"] },
  "ai.checklist": { planPrecision: "estimated", planMechanism: "pure_plan", declaredSideEffects: ["db.read"] },
};

// Commands whose flags/paths can write output files or read untrusted files.
const planOnlyNames = Object.keys(planOnly);
// `report --out` writes a document file; planner must not write it.
planOnlyNames.push("report");

const entries: Record<string, DryRunInventoryEntry> = {};
for (const command of readNoop) {
  entries[command] = Object.freeze({
    command,
    dryRunMode: "read_noop",
    declaredSideEffects: command === "help.schema" ? [] : command === "doctor" ? ["db.read", "schema.check"] : ["db.read"],
  });
}
const auditWriteCommands = new Set([
  "company.create", "branding.set", "branding.logo", "branding.clear-logo", "coa.apply",
  "account.add", "account.update", "account.archive", "journal.draft", "journal.update", "journal.approve",
  "journal.post", "journal.reverse", "journal.void", "customer.add", "customer.update", "customer.archive",
  "vendor.add", "vendor.update", "vendor.archive", "invoice.create", "invoice.update", "invoice.approve",
  "invoice.post", "invoice.void", "bill.create", "bill.update", "bill.approve", "bill.post", "bill.void",
  "payment.apply", "payment-batch.create", "payment-batch.approve", "payment-batch.post", "bank.rule.add",
  "bank.match", "bank.reconcile", "bank.session.start", "bank.session.complete", "fx.rate.set", "fx.revalue",
  "fx.realized", "dimension.cost-center.add", "dimension.job.add", "dimension.tag", "budget.create",
  "budget.amount.set", "scheduled.create", "scheduled.run", "scheduled.pause", "scheduled.resume",
  "period.open", "period.close", "period.soft-close", "period.hard-close", "period.year-end-close",
  "ai.approve", "ai.reject",
]);
const wormArchiveCommands = new Set([
  "journal.post", "journal.reverse", "invoice.post", "bill.post", "payment.apply", "payment-batch.post",
  "period.open", "period.close", "period.soft-close", "period.hard-close", "period.year-end-close",
  "coa.apply", "company.create", "account.add", "account.update", "account.archive",
]);
for (const [command, tables] of Object.entries(rollbackTx)) {
  const effects = ["db.write"];
  if (auditWriteCommands.has(command)) effects.push("audit.write");
  if (wormArchiveCommands.has(command)) effects.push("worm.archive");
  if (command === "branding.logo") effects.push("filesystem.read");
  entries[command] = Object.freeze({
    command,
    dryRunMode: "rollback_tx",
    declaredSideEffects: effects,
    targetTables: tables,
  });
}
for (const command of planOnlyNames) {
  const spec = command === "report"
    ? { planPrecision: "deterministic" as const, planMechanism: "pure_plan" as const, declaredSideEffects: ["filesystem.write", "documents.render"] }
    : planOnly[command]!;
  entries[command] = Object.freeze({ command, dryRunMode: "plan_only", ...spec });
}
entries["serve"] = Object.freeze({
  command: "serve",
  dryRunMode: "preflight",
  declaredSideEffects: ["http.listen", "db.read", "schema.check"],
});

export const DRY_RUN_INVENTORY: Readonly<Record<string, DryRunInventoryEntry>> = Object.freeze(entries);

export function inventoryCommands(): readonly string[] {
  return Object.freeze(Object.keys(DRY_RUN_INVENTORY).sort());
}

export function assertInventoryCoversSchema(schemaKeys: readonly string[]): string[] {
  const missing = schemaKeys.filter((key) => !(key in DRY_RUN_INVENTORY));
  const orphaned = Object.keys(DRY_RUN_INVENTORY).filter((key) => !schemaKeys.includes(key));
  return [...missing.map((key) => `missing:${key}`), ...orphaned.map((key) => `orphaned:${key}`)];
}
