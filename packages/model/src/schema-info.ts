// SPDX-License-Identifier: MIT
// SchemaInfo output compatible with @shing.wong/sure-factor. Built from the
// same table specs that render DDL, so the UI generator and the database cannot
// drift apart.

import {
  ALL_MODULES,
  TABLES,
  resolveModuleSelection,
  tablesForModules,
  type ModuleName,
  type TableSpec,
} from "./tables.js";

export interface SchemaColumnInfo {
  columnName: string;
  dataType: string;
  isNullable: boolean;
  maxLength: number | null;
  defaultValue: string | null;
  isPrimaryKey: boolean;
  foreignKey: { table: string; column: string } | null;
  comment?: string | null;
  group?: string | null;
  enumValues?: string[] | null;
}

export interface SchemaTableInfo {
  tableName: string;
  schema: string;
  columns: SchemaColumnInfo[];
}

export interface SchemaIndexInfo {
  name: string;
  table: string;
  columns: string[];
  unique?: boolean;
  kind?: "btree" | "partial" | "expression" | "fts";
}

export interface SchemaInfo {
  tables: SchemaTableInfo[];
  indexes?: SchemaIndexInfo[];
  modules?: ModuleName[];
  schemaVersion?: number;
}

function dataTypeFor(column: TableSpec["columns"][number]): string {
  switch (column.type) {
    case "text":
      return "TEXT";
    case "bigint":
      return "BIGINT";
    case "integer":
      return "INTEGER";
    case "boolean":
      return "BOOLEAN";
    case "json":
      return "JSON";
    case "timestamp":
      return "TEXT";
  }
}

function defaultValueFor(column: TableSpec["columns"][number]): string | null {
  if (column.default === undefined) return null;
  if (typeof column.default === "string") return `'${column.default}'`;
  if (typeof column.default === "boolean") return column.default ? "TRUE" : "FALSE";
  return String(column.default);
}

function tableToInfo(table: TableSpec): SchemaTableInfo {
  const primary = new Set<string>(
    table.primaryKey && table.primaryKey.length > 0
      ? table.primaryKey
      : table.columns.filter((c) => c.primaryKey).map((c) => c.name),
  );
  return {
    tableName: table.name,
    schema: "",
    columns: table.columns.map((column) => ({
      columnName: column.name,
      dataType: dataTypeFor(column),
      isNullable: Boolean(column.nullable),
      maxLength: null,
      defaultValue: defaultValueFor(column),
      isPrimaryKey: primary.has(column.name),
      foreignKey: column.references ? { ...column.references } : null,
      comment: column.comment ?? null,
      group: column.group ?? null,
      enumValues: column.enumValues ? [...column.enumValues] : null,
    })),
  };
}

function indexesFor(table: TableSpec): SchemaIndexInfo[] {
  const result: SchemaIndexInfo[] = [];
  for (const index of table.indexes ?? []) {
    result.push({
      name: index.name ?? `${table.name}_${index.columns.join("_")}_${index.unique ? "uniq" : "idx"}`,
      table: table.name,
      columns: [...index.columns],
      ...(index.unique ? { unique: true } : {}),
      ...(index.kind ? { kind: index.kind } : index.where ? { kind: "partial" as const } : {}),
    });
  }
  for (const column of table.columns) {
    if (column.unique && !column.primaryKey) {
      result.push({
        name: `${table.name}_${column.name}_uniq`,
        table: table.name,
        columns: [column.name],
        unique: true,
        kind: "btree",
      });
    }
  }
  return result;
}

export function buildSchemaInfo(options: {
  profile?: "simple" | "all";
  modules?: readonly string[];
} = {}): SchemaInfo {
  const modules =
    options.modules || options.profile
      ? resolveModuleSelection(options)
      : [...ALL_MODULES];
  const tables = options.modules || options.profile ? tablesForModules(modules) : [...TABLES];
  return {
    tables: tables.map(tableToInfo),
    indexes: tables.flatMap(indexesFor),
    modules,
    schemaVersion: 1,
  };
}

/** Canonical default profile SchemaInfo (minimal 7-table Core GL). */
export const CORE_SCHEMA_INFO: SchemaInfo = buildSchemaInfo({ profile: "simple" });
