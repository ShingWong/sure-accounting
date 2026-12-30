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
  type StoreExecutor,
  type StoreValue,
} from "@shing.wong/sure-store";
import {
  ALL_MODULES,
  CORE_MODULES,
  SCHEMA_VERSION,
  TABLES,
  renderColumnType,
  renderCreateTable,
  renderIndex,
  renderSchemaDdl,
  resolveModuleSelection,
  type ModuleName,
  type RenderedDdl,
  type SupportedEngine as ModelEngine,
  type TableSpec,
} from "@shing.wong/sure-accounting-model";
import { OPTIONAL_MODULE_NAMES, getOptionalTableSpecs } from "./generated/optional-registry.js";
import { AccountingError } from "./errors.js";
import { contractDocument, placeholderFor } from "./driver.js";

export interface SchemaOptions {
  profile?: "simple" | "all";
  modules?: readonly string[];
  /** Internal/test hook for atomic migration failure injection. */
  migrationStepHook?: (
    step: "after-copy" | "after-drop" | "after-rename" | "after-fk-check",
  ) => void | Promise<void>;
}

export interface InitOptions extends SchemaOptions {
  bookName?: string;
  companyId?: string;
  slug?: string;
  baseCurrency?: string;
  legalName?: string;
  fiscalYearStartMonth?: number;
  wormEnabled?: boolean;
  wormMode?: "strict" | "outbox";
  isDemo?: boolean;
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
export const RESERVED_DEMO_COMPANY_ID = "example-company";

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

function quoteSqlIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function companyMembershipsSpec(): TableSpec {
  const spec = TABLES.find((table) => table.name === "company_memberships");
  if (!spec) throw new AccountingError("E_CLI_FAILED", "company_memberships table spec is missing");
  return spec;
}

async function sqliteMembershipNeedsRoleCheckRebuild(driver: StoreDriver): Promise<boolean> {
  try {
    const info = await driver.query(`PRAGMA table_info("company_memberships")`);
    if (info.length === 0) return false;
    const columns = new Set(info.map((row) => String(row.name)));
    for (const required of ["vertical_id", "assigned_by", "revoked_at", "revoked_by"]) {
      if (!columns.has(required)) return true;
    }
    const rows = await driver.query(
      `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'company_memberships' LIMIT 1`,
    );
    const sql = rows[0]?.sql;
    if (!sql) return false;
    const text = String(sql);
    // Legacy RC5/RC6 role enum CHECK needs replacing with bounded length check.
    return /role[^\n]*IN\s*\(/i.test(text) || !text.includes("length(role)");
  } catch {
    return false;
  }
}

async function rebuildCompanyMembershipsSqlite(
  tx: StoreExecutor,
  engine: "sqlite" | "turso",
  hook?: SchemaOptions["migrationStepHook"],
): Promise<void> {
  const spec = companyMembershipsSpec();
  const tempSpec: TableSpec = { ...spec, name: "company_memberships__new" };
  const info = await tx.query(`PRAGMA table_info("company_memberships")`);
  const existingColumns = new Set(info.map((row) => String(row.name)));
  const schemaRows = await tx.query(
    `SELECT type, name, sql FROM sqlite_master WHERE tbl_name = 'company_memberships' AND sql IS NOT NULL`,
  );
  const triggers: string[] = [];
  const customIndexes: string[] = [];
  for (const row of schemaRows) {
    const type = String(row.type);
    const name = String(row.name);
    const sql = String(row.sql);
    if (type === "trigger") triggers.push(sql);
    else if (type === "index") {
      if (
        name === "company_memberships_company_id_user_id_uniq" ||
        name === "company_memberships_company_id_user_id_role_uniq"
      ) {
        continue;
      }
      customIndexes.push(sql);
    }
  }
  const countBefore = Number(
    (await tx.query(`SELECT COUNT(*) AS n FROM "company_memberships"`))[0]?.n ?? 0,
  );
  await tx.execute(`DROP TABLE IF EXISTS "company_memberships__new"`);
  await tx.execute(renderCreateTable(engine, tempSpec));
  const copyColumns = spec.columns
    .map((column) => column.name)
    .filter((name) => existingColumns.has(name));
  if (copyColumns.length === 0) {
    throw new AccountingError(
      "E_CLI_FAILED",
      "company_memberships migration could not determine copy columns",
    );
  }
  const columnList = copyColumns.map(quoteSqlIdentifier).join(", ");
  await tx.execute(
    `INSERT INTO "company_memberships__new" (${columnList}) SELECT ${columnList} FROM "company_memberships"`,
  );
  await hook?.("after-copy");
  const countAfter = Number(
    (await tx.query(`SELECT COUNT(*) AS n FROM "company_memberships__new"`))[0]?.n ?? 0,
  );
  if (countAfter !== countBefore) {
    throw new AccountingError(
      "E_CLI_FAILED",
      "company_memberships migration row count mismatch",
      { before: countBefore, after: countAfter },
    );
  }
  await tx.execute(`DROP TABLE "company_memberships"`);
  await hook?.("after-drop");
  await tx.execute(`ALTER TABLE "company_memberships__new" RENAME TO "company_memberships"`);
  await hook?.("after-rename");
  for (const index of spec.indexes ?? []) {
    await tx.execute(renderIndex(engine, spec, index));
  }
  for (const sql of customIndexes) await tx.execute(sql);
  for (const sql of triggers) await tx.execute(sql);
  const violations = await tx.query("PRAGMA foreign_key_check");
  if (Array.isArray(violations) && violations.length > 0) {
    throw new AccountingError(
      "E_CLI_FAILED",
      "foreign key check failed after company_memberships migration",
      { violations: violations.slice(0, 10) },
    );
  }
  await hook?.("after-fk-check");
}

async function migrateCompanyMembershipsPostgres(
  tx: StoreExecutor,
  existingColumns: readonly string[],
): Promise<void> {
  for (const [column, type] of [
    ["vertical_id", "TEXT"],
    ["assigned_by", "TEXT"],
    ["revoked_at", "TEXT"],
    ["revoked_by", "TEXT"],
  ] as const) {
    if (!existingColumns.includes(column)) {
      await tx.execute(`ALTER TABLE "company_memberships" ADD COLUMN IF NOT EXISTS "${column}" ${type}`);
    }
  }
  const rows = await tx.query(
    `SELECT c.conname AS name, pg_get_constraintdef(c.oid) AS def ` +
      `FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace ` +
      `WHERE t.relname = 'company_memberships' AND n.nspname = current_schema() AND c.contype = 'c'`,
  );
  for (const row of rows) {
    const def = String(row.def ?? "");
    if (
      /\brole\b/i.test(def) &&
      (/\bIN\s*\(/i.test(def) || /length\(role\)/i.test(def))
    ) {
      await tx.execute(
        `ALTER TABLE "company_memberships" DROP CONSTRAINT IF EXISTS ${quoteSqlIdentifier(String(row.name))}`,
      );
    }
  }
  await tx.execute(
    `ALTER TABLE "company_memberships" DROP CONSTRAINT IF EXISTS "company_memberships_role_pattern_check"`,
  );
  await tx.execute(
    `ALTER TABLE "company_memberships" ADD CONSTRAINT "company_memberships_role_pattern_check" ` +
      `CHECK (role ~ '^[a-z][a-z0-9_]{1,63}$')`,
  );
}

function splitOptionalModules(options: SchemaOptions): {
  coreOptions: SchemaOptions;
  optionalModules: string[];
} {
  if (!options.modules) return { coreOptions: options, optionalModules: [] };
  const modelModules: string[] = [];
  const optionalModules: string[] = [];
  for (const candidate of options.modules) {
    const name = String(candidate).trim();
    if (!name) continue;
    if ((OPTIONAL_MODULE_NAMES as readonly string[]).includes(name)) {
      if (!optionalModules.includes(name)) optionalModules.push(name);
      continue;
    }
    if (name === "inventory" || name === "payroll" || name === "projects") {
      throw new AccountingError(
        "E_MODULE_DISABLED",
        `optional module "${name}" is not compiled into this build`,
      );
    }
    modelModules.push(name);
  }
  const coreOptions: SchemaOptions =
    modelModules.length > 0
      ? { ...options, modules: modelModules }
      : options.profile
        ? { profile: options.profile }
        : {};
  return { coreOptions, optionalModules };
}


/** Pure schema rendering for dry-run planning; touches no driver or filesystem. */
export function renderSchema(
  engine: "sqlite" | "turso" | "postgres",
  options: SchemaOptions = {},
): RenderedDdl & { readonly optionalModules: readonly string[] } {
  if (engine !== "sqlite" && engine !== "turso" && engine !== "postgres") {
    throw new AccountingError("E_STORE_UNSUPPORTED", `unsupported engine "${String(engine)}"`);
  }
  const selected: ModelEngine = engine;
  const { coreOptions, optionalModules } = splitOptionalModules(options);
  // Optional module table specs are loaded asynchronously from generated module
  // registries in applySchema; renderSchema validates their names on the current
  // build and preserves them in metadata for dry-run planning.
  const rendered = renderSchemaDdl(selected, coreOptions);
  return {
    ...rendered,
    optionalModules: [...optionalModules],
  };
}

/** Apply selected optional-module tables/DDL inside one transaction. */
export async function applyOptionalSchema(
  driver: StoreDriver,
  modules: readonly string[],
): Promise<{ modules: string[]; tables: string[] }> {
  const engine = assertEngine(driver);
  const requested = [...new Set(modules.map((value) => String(value).trim()).filter(Boolean))];
  if (requested.length === 0) return { modules: [], tables: [] };
  for (const name of requested) {
    if ((OPTIONAL_MODULE_NAMES as readonly string[]).includes(name)) continue;
    if (name === "inventory" || name === "payroll" || name === "projects") {
      throw new AccountingError(
        "E_MODULE_DISABLED",
        `optional module "${name}" is not compiled into this build`,
      );
    }
    throw new AccountingError("E_CLI_ARGS", `unknown optional schema module "${name}"`);
  }
  const specs = await getOptionalTableSpecs(requested);
  if (!specs || specs.length === 0) return { modules: requested, tables: [] };
  await driver.withTransaction(async (tx) => {
    for (const spec of specs) {
      await tx.execute(renderCreateTable(engine, spec));
    }
    for (const spec of specs) {
      for (const index of spec.indexes ?? []) {
        await tx.execute(renderIndex(engine, spec, index));
      }
    }
  });
  return { modules: requested, tables: specs.map((spec) => spec.name) };
}

/** Apply the selected schema modules idempotently and write the schema version. */
export async function applySchema(driver: StoreDriver, options: SchemaOptions = {}): Promise<RenderedDdl> {
  const engine = assertEngine(driver);
  const { coreOptions, optionalModules } = splitOptionalModules(options);
  await ensureMetaTable(driver);
  const rendered = renderSchemaDdl(engine, coreOptions);
  const sqliteMembershipMigration =
    (engine === "sqlite" || engine === "turso") && (await sqliteMembershipNeedsRoleCheckRebuild(driver));
  let originalForeignKeys: boolean | undefined;
  if (sqliteMembershipMigration) {
    // PRAGMA foreign_keys is a no-op inside a transaction and must be toggled
    // outside it on the exact same pinned connection, restoring its original value.
    try {
      const fkRows = await driver.query("PRAGMA foreign_keys");
      originalForeignKeys = Number(fkRows[0]?.foreign_keys ?? 1) !== 0;
    } catch {
      originalForeignKeys = true;
    }
    await driver.execute("PRAGMA foreign_keys = OFF");
  }
  try {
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
      // (Phase 5/6A ai_proposals lacked created_by/book_id/resulting_invoice_id;
      // pre-RC2 companies lacked the additive is_demo marker).
      const ph = (index: number) => placeholderFor(tx as never, index);
      const columnsOf = async (table: string): Promise<string[]> => {
        try {
          if (engine === "postgres") {
            const rows = await tx.query(
              `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ${ph(1)}`,
              [table] as never[],
            );
            return rows.map((row) => String(row.column_name));
          }
          const rows = await tx.query(`PRAGMA table_info("${table}")`);
          return rows.map((row) => String(row.name));
        } catch {
          return [];
        }
      };
      const aiColumns = await columnsOf("ai_proposals");
      if (aiColumns.length > 0) {
        for (const column of ["created_by", "resulting_invoice_id", "book_id"]) {
          if (!aiColumns.includes(column)) {
            await tx.execute(`ALTER TABLE "ai_proposals" ADD COLUMN "${column}" TEXT`);
          }
        }
      }
      const companyColumns = await columnsOf("companies");
      if (companyColumns.length > 0 && !companyColumns.includes("is_demo")) {
        await tx.execute(
          engine === "postgres"
            ? `ALTER TABLE "companies" ADD COLUMN "is_demo" BOOLEAN NOT NULL DEFAULT FALSE`
            : `ALTER TABLE "companies" ADD COLUMN "is_demo" BOOLEAN NOT NULL DEFAULT 0`,
        );
      }
      if (companyColumns.length > 0 && !companyColumns.includes("enabled_modules_json")) {
        await tx.execute(
          `ALTER TABLE "companies" ADD COLUMN "enabled_modules_json" ${renderColumnType(engine, "json")}`,
        );
      }
      // Separation-of-duties editor tracking added after RC2.
      for (const table of ["transactions", "invoices"]) {
        const tableColumns = await columnsOf(table);
        if (tableColumns.length > 0 && !tableColumns.includes("last_edited_by")) {
          await tx.execute(`ALTER TABLE "${table}" ADD COLUMN "last_edited_by" TEXT`);
        }
      }
      // Member multi-role support: older databases had one row per (company,user)
      // enforced by a unique index; replace it with the per-role uniqueness index
      // rendered above so one user can hold multiple roles in the same company.
      const membershipColumns = await columnsOf("company_memberships");
      if (membershipColumns.length > 0) {
        await tx.execute(`DROP INDEX IF EXISTS "company_memberships_company_id_user_id_uniq"`);
        if (engine === "postgres") {
          await migrateCompanyMembershipsPostgres(tx, membershipColumns);
        } else if (sqliteMembershipMigration) {
          await rebuildCompanyMembershipsSqlite(tx, engine, options.migrationStepHook);
        }
        const membershipSpec = companyMembershipsSpec();
        for (const index of membershipSpec.indexes ?? []) {
          await tx.execute(renderIndex(engine, membershipSpec, index));
        }
      }
      for (const statement of indexStatements) {
        await tx.execute(statement);
      }
      // When multi-company is added to an existing simple-profile database,
      // backfill companies rows for every orphaned books.company_id (default,
      // etc.) so existing production data remains visible and selectable.
      const bookColumns = await columnsOf("books");
      const companyColumnsAfter = companyColumns.length > 0 ? await columnsOf("companies") : [];
      if (bookColumns.length > 0 && companyColumnsAfter.length > 0) {
        const existing = await tx.query(`SELECT id, slug FROM companies`);
        const knownIds = new Set(existing.map((row) => String(row.id)));
        const knownSlugs = new Set(existing.map((row) => String(row.slug)));
        const orphanRows = await tx.query(
          `SELECT DISTINCT company_id FROM books ORDER BY company_id`,
        );
        const timestamp = new Date().toISOString();
        const boolFalse = boolParam({ engineName: engine }, false);
        for (const row of orphanRows) {
          const id = String(row.company_id ?? "default");
          if (knownIds.has(id)) continue;
          const bookRows = await tx.query(
            `SELECT name FROM books WHERE company_id = ${ph(1)} ORDER BY created_at LIMIT 1`,
            [id] as never[],
          );
          const bookName = bookRows[0]?.name ? String(bookRows[0].name) : id;
          let currency = "USD";
          try {
            const commodityRows = await tx.query(
              `SELECT mnemonic FROM commodities WHERE company_id = ${ph(1)} AND namespace = ${ph(2)} ORDER BY id LIMIT 1`,
              [id, "CURRENCY"] as never[],
            );
            if (commodityRows[0]?.mnemonic) currency = String(commodityRows[0].mnemonic).toUpperCase();
          } catch {
            // keep USD fallback when commodities are absent or unreadable
          }
          const legalName = bookName && bookName !== id ? bookName : (id === "default" ? "Default Company" : id);
          let slug = (id === "default" ? "default" : id).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "company";
          if (knownSlugs.has(slug)) {
            let candidate = `${slug}-${id.slice(0, 8)}`;
            let suffix = 2;
            while (knownSlugs.has(candidate)) {
              candidate = `${slug}-${id.slice(0, 8)}-${suffix}`;
              suffix += 1;
            }
            slug = candidate;
          }
          const values = [
            id,
            slug,
            legalName,
            currency,
            1,
            "off",
            0n,
            1n,
            boolFalse,
            "outbox",
            "active",
            boolFalse,
            1,
            timestamp,
            timestamp,
          ];
          const marks = values.map((_, index) => ph(index + 1)).join(", ");
          await tx.execute(
            `INSERT INTO companies (id, slug, legal_name, base_currency_code, fiscal_year_start_month, mfa_policy, sod_threshold_num, sod_threshold_denom, worm_enabled, worm_mode, status, is_demo, version, created_at, updated_at) VALUES (${marks})`,
            values as never[],
          );
          knownIds.add(id);
          knownSlugs.add(slug);
        }
      }
      await writeSchemaVersion(tx, engine, tx.bindingName, rendered.schemaVersion, contractDocument());
    });
  } finally {
    if (sqliteMembershipMigration && originalForeignKeys !== undefined) {
      await driver.execute(`PRAGMA foreign_keys = ${originalForeignKeys ? "ON" : "OFF"}`);
    }
  }
  if (optionalModules.length > 0) {
    await applyOptionalSchema(driver, optionalModules);
  }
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
  const engine = assertEngine(driver);
  const { coreOptions, optionalModules } = splitOptionalModules(options);
  const modules = resolveModuleSelection(coreOptions);
  const rendered = renderSchemaDdl(engine, coreOptions);
  const optionalTables = optionalModules.length > 0
    ? (await getOptionalTableSpecs(optionalModules)).map((spec) => spec.name)
    : [];
  const actualTables = await introspectActualTables(driver);
  const expected = new Set([...rendered.tables, ...optionalTables]);
  const actual = new Set(actualTables);
  return {
    engine: driver.engineName,
    schemaVersion: await readSchemaVersionSafe(driver),
    expectedVersion: SCHEMA_VERSION,
    modules,
    expectedTables: [...expected],
    actualTables,
    missingTables: [...expected].filter((name) => !actual.has(name)),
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
  const fiscalYearStartMonth = options.fiscalYearStartMonth ?? 1;
  if (!Number.isInteger(fiscalYearStartMonth) || fiscalYearStartMonth < 1 || fiscalYearStartMonth > 12) {
    throw new AccountingError("E_CLI_ARGS", "fiscalYearStartMonth must be an integer between 1 and 12");
  }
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
          `INSERT INTO companies (id, slug, legal_name, base_currency_code, fiscal_year_start_month, mfa_policy, sod_threshold_num, sod_threshold_denom, worm_enabled, worm_mode, status, is_demo, version, created_at, updated_at) VALUES (${p(1)}, ${p(2)}, ${p(3)}, ${p(4)}, ${p(5)}, ${p(6)}, ${p(7)}, ${p(8)}, ${p(9)}, ${p(10)}, ${p(11)}, ${p(12)}, ${p(13)}, ${p(14)}, ${p(15)})`,
          [
            companyId,
            slug,
            options.legalName ?? "Default Company",
            baseCurrency,
            fiscalYearStartMonth,
            "off",
            0n,
            1n,
            t(options.wormEnabled ?? false),
            options.wormMode ?? "outbox",
            "active",
            t(options.isDemo ?? false),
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

export interface CompanySummary {
  id: string;
  slug?: string;
  name: string;
  baseCurrency: string;
  fiscalYearStartMonth: number;
  isDemo: boolean;
}

function companyFromRow(row: Record<string, unknown>): CompanySummary {
  return {
    id: String(row.id),
    ...(row.slug != null ? { slug: String(row.slug) } : {}),
    name: String(row.legal_name ?? row.id),
    baseCurrency: String(row.base_currency_code ?? "USD").toUpperCase(),
    fiscalYearStartMonth: Number(row.fiscal_year_start_month ?? 1) || 1,
    isDemo: readBool(row.is_demo),
  };
}

/**
 * List active companies from the companies table merged with any orphaned
 * books.company_id rows (existing simple-profile data never disappears), and
 * include the synthetic isDemo marker for UI/session consumers.
 */
export async function listCompanies(driver: StoreDriver, _store?: unknown): Promise<CompanySummary[]> {
  const result: CompanySummary[] = [];
  const seen = new Set<string>();
  try {
    const allRows = await driver.query("SELECT id FROM companies");
    for (const row of allRows) seen.add(String(row.id));
    const rows = await driver.query(
      "SELECT id, slug, legal_name, base_currency_code, fiscal_year_start_month, is_demo FROM companies WHERE status = 'active' ORDER BY legal_name, id",
    );
    const active = new Set<string>();
    for (const row of rows) {
      const company = companyFromRow(row);
      if (active.has(company.id)) continue;
      active.add(company.id);
      result.push(company);
    }
  } catch {
    // multi-company module not enabled
  }
  try {
    const orphanRows = await driver.query("SELECT DISTINCT company_id FROM books ORDER BY company_id");
    for (const row of orphanRows) {
      const id = String(row.company_id ?? "default");
      if (seen.has(id)) continue;
      let name = id;
      let baseCurrency = "USD";
      try {
        const bookRows = await driver.query(
          `SELECT name FROM books WHERE company_id = ${placeholderFor(driver, 1)} ORDER BY created_at LIMIT 1`,
          [id],
        );
        if (bookRows[0]?.name) name = String(bookRows[0].name);
      } catch {
        // keep id fallback
      }
      try {
        const commodityRows = await driver.query(
          `SELECT mnemonic FROM commodities WHERE company_id = ${placeholderFor(driver, 1)} AND namespace = ${placeholderFor(driver, 2)} ORDER BY id LIMIT 1`,
          [id, "CURRENCY"],
        );
        if (commodityRows[0]?.mnemonic) baseCurrency = String(commodityRows[0].mnemonic).toUpperCase();
      } catch {
        // keep USD fallback
      }
      seen.add(id);
      result.push({
        id,
        name,
        baseCurrency,
        fiscalYearStartMonth: 1,
        isDemo: false,
      });
    }
  } catch {
    // books table may not exist on an empty database
  }
  if (result.length === 0) {
    result.push({ id: "default", slug: "default", name: "Default Company", baseCurrency: "USD", fiscalYearStartMonth: 1, isDemo: false });
  }
  return result;
}

const COMPANY_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

export interface CreateCompanyInput {
  id?: string;
  slug?: string;
  legalName?: string;
  name?: string;
  baseCurrency?: string;
  fiscalYearStartMonth?: number;
  bookName?: string;
}

/**
 * Create a company (multi-company module additive) using idempotent
 * initCoreBook seeding. Never overwrites an existing company id/slug.
 */
export async function createCompany(driver: StoreDriver, input: CreateCompanyInput): Promise<{
  company: CompanySummary;
  bookId: string;
  seeded: boolean;
}> {
  if (
    input &&
    typeof input === "object" &&
    (Object.prototype.hasOwnProperty.call(input, "isDemo") ||
      Object.prototype.hasOwnProperty.call(input, "is_demo"))
  ) {
    throw new AccountingError(
      "E_CLI_ARGS",
      "is_demo is immutable and cannot be supplied through the company API",
    );
  }
  const rawId = (input.id ?? input.slug ?? "").trim().toLowerCase();
  const rawSlug = (input.slug ?? input.id ?? "").trim().toLowerCase();
  if (!rawId || !COMPANY_ID_RE.test(rawId)) {
    throw new AccountingError("E_CLI_ARGS", "company id must match ^[a-z0-9][a-z0-9-]{0,62}$");
  }
  if (!rawSlug || !COMPANY_ID_RE.test(rawSlug)) {
    throw new AccountingError("E_CLI_ARGS", "company slug must match ^[a-z0-9][a-z0-9-]{0,62}$");
  }
  if (rawId === RESERVED_DEMO_COMPANY_ID || rawSlug === RESERVED_DEMO_COMPANY_ID) {
    throw new AccountingError(
      "E_CONFLICT",
      `company id/slug "${RESERVED_DEMO_COMPANY_ID}" is reserved for the synthetic Example Company demo`,
    );
  }
  const legalNameRaw = (input.legalName ?? input.name ?? "").trim();
  if (!legalNameRaw || legalNameRaw.length > 200 || /[\u0000-\u001f\u007f]/.test(legalNameRaw)) {
    throw new AccountingError("E_CLI_ARGS", "legalName must be 1..200 printable characters");
  }
  const baseCurrency = (input.baseCurrency ?? "USD").trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(baseCurrency)) {
    throw new AccountingError("E_CLI_ARGS", "baseCurrency must be a 3-letter ISO 4217 code");
  }
  const fiscalYearStartMonth = input.fiscalYearStartMonth ?? 1;
  if (!Number.isInteger(fiscalYearStartMonth) || fiscalYearStartMonth < 1 || fiscalYearStartMonth > 12) {
    throw new AccountingError("E_CLI_ARGS", "fiscalYearStartMonth must be an integer between 1 and 12");
  }
  // Refuse to overwrite existing multi-company rows or implicit book company ids.
  try {
    const existing = await driver.query(
      `SELECT id FROM companies WHERE id = ${placeholderFor(driver, 1)} OR slug = ${placeholderFor(driver, 2)} LIMIT 1`,
      [rawId, rawSlug],
    );
    if (existing[0]) {
      throw new AccountingError("E_CONFLICT", `company id or slug "${rawId}" already exists; refusing to overwrite`);
    }
  } catch (error) {
    if (error instanceof AccountingError) throw error;
    // companies table does not exist yet (additive multi-company module)
  }
  try {
    const existingBooks = await driver.query(
      `SELECT id FROM books WHERE company_id = ${placeholderFor(driver, 1)} LIMIT 1`,
      [rawId],
    );
    if (existingBooks[0]) {
      throw new AccountingError("E_CONFLICT", `company "${rawId}" already has books; refusing to overwrite`);
    }
  } catch (error) {
    if (error instanceof AccountingError) throw error;
    // books table does not exist yet
  }
  const seededResult = await initCoreBook(driver, {
    modules: ["multi-company"],
    companyId: rawId,
    slug: rawSlug,
    legalName: legalNameRaw,
    bookName: input.bookName ?? legalNameRaw,
    baseCurrency,
    fiscalYearStartMonth,
  });
  const companies = await listCompanies(driver);
  const company = companies.find((entry) => entry.id === rawId);
  if (!company) throw new AccountingError("E_CLI_FAILED", `company "${rawId}" was not created`);
  return { company, bookId: seededResult.bookId, seeded: seededResult.seeded };
}

export { ALL_MODULES, CORE_MODULES, SCHEMA_VERSION };
