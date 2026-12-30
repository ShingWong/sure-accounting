// SPDX-License-Identifier: MIT
// Extended subledger, bank reconciliation, FX, budget, recurring schedule and
// optional AI workflow CLI handlers. Loaded lazily by command prefix so the
// default Core GL boot path never imports subledgers or host extensions.

import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import {
  CliError,
  flagBool,
  flagString,
  isRecord,
  type Context,
  type Flags,
} from "./framework.js";
import {
  assertCliSession,
  authorizeGl,
  openHost,
  resolveAccountOrThrow,
  resolveAuthorizedBook,
} from "./gl.js";
import {
  assertRollbackTxEligible,
  currentSchemaSequenceTables,
  planOnlyEnvelope,
  readNoopEnvelope,
  rollbackTxEnvelope,
} from "./dry-run.js";
import { DRY_RUN_INVENTORY } from "./dry-run-inventory.js";

function parseJsonFlag(flags: Flags, name: string): unknown {
  const structured = flags.structured.get(name);
  if (structured !== undefined) return structured;
  const raw = flagString(flags, name);
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch (error) {
    throw new CliError("E_CLI_ARGS", `--${name} must be valid JSON: ${error instanceof Error ? error.message : String(error)}`, 2);
  }
}

function requiredFlag(flags: Flags, name: string, label = `--${name}`): string {
  const value = flagString(flags, name);
  if (value === undefined || value.trim() === "") {
    throw new CliError("E_CLI_ARGS", `${label} is required`, 2);
  }
  return value;
}

function optionalPositiveInt(flags: Flags, name: string): number | undefined {
  const raw = flagString(flags, name);
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw.trim())) {
    throw new CliError("E_CLI_ARGS", `--${name} must be a positive integer`, 2);
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new CliError("E_CLI_ARGS", `--${name} must be a positive integer`, 2);
  }
  return value;
}

function actorFields(auth: { identity: { id: string }; roles: string[] } | null, flags: Flags, kind: "created" | "approved" | "posted"): {
  actorRoles?: string[];
  actorRole?: string;
  createdBy?: string;
  approvedBy?: string;
  postedBy?: string;
} {
  if (auth) {
    return {
      actorRoles: auth.roles,
      ...(auth.roles[0] ? { actorRole: auth.roles[0] } : {}),
      ...(kind === "created" ? { createdBy: auth.identity.id } : {}),
      ...(kind === "approved" ? { approvedBy: auth.identity.id } : {}),
      ...(kind === "posted" ? { postedBy: auth.identity.id } : {}),
    };
  }
  const actorFlag = flagString(flags, kind === "created" ? "created-by" : kind === "approved" ? "approved-by" : "posted-by");
  const role = flagString(flags, "role");
  const actor = flagString(flags, "actor");
  const id = actorFlag ?? actor;
  return {
    ...(role ? { actorRole: role, actorRoles: [role] } : {}),
    ...(id ? (kind === "created" ? { createdBy: id } : kind === "approved" ? { approvedBy: id } : { postedBy: id }) : {}),
  };
}

function actorId(auth: { identity: { id: string } } | null, flags: Flags, kind: "created" | "approved" | "posted" | "reviewed" | "closed" | "started" = "created"): string | null {
  if (auth) return auth.identity.id;
  const flagName =
    kind === "created"
      ? "created-by"
      : kind === "approved"
        ? "approved-by"
        : kind === "posted"
          ? "posted-by"
          : kind === "reviewed"
            ? "reviewed-by"
            : kind === "closed"
              ? "closed-by"
              : "started-by";
  const value = flagString(flags, flagName) ?? flagString(flags, "actor");
  return value && value.trim().length > 0 ? value.trim() : null;
}

function parseLines(flags: Flags, bookId: string, companyId: string, store: import("@shing.wong/sure-accounting-host-node").AccountingStore, auth: { identity: { id: string }; roles: string[] } | null): Promise<Array<Record<string, unknown>>> | Array<Record<string, unknown>> {
  const raw = parseJsonFlag(flags, "lines");
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new CliError("E_CLI_ARGS", "--lines must be a JSON array of invoice/bill line objects", 2);
  }
  if (raw.length > 256) {
    throw new CliError("E_CLI_ARGS", "--lines exceeds the 256-line limit", 2);
  }
  for (let index = 0; index < raw.length; index += 1) {
    const item = raw[index];
    if (!isRecord(item)) throw new CliError("E_CLI_ARGS", `--lines[${index}] must be an object`, 2);
    const accountRef = item.accountId ?? item.account;
    if (typeof accountRef !== "string" || accountRef.length === 0) {
      throw new CliError("E_CLI_ARGS", `--lines[${index}].account is required`, 2);
    }
  }
  const result: Array<Record<string, unknown>> = [];
  return (async () => {
    for (let index = 0; index < raw.length; index += 1) {
      const item = raw[index] as Record<string, unknown>;
      const accountRef = (item.accountId ?? item.account) as string;
      const account = await resolveAccountOrThrow(store, bookId, accountRef, companyId);
      result.push({
        ...item,
        accountId: account.id,
      });
    }
    void auth;
    return result;
  })();
}

function readRegularFileBounded(path: string, maxBytes: number, label: string): Buffer {
  const info = lstatSync(path);
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new CliError("E_CLI_ARGS", `${label} must be a regular non-symlink file`, 2);
  }
  if (info.size > maxBytes) {
    throw new CliError("E_CLI_ARGS", `${label} exceeds ${maxBytes} bytes`, 2);
  }
  return readFileSync(path);
}

function preAuthChecks(name: string): Array<{ action: string; extra?: { creatorId?: string | null } }> {
  const manageFor = (doc: "invoice" | "bill") => (doc === "bill" ? "bill:manage" : "invoice:manage");
  if (name === "customer.add" || name === "customer.update" || name === "customer.archive") return [{ action: "customer:manage" }];
  if (name === "vendor.add" || name === "vendor.update" || name === "vendor.archive") return [{ action: "vendor:manage" }];
  if (name === "customer.list" || name === "vendor.list") return [{ action: "report:read" }];
  if (name === "invoice.create" || name === "invoice.update" || name === "invoice.void" || name === "invoice.email") return [{ action: "invoice:manage" }];
  if (name === "bill.create" || name === "bill.update" || name === "bill.void") return [{ action: "bill:manage" }];
  if (name === "invoice.list" || name === "bill.list" || name === "invoice.get") return [{ action: "report:read" }];
  if (name === "invoice.approve" || name === "bill.approve") return [{ action: "journal:approve", extra: { creatorId: "__pending_creator__" } }];
  if (name === "invoice.post" || name === "bill.post") return [{ action: "journal:post", extra: { creatorId: "__pending_creator__" } }];
  if (name === "payment.list" || name === "payment-batch.list" || name === "payment-batch.get") return [{ action: "report:read" }];
  if (name === "payment.apply") return [{ action: "journal:post", extra: { creatorId: "__pending_creator__" } }, { action: "payment:manage" }];
  if (name === "payment-batch.create") return [{ action: "payment:manage" }];
  if (name === "payment-batch.approve") return [{ action: "journal:approve", extra: { creatorId: "__pending_creator__" } }];
  if (name === "payment-batch.post") return [{ action: "journal:post", extra: { creatorId: "__pending_creator__" } }];
  if (name === "bank.import") return [{ action: "bank:import" }];
  if (name === "bank.statement.list" || name === "bank.statement.get" || name === "bank.rule.list") return [{ action: "report:read" }];
  if (name === "bank.rule.add" || name === "bank.match" || name === "bank.reconcile" || name === "bank.session.start" || name === "bank.session.complete") {
    return [{ action: "reconciliation:manage" }];
  }
  if (name === "fx.rate.set") return [{ action: "fx:manage" }];
  if (name === "fx.rate.get" || name === "fx.consolidation") return [{ action: "report:read" }];
  if (name === "fx.revalue" || name === "fx.realized") {
    return [{ action: "journal:post", extra: { creatorId: "__pending_creator__" } }, { action: "fx:manage" }];
  }
  if (name === "dimension.cost-center.add" || name === "dimension.job.add" || name === "dimension.tag") return [{ action: "dimension:manage" }];
  if (name === "dimension.cost-center.list" || name === "dimension.job.list") return [{ action: "report:read" }];
  if (name === "budget.create" || name === "budget.amount.set") return [{ action: "budget:manage" }];
  if (name === "budget.list" || name === "budget.variance") return [{ action: "report:read" }];
  if (name === "scheduled.create" || name === "scheduled.pause" || name === "scheduled.resume") return [{ action: "scheduled:manage" }];
  if (name === "scheduled.run") return [{ action: "journal:post", extra: { creatorId: "__pending_creator__" } }, { action: "scheduled:manage" }];
  if (name === "scheduled.list" || name === "scheduled.runs") return [{ action: "report:read" }];
  if (name === "ai.ingest" || name === "ai.mail.ingest" || name === "ai.categorize" || name === "ai.anomalies") return [{ action: "ai:manage" }];
  if (name === "ai.proposals" || name === "ai.qa" || name === "ai.checklist") return [{ action: "ai:read" }];
  if (name === "ai.approve" || name === "ai.reject") return [{ action: "ai:approve" }];
  void manageFor;
  return [{ action: "report:read" }];
}

