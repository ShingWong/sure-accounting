// SPDX-License-Identifier: MIT
// Public clean-room QuickBooks import/export entrypoints. Loaded only via the
// lazy @shing.wong/sure-accounting-host-node/quickbooks subpath.

import { lstatSync, readdirSync, readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { basename, dirname, extname, resolve } from "node:path";
import type { StoreDriver } from "@shing.wong/sure-store";
import {
  addRational,
  normalizeRational,
  type RationalAmount,
} from "@shing.wong/sure-accounting-model";
import { AccountingError } from "../errors.js";
import { placeholderFor } from "../driver.js";
import {
  formatQbDate,
  formatRationalDecimal,
  importError,
  mapQbAccountType,
  normalizeSourceId,
  parseQbDate,
  rationalEquals,
  sanitizeCsvCell,
  sha256Hex,
  sumRationals,
  sureToQbAccountType,
} from "./util.js";
import { parseIif, serializeIif } from "./iif.js";
import {
  csvDocument,
  emptyParsedQboData,
  parseQboCsvBundle,
  parseQboCsvFile,
  QBO_CSV_ALLOWLIST,
  QBO_CSV_FILENAMES,
  type ParsedQboCsvData,
  type QboCsvFileType,
} from "./qbo-csv.js";
import {
  commitQuickBooksPlan,
  computeMigrationDbStateFingerprint,
  planQuickBooksImport,
  type MigrationPlan,
} from "./planner.js";
import { createZipArchive, readZipArchive } from "./zip.js";
import type {
  CanonicalMigrationDataset,
  CanonicalParty,
  CanonicalTrialBalanceReference,
  QuickBooksCompatibilityProfile,
  QuickBooksEncoding,
  QuickBooksExportFormat,
  QuickBooksExportOptions,
  QuickBooksExportResult,
  QuickBooksImportOptions,
  QuickBooksImportResult,
  QuickBooksSourceFormat,
  QuickBooksSourceSystem,
} from "./types.js";

export * from "./types.js";
export type { MigrationPlan } from "./planner.js";
export {
  parseIif,
  serializeIif,
  parseQboCsvFile,
  parseQboCsvBundle,
  commitQuickBooksPlan,
  planQuickBooksImport,
  computeMigrationDbStateFingerprint,
  createZipArchive,
  readZipArchive,
};

class DryRunRollbackSentinel extends Error {
  constructor() {
    super("quickbooks dry-run rollback");
    this.name = "DryRunRollbackSentinel";
  }
}

interface SourceInput {
  format: QuickBooksSourceFormat;
  sourceSystem: QuickBooksSourceSystem;
  sourceFileHash: string;
  migrationSourceId: string;
  detectedEncoding: QuickBooksEncoding;
  accounts: CanonicalMigrationDataset["accounts"];
  customers: CanonicalMigrationDataset["customers"];
  vendors: CanonicalMigrationDataset["vendors"];
  transactions: CanonicalMigrationDataset["transactions"];
  invoices: CanonicalMigrationDataset["invoices"];
  bills: CanonicalMigrationDataset["bills"];
  sawInvoicesFile: boolean;
  sawBillsFile: boolean;
  trialBalanceReference: CanonicalTrialBalanceReference | null;
  trialBalanceRows: CanonicalMigrationDataset["trialBalanceRows"];
  warnings: string[];
  path?: string;
}

function qboFormatToFileType(format: string): QboCsvFileType | null {
  if (format === "qbo-coa") return "qbo-coa";
  if (format === "qbo-customers") return "qbo-customers";
  if (format === "qbo-vendors") return "qbo-vendors";
  if (format === "qbo-journal") return "qbo-journal";
  if (format === "qbo-invoices") return "qbo-invoices";
  if (format === "qbo-bills") return "qbo-bills";
  if (format === "qbo-trial-balance") return "qbo-trial-balance";
  return null;
}

function inferFormatForPath(path: string, explicit: string | undefined): string {
  if (explicit && explicit !== "auto") return explicit;
  const stats = lstatSync(path);
  if (stats.isDirectory()) return "qbo-dir";
  const ext = extname(path).toLowerCase();
  if (ext === ".iif") return "iif";
  if (ext === ".zip") return "qbo-zip";
  const base = basename(path).toLowerCase();
  const qboType = QBO_CSV_FILENAMES[base];
  if (qboType) return qboType;
  if (ext === ".csv") return "qbo-csv";
  return "iif";
}

function buildBundleFilesHash(files: ReadonlyMap<string, Uint8Array>): string {
  const parts: string[] = [];
  for (const name of QBO_CSV_ALLOWLIST) {
    const bytes = files.get(name);
    if (bytes) parts.push(`${name}:${sha256Hex(bytes)}`);
  }
  return sha256Hex(parts.join("\n"));
}

function readFileBounded(path: string, maxBytes: number, label: string): Uint8Array {
  const stats = lstatSync(path);
  if (stats.isSymbolicLink()) throw importError(`${label} must not be a symlink`);
  if (!stats.isFile()) throw importError(`${label} must be a regular file`);
  if (stats.size > maxBytes) throw importError(`${label} exceeds ${maxBytes} bytes`);
  return new Uint8Array(readFileSync(path));
}

function readQboDirectory(path: string): { files: Map<string, Uint8Array>; warnings: string[] } {
  const stats = lstatSync(path);
  if (stats.isSymbolicLink()) throw importError("qbo-dir path must not be a symlink");
  if (!stats.isDirectory()) throw importError("qbo-dir path must be a directory");
  const entries = readdirSync(path).sort();
  if (entries.length > 64) throw importError("qbo-dir exceeds 64 files");
  const files = new Map<string, Uint8Array>();
  let total = 0;
  for (const entry of entries) {
    const full = resolve(path, entry);
    const info = lstatSync(full);
    if (info.isSymbolicLink()) throw importError(`qbo-dir entry is a symlink: ${entry}`);
    if (!info.isFile()) throw importError(`qbo-dir entry is not a regular file: ${entry}`);
    if (!QBO_CSV_ALLOWLIST.includes(entry)) {
      throw importError(`qbo-dir contains an unknown or unrecognized file: ${entry}`, {
        reason: "unknown_qbo_dir_file",
        entry,
      });
    }
    if (info.size > 16 * 1024 * 1024) throw importError(`qbo-dir entry exceeds 16 MiB: ${entry}`);
    total += info.size;
    if (total > 16 * 1024 * 1024) throw importError("qbo-dir exceeds 16 MiB total");
    files.set(entry, new Uint8Array(readFileSync(full)));
  }
  return { files, warnings: [] };
}

function parsedBundleToSource(input: {
  parsed: ParsedQboCsvData;
  format: QuickBooksSourceFormat;
  sourceFileHash: string;
  migrationSourceId: string;
  path?: string;
  extraWarnings?: string[];
}): SourceInput {
  return {
    format: input.format,
    sourceSystem: "quickbooks_online",
    sourceFileHash: input.sourceFileHash,
    migrationSourceId: input.migrationSourceId,
    detectedEncoding: "utf-8",
    accounts: input.parsed.accounts,
    customers: input.parsed.customers,
    vendors: input.parsed.vendors,
    transactions: input.parsed.transactions,
    invoices: input.parsed.invoices,
    bills: input.parsed.bills,
    sawInvoicesFile: input.parsed.sawInvoicesFile,
    sawBillsFile: input.parsed.sawBillsFile,
    trialBalanceReference: input.parsed.trialBalanceReference,
    trialBalanceRows: input.parsed.trialBalanceRows,
    warnings: [...input.parsed.warnings, ...(input.extraWarnings ?? [])],
    ...(input.path ? { path: input.path } : {}),
  };
}

function sourceFromBytes(bytes: Uint8Array, options: QuickBooksImportOptions, sourcePath?: string): SourceInput {
  const explicit = String(options.format ?? "auto").toLowerCase();
  const filename = options.filename ?? (sourcePath ? basename(sourcePath) : "");
  let format = explicit;
  if (format === "auto") {
    if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b) format = "qbo-zip";
    else if (filename.toLowerCase().endsWith(".iif")) format = "iif";
    else if (filename.toLowerCase().endsWith(".zip")) format = "qbo-zip";
    else if (filename.toLowerCase().endsWith(".csv")) {
      format = QBO_CSV_FILENAMES[filename.toLowerCase()] ?? "qbo-csv";
    } else if (new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, 64)).trimStart().startsWith("!")) {
      format = "iif";
    } else {
      throw importError("QuickBooks input format could not be auto-detected; pass format explicitly");
    }
  }
  const sourceId = options.sourceId
    ? normalizeSourceId(options.sourceId)
    : normalizeSourceId(filename || "quickbooks-import");
  if (format === "iif") {
    const encoding: QuickBooksEncoding = options.encoding ?? "utf-8";
    const parsed = parseIif(bytes, { encoding, fileKey: "iif" });
    return {
      format: "iif",
      sourceSystem: "quickbooks_desktop",
      sourceFileHash: sha256Hex(bytes),
      migrationSourceId: sourceId,
      detectedEncoding: encoding,
      accounts: parsed.accounts,
      customers: parsed.customers,
      vendors: parsed.vendors,
      transactions: parsed.transactions,
      invoices: [],
      bills: [],
      sawInvoicesFile: false,
      sawBillsFile: false,
      trialBalanceReference: null,
      trialBalanceRows: [],
      warnings: parsed.warnings,
      ...(sourcePath ? { path: sourcePath } : {}),
    };
  }
  if (format === "qbo-zip") {
    if (bytes.length > 16 * 1024 * 1024) throw importError("QuickBooks ZIP exceeds 16 MiB");
    return importQuickBooksZipBytesSyncPlaceholder(bytes, sourceId, sourcePath);
  }
  const fileType = qboFormatToFileType(format);
  if (fileType) {
    const parsed = parseQboCsvFile(fileType, bytes, { filename });
    const base = emptyParsedQboData();
    base.accounts = parsed.accounts ?? [];
    base.customers = parsed.customers ?? [];
    base.vendors = parsed.vendors ?? [];
    base.transactions = parsed.transactions ?? [];
    base.invoices = parsed.invoices ?? [];
    base.bills = parsed.bills ?? [];
    base.sawInvoicesFile = parsed.sawInvoicesFile === true;
    base.sawBillsFile = parsed.sawBillsFile === true;
    base.trialBalanceReference = parsed.trialBalanceReference ?? null;
    base.trialBalanceRows = parsed.trialBalanceRows ?? [];
    base.warnings = parsed.warnings ?? [];
    return parsedBundleToSource({
      parsed: base,
      format: "qbo-csv",
      sourceFileHash: sha256Hex(bytes),
      migrationSourceId: sourceId,
      ...(sourcePath ? { path: sourcePath } : {}),
    });
  }
  if (format === "qbo-csv") {
    // A single unnamed CSV: infer its type from its header when possible.
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, Math.min(bytes.length, 4096)));
    const lower = text.toLowerCase();
    let inferred: QboCsvFileType | null = null;
    if (lower.includes("invoice no.") || lower.includes("invoice #")) inferred = "qbo-invoices";
    else if (lower.includes("bill no.") || lower.includes("bill #")) inferred = "qbo-bills";
    else if (lower.includes("debit") && lower.includes("credit") && /\bdate\b/.test(lower) && /\baccount\b/.test(lower)) {
      inferred = lower.includes("original amount") ? "qbo-trial-balance" : "qbo-journal";
    } else if (/\bcustomer\b/.test(lower) && !lower.includes("invoice")) inferred = "qbo-customers";
    else if (/\bvendor\b/.test(lower)) inferred = "qbo-vendors";
    else if (/\btype\b/.test(lower) && /\baccount\b/.test(lower)) inferred = "qbo-coa";
    if (!inferred) throw importError("QuickBooks CSV file type could not be inferred; pass format explicitly");
    const parsed = parseQboCsvFile(inferred, bytes, { filename });
    const base = emptyParsedQboData();
    base.accounts = parsed.accounts ?? [];
    base.customers = parsed.customers ?? [];
    base.vendors = parsed.vendors ?? [];
    base.transactions = parsed.transactions ?? [];
    base.invoices = parsed.invoices ?? [];
    base.bills = parsed.bills ?? [];
    base.sawInvoicesFile = parsed.sawInvoicesFile === true;
    base.sawBillsFile = parsed.sawBillsFile === true;
    base.trialBalanceReference = parsed.trialBalanceReference ?? null;
    base.trialBalanceRows = parsed.trialBalanceRows ?? [];
    base.warnings = parsed.warnings ?? [];
    return parsedBundleToSource({
      parsed: base,
      format: "qbo-csv",
      sourceFileHash: sha256Hex(bytes),
      migrationSourceId: sourceId,
      ...(sourcePath ? { path: sourcePath } : {}),
    });
  }
  throw importError(`unsupported QuickBooks import format "${format}"`);
}

