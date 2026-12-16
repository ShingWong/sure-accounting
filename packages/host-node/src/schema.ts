// SPDX-License-Identifier: MIT
// Schema bootstrap and default Core GL seeding. The simple profile creates
// exactly the 7 core tables on SQLite with zero ceremony; advanced modules are
// applied only when requested.

import { randomBytes } from "node:crypto";
import {
  getEngine,
  normalizeTables,
  renderIntrospection,
  writeSchemaVersion,
  type StoreDriver,
  type StoreValue,
} from "@shing.wong/sure-store";
import {
  ALL_MODULES,
  CORE_MODULES,
  SCHEMA_VERSION,
  renderSchemaDdl,
  resolveModuleSelection,
  type ModuleName,
  type RenderedDdl,
  type SupportedEngine as ModelEngine,
} from "@shing.wong/sure-accounting-model";
import { AccountingError } from "./errors.js";
import { contractDocument, placeholderFor } from "./driver.js";

export interface SchemaOptions {
  profile?: "simple" | "all";
  modules?: readonly string[];
}

export interface InitOptions extends SchemaOptions {
  bookName?: string;
  companyId?: string;
  slug?: string;
  baseCurrency?: string;
  legalName?: string;
  wormEnabled?: boolean;
  wormMode?: "strict" | "outbox";
  now?: () => Date;
}

export interface InitResult {
  engine: string;
  path?: string;
  schemaVersion: number;
  modules: ModuleName[];
  tables: string[];
  companiesModuleEnabled: boolean;
  companyId: string;
  bookId: string;
  bookName: string;
  baseCurrencyMnemonic: string;
  baseCurrencyId: string;
  seeded: boolean;
}

const ZERO_HASH = "0".repeat(64);

export function newId(): string {
  return randomBytes(16).toString("hex");
}

export function boolParam(driver: { engineName: string }, value: boolean): boolean | number {
  return driver.engineName === "postgres" ? value : value ? 1 : 0;
}

export function readBool(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "bigint") return value !== 0n;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") return value === "1" || value.toLowerCase() === "true";
  return false;
}

function assertEngine(driver: StoreDriver): ModelEngine {
  const engine = driver.engineName;
  if (engine !== "sqlite" && engine !== "turso" && engine !== "postgres") {
    throw new AccountingError("E_STORE_UNSUPPORTED", `unsupported engine "${engine}"`);
  }
  return engine;
}

async function ensureMetaTable(driver: StoreDriver): Promise<void> {
  if (driver.engineName !== "postgres") return;
  await driver.execute(
    "CREATE TABLE IF NOT EXISTS _sure_store_meta (k TEXT PRIMARY KEY, v BIGINT NOT NULL)",
  );
}