async function runSubledgerPlanOnly(
  name: string,
  flags: Flags,
  ctx: Context,
  opened: Awaited<ReturnType<typeof openHost>>,
): Promise<Record<string, unknown>> {
  const { host, driver, store } = opened;
  await assertCliSession(host, driver, flags, ctx);
  if (name === "bank.import") {
    const checks = preAuthChecks(name);
    const requestedCompany = flagString(flags, "company-id");
    if (requestedCompany) {
      for (const check of checks) await authorizeGl(host, driver, flags, ctx, check.action, requestedCompany, check.extra ?? {});
    }
    const { book, companyId } = await resolveAuthorizedBook(host, opened, flags, ctx, checks[0]!.action, checks[0]!.extra ?? {});
    if (requestedCompany && requestedCompany !== companyId) {
      for (const check of checks) await authorizeGl(host, driver, flags, ctx, check.action, companyId, check.extra ?? {});
    }
    const fileRaw = flagString(flags, "file");
    let content: string | Uint8Array;
    if (fileRaw) content = readRegularFileBounded(resolve(fileRaw), 8 * 1024 * 1024, "bank statement file");
    else {
      const rawContent = flagString(flags, "content");
      if (rawContent === undefined) throw new CliError("E_CLI_ARGS", "bank import requires --file <path> or --content <text>", 2);
      content = flagBool(flags, "base64") ? Buffer.from(rawContent, "base64") : rawContent;
    }
    const format = flagString(flags, "format") ?? "csv";
    const bank = await import("@shing.wong/sure-accounting-host-node/bank-import");
    const parsed = bank.parseBankStatement(format, content);
    return planOnlyEnvelope({
      command: name,
      planPrecision: "deterministic",
      planMechanism: "pure_plan",
      actions: [{ action: "import_bank_statement_plan", target: book.id, summary: `parse ${parsed.lines.length} statement lines without inserting` }],
      plan: {
        bookId: book.id,
        account: flagString(flags, "account") ?? flagString(flags, "account-id") ?? null,
        filename: flagString(flags, "filename") ?? (fileRaw ? basename(fileRaw) : "statement.txt"),
        format,
        parsedLineCount: parsed.lines.length,
        statementStart: parsed.statementStart ?? null,
        statementEnd: parsed.statementEnd ?? null,
      },
      sideEffectsSuppressed: opened.sideEffects ?? [],
    });
  }
  if (name === "ai.ingest") {
    const checks = preAuthChecks(name);
    const requestedCompany = flagString(flags, "company-id");
    if (requestedCompany) {
      for (const check of checks) await authorizeGl(host, driver, flags, ctx, check.action, requestedCompany, check.extra ?? {});
    }
    const { book } = await resolveAuthorizedBook(host, opened, flags, ctx, checks[0]!.action, checks[0]!.extra ?? {});
    const fileRaw = flagString(flags, "file");
    const contentRaw = flagString(flags, "content");
    if (!fileRaw && contentRaw === undefined) throw new CliError("E_CLI_ARGS", "ai ingest requires --file <path> or --content <text>", 2);
    let bytes: Buffer;
    if (fileRaw) bytes = readRegularFileBounded(resolve(fileRaw), 16 * 1024 * 1024, "AI document file");
    else bytes = Buffer.from(contentRaw!, "utf8");
    const filename = flagString(flags, "filename") ?? (fileRaw ? basename(fileRaw) : "document.txt");
    const mimeType = flagString(flags, "format") ?? "text/plain";
    return planOnlyEnvelope({
      command: name,
      planPrecision: "estimated",
      planMechanism: "suppressed_exec",
      actions: [{ action: "ingest_document_plan", target: filename, summary: "validate document and plan AI ingest without LLM/WORM/DB calls" }],
      plan: { bookId: book.id, filename, mimeType, byteLength: bytes.byteLength, sourceSha256: createHash("sha256").update(bytes).digest("hex") },
      sideEffectsSuppressed: opened.sideEffects ?? [],
    });
  }
  if (name === "ai.mail.ingest") {
    const fileRaw = flagString(flags, "mail-file");
    if (!fileRaw && !(flags.values.has("mail-file"))) {
      const envEnabled = ctx.env.SURE_ACCOUNTING_MAIL_ENABLED === "1" && Boolean(ctx.env.SURE_ACCOUNTING_MAIL_OUTBOX_DIR);
      if (!envEnabled) throw new CliError("E_CLI_ARGS", "ai mail ingest requires --mail-file or configured mail outbox", 2);
    }
    if (fileRaw) readRegularFileBounded(resolve(fileRaw), 16 * 1024 * 1024, "mail fixture file");
    return planOnlyEnvelope({
      command: name,
      planPrecision: "estimated",
      planMechanism: "suppressed_exec",
      actions: [{ action: "ingest_mail_plan", target: fileRaw ?? "configured-mail-outbox", summary: "validate mail ingestion plan without mail/LLM/DB calls" }],
      plan: { mailFile: fileRaw ?? null, mailEnabled: ctx.env.SURE_ACCOUNTING_MAIL_ENABLED === "1" },
      sideEffectsSuppressed: opened.sideEffects ?? [],
    });
  }
  if (name === "ai.categorize") {
    const description = flagString(flags, "description");
    if (!description) throw new CliError("E_CLI_ARGS", "ai categorize requires --description", 2);
    return planOnlyEnvelope({
      command: name,
      planPrecision: "estimated",
      planMechanism: "suppressed_exec",
      actions: [{ action: "categorize_plan", target: description.slice(0, 80), summary: "plan categorization without LLM or DB writes" }],
      plan: { description, contact: flagString(flags, "contact-id") ?? flagString(flags, "name") ?? null, amount: flagString(flags, "amount") ?? null },
      sideEffectsSuppressed: opened.sideEffects ?? [],
    });
  }
  if (name === "ai.anomalies") {
    return planOnlyEnvelope({
      command: name,
      planPrecision: "estimated",
      planMechanism: "suppressed_exec",
      actions: [{ action: "detect_anomalies_plan", target: "active-book", summary: "plan anomaly scan without LLM or DB writes" }],
      plan: { asOf: flagString(flags, "as-of") ?? null },
      sideEffectsSuppressed: opened.sideEffects ?? [],
    });
  }
  if (name === "ai.qa") {
    const question = flagString(flags, "question");
    if (!question) throw new CliError("E_CLI_ARGS", "ai qa requires --question", 2);
    return planOnlyEnvelope({
      command: name,
      planPrecision: "estimated",
      planMechanism: "suppressed_exec",
      actions: [{ action: "qa_plan", target: question.slice(0, 80), summary: "plan read-only financial Q&A without LLM/HTTP calls" }],
      plan: { question },
      sideEffectsSuppressed: opened.sideEffects ?? [],
    });
  }
  if (name === "ai.checklist") {
    return planOnlyEnvelope({
      command: name,
      planPrecision: "estimated",
      planMechanism: "pure_plan",
      actions: [{ action: "checklist_plan", target: "active-book", summary: "plan month-end checklist without mutations" }],
      plan: { asOf: flagString(flags, "as-of") ?? null },
      sideEffectsSuppressed: opened.sideEffects ?? [],
    });
  }
  return planOnlyEnvelope({
    command: name,
    planPrecision: "estimated",
    planMechanism: "suppressed_exec",
    actions: [{ action: "plan_only", target: name, summary: "plan command without side effects" }],
    plan: { command: name },
    sideEffectsSuppressed: opened.sideEffects ?? [],
  });
}

export async function runSubledgerCommand(name: string, flags: Flags, ctx: Context): Promise<Record<string, unknown>> {
  const dryRun = flagBool(flags, "dry-run");
  const entry = DRY_RUN_INVENTORY[name];
  if (!dryRun || !entry) {
    const opened = await openHost(flags, ctx);
    try { return await runSubledgerCommandInner(name, flags, ctx, opened); }
    finally { await opened.driver.close().catch(() => undefined); }
  }
  if (entry.dryRunMode === "plan_only") {
    const opened = await openHost(flags, ctx, { dryRun: true });
    try {
      if (name === "invoice.email") return await runSubledgerCommandInner(name, flags, ctx, opened);
      return await runSubledgerPlanOnly(name, flags, ctx, opened);
    } finally { await opened.driver.close().catch(() => undefined); }
  }
  if (entry.dryRunMode === "read_noop") {
    const opened = await openHost(flags, ctx, { dryRun: true });
    try {
      const preview = await runSubledgerCommandInner(name, flags, ctx, opened);
      return readNoopEnvelope(preview);
    } finally { await opened.driver.close().catch(() => undefined); }
  }
  const eligibility = assertRollbackTxEligible(entry, currentSchemaSequenceTables());
  const opened = await openHost(flags, ctx, { dryRun: true });
  try {
    const preview = await opened.driver.withTransaction(async () =>
      runSubledgerCommandInner(name, flags, ctx, opened),
    );
    if (eligibility.eligible) {
      return rollbackTxEnvelope({ preview, sideEffectsSuppressed: opened.sideEffects ?? [] });
    }
    return planOnlyEnvelope({
      command: name,
      planPrecision: "estimated",
      planMechanism: "suppressed_exec",
      actions: [{ action: "simulate_mutation", target: name, summary: eligibility.reason ?? "fail-closed plan_only" }],
      plan: { preview },
      sideEffectsSuppressed: opened.sideEffects ?? [],
    });
  } finally { await opened.driver.close().catch(() => undefined); }
}