function importQuickBooksZipBytesSyncPlaceholder(
  _bytes: Uint8Array,
  _sourceId: string,
  _sourcePath?: string,
): SourceInput {
  throw new Error("ZIP source must be loaded asynchronously");
}

async function sourceFromZipBytes(bytes: Uint8Array, options: QuickBooksImportOptions, sourcePath?: string): Promise<SourceInput> {
  if (bytes.length > 16 * 1024 * 1024) throw importError("QuickBooks ZIP exceeds 16 MiB");
  const entries = await readZipArchive(bytes);
  const files = new Map<string, Uint8Array>();
  for (const [name, data] of entries) {
    if (name === "manifest.json") {
      try {
        const manifest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data)) as Record<string, unknown>;
        if (manifest && typeof manifest === "object" && manifest.compatibilityProfile !== undefined) {
          if (String(manifest.compatibilityProfile) !== "sure_qbo_archive_v1") {
            throw importError("ZIP manifest has an unsupported compatibilityProfile", {
              compatibilityProfile: manifest.compatibilityProfile,
            });
          }
        }
      } catch (error) {
        if (error instanceof AccountingError) throw error;
        throw importError("ZIP manifest.json is not valid JSON", undefined, error);
      }
      continue;
    }
    if (!QBO_CSV_ALLOWLIST.includes(name)) {
      throw importError(`ZIP archive contains an unknown entry: ${name}`, { reason: "unknown_zip_entry", name });
    }
    files.set(name, data);
  }
  if (files.size === 0) throw importError("QuickBooks ZIP archive contains no recognized CSV files");
  const parsed = parseQboCsvBundle(files);
  const filename = options.filename ?? (sourcePath ? basename(sourcePath) : "quickbooks.zip");
  const sourceId = options.sourceId
    ? normalizeSourceId(options.sourceId)
    : normalizeSourceId(filename.replace(/\.zip$/i, ""));
  return parsedBundleToSource({
    parsed,
    format: "qbo-zip",
    sourceFileHash: sha256Hex(bytes),
    migrationSourceId: sourceId,
    ...(sourcePath ? { path: sourcePath } : {}),
  });
}

