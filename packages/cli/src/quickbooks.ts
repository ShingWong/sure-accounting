// SPDX-License-Identifier: MIT
// Lazy QuickBooks import/export CLI handlers. The QuickBooks bridge module is
// imported only when a quickbooks.* verb runs.

import { resolve } from "node:path";
import { CliError, flagBool, flagString, type Context, type Flags } from "./framework.js";
import { assertCliSession, authorizeGl, openHost, resolveAuthorizedBook } from "./gl.js";
import { planOnlyEnvelope } from "./dry-run.js";
import { dbTarget } from "./framework.js";

const IMPORT_FORMATS = new Set([
  "auto",
  "iif",
  "qbo-csv",
  "qbo-zip",
  "qbo-dir",
  "qbo-coa",
  "qbo-customers",
  "qbo-vendors",
  "qbo-journal",
  "qbo-invoices",
  "qbo-bills",
  "qbo-trial-balance",
]);

const EXPORT_FORMATS = new Set([
  "auto",
  "iif",
  "qbo-zip",
  "qbo-coa",
  "qbo-customers",
  "qbo-vendors",
  "qbo-journal",
  "qbo-invoices",
  "qbo-bills",
  "qbo-trial-balance",
  "qb_desktop_iif_v1",
  "sure_qbo_archive_v1",
  "qbo_import_csv_v1",
]);

function inferExportFormat(file: string, requested: string): string {
  if (requested !== "auto") return requested;
  const lower = file.toLowerCase();
  if (lower.endsWith(".iif")) return "iif";
  if (lower.endsWith(".zip")) return "qbo-zip";
  const base = lower.split(/[\\/]/).pop() ?? lower;
  if (base === "chart-of-accounts.csv") return "qbo-coa";
  if (base === "customers.csv") return "qbo-customers";
  if (base === "vendors.csv") return "qbo-vendors";
  if (base === "journal.csv") return "qbo-journal";
  if (base === "invoices.csv") return "qbo-invoices";
  if (base === "bills.csv") return "qbo-bills";
  if (base === "trial-balance.csv") return "qbo-trial-balance";
  return "qbo-zip";
}

export async function runQuickBooksCommand(
  name: string,
  flags: Flags,
  ctx: Context,
): Promise<Record<string, unknown>> {
  if (name === "quickbooks.import") return runQuickBooksImport(flags, ctx);
  if (name === "quickbooks.export") return runQuickBooksExport(flags, ctx);
  throw new CliError("E_CLI_UNSUPPORTED", `unknown QuickBooks command '${name}'`, 2);
}

async function runQuickBooksImport(flags: Flags, ctx: Context): Promise<Record<string, unknown>> {
  const dryRun = flagBool(flags, "dry-run");
  const fileRaw = flagString(flags, "file");
  const content = flagString(flags, "content");
  if (!fileRaw && content === undefined) {
    throw new CliError("E_CLI_ARGS", "quickbooks import requires --file <path> or --content <text>", 2);
  }
  const formatRaw = (flagString(flags, "format") ?? "auto").toLowerCase();
  if (!IMPORT_FORMATS.has(formatRaw)) {
    throw new CliError("E_CLI_ARGS", `unsupported quickbooks import --format "${formatRaw}"`, 2);
  }
  const encodingRaw = flagString(flags, "encoding");
  if (encodingRaw !== undefined && encodingRaw !== "utf-8" && encodingRaw !== "windows-1252") {
    throw new CliError("E_CLI_ARGS", "--encoding must be utf-8 or windows-1252", 2);
  }
  const opened = await openHost(flags, ctx, { dryRun });
  try {
    const { host, driver } = opened;
    await assertCliSession(host, driver, flags, ctx);
    const { book, companyId, auth } = await resolveAuthorizedBook(host, opened, flags, ctx, "account:manage");
    await authorizeGl(host, driver, flags, ctx, "journal:post", companyId, {
      creatorId: "external-quickbooks-import",
    });
    void auth;
    const qb = await import("@shing.wong/sure-accounting-host-node/quickbooks");
    const sourcePath = fileRaw ? resolve(fileRaw) : undefined;
    const sourceId = flagString(flags, "source-id");
    const expectedPlanFingerprint = flagString(flags, "expected-plan-hash");
    const filename = flagString(flags, "filename");
    const result = await qb.importQuickBooks(driver, {
      ...(sourcePath ? { path: sourcePath } : {}),
      ...(content !== undefined ? { content } : {}),
      ...(filename ? { filename } : {}),
      format: formatRaw as never,
      companyId,
      bookId: book.id,
      ...(sourceId ? { sourceId } : {}),
      ...(expectedPlanFingerprint ? { expectedPlanFingerprint } : {}),
      ...(encodingRaw ? { encoding: encodingRaw as "utf-8" | "windows-1252" } : {}),
      dryRun,
    });
    if (!dryRun) return result as unknown as Record<string, unknown>;
    const planTarget = sourcePath ?? filename ?? "inline-content";
    return planOnlyEnvelope({
      command: "quickbooks.import",
      planPrecision: "deterministic",
      planMechanism: "pure_plan",
      actions: [{
        action: "validate_and_plan_quickbooks_import",
        target: planTarget,
        summary: `validate QuickBooks ${result.format} import and compute L1-L4 reconciliation without mutation`,
      }],
      plan: {
        format: result.format,
        sourceSystem: result.sourceSystem,
        companyId: result.companyId,
        bookId: result.bookId,
        planFingerprint: result.planFingerprint,
        reconciliation: result.reconciliation,
        counts: result.counts,
        warnings: result.warnings,
        trialBalancePreview: result.trialBalancePreview,
      },
      sideEffectsSuppressed: opened.sideEffects ?? [],
    });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string" && String((error as { code?: unknown }).code).startsWith("E_") && error instanceof Error) {
      throw error;
    }
    if (error instanceof Error && /^ENOENT/.test(error.message)) {
      throw new CliError("E_CLI_ARGS", `QuickBooks import file not found: ${fileRaw ?? ""}`, 2);
    }
    throw error;
  } finally {
    await opened.driver.close().catch(() => undefined);
  }
}