async function runSubledgerCommandInner(
  name: string,
  flags: Flags,
  ctx: Context,
  opened: Awaited<ReturnType<typeof openHost>>,
): Promise<Record<string, unknown>> {
  const { host, driver, store } = opened;
  const dryRunInvoiceEmail = name === "invoice.email" && flagBool(flags, "dry-run");
    // Authenticate before any book/target existence lookup (no 404 oracle).
    await assertCliSession(host, driver, flags, ctx);
    const sub = await import("@shing.wong/sure-accounting-host-node/subledgers");
    const ai = name.startsWith("ai.") || name === "invoice.email"
      ? await import("@shing.wong/sure-accounting-host-node/ai-workflows")
      : null;

    const requestedCompany = flagString(flags, "company-id");
    const checks = preAuthChecks(name);
    if (requestedCompany) {
      for (const check of checks) {
        await authorizeGl(host, driver, flags, ctx, check.action, requestedCompany, check.extra ?? {});
      }
    }
    const { book, companyId } = await resolveAuthorizedBook(
      host,
      opened,
      flags,
      ctx,
      checks[0]!.action,
      checks[0]!.extra ?? {},
    );
    if (requestedCompany && requestedCompany !== companyId) {
      for (const check of checks) {
        await authorizeGl(host, driver, flags, ctx, check.action, companyId, check.extra ?? {});
      }
    }
    const scope = { companyId, bookId: book.id };
    const authorize = async (
      action: string,
      extra: { creatorId?: string } = {},
    ): Promise<{ identity: { id: string }; roles: string[]; mfaAuthenticated: boolean; mfaEnabled: boolean; mfaMethod?: string } | null> => {
      return await authorizeGl(host, driver, flags, ctx, action, companyId, extra);
    };
    const authFields = (auth: { identity: { id: string }; roles: string[] } | null, kind: "created" | "approved" | "posted") =>
      actorFields(auth, flags, kind);
    const resolveOptionalCurrencyFlag = async (): Promise<string | undefined> => {
      const ref = flagString(flags, "currency");
      if (!ref) return undefined;
      const commodity = await store.getCommodity(ref, companyId);
      if (!commodity) throw new CliError("E_CLI_ARGS", `currency "${ref}" does not exist in company`, 2);
      return commodity.id;
    };
    const nextCursorFor = (count: number, cursor: string | undefined, limit: number | undefined): string | undefined => {
      if (limit === undefined || count !== limit) return undefined;
      const offset = sub.decodeListCursor(cursor);
      return sub.encodeListCursor(offset + count);
    };
    const listLimitFlag = (): number | undefined => optionalPositiveInt(flags, "limit");

    if (name === "customer.add") {
      const auth = await authorize("customer:manage");
      const customer = await sub.createCustomer(driver, store, {
        companyId,
        bookId: book.id,
        name: requiredFlag(flags, "name", "--name"),
        email: flagString(flags, "email") ?? null,
        phone: flagString(flags, "phone") ?? null,
        billingAddress: flagString(flags, "billing-address") ?? flagString(flags, "address") ?? null,
        currencyId: flagString(flags, "currency") ?? null,
        ...(flagString(flags, "terms-days") ? { termsDays: Number(requiredFlag(flags, "terms-days")) } : {}),
        taxId: flagString(flags, "tax-id") ?? null,
      });
      void auth;
      return { customer };
    }
    if (name === "customer.list") {
      await authorize("report:read");
      const limit = listLimitFlag();
      const cursor = flagString(flags, "cursor");
      const customers = await sub.listCustomers(driver, {
        companyId,
        bookId: book.id,
        includeArchived: flagBool(flags, "include-archived"),
        ...(flagString(flags, "status") ? { status: flagString(flags, "status")! } : {}),
        ...(flagString(flags, "q") ? { q: flagString(flags, "q")! } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(cursor ? { cursor } : {}),
      });
      const nextCursor = nextCursorFor(customers.length, cursor, limit);
      return { count: customers.length, ...(nextCursor ? { nextCursor } : {}), customers };
    }
    if (name === "customer.update") {
      await authorize("customer:manage");
      const id = requiredFlag(flags, "id", "--id");
      const updates: Parameters<typeof sub.updateContact>[3] = { companyId, bookId: book.id, id };
      if (flags.values.has("name")) updates.name = requiredFlag(flags, "name", "--name");
      if (flags.values.has("email")) updates.email = flagString(flags, "email") ?? null;
      if (flags.values.has("phone")) updates.phone = flagString(flags, "phone") ?? null;
      if (flags.values.has("billing-address")) updates.billingAddress = flagString(flags, "billing-address") ?? null;
      else if (flags.values.has("address")) updates.billingAddress = flagString(flags, "address") ?? null;
      if (flags.values.has("currency")) updates.currencyId = await resolveOptionalCurrencyFlag() ?? null;
      if (flags.values.has("terms-days")) {
        const terms = Number(requiredFlag(flags, "terms-days", "--terms-days"));
        updates.termsDays = terms;
      }
      if (flags.values.has("tax-id")) updates.taxId = flagString(flags, "tax-id") ?? null;
      const expectedVersion = optionalPositiveInt(flags, "expected-version");
      if (expectedVersion !== undefined) updates.expectedVersion = expectedVersion;
      const customer = await sub.updateContact(driver, store, "customer", updates);
      return { customer };
    }
    if (name === "customer.archive") {
      await authorize("customer:manage");
      const id = flagString(flags, "id") ?? requiredFlag(flags, "id", "--id");
      const customer = await sub.archiveContact(driver, store, "customer", {
        companyId,
        bookId: book.id,
        id,
        ...(optionalPositiveInt(flags, "expected-version") !== undefined
          ? { expectedVersion: optionalPositiveInt(flags, "expected-version")! }
          : {}),
      });
      return { customer };
    }
    if (name === "vendor.add") {
      await authorize("vendor:manage");
      const vendor = await sub.createVendor(driver, store, {
        companyId,
        bookId: book.id,
        name: requiredFlag(flags, "name", "--name"),
        email: flagString(flags, "email") ?? null,
        phone: flagString(flags, "phone") ?? null,
        address: flagString(flags, "address") ?? null,
        currencyId: flagString(flags, "currency") ?? null,
        ...(flagString(flags, "terms-days") ? { termsDays: Number(requiredFlag(flags, "terms-days")) } : {}),
        taxId: flagString(flags, "tax-id") ?? null,
        is1099: flagBool(flags, "is-1099"),
        defaultExpenseAccountId: flagString(flags, "default-expense-account") ?? null,
      });
      return { vendor };
    }
    if (name === "vendor.list") {
      await authorize("report:read");
      const limit = listLimitFlag();
      const cursor = flagString(flags, "cursor");
      const vendors = await sub.listVendors(driver, {
        companyId,
        bookId: book.id,
        includeArchived: flagBool(flags, "include-archived"),
        only1099: flagBool(flags, "only-1099"),
        ...(flagString(flags, "status") ? { status: flagString(flags, "status")! } : {}),
        ...(flagString(flags, "q") ? { q: flagString(flags, "q")! } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(cursor ? { cursor } : {}),
      });
      const nextCursor = nextCursorFor(vendors.length, cursor, limit);
      return { count: vendors.length, ...(nextCursor ? { nextCursor } : {}), vendors };
    }
    if (name === "vendor.update") {
      await authorize("vendor:manage");
      const id = requiredFlag(flags, "id", "--id");
      const updates: Parameters<typeof sub.updateContact>[3] = { companyId, bookId: book.id, id };
      if (flags.values.has("name")) updates.name = requiredFlag(flags, "name", "--name");
      if (flags.values.has("email")) updates.email = flagString(flags, "email") ?? null;
      if (flags.values.has("phone")) updates.phone = flagString(flags, "phone") ?? null;
      if (flags.values.has("address")) updates.address = flagString(flags, "address") ?? null;
      if (flags.values.has("currency")) updates.currencyId = await resolveOptionalCurrencyFlag() ?? null;
      if (flags.values.has("terms-days")) updates.termsDays = Number(requiredFlag(flags, "terms-days", "--terms-days"));
      if (flags.values.has("tax-id")) updates.taxId = flagString(flags, "tax-id") ?? null;
      if (flags.values.has("is-1099")) updates.is1099 = flagBool(flags, "is-1099");
      if (flags.values.has("default-expense-account")) {
        const raw = flagString(flags, "default-expense-account");
        updates.defaultExpenseAccountId = raw
          ? (await resolveAccountOrThrow(store, book.id, raw, companyId)).id
          : null;
      }
      const expectedVersion = optionalPositiveInt(flags, "expected-version");
      if (expectedVersion !== undefined) updates.expectedVersion = expectedVersion;
      const vendor = await sub.updateContact(driver, store, "vendor", updates);
      return { vendor };
    }
    if (name === "vendor.archive") {
      await authorize("vendor:manage");
      const id = requiredFlag(flags, "id", "--id");
      const vendor = await sub.archiveContact(driver, store, "vendor", {
        companyId,
        bookId: book.id,
        id,
        ...(optionalPositiveInt(flags, "expected-version") !== undefined
          ? { expectedVersion: optionalPositiveInt(flags, "expected-version")! }
          : {}),
      });
      return { vendor };
    }

    if (name === "invoice.create" || name === "bill.create") {
      const isBill = name === "bill.create";
      const auth = await authorize(isBill ? "bill:manage" : "invoice:manage");
      const lines = await parseLines(flags, book.id, companyId, store, auth);
      const docTypeRaw = flagString(flags, "doc-type");
      const defaultDocType = isBill ? "bill" : "invoice";
      const docType = docTypeRaw ?? defaultDocType;
      if (isBill && !["bill", "bill_credit"].includes(docType)) {
        throw new CliError("E_CLI_ARGS", "bill create --doc-type must be bill or bill_credit", 2);
      }
      if (!isBill && !["invoice", "credit_note"].includes(docType)) {
        throw new CliError("E_CLI_ARGS", "invoice create --doc-type must be invoice or credit_note", 2);
      }
      const contactId = requiredFlag(flags, isBill ? "vendor-id" : "customer-id", isBill ? "--vendor-id" : "--customer-id");
      const created = await sub.createInvoice(driver, store, {
        companyId,
        bookId: book.id,
        docType: docType as "invoice" | "credit_note" | "bill" | "bill_credit",
        number: requiredFlag(flags, "number", "--number"),
        contactId,
        issueDate: requiredFlag(flags, "issue-date", "--issue-date"),
        ...(flagString(flags, "due-date") ? { dueDate: flagString(flags, "due-date")! } : {}),
        currencyId: requiredFlag(flags, "currency", "--currency"),
        memo: flagString(flags, "memo") ?? null,
        lines: lines as never,
        ...actorFields(auth, flags, "created"),
        ...(flagString(flags, "idempotency-key") ? { idempotencyKey: flagString(flags, "idempotency-key")! } : {}),
      });
      return { invoice: created.invoice, replayed: created.replayed };
    }
    if (name === "invoice.list" || name === "bill.list") {
      await authorize("report:read");
      const isBill = name === "bill.list";
      const docTypeRaw = flagString(flags, "doc-type") ?? (isBill ? "bill" : "invoice");
      const limit = listLimitFlag();
      const cursor = flagString(flags, "cursor");
      const currencyId = await resolveOptionalCurrencyFlag();
      const inventory = await sub.listInvoices(driver, {
        companyId,
        bookId: book.id,
        docType: docTypeRaw as never,
        ...(flagString(flags, "status") ? { status: flagString(flags, "status")! } : {}),
        ...(flagString(flags, "contact-id") ? { contactId: flagString(flags, "contact-id")! } : {}),
        ...(flagString(flags, "from") ?? flagString(flags, "from-date")
          ? { fromDate: (flagString(flags, "from") ?? flagString(flags, "from-date"))! }
          : {}),
        ...(flagString(flags, "to") ?? flagString(flags, "to-date")
          ? { toDate: (flagString(flags, "to") ?? flagString(flags, "to-date"))! }
          : {}),
        ...(currencyId ? { currencyId } : {}),
        ...(flagString(flags, "q") ? { q: flagString(flags, "q")! } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(cursor ? { cursor } : {}),
      });
      const nextCursor = nextCursorFor(inventory.length, cursor, limit);
      return { count: inventory.length, ...(nextCursor ? { nextCursor } : {}), invoices: inventory };
    }
    if (name === "invoice.update" || name === "bill.update") {
      const isBill = name === "bill.update";
      const auth = await authorize(isBill ? "bill:manage" : "invoice:manage");
      const id = requiredFlag(flags, "id", "--id");
      const existing = await sub.getInvoice(driver, { ...scope, id });
      const validTypes = isBill ? ["bill", "bill_credit"] : ["invoice", "credit_note"];
      if (!validTypes.includes(existing.docType)) {
        throw new CliError("E_SUBLEDGER_NOT_FOUND", `document "${id}" not found on ${isBill ? "bill" : "invoice"} route`, 1);
      }
      const lines = flags.structured.has("lines") || flagString(flags, "lines") !== undefined
        ? await parseLines(flags, book.id, companyId, store, null)
        : undefined;
      const contactRaw = flagString(flags, "contact-id") ?? flagString(flags, isBill ? "vendor-id" : "customer-id");
      const expectedVersion = optionalPositiveInt(flags, "expected-version");
      const currencyId = await resolveOptionalCurrencyFlag();
      const invoice = await sub.updateInvoice(driver, store, {
        ...scope,
        id,
        ...(flagString(flags, "number") ? { number: flagString(flags, "number")! } : {}),
        ...(contactRaw ? { contactId: contactRaw } : {}),
        ...(flagString(flags, "issue-date") ? { issueDate: flagString(flags, "issue-date")! } : {}),
        ...(flagString(flags, "due-date") ? { dueDate: flagString(flags, "due-date")! } : {}),
        ...(currencyId ? { currencyId } : {}),
        ...(flags.values.has("memo") ? { memo: flagString(flags, "memo") ?? null } : {}),
        ...(lines ? { lines: lines as never } : {}),
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        actor: auth ? auth.identity.id : flagString(flags, "actor") ?? null,
      });
      return { invoice };
    }
    if (name === "invoice.get") {
      await authorize("report:read");
      const invoice = await sub.getInvoice(driver, { ...scope, id: requiredFlag(flags, "id", "--id") });
      return { invoice };
    }
    if (name === "invoice.approve" || name === "bill.approve") {
      const isBill = name === "bill.approve";
      const id = requiredFlag(flags, "id", "--id");
      const auth = await authorize("journal:approve", { creatorId: "__pending_creator__" });
      const existing = await sub.getInvoice(driver, { ...scope, id });
      const validTypes = isBill ? ["bill", "bill_credit"] : ["invoice", "credit_note"];
      if (!validTypes.includes(existing.docType)) {
        throw new CliError("E_SUBLEDGER_NOT_FOUND", `document "${id}" not found on ${isBill ? "bill" : "invoice"} route`, 1);
      }
      await authorize("journal:approve", existing.createdBy ? { creatorId: existing.createdBy } : {});
      const approvedBy = actorId(auth, flags, "approved") ?? requiredFlag(flags, "approved-by", "--approved-by");
      const invoice = await sub.approveInvoice(driver, store, {
        ...scope,
        id,
        approvedBy,
        ...(optionalPositiveInt(flags, "expected-version") !== undefined
          ? { expectedVersion: optionalPositiveInt(flags, "expected-version")! }
          : {}),
      });
      return { invoice };
    }
    if (name === "invoice.post" || name === "bill.post") {
      const isBill = name === "bill.post";
      const auth = await authorize("journal:post", { creatorId: "__pending_creator__" });
      const postId = requiredFlag(flags, "id", "--id");
      const existingInvoice = await sub.getInvoice(driver, { ...scope, id: postId });
      const validTypes = isBill ? ["bill", "bill_credit"] : ["invoice", "credit_note"];
      if (!validTypes.includes(existingInvoice.docType)) {
        throw new CliError("E_SUBLEDGER_NOT_FOUND", `document "${postId}" not found on ${isBill ? "bill" : "invoice"} route`, 1);
      }
      await authorize("journal:post", existingInvoice.createdBy ? { creatorId: existingInvoice.createdBy } : {});
      const postedBy = actorId(auth, flags, "posted") ?? requiredFlag(flags, "posted-by", "--posted-by");
      const result = await sub.postInvoice(driver, store, {
        ...scope,
        id: postId,
        postedBy,
        ...(isBill
          ? flagString(flags, "ap-account")
            ? { apAccountId: (await resolveAccountOrThrow(store, book.id, flagString(flags, "ap-account")!, companyId)).id }
            : {}
          : flagString(flags, "ar-account")
            ? { arAccountId: (await resolveAccountOrThrow(store, book.id, flagString(flags, "ar-account")!, companyId)).id }
            : {}),
        ...(flagString(flags, "tax-account")
          ? { taxAccountId: (await resolveAccountOrThrow(store, book.id, flagString(flags, "tax-account")!, companyId)).id }
          : {}),
        ...(auth ? { actorRoles: auth.roles } : {}),
        ...(flagString(flags, "role") ? { actorRole: flagString(flags, "role")! } : {}),
      });
      return { invoice: result.invoice, transaction: result.transaction, replayed: result.replayed };
    }
    if (name === "invoice.void" || name === "bill.void") {
      const isBill = name === "bill.void";
      const auth = await authorize(isBill ? "bill:manage" : "invoice:manage");
      const voidId = requiredFlag(flags, "id", "--id");
      const existingVoid = await sub.getInvoice(driver, { ...scope, id: voidId });
      const validVoidTypes = isBill ? ["bill", "bill_credit"] : ["invoice", "credit_note"];
      if (!validVoidTypes.includes(existingVoid.docType)) {
        throw new CliError("E_SUBLEDGER_NOT_FOUND", `document "${voidId}" not found on ${isBill ? "bill" : "invoice"} route`, 1);
      }
      const invoice = await sub.voidInvoice(driver, store, {
        ...scope,
        id: voidId,
        actor: actorId(auth, flags, "created"),
        ...(optionalPositiveInt(flags, "expected-version") !== undefined
          ? { expectedVersion: optionalPositiveInt(flags, "expected-version")! }
          : {}),
      });
      return { invoice };
    }
    if (name === "invoice.email") {
      const auth = await authorize("invoice:manage");
      if (!ai) throw new CliError("E_MAIL_DISABLED", "mail module is unavailable", 1);
      const emailInput = {
        ...scope,
        invoiceId: requiredFlag(flags, "id", "--id"),
        from: requiredFlag(flags, "from", "--from"),
        to: requiredFlag(flags, "to", "--to"),
        ...(flagString(flags, "subject") ? { subject: flagString(flags, "subject")! } : {}),
        ...(flagString(flags, "body") ? { body: flagString(flags, "body")! } : {}),
        ...(auth ? { actorRoles: auth.roles } : {}),
      };
      if (dryRunInvoiceEmail) {
        const plan = await ai.planEmailInvoice(store, emailInput);
        return planOnlyEnvelope({
          command: "invoice.email",
          planPrecision: "estimated",
          planMechanism: "pure_plan",
          actions: [{
            action: "email_invoice",
            target: String(plan.invoiceId),
            summary: `would email invoice ${String(plan.invoiceNumber)} to ${String(plan.to)}`,
          }],
          plan: plan as unknown as Record<string, unknown>,
          sideEffectsSuppressed: opened.sideEffects ?? [],
        });
      }
      const result = await ai.emailInvoice(driver, store, emailInput);
      return result as unknown as Record<string, unknown>;
    }

    if (name === "payment.list") {
      await authorize("report:read");
      const limit = listLimitFlag();
      const cursor = flagString(flags, "cursor");
      const payments = await sub.listPayments(driver, {
        companyId,
        bookId: book.id,
        ...(flagString(flags, "invoice-id") ? { invoiceId: flagString(flags, "invoice-id")! } : {}),
        ...(flagString(flags, "batch-id") ? { batchId: flagString(flags, "batch-id")! } : {}),
        ...(flagString(flags, "from") ?? flagString(flags, "from-date")
          ? { fromDate: (flagString(flags, "from") ?? flagString(flags, "from-date"))! }
          : {}),
        ...(flagString(flags, "to") ?? flagString(flags, "to-date")
          ? { toDate: (flagString(flags, "to") ?? flagString(flags, "to-date"))! }
          : {}),
        ...(flagString(flags, "q") ? { q: flagString(flags, "q")! } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(cursor ? { cursor } : {}),
      });
      const nextCursor = nextCursorFor(payments.length, cursor, limit);
      return { count: payments.length, ...(nextCursor ? { nextCursor } : {}), payments };
    }
    if (name === "payment.apply") {
      const auth = await authorize("journal:post", { creatorId: "__pending_creator__" });
      await authorize("payment:manage");
      const bankAccount = flagString(flags, "bank-account");
      const payment = await sub.applyPayment(driver, store, {
        companyId,
        bookId: book.id,
        invoiceId: requiredFlag(flags, "invoice-id", "--invoice-id"),
        paymentDate: flagString(flags, "payment-date") ?? new Date().toISOString().slice(0, 10),
        ...(flagString(flags, "amount") ? { amount: flagString(flags, "amount")! } : {}),
        method: flagString(flags, "method") ?? null,
        reference: flagString(flags, "reference") ?? null,
        ...(bankAccount ? { bankAccountId: (await resolveAccountOrThrow(store, book.id, bankAccount, companyId)).id } : {}),
        ...(flagString(flags, "idempotency-key") ? { idempotencyKey: flagString(flags, "idempotency-key")! } : {}),
        ...actorFields(auth, flags, "created"),
        ...(auth ? { actorRoles: auth.roles } : {}),
        ...(flagString(flags, "role") ? { actorRole: flagString(flags, "role")! } : {}),
        ...(auth ? { postedBy: auth.identity.id } : flagString(flags, "posted-by") ? { postedBy: flagString(flags, "posted-by")! } : {}),
      });
      return { payment: payment.payment, invoice: payment.invoice, transaction: payment.transaction, replayed: payment.replayed };
    }
    if (name === "payment-batch.list") {
      await authorize("report:read");
      const limit = listLimitFlag();
      const cursor = flagString(flags, "cursor");
      const batches = await sub.listPaymentBatches(driver, {
        companyId,
        bookId: book.id,
        ...(flagString(flags, "status") ? { status: flagString(flags, "status")! } : {}),
        ...(flagString(flags, "from") ?? flagString(flags, "from-date")
          ? { fromDate: (flagString(flags, "from") ?? flagString(flags, "from-date"))! }
          : {}),
        ...(flagString(flags, "to") ?? flagString(flags, "to-date")
          ? { toDate: (flagString(flags, "to") ?? flagString(flags, "to-date"))! }
          : {}),
        ...(flagString(flags, "q") ? { q: flagString(flags, "q")! } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(cursor ? { cursor } : {}),
      });
      const nextCursor = nextCursorFor(batches.length, cursor, limit);
      return { count: batches.length, ...(nextCursor ? { nextCursor } : {}), batches };
    }
    if (name === "payment-batch.get") {
      await authorize("report:read");
      const batch = await sub.getPaymentBatch(driver, { ...scope, id: requiredFlag(flags, "id", "--id") });
      return { batch };
    }
    if (name === "payment-batch.create") {
      const auth = await authorize("payment:manage");
      let itemsRaw = parseJsonFlag(flags, "items");
      if (itemsRaw === undefined) {
        const ids = flagString(flags, "invoice-ids");
        if (ids) {
          itemsRaw = ids.split(",").map((item) => ({ invoiceId: item.trim() })).filter((item) => item.invoiceId);
        }
      }
      if (!Array.isArray(itemsRaw) || itemsRaw.length === 0) {
        throw new CliError("E_CLI_ARGS", "payment-batch create requires --items JSON array or --invoice-ids csv", 2);
      }
      const batch = await sub.createPaymentBatch(driver, store, {
        companyId,
        bookId: book.id,
        batchDate: flagString(flags, "batch-date") ?? new Date().toISOString().slice(0, 10),
        items: itemsRaw.map((item, index) => {
          if (!isRecord(item) || typeof item.invoiceId !== "string") {
            throw new CliError("E_CLI_ARGS", `--items[${index}] must be {invoiceId, amount?}`, 2);
          }
          return item as { invoiceId: string; amount?: string };
        }),
        memo: flagString(flags, "memo") ?? null,
        ...actorFields(auth, flags, "created"),
      });
      return { batch };
    }
    if (name === "payment-batch.approve") {
      const id = requiredFlag(flags, "id", "--id");
      const auth = await authorize("journal:approve", { creatorId: "__pending_creator__" });
      const existingBatch = await sub.getPaymentBatch(driver, { ...scope, id });
      await authorize("journal:approve", existingBatch.createdBy ? { creatorId: existingBatch.createdBy } : {});
      const approvedBy = actorId(auth, flags, "approved") ?? requiredFlag(flags, "approved-by", "--approved-by");
      const batch = await sub.approvePaymentBatch(driver, store, {
        ...scope,
        id,
        approvedBy,
        ...(optionalPositiveInt(flags, "expected-version") !== undefined
          ? { expectedVersion: optionalPositiveInt(flags, "expected-version")! }
          : {}),
      });
      return { batch };
    }
    if (name === "payment-batch.post") {
      const id = requiredFlag(flags, "id", "--id");
      const auth = await authorize("journal:post", { creatorId: "__pending_creator__" });
      const existingBatch = await sub.getPaymentBatch(driver, { ...scope, id });
      await authorize("journal:post", existingBatch.createdBy ? { creatorId: existingBatch.createdBy } : {});
      const bankAccount = flagString(flags, "bank-account");
      const result = await sub.postPaymentBatch(driver, store, {
        ...scope,
        id,
        ...(bankAccount ? { bankAccountId: (await resolveAccountOrThrow(store, book.id, bankAccount, companyId)).id } : {}),
        ...(auth ? { actorRoles: auth.roles } : {}),
        ...(flagString(flags, "role") ? { actorRole: flagString(flags, "role")! } : {}),
        ...(auth ? { postedBy: auth.identity.id } : flagString(flags, "posted-by") ? { postedBy: flagString(flags, "posted-by")! } : {}),
      });
      return { batch: result.batch, transaction: result.transaction, replayed: result.replayed };
    }

    if (name === "bank.import") {
      const auth = await authorize("bank:import");
      const accountRef = flagString(flags, "account") ?? requiredFlag(flags, "account-id", "--account or --account-id");
      const account = await resolveAccountOrThrow(store, book.id, accountRef, companyId);
      const fileRaw = flagString(flags, "file");
      let content: string | Uint8Array;
      if (fileRaw) {
        content = readRegularFileBounded(resolve(fileRaw), 8 * 1024 * 1024, "bank statement file");
      } else {
        const rawContent = flagString(flags, "content");
        if (rawContent === undefined) {
          throw new CliError("E_CLI_ARGS", "bank import requires --file <path> or --content <text>", 2);
        }
        content = flagBool(flags, "base64") ? Buffer.from(rawContent, "base64") : rawContent;
      }
      const format = flagString(flags, "format");
      const filename = flagString(flags, "filename") ?? (fileRaw ? basename(fileRaw) : "statement.txt");
      const result = await sub.importBankStatement(driver, store, {
        companyId,
        bookId: book.id,
        accountId: account.id,
        filename,
        content,
        ...(format ? { format: format as never } : {}),
        importedBy: actorId(auth, flags, "created"),
      });
      return { statement: result.statement, parsed: { format: result.parsed.format, lineCount: result.parsed.lines.length } };
    }
    if (name === "bank.statement.list") {
      await authorize("report:read");
      const accountRef = flagString(flags, "account") ?? flagString(flags, "account-id");
      const accountId = accountRef ? (await resolveAccountOrThrow(store, book.id, accountRef, companyId)).id : undefined;
      const limit = listLimitFlag();
      const cursor = flagString(flags, "cursor");
      const statements = await sub.listBankStatements(driver, {
        companyId,
        bookId: book.id,
        ...(accountId ? { accountId } : {}),
        ...(flagString(flags, "status") ? { status: flagString(flags, "status")! } : {}),
        ...(flagString(flags, "from") ?? flagString(flags, "from-date")
          ? { fromDate: (flagString(flags, "from") ?? flagString(flags, "from-date"))! }
          : {}),
        ...(flagString(flags, "to") ?? flagString(flags, "to-date")
          ? { toDate: (flagString(flags, "to") ?? flagString(flags, "to-date"))! }
          : {}),
        ...(flagString(flags, "q") ? { q: flagString(flags, "q")! } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(cursor ? { cursor } : {}),
      });
      const nextCursor = nextCursorFor(statements.length, cursor, limit);
      return { count: statements.length, ...(nextCursor ? { nextCursor } : {}), statements };
    }
    if (name === "bank.statement.get") {
      await authorize("report:read");
      const statement = await sub.getBankStatement(driver, { companyId, bookId: book.id, id: requiredFlag(flags, "id", "--id") });
      return { statement };
    }
    if (name === "bank.rule.add") {
      await authorize("reconciliation:manage");
      const accountRef = flagString(flags, "account") ?? flagString(flags, "account-id");
      const rule = await sub.createBankRule(driver, {
        companyId,
        bookId: book.id,
        name: requiredFlag(flags, "name", "--name"),
        pattern: requiredFlag(flags, "pattern", "--pattern"),
        ...(flagString(flags, "match-field") ? { matchField: flagString(flags, "match-field") as never } : {}),
        ...(accountRef ? { accountId: (await resolveAccountOrThrow(store, book.id, accountRef, companyId)).id } : {}),
        memo: flagString(flags, "memo") ?? null,
        ...(flagString(flags, "priority") ? { priority: Number(flagString(flags, "priority")) } : {}),
      });
      return { rule };
    }
    if (name === "bank.rule.list") {
      await authorize("report:read");
      const rules = await sub.listBankRules(driver, { companyId, bookId: book.id });
      return { count: rules.length, rules };
    }
    if (name === "bank.match") {
      const auth = await authorize("reconciliation:manage");
      const statementId = flagString(flags, "statement-id") ?? requiredFlag(flags, "id", "--statement-id or --id");
      const result = await sub.matchBankStatement(driver, store, {
        ...scope,
        statementId,
        actor: actorId(auth, flags, "created"),
      });
      return result as unknown as Record<string, unknown>;
    }
    if (name === "bank.reconcile") {
      const auth = await authorize("reconciliation:manage");
      const splitId = flagString(flags, "split-id");
      const line = await sub.reconcileBankLine(driver, store, {
        ...scope,
        lineId: requiredFlag(flags, "line-id", "--line-id"),
        txId: requiredFlag(flags, "tx-id", "--tx-id"),
        ...(splitId ? { splitId } : {}),
        actor: actorId(auth, flags, "created"),
      });
      return { line };
    }
    if (name === "bank.session.start") {
      const auth = await authorize("reconciliation:manage");
      const accountRef = flagString(flags, "account") ?? requiredFlag(flags, "account-id", "--account or --account-id");
      const account = await resolveAccountOrThrow(store, book.id, accountRef, companyId);
      const session = await sub.startReconciliationSession(driver, store, {
        companyId,
        bookId: book.id,
        accountId: account.id,
        statementId: flagString(flags, "statement-id") ?? null,
        startedBy: actorId(auth, flags, "started"),
      });
      return { session };
    }
    if (name === "bank.session.complete") {
      const auth = await authorize("reconciliation:manage");
      const sessionId = flagString(flags, "session-id") ?? requiredFlag(flags, "id", "--session-id or --id");
      const closedBy = actorId(auth, flags, "closed") ?? requiredFlag(flags, "closed-by", "--closed-by");
      const session = await sub.completeReconciliationSession(driver, store, {
        ...scope,
        sessionId,
        closedBy,
      });
      return { session };
    }

    if (name === "fx.rate.set") {
      await authorize("fx:manage");
      const rate = await sub.setFxRate(driver, {
        companyId,
        fromCurrency: requiredFlag(flags, "from-currency", "--from-currency"),
        toCurrency: requiredFlag(flags, "to-currency", "--to-currency"),
        rate: requiredFlag(flags, "rate", "--rate"),
        ...(flagString(flags, "date") ? { date: flagString(flags, "date")! } : {}),
        source: flagString(flags, "source") ?? null,
      });
      return rate;
    }
    if (name === "fx.rate.get") {
      await authorize("report:read");
      const rate = await sub.getFxRate(driver, {
        companyId,
        fromCurrency: requiredFlag(flags, "from-currency", "--from-currency"),
        toCurrency: requiredFlag(flags, "to-currency", "--to-currency"),
        ...(flagString(flags, "date") ? { date: flagString(flags, "date")! } : {}),
      });
      return { ...rate, rate: sub.wireRational(rate.rate) };
    }
    if (name === "fx.revalue") {
      const auth = await authorize("journal:post", { creatorId: "__pending_creator__" });
      await authorize("fx:manage");
      const result = await sub.postFxRevaluation(driver, store, {
        companyId,
        bookId: book.id,
        ...(flagString(flags, "as-of") ? { asOf: flagString(flags, "as-of")! } : {}),
        ...(flagString(flags, "base-currency") ? { baseCurrency: flagString(flags, "base-currency")! } : {}),
        ...actorFields(auth, flags, "created"),
        ...(auth ? { actorRoles: auth.roles } : {}),
        ...(flagString(flags, "role") ? { actorRole: flagString(flags, "role")! } : {}),
      });
      return result as unknown as Record<string, unknown>;
    }
    if (name === "fx.realized") {
      const auth = await authorize("journal:post", { creatorId: "__pending_creator__" });
      await authorize("fx:manage");
      const result = await sub.postRealizedFx(driver, store, {
        companyId,
        bookId: book.id,
        invoiceId: requiredFlag(flags, "invoice-id", "--invoice-id"),
        ...(flagString(flags, "settlement-date") ? { settlementDate: flagString(flags, "settlement-date")! } : {}),
        ...(flagString(flags, "settlement-rate") ? { settlementRate: flagString(flags, "settlement-rate")! } : {}),
        ...(flagString(flags, "issue-rate") ? { issueRate: flagString(flags, "issue-rate")! } : {}),
        baseCurrency: requiredFlag(flags, "base-currency", "--base-currency"),
        ...actorFields(auth, flags, "created"),
        ...(auth ? { actorRoles: auth.roles } : {}),
        ...(flagString(flags, "role") ? { actorRole: flagString(flags, "role")! } : {}),
      });
      return {
        invoiceId: result.invoiceId,
        baseCurrency: result.baseCurrency,
        gainLoss: sub.wireRational(result.gainLoss),
        transaction: result.transaction,
        replayed: result.replayed,
      };
    }
    if (name === "fx.consolidation") {
      await authorize("report:read");
      return await sub.fxConsolidationReport(driver, {
        companyId,
        bookId: book.id,
        ...(flagString(flags, "as-of") ? { asOf: flagString(flags, "as-of")! } : {}),
        baseCurrency: requiredFlag(flags, "base-currency", "--base-currency"),
      });
    }

    if (name === "dimension.cost-center.add") {
      await authorize("dimension:manage");
      const costCenter = await sub.createCostCenter(driver, {
        companyId,
        bookId: book.id,
        code: requiredFlag(flags, "code", "--code"),
        name: requiredFlag(flags, "name", "--name"),
        parentId: flagString(flags, "parent") ?? null,
      });
      return { costCenter };
    }
    if (name === "dimension.cost-center.list") {
      await authorize("report:read");
      const costCenters = await sub.listCostCenters(driver, {
        companyId,
        bookId: book.id,
        includeArchived: flagBool(flags, "include-archived"),
      });
      return { count: costCenters.length, costCenters };
    }
    if (name === "dimension.job.add") {
      await authorize("dimension:manage");
      const job = await sub.createJob(driver, {
        companyId,
        bookId: book.id,
        code: requiredFlag(flags, "code", "--code"),
        name: requiredFlag(flags, "name", "--name"),
        customerId: flagString(flags, "customer-id") ?? null,
      });
      return { job };
    }
    if (name === "dimension.job.list") {
      await authorize("report:read");
      const jobs = await sub.listJobs(driver, { companyId, bookId: book.id });
      return { count: jobs.length, jobs };
    }
    if (name === "dimension.tag") {
      await authorize("dimension:manage");
      const costCenterRef = flagString(flags, "cost-center");
      const jobRef = flagString(flags, "job");
      const costCenterId = costCenterRef ? (await sub.listCostCenters(driver, { companyId, bookId: book.id, includeArchived: true })).find((cc) => cc.id === costCenterRef || cc.code === costCenterRef)?.id ?? costCenterRef : null;
      const jobId = jobRef ? (await sub.listJobs(driver, { companyId, bookId: book.id })).find((item) => item.id === jobRef || item.code === jobRef)?.id ?? jobRef : null;
      const tag = await sub.tagTransactionDimension(driver, store, {
        ...scope,
        txId: requiredFlag(flags, "tx-id", "--tx-id"),
        costCenterId,
        jobId,
      });
      return { tag };
    }
    if (name === "budget.create") {
      const auth = await authorize("budget:manage");
      const budget = await sub.createBudget(driver, {
        companyId,
        bookId: book.id,
        name: requiredFlag(flags, "name", "--name"),
        fiscalYear: Number(requiredFlag(flags, "fiscal-year", "--fiscal-year")),
        ...(flagString(flags, "status") ? { status: flagString(flags, "status") as never } : {}),
        createdBy: actorId(auth, flags, "created"),
      });
      return { budget };
    }
    if (name === "budget.list") {
      await authorize("report:read");
      const yearRaw = flagString(flags, "fiscal-year");
      const budgets = await sub.listBudgets(driver, {
        companyId,
        bookId: book.id,
        ...(yearRaw ? { fiscalYear: Number(yearRaw) } : {}),
      });
      return { count: budgets.length, budgets };
    }
    if (name === "budget.amount.set") {
      await authorize("budget:manage");
      const accountRef = flagString(flags, "account") ?? flagString(flags, "account-id");
      if (!accountRef) throw new CliError("E_CLI_ARGS", "budget amount set requires --account or --account-id", 2);
      const account = await resolveAccountOrThrow(store, book.id, accountRef, companyId);
      const costCenterRef = flagString(flags, "cost-center");
      const jobRef = flagString(flags, "job");
      const costCenterId = costCenterRef ? (await sub.listCostCenters(driver, { companyId, bookId: book.id, includeArchived: true })).find((cc) => cc.id === costCenterRef || cc.code === costCenterRef)?.id ?? costCenterRef : null;
      const jobId = jobRef ? (await sub.listJobs(driver, { companyId, bookId: book.id })).find((item) => item.id === jobRef || item.code === jobRef)?.id ?? jobRef : null;
      const amount = await sub.setBudgetAmount(driver, {
        companyId,
        bookId: book.id,
        budgetId: requiredFlag(flags, "budget-id", "--budget-id"),
        accountId: account.id,
        period: requiredFlag(flags, "period", "--period"),
        amount: requiredFlag(flags, "amount", "--amount"),
        costCenterId,
        jobId,
      });
      return { amount: { ...amount, amount: sub.wireRational(amount.amount) } };
    }
    if (name === "budget.variance") {
      await authorize("report:read");
      const report = await sub.budgetVarianceReport(driver, {
        companyId,
        bookId: book.id,
        budgetId: requiredFlag(flags, "budget-id", "--budget-id"),
        ...(flagString(flags, "from-date") ? { fromDate: flagString(flags, "from-date")! } : {}),
        ...(flagString(flags, "to-date") ? { toDate: flagString(flags, "to-date")! } : {}),
        ...(flagString(flags, "currency") ? { currency: flagString(flags, "currency")! } : {}),
      });
      return {
        ...report,
        rows: report.rows.map((row) => ({
          ...row,
          budget: sub.wireRational(row.budget),
          actual: sub.wireRational(row.actual),
          variance: sub.wireRational(row.variance),
        })),
        totals: report.totals
          ? {
              budget: sub.wireRational(report.totals.budget),
              actual: sub.wireRational(report.totals.actual),
              variance: sub.wireRational(report.totals.variance),
            }
          : null,
      };
    }

    if (name === "scheduled.create") {
      const auth = await authorize("scheduled:manage");
      const templateRaw = parseJsonFlag(flags, "template");
      if (!isRecord(templateRaw)) throw new CliError("E_CLI_ARGS", "--template must be a JSON object", 2);
      const template = { ...templateRaw };
      if (Array.isArray(template.splits)) {
        template.splits = await Promise.all(
          template.splits.map(async (item) => {
            if (!isRecord(item)) return item;
            const ref = item.accountId ?? item.account;
            if (typeof ref !== "string") return item;
            const account = await resolveAccountOrThrow(store, book.id, ref, companyId);
            return { ...item, accountId: account.id };
          }),
        );
      }
      const scheduled = await sub.createScheduledTransaction(driver, store, {
        companyId,
        bookId: book.id,
        name: requiredFlag(flags, "name", "--name"),
        template,
        frequency: requiredFlag(flags, "frequency", "--frequency") as never,
        ...(flagString(flags, "interval-count") ? { intervalCount: Number(flagString(flags, "interval-count")) } : {}),
        startDate: requiredFlag(flags, "start-date", "--start-date"),
        endDate: flagString(flags, "end-date") ?? null,
        ...(flagString(flags, "day-of-month") ? { dayOfMonth: Number(flagString(flags, "day-of-month")) } : {}),
        createdBy: actorId(auth, flags, "created"),
      });
      return { scheduled };
    }
    if (name === "scheduled.list") {
      await authorize("report:read");
      const scheduled = await sub.listScheduledTransactions(driver, {
        companyId,
        bookId: book.id,
        ...(flagString(flags, "status") ? { status: flagString(flags, "status")! } : {}),
      });
      return { count: scheduled.length, scheduled };
    }
    if (name === "scheduled.run") {
      const auth = await authorize("journal:post", { creatorId: "__pending_creator__" });
      await authorize("scheduled:manage");
      const result = await sub.runScheduledTransactions(driver, store, {
        companyId,
        bookId: book.id,
        ...(flagString(flags, "as-of") ? { asOf: flagString(flags, "as-of")! } : {}),
        ...(auth ? { createdBy: auth.identity.id, postedBy: auth.identity.id, actorRoles: auth.roles } : {}),
        ...(!auth && flagString(flags, "created-by") ? { createdBy: flagString(flags, "created-by")! } : {}),
        ...(!auth && flagString(flags, "posted-by") ? { postedBy: flagString(flags, "posted-by")! } : {}),
        ...(flagString(flags, "role") ? { actorRole: flagString(flags, "role")! } : {}),
      });
      return result as unknown as Record<string, unknown>;
    }
    if (name === "scheduled.pause" || name === "scheduled.resume") {
      await authorize("scheduled:manage");
      const scheduled = await sub.setScheduledStatus(driver, {
        ...scope,
        id: requiredFlag(flags, "id", "--id"),
        status: name === "scheduled.pause" ? "paused" : "active",
      });
      return { scheduled };
    }
    if (name === "scheduled.runs") {
      await authorize("report:read");
      const runs = await sub.listScheduledRuns(driver, {
        companyId,
        bookId: book.id,
        ...(flagString(flags, "scheduled-id") ? { scheduledId: flagString(flags, "scheduled-id")! } : {}),
      });
      return { count: runs.length, runs };
    }

    if (name.startsWith("ai.")) {
      if (!ai) throw new CliError("E_AI_DISABLED", "AI workflows module is unavailable", 1);
      if (name === "ai.ingest") {
        const auth = await authorize("ai:manage");
        const fileRaw = flagString(flags, "file");
        const contentRaw = flagString(flags, "content");
        if (!fileRaw && contentRaw === undefined) throw new CliError("E_CLI_ARGS", "ai ingest requires --file <path> or --content <text>", 2);
        const bytes = fileRaw
          ? readRegularFileBounded(resolve(fileRaw), 16 * 1024 * 1024, "AI document file")
          : Buffer.from(contentRaw!, "utf8");
        const filename = flagString(flags, "filename") ?? (fileRaw ? basename(fileRaw) : "document.txt");
        const mimeType = flagString(flags, "format") ?? "text/plain";
        const result = await ai.ingestDocument(driver, store, {
          companyId,
          bookId: book.id,
          filename,
          mimeType,
          bytes,
          createdBy: actorId(auth, flags, "created"),
          ...(flagString(flags, "currency") ? { currencyId: flagString(flags, "currency")! } : {}),
        });
        return {
          proposal: result.proposal,
          attachment: result.attachment,
          sourceSha256: result.sourceSha256,
        };
      }
      if (name === "ai.mail.ingest") {
        const auth = await authorize("ai:manage");
        const mailFile = flagString(flags, "mail-file");
        let mailPort: import("@shing.wong/sure-accounting-host-node/ports").MailPort;
        if (mailFile) {
          const parsed = JSON.parse(
            readRegularFileBounded(resolve(mailFile), 16 * 1024 * 1024, "mail fixture file").toString("utf8"),
          ) as unknown;
          const list = Array.isArray(parsed)
            ? parsed
            : isRecord(parsed) && Array.isArray(parsed.inbound)
              ? parsed.inbound
              : null;
          if (!list) throw new CliError("E_CLI_ARGS", "--mail-file must be a JSON array or {inbound:[...]}", 2);
          if (list.length > 100) throw new CliError("E_CLI_ARGS", "--mail-file exceeds 100 messages", 2);
          const inbound = list.map((item, index) => {
            if (!isRecord(item)) throw new CliError("E_CLI_ARGS", `--mail-file[${index}] must be an object`, 2);
            if (Array.isArray(item.attachments) && item.attachments.length > 32) {
              throw new CliError("E_CLI_ARGS", `--mail-file[${index}] exceeds 32 attachments`, 2);
            }
            const attachments = Array.isArray(item.attachments)
              ? item.attachments.map((att) => {
                  if (!isRecord(att)) throw new CliError("E_CLI_ARGS", "mail attachment must be an object", 2);
                  const contentBase64 = typeof att.contentBase64 === "string" ? att.contentBase64 : "";
                  if (contentBase64.length > Math.ceil((16 * 1024 * 1024 * 4) / 3) + 8) {
                    throw new CliError("E_CLI_ARGS", "mail attachment exceeds the 16 MiB bound", 2);
                  }
                  const bytes = Buffer.from(contentBase64, "base64");
                  if (bytes.byteLength > 16 * 1024 * 1024) {
                    throw new CliError("E_CLI_ARGS", "mail attachment exceeds the 16 MiB bound", 2);
                  }
                  const filename = String(att.filename ?? "attachment.bin");
                  const mimeType = String(att.mimeType ?? "application/octet-stream");
                  if (/[\r\n\u0000-\u001f\u007f]/.test(filename) || /[\r\n\u0000-\u001f\u007f]/.test(mimeType)) {
                    throw new CliError("E_CLI_ARGS", "mail attachment metadata contains control characters", 2);
                  }
                  return {
                    filename,
                    mimeType,
                    contentBase64,
                    sha256: createHash("sha256").update(bytes).digest("hex"),
                  };
                })
              : [];
            return {
              id: String(item.id ?? `mail-${index + 1}`),
              from: String(item.from ?? ""),
              subject: String(item.subject ?? ""),
              receivedAt: String(item.receivedAt ?? new Date(0).toISOString()),
              attachments,
            };
          });
          mailPort = {
            async send() {
              throw new CliError("E_MAIL_DISABLED", "offline mail fixture is read-only", 1);
            },
            async ingest() {
              return inbound;
            },
          };
        } else {
          const envPort = ai.mailPortFromEnv(ctx.env);
          if (!envPort) {
            throw new CliError("E_MAIL_DISABLED", "ai mail ingest requires --mail-file or SURE_ACCOUNTING_MAIL_ENABLED=1 with SURE_ACCOUNTING_MAIL_OUTBOX_DIR", 1);
          }
          mailPort = envPort;
        }
        const result = await ai.ingestMailInbox(driver, store, {
          companyId,
          bookId: book.id,
          mailPort,
          createdBy: actorId(auth, flags, "created"),
          ...(flagString(flags, "currency") ? { currencyId: flagString(flags, "currency")! } : {}),
          brainPort: host.createFakeBrainPort({}),
        });
        return result as unknown as Record<string, unknown>;
      }
      if (name === "ai.categorize") {
        const auth = await authorize("ai:manage");
        const proposal = await ai.autoCategorizeProposal(driver, store, {
          companyId,
          bookId: book.id,
          description: requiredFlag(flags, "description", "--description"),
          contactName: flagString(flags, "contact-id") ?? flagString(flags, "name") ?? null,
          ...(flagString(flags, "amount") ? { amount: flagString(flags, "amount")! } : {}),
          createdBy: actorId(auth, flags, "created"),
        });
        return { proposal };
      }
      if (name === "ai.anomalies") {
        const auth = await authorize("ai:manage");
        const proposals = await ai.detectAnomalies(driver, store, {
          companyId,
          bookId: book.id,
          ...(flagString(flags, "as-of") ? { asOf: flagString(flags, "as-of")! } : {}),
          createdBy: actorId(auth, flags, "created"),
        });
        return { count: proposals.length, proposals };
      }
      if (name === "ai.proposals") {
        await authorize("ai:read");
        const proposals = await ai.listAiProposals(driver, {
          companyId,
          bookId: book.id,
          ...(flagString(flags, "status") ? { status: flagString(flags, "status")! } : {}),
          ...(optionalPositiveInt(flags, "limit") !== undefined ? { limit: optionalPositiveInt(flags, "limit")! } : {}),
        });
        return { count: proposals.length, proposals };
      }
      if (name === "ai.approve") {
        const auth = await authorize("ai:approve");
        const proposalId = flagString(flags, "proposal-id") ?? requiredFlag(flags, "id", "--proposal-id or --id");
        const approvedBy = actorId(auth, flags, "approved") ?? requiredFlag(flags, "approved-by", "--approved-by");
        let mfaVerified = false;
        if (auth) {
          mfaVerified = auth.mfaEnabled && auth.mfaAuthenticated;
          if (!mfaVerified) {
            throw new CliError("E_MFA_REQUIRED", "auth-active AI approval requires an enrolled real MFA-verified session", 3);
          }
        } else {
          mfaVerified = flagBool(flags, "mfa-verified");
        }
        const result = await ai.approveAiProposal(driver, store, {
          companyId,
          bookId: book.id,
          proposalId,
          approvedBy,
          mfaVerified,
          authActive: Boolean(auth),
          ...(auth?.mfaMethod ? { mfaMethod: auth.mfaMethod } : {}),
          post: flagBool(flags, "post"),
          ...(auth ? { actorRoles: auth.roles } : flagString(flags, "role") ? { actorRole: flagString(flags, "role")!, actorRoles: [flagString(flags, "role")!] } : {}),
        });
        return result as unknown as Record<string, unknown>;
      }
      if (name === "ai.reject") {
        const auth = await authorize("ai:approve");
        const proposalId = flagString(flags, "proposal-id") ?? requiredFlag(flags, "id", "--proposal-id or --id");
        const reviewedBy = actorId(auth, flags, "reviewed") ?? requiredFlag(flags, "reviewed-by", "--reviewed-by");
        const proposal = await ai.rejectAiProposal(driver, { companyId, bookId: book.id, id: proposalId, reviewedBy });
        return { proposal };
      }
      if (name === "ai.qa") {
        await authorize("ai:read");
        const result = await ai.qaFinancial(driver, store, {
          companyId,
          bookId: book.id,
          question: requiredFlag(flags, "question", "--question"),
        });
        return result as unknown as Record<string, unknown>;
      }
      if (name === "ai.checklist") {
        await authorize("ai:read");
        const result = await ai.monthEndChecklist(driver, store, {
          companyId,
          bookId: book.id,
          ...(flagString(flags, "as-of") ? { asOf: flagString(flags, "as-of")! } : {}),
        });
        return result as unknown as Record<string, unknown>;
      }
    }

    throw new CliError("E_CLI_UNSUPPORTED", `unknown subledger command '${name}'`, 2);
}