async function loadSource(options: QuickBooksImportOptions): Promise<SourceInput> {
  const path = options.path ?? options.file;
  const content = options.bytes ?? options.content;
  if (content !== undefined) {
    const bytes =
      typeof content === "string"
        ? new TextEncoder().encode(content)
        : content;
    const explicit = String(options.format ?? "auto").toLowerCase();
    const filename = options.filename ?? "";
    const resolvedFormat = (
      explicit === "auto"
        ? filename.toLowerCase().endsWith(".zip") || (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b)
          ? "qbo-zip"
          : explicit
        : explicit
    ) as QuickBooksImportOptions["format"];
    if (resolvedFormat === "qbo-zip") return sourceFromZipBytes(bytes, { ...options, format: "qbo-zip" });
    return sourceFromBytes(
      bytes,
      resolvedFormat === undefined || resolvedFormat === "auto"
        ? { ...options, format: "auto" }
        : { ...options, format: resolvedFormat },
    );
  }
  if (!path) throw new AccountingError("E_CLI_ARGS", "QuickBooks import requires path/file or content/bytes");
  const resolvedPath = resolve(path);
  const stats = lstatSync(resolvedPath);
  if (stats.isSymbolicLink()) throw importError("QuickBooks import path must not be a symlink");
  const format = inferFormatForPath(resolvedPath, options.format);
  if (format === "qbo-dir") {
    const statsDir = lstatSync(resolvedPath);
    if (statsDir.isSymbolicLink() || !statsDir.isDirectory()) throw importError("qbo-dir path must be a directory");
    const { files } = readQboDirectory(resolvedPath);
    if (files.size === 0) throw importError("qbo-dir contains no recognized CSV files");
    const parsed = parseQboCsvBundle(files);
    const sourceId = options.sourceId
      ? normalizeSourceId(options.sourceId)
      : normalizeSourceId(basename(resolvedPath));
    return parsedBundleToSource({
      parsed,
      format: "qbo-dir",
      sourceFileHash: buildBundleFilesHash(files),
      migrationSourceId: sourceId,
      path: resolvedPath,
    });
  }
  if (format === "qbo-zip") {
    if (stats.isDirectory()) throw importError("qbo-zip path must be a file");
    const bytes = readFileBounded(resolvedPath, 16 * 1024 * 1024, "QuickBooks ZIP");
    return sourceFromZipBytes(bytes, options, resolvedPath);
  }
  if (format === "iif") {
    const bytes = readFileBounded(resolvedPath, 32 * 1024 * 1024, "QuickBooks IIF file");
    return sourceFromBytes(bytes, { ...options, format: "iif" }, resolvedPath);
  }
  const fileType = qboFormatToFileType(format);
  if (fileType || format === "qbo-csv") {
    const bytes = readFileBounded(resolvedPath, 16 * 1024 * 1024, "QuickBooks CSV file");
    return sourceFromBytes(
      bytes,
      {
        ...options,
        format: (format === "qbo-csv" ? fileType ?? "qbo-csv" : format) as NonNullable<
          QuickBooksImportOptions["format"]
        >,
      },
      resolvedPath,
    );
  }
  // If explicit format was auto and path extension was unrecognized, sourceFromBytes will error.
  const bytes = readFileBounded(resolvedPath, 32 * 1024 * 1024, "QuickBooks import file");
  return sourceFromBytes(bytes, options, resolvedPath);
}

