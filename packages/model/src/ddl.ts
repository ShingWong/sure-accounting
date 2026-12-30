// SPDX-License-Identifier: MIT
// Deterministic DDL renderer. Every dialect fact (engine type map, identifier
// quoting) is read from the @shing.wong/sure-store contract rather than
// hard-coded per product branch.

import { getEngine, loadContracts } from "@shing.wong/sure-store";
import type { EngineContract } from "@shing.wong/sure-store";
import {
  SCHEMA_VERSION,
  effectivePrimaryKey,
  resolveModuleSelection,
  tablesForModules,
  type CanonicalType,
  type ColumnSpec,
  type IndexSpec,
  type ModuleName,
  type TableSpec,
} from "./tables.js";

export const SUPPORTED_ENGINES = ["sqlite", "turso", "postgres"] as const;
export type SupportedEngine = (typeof SUPPORTED_ENGINES)[number];

export interface DdlOptions {
  profile?: "simple" | "all";
  modules?: readonly string[];
  includeIndexes?: boolean;
}

export interface RenderedDdl {
  engine: SupportedEngine;
  schemaVersion: number;
  modules: ModuleName[];
  tables: string[];
  statements: string[];
}

let contractsCache: ReturnType<typeof loadContracts> | undefined;

function loadContractsWithOverride(): ReturnType<typeof loadContracts> {
  const envPath =
    typeof process !== "undefined" && process.env ? process.env.SURE_STORE_CONTRACTS : undefined;
  if (envPath) {
    try {
      return loadContracts(envPath);
    } catch {
      // fall through to package-relative discovery
    }
  }
  return loadContracts();
}

function engineContract(engine: SupportedEngine): EngineContract {
  if (!SUPPORTED_ENGINES.includes(engine)) {
    throw new Error(`unsupported database engine "${engine}"`);
  }
  if (!contractsCache) contractsCache = loadContractsWithOverride();
  return getEngine(contractsCache, engine);
}

export function quoteIdentifier(engine: SupportedEngine, name: string): string {
  const contract = engineContract(engine);
  const quote = contract.identifierQuote ?? '"';
  return quote + name.split(quote).join(quote + quote) + quote;
}

export function renderColumnType(engine: SupportedEngine, type: CanonicalType): string {
  const contract = engineContract(engine);
  const map = contract.types?.map ?? {};
  switch (type) {
    case "text":
      return "TEXT";
    case "bigint":
      return "BIGINT";
    case "integer":
      return "INTEGER";
    case "boolean":
      return map["boolean"] ?? "BOOLEAN";
    case "json":
      return map["jsonb"] ?? "TEXT";
    case "timestamp":
      // UTC ISO-8601 text is portable across all three engines by design.
      return "TEXT";
  }
}

function renderDefault(engine: SupportedEngine, column: ColumnSpec): string | null {
  if (column.default === undefined) return null;
  if (column.type === "boolean") {
    const mapped = renderColumnType(engine, "boolean");
    if (typeof column.default === "boolean") {
      if (mapped === "BOOLEAN") return column.default ? "TRUE" : "FALSE";
      return column.default ? "1" : "0";
    }
  }
  if (typeof column.default === "number" || typeof column.default === "bigint") {
    return String(column.default);
  }
  if (typeof column.default === "boolean") return column.default ? "TRUE" : "FALSE";
  return `'${String(column.default).replaceAll("'", "''")}'`;
}

function renderColumn(engine: SupportedEngine, column: ColumnSpec): string {
  const parts = [quoteIdentifier(engine, column.name), renderColumnType(engine, column.type)];
  if (!column.nullable) parts.push("NOT NULL");
  const dflt = renderDefault(engine, column);
  if (dflt !== null) parts.push(`DEFAULT ${dflt}`);
  if (column.check) parts.push(`CHECK (${column.check})`);
  if (column.unique && !column.primaryKey) parts.push("UNIQUE");
  if (column.references) {
    parts.push(
      `REFERENCES ${quoteIdentifier(engine, column.references.table)} (${quoteIdentifier(
        engine,
        column.references.column,
      )})`,
    );
    if (column.references.onDelete) parts.push(`ON DELETE ${column.references.onDelete}`);
  }
  return parts.join(" ");
}