async function runQuickBooksExport(flags: Flags, ctx: Context): Promise<Record<string, unknown>> {
  const dryRun = flagBool(flags, "dry-run");
  const fileRaw = flagString(flags, "file");
  if (!fileRaw) throw new CliError("E_CLI_ARGS", "quickbooks export requires --file <path>", 2);
  const requestedFormat = (flagString(flags, "format") ?? "auto").toLowerCase();
  if (!EXPORT_FORMATS.has(requestedFormat)) {
    throw new CliError("E_CLI_ARGS", `unsupported quickbooks export --format "${requestedFormat}"`, 2);
  }
  const targetPath = resolve(fileRaw);
  const target = dbTarget(flags, ctx.env);
  if (target.path && resolve(target.path) === targetPath) {
    throw new CliError("E_CLI_ARGS", "quickbooks export --file must not overwrite the active --db ledger file", 2);
  }
  const effectiveFormat = inferExportFormat(fileRaw, requestedFormat);
  const includeNonPosted = flagBool(flags, "include-non-posted");
  const asOfDate = flagString(flags, "as-of");
  const opened = await openHost(flags, ctx, { dryRun });
  try {
    const { host, driver } = opened;
    await assertCliSession(host, driver, flags, ctx);
    const { book, companyId } = await resolveAuthorizedBook(host, opened, flags, ctx, "report:read");
    const qb = await import("@shing.wong/sure-accounting-host-node/quickbooks");
    if (dryRun) {
      const preview = await qb.exportQuickBooks(driver, {
        companyId,
        bookId: book.id,
        format: effectiveFormat as never,
        includeNonPosted,
        ...(asOfDate ? { asOfDate } : {}),
      });
      return planOnlyEnvelope({
        command: "quickbooks.export",
        planPrecision: "deterministic",
        planMechanism: "pure_plan",
        actions: [{
          action: "export_quickbooks_plan",
          target: targetPath,
          summary: "validate QuickBooks export read-only without writing files",
        }],
        plan: {
          format: preview.format,
          compatibilityProfile: preview.compatibilityProfile,
          file: targetPath,
          counts: {
            accounts: preview.accounts,
            customers: preview.customers,
            vendors: preview.vendors,
            transactions: preview.transactions,
            splits: preview.splits,
            invoices: preview.invoices,
            bills: preview.bills,
            creditNotes: preview.creditNotes,
            payments: preview.payments,
          },
          bytes: preview.bytesWritten,
        },
        sideEffectsSuppressed: opened.sideEffects ?? [],
      });
    }
    const result = await qb.exportQuickBooks(driver, {
      companyId,
      bookId: book.id,
      format: effectiveFormat as never,
      path: targetPath,
      includeNonPosted,
      ...(asOfDate ? { asOfDate } : {}),
    });
    return {
      format: result.format,
      compatibilityProfile: result.compatibilityProfile,
      path: result.path ?? targetPath,
      accounts: result.accounts,
      customers: result.customers,
      vendors: result.vendors,
      transactions: result.transactions,
      splits: result.splits,
      invoices: result.invoices,
      bills: result.bills,
      creditNotes: result.creditNotes,
      payments: result.payments,
      bytes: result.bytesWritten,
    };
  } finally {
    await opened.driver.close().catch(() => undefined);
  }
}