function toCanonicalDataset(source: SourceInput, options: QuickBooksImportOptions): CanonicalMigrationDataset {
  return {
    sourceSystem: source.sourceSystem,
    sourceFormat: source.format,
    sourceFileHash: source.sourceFileHash,
    migrationSourceId: options.sourceId ? normalizeSourceId(options.sourceId) : source.migrationSourceId,
    detectedEncoding: source.detectedEncoding,
    accounts: source.accounts,
    customers: source.customers,
    vendors: source.vendors,
    transactions: source.transactions,
    invoices: source.invoices,
    bills: source.bills,
    sawInvoicesFile: source.sawInvoicesFile,
    sawBillsFile: source.sawBillsFile,
    trialBalanceReference: source.trialBalanceReference,
    trialBalanceRows: source.trialBalanceRows,
    warnings: source.warnings,
  };
}

async function resolveScopeForLock(
  tx: any,
  options: QuickBooksImportOptions,
): Promise<{ companyId: string; bookId: string }> {
  if (options.bookId) {
    const rows = await tx.query(
      `SELECT id, company_id FROM books WHERE id = ${placeholderFor(tx, 1)}`,
      [options.bookId],
    );
    if (!rows[0]) throw new AccountingError("E_COMPANY_NOT_FOUND", `book "${options.bookId}" does not exist`);
    return { companyId: String(rows[0].company_id), bookId: String(rows[0].id) };
  }
  const companyId = options.companyId ?? "default";
  const rows = await tx.query(
    `SELECT id, company_id FROM books WHERE company_id = ${placeholderFor(tx, 1)} ORDER BY created_at LIMIT 1`,
    [companyId],
  );
  if (rows[0]) return { companyId: String(rows[0].company_id), bookId: String(rows[0].id) };
  const anyRows = await tx.query(`SELECT id, company_id FROM books ORDER BY created_at LIMIT 1`);
  if (!anyRows[0]) throw new AccountingError("E_COMPANY_NOT_FOUND", "no accounting book exists");
  return { companyId: String(anyRows[0].company_id), bookId: String(anyRows[0].id) };
}

