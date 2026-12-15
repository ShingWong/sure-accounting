// SPDX-License-Identifier: MIT
// Uniform StoreDriver adapters over the @shing.wong/sure-store 0.6.0 contract.
// Dialect facts (placeholder style, result envelope, transaction statements,
// schema version SQL) are read from the contract; binding libraries are imported
// lazily so the default SQLite path never loads pg or Turso.

import {
  assertBindingFacts,
  normalizeExecuteResult,
  readBinding,
  readSchemaVersion,
  renderPlaceholder,
  transactionStatements,
  writeSchemaVersion,
  loadDocument,
  type BindingFacts,
  type ContractDocument,
  type StoreDriver,
  type StoreExecuteResult,
  type StoreTransaction,
  type StoreValue,
} from "@shing.wong/sure-store";
import { existsSync } from "node:fs";
import { AccountingError } from "./errors.js";

export type SupportedEngine = "sqlite" | "turso" | "postgres";

export const SUPPORTED_ENGINES: readonly SupportedEngine[] = ["sqlite", "turso", "postgres"];

let contractCache: ContractDocument | undefined;

/** Load the sure-store contract document, honoring the packaged-host override. */
export function contractDocument(): ContractDocument {
  if (!contractCache) {
    const envPath = process.env.SURE_STORE_CONTRACTS;
    contractCache = envPath && existsSync(envPath) ? loadDocument(envPath) : loadDocument();
  }
  return contractCache;
}

const BINDING_FOR: Record<SupportedEngine, string> = {
  sqlite: "node:sqlite",
  turso: "@tursodatabase/database/compat",
  postgres: "pg",
};

export interface OpenDriverOptions {
  engine?: SupportedEngine | string;
  path?: string;
  connectionString?: string;
  readOnly?: boolean;
  pg?: Record<string, unknown>;
  tursoExperimental?: string[];
}

export interface SqlExecutorAdapter {
  all(sql: string, params?: readonly unknown[]): Promise<Record<string, unknown>[]>;
  run(sql: string, params?: readonly unknown[]): Promise<unknown>;
}

function resolveEngine(engine?: string): SupportedEngine {
  const name = (engine ?? process.env.SURE_ACCOUNTING_DB_ENGINE ?? "sqlite").toLowerCase();
  if (!SUPPORTED_ENGINES.includes(name as SupportedEngine)) {
    throw new AccountingError(
      "E_STORE_UNSUPPORTED",
      `unsupported database engine "${engine ?? name}" (supported: ${SUPPORTED_ENGINES.join(", ")})`,
    );
  }
  return name as SupportedEngine;
}

function bindingNameFor(engine: SupportedEngine): string {
  return BINDING_FOR[engine];
}

function assertFacts(engine: SupportedEngine): BindingFacts {
  const binding = bindingNameFor(engine);
  if (engine === "postgres") {
    return assertBindingFacts(
      binding,
      {
        params: "positional-dollar",
        affectedField: "rowCount",
        insertIdField: null,
      },
      contractDocument(),
    );
  }
  return assertBindingFacts(
    binding,
    {
      params: engine === "turso" ? "mixed" : "positional-q",
      affectedField: "changes",
      insertIdField: "lastInsertRowid",
    },
    contractDocument(),
  );
}

/** Compose a placeholder for this driver's declared binding style. */
export function placeholderFor(driver: { bindingName: string }, index: number): string {
  const facts = readBinding(driver.bindingName, contractDocument());
  return renderPlaceholder(facts.params, index);
}

export function placeholderStyleFor(driver: { bindingName: string }): "?" | "$" {
  const facts = readBinding(driver.bindingName, contractDocument());
  return facts.params === "positional-dollar" ? "$" : "?";
}

/** Adapt a StoreDriver to the sure-state SqlExecutor shape. */
export function sqlExecutorFor(driver: StoreDriver): SqlExecutorAdapter {
  return {
    async all(sql: string, params: readonly unknown[] = []): Promise<Record<string, unknown>[]> {
      return driver.query(sql, params as readonly StoreValue[]);
    },
    async run(sql: string, params: readonly unknown[] = []): Promise<unknown> {
      const result = await driver.execute(sql, params as readonly StoreValue[]);
      return { changes: result.affectedRows, affectedRows: result.affectedRows };
    },
  };
}

function transactionStatementsFor(engine: SupportedEngine): {
  start: string;
  commit: string;
  abort: string;
} {
  const statements = transactionStatements(engine, contractDocument()) as ReturnType<typeof transactionStatements> & {
    startImmediate?: string | null;
  };
  return {
    start: statements.startImmediate ?? statements.start,
    commit: statements.commit,
    abort: statements.abort,
  };
}