/** Apply the selected schema modules idempotently and write the schema version. */
export async function applySchema(driver: StoreDriver, options: SchemaOptions = {}): Promise<RenderedDdl> {
  const engine = assertEngine(driver);
  const modules = resolveModuleSelection(options);
  await ensureMetaTable(driver);
  const rendered = renderSchemaDdl(engine, options);
  // One transaction batches DDL + schema-version write fsyncs (SQLite/Turso)
  // and keeps schema application atomic across all three engines.
  await driver.withTransaction(async (tx) => {
    // Create tables first so in-place column upgrades can run before indexes.
    const tableStatements: string[] = [];
    const indexStatements: string[] = [];
    for (const statement of rendered.statements) {
      if (/^\s*CREATE\s+TABLE\b/i.test(statement)) tableStatements.push(statement);
      else indexStatements.push(statement);
    }
    for (const statement of tableStatements) {
      await tx.execute(statement);
    }
    // Idempotent column upgrades for databases created by earlier phases
    // (Phase 5/6A ai_proposals lacked created_by/book_id/resulting_invoice_id).
    const ph = (index: number) => placeholderFor(tx as never, index);
    let aiColumns: string[] = [];
    if (engine === "postgres") {
      const rows = await tx.query(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ${ph(1)}`,
        ["ai_proposals"] as never[],
      );
      aiColumns = rows.map((row) => String(row.column_name));
    } else {
      const rows = await tx.query(`PRAGMA table_info("ai_proposals")`);
      aiColumns = rows.map((row) => String(row.name));
    }
    if (aiColumns.length > 0) {
      for (const column of ["created_by", "resulting_invoice_id", "book_id"]) {
        if (!aiColumns.includes(column)) {
          await tx.execute(`ALTER TABLE "ai_proposals" ADD COLUMN "${column}" TEXT`);
        }
      }
    }
    for (const statement of indexStatements) {
      await tx.execute(statement);
    }
    await writeSchemaVersion(tx, engine, tx.bindingName, rendered.schemaVersion, contractDocument());
  });
  return rendered;
}

export async function readSchemaVersionSafe(driver: StoreDriver): Promise<number> {
  try {
    return await driver.schemaVersion();
  } catch (error) {
    if (driver.engineName === "postgres") {
      const message = error instanceof Error ? error.message : String(error);
      if (/relation .*_sure_store_meta.* does not exist|no such table/i.test(message)) return 0;
    }
    throw error;
  }
}

function bindIntrospectionPlaceholders(driver: StoreDriver, sql: string): string {
  let index = 0;
  return sql.replace(/\?/g, () => placeholderFor(driver, ++index));
}

async function introspectActualTables(driver: StoreDriver): Promise<string[]> {
  const engineName = assertEngine(driver);
  const contracts = contractDocument().engines;
  if (engineName === "postgres") {
    const schemaRows = await driver.query<{ schema: string }>("SELECT current_schema() AS schema");
    const schema = String(schemaRows[0]?.schema ?? "public");
    const contract = getEngine(contracts, "postgres");
    const rendered = renderIntrospection(contract, "tables", { schema });
    const rows = await driver.query(
      bindIntrospectionPlaceholders(driver, rendered.sql),
      rendered.params as StoreValue[],
    );
    return normalizeTables(contract, rows)
      .map((table) => table.name)
      .sort((left, right) => left.localeCompare(right));
  }
  // Turso is SQLite-compatible and does not declare its own introspection
  // section in sure-store 0.6.0; reuse the declared SQLite table catalog.
  const contract = getEngine(contracts, "sqlite");
  const rendered = renderIntrospection(contract, "tables");
  const rows = await driver.query(rendered.sql, rendered.params as StoreValue[]);
  return normalizeTables(contract, rows)
    .map((table) => table.name)
    .sort((left, right) => left.localeCompare(right));
}

export async function schemaStatus(driver: StoreDriver, options: SchemaOptions = {}): Promise<{
  engine: string;
  schemaVersion: number;
  expectedVersion: number;
  modules: ModuleName[];
  expectedTables: string[];
  actualTables: string[];
  missingTables: string[];
  unexpectedTables: string[];
}> {
  const modules = resolveModuleSelection(options);
  const rendered = renderSchemaDdl(assertEngine(driver), options);
  const actualTables = await introspectActualTables(driver);
  const expected = new Set(rendered.tables);
  const actual = new Set(actualTables);
  return {
    engine: driver.engineName,
    schemaVersion: await readSchemaVersionSafe(driver),
    expectedVersion: SCHEMA_VERSION,
    modules,
    expectedTables: rendered.tables,
    actualTables,
    missingTables: rendered.tables.filter((name) => !actual.has(name)),
    unexpectedTables: actualTables.filter((name) => !expected.has(name)),
  };
}

/**
 * Initialise the default book. By default this is the minimal 7-table Core GL
 * profile on SQLite with no multi-company, WORM, backup, MFA/RBAC, or AI
 * ceremony.
 */
export async function initCoreBook(driver: StoreDriver, options: InitOptions = {}): Promise<InitResult> {
  const rendered = await applySchema(driver, options);
  const modules = rendered.modules;
  const now = options.now ?? (() => new Date());
  const timestamp = now().toISOString();
  const companyId = options.companyId ?? "default";
  const slug = options.slug ?? companyId;
  const bookName = options.bookName ?? "Default Book";
  const baseCurrency = (options.baseCurrency ?? "USD").toUpperCase();
  const t = (value: boolean) => boolParam(driver, value);

  let seeded = false;
  let bookId = "";
  let resolvedBookName = bookName;
  let currencyId = "";

  // Seed company/book/commodity in one transaction to avoid per-row fsyncs.
  await driver.withTransaction(async (tx) => {
    const p = (index: number) => placeholderFor(tx as never, index);
    if (modules.includes("multi-company")) {
      const existing = await tx.query(`SELECT id FROM companies WHERE id = ${p(1)}`, [companyId]);
      if (existing.length === 0) {
        await tx.execute(
          `INSERT INTO companies (id, slug, legal_name, base_currency_code, fiscal_year_start_month, mfa_policy, sod_threshold_num, sod_threshold_denom, worm_enabled, worm_mode, status, version, created_at, updated_at) VALUES (${p(1)}, ${p(2)}, ${p(3)}, ${p(4)}, ${p(5)}, ${p(6)}, ${p(7)}, ${p(8)}, ${p(9)}, ${p(10)}, ${p(11)}, ${p(12)}, ${p(13)}, ${p(14)})`,
          [
            companyId,
            slug,
            options.legalName ?? "Default Company",
            baseCurrency,
            1,
            "off",
            0n,
            1n,
            t(options.wormEnabled ?? false),
            options.wormMode ?? "outbox",
            "active",
            1,
            timestamp,
            timestamp,
          ],
        );
        seeded = true;
      }
    }

    const book = await tx.query<{ id: string; name: string; company_id: string }>(
      `SELECT id, name, company_id FROM books WHERE company_id = ${p(1)} ORDER BY created_at LIMIT 1`,
      [companyId],
    );
    if (book.length === 0) {
      bookId = newId();
      resolvedBookName = bookName;
      await tx.execute(
        `INSERT INTO books (id, company_id, name, root_account_id, root_template_id, worm_seq_no, worm_head_hash, version, created_at, updated_at) VALUES (${p(1)}, ${p(2)}, ${p(3)}, ${p(4)}, ${p(5)}, ${p(6)}, ${p(7)}, ${p(8)}, ${p(9)}, ${p(10)})`,
        [bookId, companyId, bookName, null, null, 0n, ZERO_HASH, 1, timestamp, timestamp],
      );
      seeded = true;
    } else {
      bookId = book[0]!.id;
      resolvedBookName = book[0]!.name;
    }

    const currency = await tx.query<{ id: string }>(
      `SELECT id FROM commodities WHERE company_id = ${p(1)} AND namespace = ${p(2)} AND mnemonic = ${p(3)}`,
      [companyId, "CURRENCY", baseCurrency],
    );
    if (currency.length === 0) {
      currencyId = newId();
      await tx.execute(
        `INSERT INTO commodities (id, company_id, namespace, mnemonic, fullname, fraction, quote_flag, version) VALUES (${p(1)}, ${p(2)}, ${p(3)}, ${p(4)}, ${p(5)}, ${p(6)}, ${p(7)}, ${p(8)})`,
        [currencyId, companyId, "CURRENCY", baseCurrency, baseCurrency, 100n, t(false), 1],
      );
      seeded = true;
    } else {
      currencyId = currency[0]!.id;
    }
  });

  return {
    engine: driver.engineName,
    schemaVersion: rendered.schemaVersion,
    modules,
    tables: rendered.tables,
    companiesModuleEnabled: modules.includes("multi-company"),
    companyId,
    bookId,
    bookName: resolvedBookName,
    baseCurrencyMnemonic: baseCurrency,
    baseCurrencyId: currencyId,
    seeded,
  };
}

export { ALL_MODULES, CORE_MODULES, SCHEMA_VERSION };