export async function importQuickBooks(
  driver: StoreDriver,
  options: QuickBooksImportOptions = {},
): Promise<QuickBooksImportResult> {
  const source = await loadSource(options);
  const canonical = toCanonicalDataset(source, options);
  const dryRun = options.dryRun === true;
  let dryResult: QuickBooksImportResult | null = null;
  const result = await driver.withTransaction(async (tx: any) => {
    const scope = await resolveScopeForLock(tx, options);
    if (tx.engineName === "postgres") {
      const p = (index: number) => placeholderFor(tx, index);
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext(${p(1)}), hashtext(${p(2)}))`, [
        scope.companyId,
        scope.bookId,
      ]);
    }
    const now = options.now ?? (() => new Date());
    const plan = await planQuickBooksImport(tx, canonical, {
      companyId: options.companyId ?? scope.companyId,
      bookId: options.bookId ?? scope.bookId,
      dryRun,
      importTimestamp: now().toISOString(),
      ...(options.expectedPlanFingerprint
        ? { expectedPlanFingerprint: options.expectedPlanFingerprint }
        : {}),
      ...(options.trialBalanceReference ? { trialBalanceReference: options.trialBalanceReference } : {}),
      ...(options.requireFullPeriodCoverage !== undefined
        ? { requireFullPeriodCoverage: options.requireFullPeriodCoverage }
        : {}),
      ...(options.legacyAdjustments ? { legacyAdjustments: options.legacyAdjustments } : {}),
    });
    const committed = await commitQuickBooksPlan(tx, plan);
    const withPath = source.path ? { ...committed, path: source.path } : committed;
    if (dryRun) {
      dryResult = withPath;
      throw new DryRunRollbackSentinel();
    }
    return withPath;
  }).catch((error) => {
    if (error instanceof DryRunRollbackSentinel && dryResult) return dryResult;
    throw error;
  });
  return result as QuickBooksImportResult;
}

interface ExportTableRow {
  [key: string]: unknown;
}

async function tableExists(driver: any, table: string): Promise<boolean> {
  if (driver.engineName === "postgres") {
    const rows = await driver.query(
      `SELECT 1 AS present FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = ${placeholderFor(driver, 1)} LIMIT 1`,
      [table],
    );
    return rows.length > 0;
  }
  const rows = await driver.query(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${placeholderFor(driver, 1)} LIMIT 1`,
    [table],
  );
  return rows.length > 0;
}

async function resolveExportScope(driver: any, options: QuickBooksExportOptions): Promise<{ companyId: string; bookId: string }> {
  if (options.bookId) {
    const rows = await driver.query(`SELECT id, company_id FROM books WHERE id = ${placeholderFor(driver, 1)}`, [options.bookId]);
    if (!rows[0]) throw new AccountingError("E_COMPANY_NOT_FOUND", `book "${options.bookId}" does not exist`);
    const companyId = options.companyId ?? String(rows[0].company_id);
    if (String(rows[0].company_id) !== companyId) {
      throw new AccountingError("E_COMPANY_NOT_FOUND", `book "${options.bookId}" does not belong to company "${companyId}"`);
    }
    return { companyId, bookId: String(rows[0].id) };
  }
  const companyId = options.companyId ?? "default";
  const rows = await driver.query(
    `SELECT id, company_id FROM books WHERE company_id = ${placeholderFor(driver, 1)} ORDER BY created_at LIMIT 1`,
    [companyId],
  );
  if (rows[0]) return { companyId: String(rows[0].company_id), bookId: String(rows[0].id) };
  const anyRows = await driver.query(`SELECT id, company_id FROM books ORDER BY created_at LIMIT 1`);
  if (!anyRows[0]) throw new AccountingError("E_COMPANY_NOT_FOUND", "no accounting book exists");
  return { companyId: String(anyRows[0].company_id), bookId: String(anyRows[0].id) };
}

function resolveExportFormat(options: QuickBooksExportOptions): QuickBooksExportFormat {
  const raw = options.format ?? options.compatibilityProfile ?? "auto";
  const value = String(raw).toLowerCase();
  if (value === "auto") {
    const path = options.path ?? options.file;
    if (path) {
      const ext = extname(path).toLowerCase();
      if (ext === ".iif") return "iif";
      if (ext === ".zip") return "qbo-zip";
      const base = basename(path).toLowerCase();
      if (base === "chart-of-accounts.csv") return "qbo-coa";
      if (base === "customers.csv") return "qbo-customers";
      if (base === "vendors.csv") return "qbo-vendors";
      if (base === "journal.csv") return "qbo-journal";
      if (base === "invoices.csv") return "qbo-invoices";
      if (base === "bills.csv") return "qbo-bills";
      if (base === "trial-balance.csv") return "qbo-trial-balance";
    }
    return "qbo-zip";
  }
  if (value === "qb_desktop_iif_v1") return "iif";
  if (value === "sure_qbo_archive_v1") return "qbo-zip";
  if (value === "qbo_import_csv_v1") return "qbo-journal";
  if (["iif", "qbo-zip", "qbo-coa", "qbo-customers", "qbo-vendors", "qbo-journal", "qbo-invoices", "qbo-bills", "qbo-trial-balance"].includes(value)) {
    return value as QuickBooksExportFormat;
  }
  throw new AccountingError("E_CLI_ARGS", `unsupported QuickBooks export format "${value}"`);
}

function compatibilityFor(format: QuickBooksExportFormat): QuickBooksCompatibilityProfile {
  if (format === "iif") return "qb_desktop_iif_v1";
  if (format === "qbo-zip") return "sure_qbo_archive_v1";
  return "qbo_import_csv_v1";
}

function accountFullPathMap(rows: readonly ExportTableRow[]): Map<string, string> {
  const byId = new Map(rows.map((row) => [String(row.id), row]));
  const cache = new Map<string, string>();
  const pathFor = (id: string, guard = new Set<string>()): string => {
    const cached = cache.get(id);
    if (cached !== undefined) return cached;
    if (guard.has(id)) return "";
    guard.add(id);
    const row = byId.get(id);
    if (!row) return "";
    const parentId = row.parent_id == null ? null : String(row.parent_id);
    const parent = parentId ? pathFor(parentId, guard) : "";
    const value = parent ? `${parent}:${String(row.name)}` : String(row.name);
    cache.set(id, value);
    return value;
  };
  const result = new Map<string, string>();
  for (const row of rows) result.set(String(row.id), pathFor(String(row.id)) || String(row.name));
  return result;
}

function formatCreditNoteRemaining(
  total: RationalAmount,
  paid: RationalAmount,
  credits: RationalAmount,
): RationalAmount {
  return addRational(addRational(total, { num: -paid.num, denom: paid.denom }), {
    num: -credits.num,
    denom: credits.denom,
  });
}

export async function exportQuickBooks(
  driver: StoreDriver,
  options: QuickBooksExportOptions = {},
): Promise<QuickBooksExportResult> {
  const exec = driver as any;
  const { companyId, bookId } = await resolveExportScope(exec, options);
  const format = resolveExportFormat(options);
  const includeNonPosted = options.includeNonPosted === true;
  if (format === "iif" && includeNonPosted) {
    throw new AccountingError(
      "E_CLI_ARGS",
      "QuickBooks Desktop IIF export includes posted transactions only; includeNonPosted is not supported",
    );
  }
  const p = (index: number) => placeholderFor(exec, index);
  const commodityRows = await exec.query(
    `SELECT id, mnemonic FROM commodities WHERE company_id = ${p(1)} AND namespace = 'CURRENCY' ORDER BY id`,
    [companyId],
  );
  const baseCurrency = commodityRows[0]
    ? { id: String(commodityRows[0].id), mnemonic: String(commodityRows[0].mnemonic).toUpperCase() }
    : null;
  if (!baseCurrency) throw new AccountingError("E_COMPANY_NOT_FOUND", `no currency commodity exists for company "${companyId}"`);

  const accountRows = await exec.query(
    `SELECT * FROM accounts WHERE company_id = ${p(1)} AND book_id = ${p(2)} ORDER BY COALESCE(code, ''), name, id`,
    [companyId, bookId],
  );
  const accountPaths = accountFullPathMap(accountRows);
  const hasCustomers = await tableExists(exec, "customers");
  const hasVendors = await tableExists(exec, "vendors");
  const hasInvoices = await tableExists(exec, "invoices");
  const hasInvoiceEntries = await tableExists(exec, "invoice_entries");
  const hasInvoicePayments = await tableExists(exec, "invoice_payments");

  const customerRows = hasCustomers
    ? await exec.query(
        `SELECT * FROM customers WHERE company_id = ${p(1)} AND book_id = ${p(2)} ORDER BY name, id`,
        [companyId, bookId],
      )
    : [];
  const vendorRows = hasVendors
    ? await exec.query(
        `SELECT * FROM vendors WHERE company_id = ${p(1)} AND book_id = ${p(2)} ORDER BY name, id`,
        [companyId, bookId],
      )
    : [];
  const customers: CanonicalParty[] = customerRows.map((row: ExportTableRow) => ({
    name: String(row.name),
    companyName: null,
    email: row.email == null ? null : String(row.email),
    phone: row.phone == null ? null : String(row.phone),
    address: row.billing_address == null ? null : String(row.billing_address),
  }));
  const vendors: CanonicalParty[] = vendorRows.map((row: ExportTableRow) => ({
    name: String(row.name),
    companyName: null,
    email: row.email == null ? null : String(row.email),
    phone: row.phone == null ? null : String(row.phone),
    address: row.address == null ? null : String(row.address),
  }));

  const statusClause = includeNonPosted ? "" : " AND status = 'posted'";
  const txRows = await exec.query(
    `SELECT * FROM transactions WHERE company_id = ${p(1)} AND book_id = ${p(2)}${statusClause} ORDER BY post_date, created_at, id`,
    [companyId, bookId],
  );
  const exportedTransactions: Array<{
    id: string;
    postDate: string;
    num: string | null;
    description: string | null;
    transactionType: string | null;
    splits: Array<{ id: string; accountId: string; accountPath: string; value: RationalAmount; memo: string | null }>;
  }> = [];
  let splitCount = 0;
  for (const txRow of txRows) {
    const splitRows = await exec.query(
      `SELECT * FROM splits WHERE tx_id = ${p(1)} ORDER BY line_order, id`,
      [String(txRow.id)],
    );
    const splits = splitRows.map((row: ExportTableRow) => ({
      id: String(row.id),
      accountId: String(row.account_id),
      accountPath: accountPaths.get(String(row.account_id)) ?? String(row.account_id),
      value: normalizeRational({
        num: BigInt(row.value_num as bigint | number | string),
        denom: BigInt(row.value_denom as bigint | number | string),
      }),
      memo: row.memo == null ? null : String(row.memo),
    }));
    splitCount += splits.length;
    exportedTransactions.push({
      id: String(txRow.id),
      postDate: String(txRow.post_date),
      num: txRow.num == null ? null : String(txRow.num),
      description: txRow.description == null ? null : String(txRow.description),
      transactionType: null,
      splits,
    });
  }

  // Existing metadata provenance is used to link credit notes to parent docs.
  const provenanceByObjId = new Map<string, Record<string, unknown>>();
  if (await tableExists(exec, "metadata_slots")) {
    const rows = await exec.query(
      `SELECT obj_id, json_val FROM metadata_slots WHERE company_id = ${p(1)} AND obj_type = 'migration_provenance' AND slot_key = 'migration.provenance' AND obj_id LIKE ${p(2)}`,
      [companyId, `${companyId}:${bookId}:%`],
    );
    for (const row of rows) {
      let parsed: unknown = row.json_val;
      if (typeof parsed === "string") {
        try {
          parsed = JSON.parse(parsed);
        } catch {
          continue;
        }
      }
      if (parsed && typeof parsed === "object") provenanceByObjId.set(String(row.obj_id), parsed as Record<string, unknown>);
    }
  }

  const invoiceRows = hasInvoices
    ? await exec.query(
        `SELECT * FROM invoices WHERE company_id = ${p(1)} AND book_id = ${p(2)} ORDER BY issue_date, number, id`,
        [companyId, bookId],
      )
    : [];
  const invoiceById = new Map(invoiceRows.map((row: ExportTableRow) => [String(row.id), row]));
  const paymentsByInvoice = new Map<string, { total: RationalAmount; refs: string[] }>();
  let paymentRows: ExportTableRow[] = [];
  if (hasInvoicePayments) {
    paymentRows = await exec.query(
      `SELECT * FROM invoice_payments WHERE company_id = ${p(1)} AND book_id = ${p(2)} ORDER BY payment_date, id`,
      [companyId, bookId],
    );
    for (const row of paymentRows) {
      const invoiceId = String(row.invoice_id);
      const entry = paymentsByInvoice.get(invoiceId) ?? { total: { num: 0n, denom: 1n }, refs: [] };
      entry.total = addRational(entry.total, {
        num: BigInt(row.amount_num as bigint | number | string),
        denom: BigInt(row.amount_denom as bigint | number | string),
      });
      if (row.reference != null && String(row.reference).trim()) entry.refs.push(String(row.reference).trim());
      paymentsByInvoice.set(invoiceId, entry);
    }
  }
  const creditNotes = invoiceRows.filter(
    (row: ExportTableRow) => String(row.doc_type) === "credit_note" || String(row.doc_type) === "bill_credit",
  );
  const creditsByParent = new Map<string, { total: RationalAmount; refs: string[] }>();
  for (const credit of creditNotes) {
    const creditId = String(credit.id);
    const docType = String(credit.doc_type);
    const provenance = provenanceByObjId.get(`${companyId}:${bookId}:${docType}:${creditId}`);
    const parentId = provenance?.parentInvoiceId ? String(provenance.parentInvoiceId) : null;
    if (!parentId) continue;
    const entry = creditsByParent.get(parentId) ?? { total: { num: 0n, denom: 1n }, refs: [] };
    entry.total = addRational(entry.total, {
      num: BigInt(credit.total_num as bigint | number | string),
      denom: BigInt(credit.total_denom as bigint | number | string),
    });
    entry.refs.push(String(credit.number));
    creditsByParent.set(parentId, entry);
  }

  const buildDocumentRows = async (docType: "invoice" | "bill"): Promise<string[][]> => {
    if (!hasInvoices) {
      return [];
    }
    const contactNames = new Map<string, string>();
    for (const row of customerRows) contactNames.set(`customer:${String(row.id)}`, String(row.name));
    for (const row of vendorRows) contactNames.set(`vendor:${String(row.id)}`, String(row.name));
    const rows: string[][] = [];
    for (const invoice of invoiceRows) {
      if (String(invoice.doc_type) !== docType) continue;
      const invoiceId = String(invoice.id);
      const total = normalizeRational({
        num: BigInt(invoice.total_num as bigint | number | string),
        denom: BigInt(invoice.total_denom as bigint | number | string),
      });
      const tax = normalizeRational({
        num: BigInt(invoice.tax_num as bigint | number | string),
        denom: BigInt(invoice.tax_denom as bigint | number | string),
      });
      const payments = paymentsByInvoice.get(invoiceId) ?? { total: { num: 0n, denom: 1n }, refs: [] };
      const credits = creditsByParent.get(invoiceId) ?? { total: { num: 0n, denom: 1n }, refs: [] };
      const remaining = formatCreditNoteRemaining(total, payments.total, credits.total);
      let accountPath = "";
      if (hasInvoiceEntries) {
        const entries = await exec.query(
          `SELECT account_id FROM invoice_entries WHERE invoice_id = ${p(1)} ORDER BY line_no LIMIT 1`,
          [invoiceId],
        );
        if (entries[0]?.account_id) accountPath = accountPaths.get(String(entries[0].account_id)) ?? "";
      }
      let contactName = contactNames.get(`${String(invoice.contact_type)}:${String(invoice.contact_id)}`) ?? "";
      if (!contactName) {
        const table = String(invoice.contact_type) === "customer" ? "customers" : "vendors";
        if (await tableExists(exec, table)) {
          const cRows = await exec.query(`SELECT name FROM ${table} WHERE id = ${p(1)}`, [String(invoice.contact_id)]);
          if (cRows[0]?.name) contactName = String(cRows[0].name);
        }
      }
      const statusRaw = String(invoice.status);
      const status = statusRaw === "voided" ? "voided" : statusRaw === "paid" ? "paid" : "open";
      rows.push([
        sanitizeCsvCell(String(invoice.number)),
        sanitizeCsvCell(contactName),
        String(invoice.issue_date),
        String(invoice.due_date),
        sanitizeCsvCell(accountPath),
        formatRationalDecimal(total, 2),
        formatRationalDecimal(tax, 2),
        formatRationalDecimal(payments.total, 2),
        sanitizeCsvCell(payments.refs.join(";")),
        formatRationalDecimal(credits.total, 2),
        sanitizeCsvCell(credits.refs.join(";")),
        formatRationalDecimal(remaining, 2),
        status,
        sanitizeCsvCell(invoice.memo == null ? "" : String(invoice.memo)),
      ]);
    }
    return rows;
  };

  const chartRows: string[][] = [
    ["Account", "Account #", "Type", "Detail type", "Description", "Balance"],
    ...accountRows.map((row: ExportTableRow) => {
      const fullPath = accountPaths.get(String(row.id)) ?? String(row.name);
      return [
        sanitizeCsvCell(fullPath),
        sanitizeCsvCell(row.code == null ? "" : String(row.code)),
        sureToQbAccountType(String(row.account_type), fullPath),
        "",
        sanitizeCsvCell(row.description == null ? "" : String(row.description)),
        "0.00",
      ];
    }),
  ];
  const customerCsvRows: string[][] = [
    ["Customer", "Company", "Email", "Phone", "Billing Address"],
    ...customers.map((party) => [
      sanitizeCsvCell(party.name),
      sanitizeCsvCell(party.companyName ?? ""),
      sanitizeCsvCell(party.email ?? ""),
      sanitizeCsvCell(party.phone ?? ""),
      sanitizeCsvCell(party.address ?? ""),
    ]),
  ];
  const vendorCsvRows: string[][] = [
    ["Vendor", "Company", "Email", "Phone", "Address"],
    ...vendors.map((party) => [
      sanitizeCsvCell(party.name),
      sanitizeCsvCell(party.companyName ?? ""),
      sanitizeCsvCell(party.email ?? ""),
      sanitizeCsvCell(party.phone ?? ""),
      sanitizeCsvCell(party.address ?? ""),
    ]),
  ];
  const journalRows: string[][] = [
    ["Transaction #", "Date", "Transaction Type", "Num", "Name", "Memo/Description", "Account", "Debit", "Credit"],
  ];
  for (const tx of exportedTransactions) {
    tx.splits.forEach((split, index) => {
      const debit = split.value.num > 0n ? split.value : { num: 0n, denom: 1n };
      const credit = split.value.num < 0n ? { num: -split.value.num, denom: split.value.denom } : { num: 0n, denom: 1n };
      journalRows.push([
        tx.id,
        index === 0 ? formatQbDate(tx.postDate) : "",
        "GENERAL JOURNAL",
        sanitizeCsvCell(tx.num ?? ""),
        "",
        sanitizeCsvCell(split.memo ?? tx.description ?? ""),
        sanitizeCsvCell(split.accountPath),
        debit.num === 0n ? "0.00" : formatRationalDecimal(debit, 2),
        credit.num === 0n ? "0.00" : formatRationalDecimal(credit, 2),
      ]);
    });
  }
  const invoiceCsvRows: string[][] = [
    [
      "Invoice No.",
      "Customer",
      "Invoice Date",
      "Due Date",
      "Account",
      "Original Amount",
      "Tax Amount",
      "Applied Payments",
      "Payment Ref",
      "Applied Credits",
      "Credit Ref",
      "Remaining Balance",
      "Status",
      "Memo",
    ],
    ...(await buildDocumentRows("invoice")),
  ];
  const billCsvRows: string[][] = [
    [
      "Bill No.",
      "Vendor",
      "Bill Date",
      "Due Date",
      "Account",
      "Original Amount",
      "Tax Amount",
      "Applied Payments",
      "Payment Ref",
      "Applied Credits",
      "Credit Ref",
      "Remaining Balance",
      "Status",
      "Memo",
    ],
    ...(await buildDocumentRows("bill")),
  ];
  const asOfDate =
    options.asOfDate ??
    (exportedTransactions.length > 0
      ? [...exportedTransactions.map((tx) => tx.postDate)].sort().at(-1)!
      : (options.now?.() ?? new Date()).toISOString().slice(0, 10));
  const balances = new Map<string, RationalAmount>();
  for (const tx of exportedTransactions) {
    if (tx.postDate > asOfDate) continue;
    for (const split of tx.splits) {
      balances.set(split.accountId, addRational(balances.get(split.accountId) ?? { num: 0n, denom: 1n }, split.value));
    }
  }
  const trialRows: string[][] = [
    ["Account", "Debit", "Credit"],
  ];
  let totalDebit: RationalAmount = { num: 0n, denom: 1n };
  let totalCredit: RationalAmount = { num: 0n, denom: 1n };
  for (const row of accountRows) {
    const id = String(row.id);
    const value = balances.get(id) ?? { num: 0n, denom: 1n };
    const debit = value.num > 0n ? value : { num: 0n, denom: 1n };
    const credit = value.num < 0n ? { num: -value.num, denom: value.denom } : { num: 0n, denom: 1n };
    totalDebit = addRational(totalDebit, debit);
    totalCredit = addRational(totalCredit, credit);
    trialRows.push([
      sanitizeCsvCell(accountPaths.get(id) ?? String(row.name)),
      formatRationalDecimal(debit, 2),
      formatRationalDecimal(credit, 2),
    ]);
  }
  trialRows.push([
    "TOTAL",
    formatRationalDecimal(totalDebit, 2),
    formatRationalDecimal(totalCredit, 2),
  ]);
  const trialBalanceCsv = csvDocument([
    ["Trial Balance"],
    [`As of ${options.asOfDate ? parseQbDate(options.asOfDate, "asOfDate") : asOfDate}`],
    ["Accrual Basis"],
    [`Currency: ${baseCurrency.mnemonic}`],
    ...trialRows,
  ]);

  const files: Record<string, string> = {
    "chart-of-accounts.csv": csvDocument(chartRows),
    ...(hasCustomers ? { "customers.csv": csvDocument(customerCsvRows) } : {}),
    ...(hasVendors ? { "vendors.csv": csvDocument(vendorCsvRows) } : {}),
    "journal.csv": csvDocument(journalRows),
    ...(hasInvoices && hasInvoiceEntries && hasInvoicePayments && invoiceRows.length > 0
      ? { "invoices.csv": csvDocument(invoiceCsvRows), "bills.csv": csvDocument(billCsvRows) }
      : {}),
    "trial-balance.csv": trialBalanceCsv,
  };

  const invoiceCount = invoiceRows.filter((row: ExportTableRow) => String(row.doc_type) === "invoice").length;
  const billCount = invoiceRows.filter((row: ExportTableRow) => String(row.doc_type) === "bill").length;
  const creditNoteCount = creditNotes.length;
  const paymentCount = paymentRows.length;
  const counts = {
    accounts: accountRows.length,
    customers: customers.length,
    vendors: vendors.length,
    transactions: exportedTransactions.length,
    splits: splitCount,
    invoices: invoiceCount,
    bills: billCount,
    creditNotes: creditNoteCount,
    payments: paymentCount,
  };

  let content: string | undefined;
  let bytes: Uint8Array | undefined;
  let filesResult: Record<string, Uint8Array> | undefined;
  const singleCsvMap: Partial<Record<QuickBooksExportFormat, string>> = {
    "qbo-coa": "chart-of-accounts.csv",
    "qbo-customers": "customers.csv",
    "qbo-vendors": "vendors.csv",
    "qbo-journal": "journal.csv",
    "qbo-invoices": "invoices.csv",
    "qbo-bills": "bills.csv",
    "qbo-trial-balance": "trial-balance.csv",
  };
  if (format === "iif") {
    content = serializeIif({
      accounts: accountRows.map((row: ExportTableRow) => {
        const fullPath = accountPaths.get(String(row.id)) ?? String(row.name);
        return {
          fullPath,
          code: row.code == null ? null : String(row.code),
          qbType: sureToQbAccountType(String(row.account_type), fullPath),
          description: row.description == null ? null : String(row.description),
          hidden: row.hidden === true || row.hidden === 1 || row.hidden === 1n,
        };
      }),
      customers,
      vendors,
      transactions: exportedTransactions,
    });
    bytes = new TextEncoder().encode(content);
  } else if (format === "qbo-zip") {
    const zipEntries = [
      {
        name: "manifest.json",
        data: JSON.stringify(
          {
            schemaVersion: 1,
            compatibilityProfile: "sure_qbo_archive_v1",
            generatedAt: (options.now?.() ?? new Date()).toISOString(),
            companyId,
            bookId,
            currency: baseCurrency.mnemonic,
            files: Object.keys(files).sort(),
            note: "Guaranteed Sure-to-Sure round-trip and CPA review; individual QBO import CSVs follow qbo_import_csv_v1.",
          },
          null,
          2,
        ),
      },
      ...Object.keys(files)
        .sort()
        .map((name) => ({ name, data: files[name]! })),
    ];
    bytes = createZipArchive(zipEntries);
    filesResult = Object.fromEntries(
      Object.entries(files).map(([name, text]) => [name, new TextEncoder().encode(text)]),
    );
  } else {
    const filename = singleCsvMap[format]!;
    const text = files[filename];
    if (text === undefined) {
      throw new AccountingError("E_CLI_ARGS", `QuickBooks export format "${format}" requires a table that is not available`);
    }
    content = text;
    bytes = new TextEncoder().encode(text);
  }

  let writtenPath: string | undefined;
  const targetPath = options.path ?? options.file;
  if (targetPath) {
    writtenPath = resolve(targetPath);
    mkdirSync(dirname(writtenPath), { recursive: true });
    if (format === "qbo-zip") writeFileSync(writtenPath, bytes!);
    else writeFileSync(writtenPath, content!, "utf8");
  }
  return {
    format,
    compatibilityProfile: compatibilityFor(format),
    ...(writtenPath ? { path: writtenPath } : {}),
    ...(content !== undefined ? { content } : {}),
    ...(bytes ? { bytes } : {}),
    ...(filesResult ? { files: filesResult } : {}),
    ...counts,
    bytesWritten: bytes?.length ?? 0,
  };
}