function indexName(table: TableSpec, index: IndexSpec): string {
  if (index.name) return index.name;
  const suffix = index.unique ? "uniq" : "idx";
  return `${table.name}_${index.columns.join("_")}_${suffix}`;
}

export function renderIndex(engine: SupportedEngine, table: TableSpec, index: IndexSpec): string {
  const columns = index.columns.map((name) => quoteIdentifier(engine, name)).join(", ");
  const unique = index.unique ? "UNIQUE " : "";
  const where = index.where ? ` WHERE ${index.where}` : "";
  return `CREATE ${unique}INDEX IF NOT EXISTS ${quoteIdentifier(engine, indexName(table, index))} ON ${quoteIdentifier(
    engine,
    table.name,
  )} (${columns})${where}`;
}

export function renderCreateTable(engine: SupportedEngine, table: TableSpec): string {
  const parts = table.columns.map((column) => renderColumn(engine, column));
  const pk = effectivePrimaryKey(table);
  if (pk.length > 0) {
    parts.push(`PRIMARY KEY (${pk.map((name) => quoteIdentifier(engine, name)).join(", ")})`);
  }
  // Inline enum CHECK constraints for textual enum columns.
  for (const column of table.columns) {
    if (column.enumValues && column.enumValues.length > 0 && !column.check) {
      const values = column.enumValues.map((value) => `'${value.replaceAll("'", "''")}'`).join(", ");
      parts.push(`CHECK (${quoteIdentifier(engine, column.name)} IN (${values}))`);
    }
  }
  for (const constraint of table.uniqueConstraints ?? []) {
    const prefix = constraint.name ? `CONSTRAINT ${quoteIdentifier(engine, constraint.name)} ` : "";
    parts.push(`${prefix}UNIQUE (${constraint.columns.map((name) => quoteIdentifier(engine, name)).join(", ")})`);
  }
  for (const foreign of table.foreignKeys ?? []) {
    const prefix = foreign.name ? `CONSTRAINT ${quoteIdentifier(engine, foreign.name)} ` : "";
    const local = foreign.columns.map((name) => quoteIdentifier(engine, name)).join(", ");
    const target = foreign.references.columns.map((name) => quoteIdentifier(engine, name)).join(", ");
    let clause = `${prefix}FOREIGN KEY (${local}) REFERENCES ${quoteIdentifier(engine, foreign.references.table)} (${target})`;
    if (foreign.onDelete) clause += ` ON DELETE ${foreign.onDelete}`;
    parts.push(clause);
  }
  for (const check of table.checks ?? []) {
    let sql: string | undefined;
    if (typeof check === "string") sql = check;
    else if (check && typeof check === "object") {
      sql = check[engine] ?? check.sql ?? (engine === "turso" ? check.sqlite : undefined);
    }
    if (typeof sql !== "string" || sql.trim().length === 0) {
      throw new Error(`CHECK constraint for table "${table.name}" has no SQL for engine "${engine}"`);
    }
    parts.push(`CHECK (${sql})`);
  }
  return `CREATE TABLE IF NOT EXISTS ${quoteIdentifier(engine, table.name)} (\n  ${parts.join(",\n  ")}\n)`;
}

export function renderSchemaDdl(
  engine: SupportedEngine,
  options: DdlOptions = {},
): RenderedDdl {
  const modules = resolveModuleSelection(options);
  const tables = tablesForModules(modules);
  const statements: string[] = [];
  const names: string[] = [];
  for (const table of tables) {
    statements.push(renderCreateTable(engine, table));
    names.push(table.name);
    if (options.includeIndexes !== false) {
      for (const index of table.indexes ?? []) {
        statements.push(renderIndex(engine, table, index));
      }
    }
  }
  return {
    engine,
    schemaVersion: SCHEMA_VERSION,
    modules,
    tables: names,
    statements,
  };
}

export function renderDdl(engine: SupportedEngine, options: DdlOptions = {}): string[] {
  return renderSchemaDdl(engine, options).statements;
}