async function openSqliteDriver(options: OpenDriverOptions): Promise<StoreDriver> {
  const facts = assertFacts("sqlite");
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(options.path ?? ":memory:", { readOnly: Boolean(options.readOnly) });
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  const txStatements = transactionStatementsFor("sqlite");
  let closed = false;

  const query = async <T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params: readonly StoreValue[] = [],
  ): Promise<T[]> => {
    const stmt = db.prepare(sql);
    stmt.setReadBigInts(true);
    return stmt.all(...(params as never[])) as T[];
  };
  const execute = async (sql: string, params: readonly StoreValue[] = []): Promise<StoreExecuteResult> => {
    const stmt = db.prepare(sql);
    stmt.setReadBigInts(true);
    return normalizeExecuteResult(stmt.run(...(params as never[])), facts);
  };
  const base: StoreTransaction = { engineName: "sqlite", bindingName: BINDING_FOR.sqlite, query, execute };
  let queue: Promise<unknown> = Promise.resolve();
  const serialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
  const serializedBase: StoreTransaction = {
    engineName: "sqlite",
    bindingName: BINDING_FOR.sqlite,
    query: <T extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params: readonly StoreValue[] = [],
    ) => serialized(() => query<T>(sql, params)),
    execute: (sql: string, params: readonly StoreValue[] = []) =>
      serialized(() => execute(sql, params)),
  };
  return {
    ...serializedBase,
    withTransaction<T>(fn: (tx: StoreTransaction) => Promise<T> | T): Promise<T> {
      return serialized(async () => {
        db.exec(txStatements.start);
        try {
          const result = await fn(base);
          db.exec(txStatements.commit);
          return result;
        } catch (error) {
          try {
            db.exec(txStatements.abort);
          } catch {
            // preserve original error
          }
          throw error;
        }
      });
    },
    schemaVersion(version?: number): Promise<number> {
      return serialized(() =>
        version === undefined
          ? readSchemaVersion(base, "sqlite", contractDocument())
          : writeSchemaVersion(base, "sqlite", BINDING_FOR.sqlite, version, contractDocument()),
      );
    },
    async close(): Promise<void> {
      await serialized(async () => {
        if (!closed) {
          closed = true;
          db.close();
        }
      });
    },
  };
}

async function openTursoDriver(options: OpenDriverOptions): Promise<StoreDriver> {
  const facts = assertFacts("turso");
  let mod: { Database: new (path?: string, opts?: unknown) => TursoDatabase };
  try {
    mod = (await import("@tursodatabase/database/compat")) as unknown as typeof mod;
  } catch (error) {
    throw new AccountingError(
      "E_STORE_UNSUPPORTED",
      "Turso driver is not installed; install @tursodatabase/database to use --engine turso",
      undefined,
      { cause: error },
    );
  }
  const db = new mod.Database(options.path ?? ":memory:", options.tursoExperimental ? { experimental: options.tursoExperimental } : undefined);
  db.defaultSafeIntegers(true);
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  const txStatements = transactionStatementsFor("turso");
  let closed = false;
  const base: StoreTransaction = {
    engineName: "turso",
    bindingName: BINDING_FOR.turso,
    async query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params: readonly StoreValue[] = []) {
      return db.prepare(sql).all(...params) as T[];
    },
    async execute(sql: string, params: readonly StoreValue[] = []) {
      return normalizeExecuteResult(db.prepare(sql).run(...params), facts);
    },
  };
  let queue: Promise<unknown> = Promise.resolve();
  const serialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
  const serializedBase: StoreTransaction = {
    engineName: "turso",
    bindingName: BINDING_FOR.turso,
    query: <T extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params: readonly StoreValue[] = [],
    ) => serialized(() => base.query<T>(sql, params)),
    execute: (sql: string, params: readonly StoreValue[] = []) =>
      serialized(() => base.execute(sql, params)),
  };
  return {
    ...serializedBase,
    withTransaction<T>(fn: (tx: StoreTransaction) => Promise<T> | T): Promise<T> {
      return serialized(async () => {
        db.exec(txStatements.start);
        try {
          const result = await fn(base);
          db.exec(txStatements.commit);
          return result;
        } catch (error) {
          try {
            db.exec(txStatements.abort);
          } catch {
            // preserve original error
          }
          throw error;
        }
      });
    },
    schemaVersion(version?: number): Promise<number> {
      return serialized(() =>
        version === undefined
          ? readSchemaVersion(base, "turso", contractDocument())
          : writeSchemaVersion(base, "turso", BINDING_FOR.turso, version, contractDocument()),
      );
    },
    async close(): Promise<void> {
      await serialized(async () => {
        if (!closed) {
          closed = true;
          db.close();
        }
      });
    },
  };
}

interface TursoStatement {
  all(...params: unknown[]): Record<string, unknown>[];
  run(...params: unknown[]): unknown;
}

interface TursoDatabase {
  prepare(sql: string): TursoStatement;
  exec(sql: string): void;
  defaultSafeIntegers(enabled: boolean): void;
  close(): void;
}

interface PgQueryResult {
  rows: Record<string, unknown>[];
  rowCount: number | null;
  fields?: Array<{ name: string; dataTypeID: number }>;
}

interface PgClientLike {
  query(sql: string, params?: unknown[]): Promise<PgQueryResult>;
  connect(): Promise<void>;
  end(): Promise<void>;
}

interface PgPoolLike {
  query(sql: string, params?: unknown[]): Promise<PgQueryResult>;
  connect(): Promise<PgClientLike & { release(): void }>;
  end(): Promise<void>;
}

function normalizePgRows(result: PgQueryResult): Record<string, unknown>[] {
  const rows = result.rows ?? [];
  const int8 = new Set(
    (result.fields ?? []).filter((field) => field.dataTypeID === 20).map((field) => field.name),
  );
  if (int8.size === 0) return rows;
  return rows.map((row) => {
    const copy = { ...row };
    for (const name of int8) {
      const value = copy[name];
      if (typeof value === "string") copy[name] = BigInt(value);
    }
    return copy;
  });
}

async function openPostgresDriver(options: OpenDriverOptions): Promise<StoreDriver> {
  const facts = assertFacts("postgres");
  let mod: { Pool?: new (config: Record<string, unknown>) => PgPoolLike; default?: { Pool?: new (config: Record<string, unknown>) => PgPoolLike } };
  try {
    mod = (await import("pg")) as unknown as typeof mod;
  } catch (error) {
    throw new AccountingError(
      "E_STORE_UNSUPPORTED",
      "PostgreSQL driver is not installed; install pg to use --engine postgres",
      undefined,
      { cause: error },
    );
  }
  const PoolCtor = mod.Pool ?? mod.default?.Pool;
  if (!PoolCtor) throw new AccountingError("E_STORE_UNSUPPORTED", "pg module did not expose Pool");
  const config: Record<string, unknown> = { ...(options.pg ?? {}) };
  if (options.connectionString) config.connectionString = options.connectionString;
  if (Object.keys(config).length === 0) {
    const url = process.env.SURE_ACCOUNTING_DB_URL ?? process.env.PGURL ?? process.env.DATABASE_URL;
    if (url) config.connectionString = url;
  }
  const pool = new PoolCtor(config);
  const txStatements = transactionStatementsFor("postgres");
  let closed = false;

  const queryOn = async (executor: { query(sql: string, params?: unknown[]): Promise<PgQueryResult> }, sql: string, params: readonly StoreValue[] = []) => {
    const result = params.length > 0 ? await executor.query(sql, [...params]) : await executor.query(sql);
    return normalizePgRows(result);
  };
  const executeOn = async (executor: { query(sql: string, params?: unknown[]): Promise<PgQueryResult> }, sql: string, params: readonly StoreValue[] = []) => {
    const result = params.length > 0 ? await executor.query(sql, [...params]) : await executor.query(sql);
    return normalizeExecuteResult(result, facts);
  };

  const base: StoreTransaction = {
    engineName: "postgres",
    bindingName: BINDING_FOR.postgres,
    query: async <T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params: readonly StoreValue[] = []) =>
      (await queryOn(pool, sql, params)) as T[],
    execute: (sql, params = []) => executeOn(pool, sql, params),
  };

  return {
    ...base,
    async withTransaction<T>(fn: (tx: StoreTransaction) => Promise<T> | T): Promise<T> {
      const client = await pool.connect();
      const tx: StoreTransaction = {
        engineName: "postgres",
        bindingName: BINDING_FOR.postgres,
        query: async <R extends Record<string, unknown> = Record<string, unknown>>(sql: string, params: readonly StoreValue[] = []) =>
          (await queryOn(client, sql, params)) as R[],
        execute: (sql, params = []) => executeOn(client, sql, params),
      };
      try {
        await client.query(txStatements.start);
        const result = await fn(tx);
        await client.query(txStatements.commit);
        return result;
      } catch (error) {
        try {
          await client.query(txStatements.abort);
        } catch {
          // preserve original error
        }
        throw error;
      } finally {
        client.release();
      }
    },
    async schemaVersion(version?: number): Promise<number> {
      if (version === undefined) return readSchemaVersion(base, "postgres", contractDocument());
      return writeSchemaVersion(base, "postgres", BINDING_FOR.postgres, version, contractDocument());
    },
    async close(): Promise<void> {
      if (!closed) {
        closed = true;
        await pool.end();
      }
    },
  };
}

/** Open a StoreDriver for SQLite (default), Turso, or PostgreSQL. */
export async function openDriver(options: OpenDriverOptions = {}): Promise<StoreDriver> {
  const engine = resolveEngine(options.engine);
  if (engine === "sqlite") return openSqliteDriver(options);
  if (engine === "turso") return openTursoDriver(options);
  return openPostgresDriver(options);
}
