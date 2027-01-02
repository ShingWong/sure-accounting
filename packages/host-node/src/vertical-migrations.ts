// SPDX-License-Identifier: MIT
// Host-owned vertical schema migration runner. Runs atomic, cross-engine
// migrations for compiled/registered SureVerticalManifest tables and records
// canonical checksums in vertical_schema_migrations.

import { createHash, randomBytes } from "node:crypto";
import type { StoreDriver, StoreTransaction } from "@shing.wong/sure-store";
import {
  TABLES,
  quoteIdentifier,
  renderColumnType,
  renderCreateTable,
  renderIndex,
  type ColumnSpec,
  type TableSpec,
} from "@shing.wong/sure-accounting-model";
import {
  assertNoVerticalCollisions,
  validateVerticalManifest,
  type SureVerticalManifest,
  type VerticalSchemaMigrationStep,
} from "@shing.wong/sure-accounting-model/plugin";
import { AccountingError } from "./errors.js";
import { placeholderFor } from "./driver.js";

export interface ApplyVerticalMigrationsOptions {
  readonly now?: () => Date;
  readonly appVersion?: string;
  readonly faultInjection?: (stage: string) => void | Promise<void>;
  /** Test/ops hook for Turso fenced lease expiration checks. */
  readonly leaseTtlMs?: number;
  readonly preCommitHook?: () => void | Promise<void>;
  /** Test hook invoked after the Turso lease is committed and before migration starts. */
  readonly afterLeaseAcquire?: () => void | Promise<void>;
}

export interface VerticalMigrationResult {
  readonly verticalId: string;
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly applied: boolean;
  readonly checksumSha256: string;
}

const LEASE_TABLE = "vertical_migration_leases";
const APP_VERSION_FALLBACK = "0.1.0-rc.7";

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, child]) => child !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, canonicalValue(child)]),
    );
  }
  return value;
}

export function canonicalVerticalSchemaChecksum(manifestInput: unknown): string {
  const manifest = validateVerticalManifest(manifestInput);
  const tables = manifest.tables
    .map((table) => canonicalValue(table))
    .sort((left, right) =>
      String((left as TableSpec).name).localeCompare(String((right as TableSpec).name)),
    );
  const migrations = (manifest.migrations ?? []).map((step) => canonicalValue(step));
  return createHash("sha256")
    .update(JSON.stringify({ schemaVersion: manifest.schemaVersion, tables, migrations }), "utf8")
    .digest("hex");
}

function engineOf(driver: { engineName: string }): "sqlite" | "turso" | "postgres" {
  if (driver.engineName === "postgres") return "postgres";
  if (driver.engineName === "turso") return "turso";
  return "sqlite";
}

async function ensureMigrationTables(
  driver: StoreDriver,
  engine: "sqlite" | "turso" | "postgres",
): Promise<void> {
  for (const tableName of ["vertical_schema_migrations", "vertical_public_rate_limits", "vertical_public_nonces"]) {
    const spec = TABLES.find((table) => table.name === tableName);
    if (!spec) {
      if (tableName === "vertical_schema_migrations") {
        throw new AccountingError("E_CLI_FAILED", "vertical_schema_migrations table spec is missing");
      }
      continue;
    }
    await driver.execute(renderCreateTable(engine, spec));
    for (const index of spec.indexes ?? []) {
      await driver.execute(renderIndex(engine, spec, index));
    }
  }
  if (engine === "turso") {
    await driver.execute(
      `CREATE TABLE IF NOT EXISTS "${LEASE_TABLE}" ("lock_key" TEXT PRIMARY KEY, "owner_id" TEXT NOT NULL, "fence_token" TEXT NOT NULL, "expires_at" INTEGER NOT NULL)`,
    );
  }
}

function renderAddColumn(engine: "sqlite" | "turso" | "postgres", table: string, column: ColumnSpec): string {
  const parts = [
    quoteIdentifier(engine, column.name),
    renderColumnType(engine, column.type),
  ];
  if (column.default !== undefined) {
    const value = column.default;
    if (column.type === "boolean") {
      const boolTrue = engine === "postgres" ? "TRUE" : "1";
      const boolFalse = engine === "postgres" ? "FALSE" : "0";
      parts.push(`DEFAULT ${value ? boolTrue : boolFalse}`);
    } else if (typeof value === "number" || typeof value === "bigint") {
      parts.push(`DEFAULT ${String(value)}`);
    } else {
      parts.push(`DEFAULT '${String(value).replaceAll("'", "''")}'`);
    }
  }
  if (column.check) parts.push(`CHECK (${column.check})`);
  return `ALTER TABLE ${quoteIdentifier(engine, table)} ADD COLUMN ${parts.join(" ")}`;
}

function engineStatements(
  step: VerticalSchemaMigrationStep,
  engine: "sqlite" | "turso" | "postgres",
): readonly string[] {
  if (!step.statements) return [];
  if (Array.isArray(step.statements)) return step.statements as readonly string[];
  const record = step.statements as Partial<Record<"sqlite" | "turso" | "postgres", readonly string[]>>;
  return record[engine] ?? (engine === "turso" ? record.sqlite ?? [] : []);
}

async function tableExists(tx: StoreTransaction, engine: string, table: string): Promise<boolean> {
  try {
    const placeholder = placeholderFor(tx as never, 1);
    if (engine === "postgres") {
      const rows = await tx.query(
        `SELECT 1 AS present FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = ${placeholder} LIMIT 1`,
        [table] as never[],
      );
      return rows.length > 0;
    }
    const rows = await tx.query(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${placeholder} LIMIT 1`,
      [table] as never[],
    );
    return rows.length > 0;
  } catch {
    return false;
  }
}

async function acquireLease(
  driver: StoreDriver,
  engine: string,
  ownerId: string,
  token: string,
  nowMs: number,
  ttlMs: number,
): Promise<void> {
  if (engine !== "turso") return;
  const ph = (index: number) => placeholderFor(driver, index);
  const result = await driver.execute(
    `INSERT INTO "${LEASE_TABLE}" ("lock_key", "owner_id", "fence_token", "expires_at") VALUES (${ph(1)}, ${ph(2)}, ${ph(3)}, ${ph(4)}) ` +
      `ON CONFLICT("lock_key") DO UPDATE SET "owner_id" = excluded."owner_id", "fence_token" = excluded."fence_token", "expires_at" = excluded."expires_at" ` +
      `WHERE "vertical_migration_leases"."expires_at" <= ${ph(5)}`,
    ["vertical-migrations", ownerId, token, nowMs + ttlMs, nowMs] as never[],
  );
  if (result.affectedRows !== 1) {
    const rows = await driver.query(
      `SELECT "owner_id", "expires_at" FROM "${LEASE_TABLE}" WHERE "lock_key" = ${ph(1)} LIMIT 1`,
      ["vertical-migrations"] as never[],
    );
    throw new AccountingError(
      "E_SCHEMA_MIGRATION_CONFLICT",
      "vertical migration lease is held by another runner",
      {
        ownerId: rows[0] ? String(rows[0].owner_id ?? "") : "",
        expiresAt: rows[0] ? Number(rows[0].expires_at ?? 0) : 0,
      },
    );
  }
}

async function fenceAndRefreshLease(
  tx: StoreTransaction,
  engine: string,
  token: string,
  nowMs: number,
  ttlMs: number,
): Promise<void> {
  if (engine !== "turso") return;
  const ph = (index: number) => placeholderFor(tx as never, index);
  const result = await tx.execute(
    `UPDATE "${LEASE_TABLE}" SET "expires_at" = ${ph(1)} ` +
      `WHERE "lock_key" = ${ph(2)} AND "fence_token" = ${ph(3)} AND "expires_at" > ${ph(4)}`,
    [nowMs + ttlMs, "vertical-migrations", token, nowMs] as never[],
  );
  if (result.affectedRows !== 1) {
    throw new AccountingError(
      "E_SCHEMA_MIGRATION_CONFLICT",
      "vertical migration lease expired or was fenced before final commit",
    );
  }
}

async function releaseLease(driver: StoreDriver, engine: string, token: string): Promise<void> {
  if (engine !== "turso") return;
  const ph = (index: number) => placeholderFor(driver, index);
  await driver.execute(
    `DELETE FROM "${LEASE_TABLE}" WHERE "lock_key" = ${ph(1)} AND "fence_token" = ${ph(2)}`,
    ["vertical-migrations", token] as never[],
  );
}

async function applyStep(
  tx: StoreTransaction,
  engine: "sqlite" | "turso" | "postgres",
  step: VerticalSchemaMigrationStep,
  manifestId: string,
  options: ApplyVerticalMigrationsOptions,
): Promise<void> {
  const checkStep = async () => {
    await options.faultInjection?.(`${manifestId}:step-${step.version}:before-write`);
  };
  for (const addition of step.addColumns ?? []) {
    await checkStep();
    const exists = await tableExists(tx, engine, addition.table);
    if (!exists) {
      throw new AccountingError(
        "E_SCHEMA_MIGRATION_CONFLICT",
        `migration step ${step.version} references missing table "${addition.table}"`,
      );
    }
    let hasColumn = false;
    try {
      if (engine === "postgres") {
        const rows = await tx.query(
          `SELECT 1 AS present FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ${placeholderFor(tx as never, 1)} AND column_name = ${placeholderFor(tx as never, 2)} LIMIT 1`,
          [addition.table, addition.column.name] as never[],
        );
        hasColumn = rows.length > 0;
      } else {
        const rows = await tx.query(`PRAGMA table_info(${quoteIdentifier(engine, addition.table)})`);
        hasColumn = rows.some((row) => String(row.name) === addition.column.name);
      }
    } catch {
      hasColumn = false;
    }
    if (!hasColumn) {
      await tx.execute(renderAddColumn(engine, addition.table, addition.column));
    }
  }
  for (const table of sortTablesByForeignKeys(step.tables ?? [])) {
    await checkStep();
    await tx.execute(renderCreateTable(engine, table));
    for (const index of table.indexes ?? []) {
      await tx.execute(renderIndex(engine, table, index));
    }
  }
  for (const statement of engineStatements(step, engine)) {
    await checkStep();
    await tx.execute(statement);
  }
}

function sortTablesByForeignKeys(tables: readonly TableSpec[]): readonly TableSpec[] {
  const byName = new Map(tables.map((table) => [table.name, table]));
  const ordered: TableSpec[] = [];
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (table: TableSpec): void => {
    if (visited.has(table.name)) return;
    if (visiting.has(table.name)) {
      throw new AccountingError(
        "E_VERTICAL_MANIFEST",
        `cyclic foreign key dependency involving table "${table.name}"`,
      );
    }
    visiting.add(table.name);
    for (const foreign of table.foreignKeys ?? []) {
      const parent = byName.get(foreign.references.table);
      if (parent && parent.name !== table.name) visit(parent);
    }
    visiting.delete(table.name);
    visited.add(table.name);
    ordered.push(table);
  };
  for (const table of tables) visit(table);
  return ordered;
}

async function applyManifestTables(
  tx: StoreTransaction,
  engine: "sqlite" | "turso" | "postgres",
  manifest: SureVerticalManifest,
  options: ApplyVerticalMigrationsOptions,
): Promise<void> {
  for (const table of sortTablesByForeignKeys(manifest.tables)) {
    await options.faultInjection?.(`${manifest.id}:table:${table.name}`);
    await tx.execute(renderCreateTable(engine, table));
    for (const index of table.indexes ?? []) {
      await tx.execute(renderIndex(engine, table, index));
    }
  }
}

async function applyForManifest(
  driver: StoreDriver,
  engine: "sqlite" | "turso" | "postgres",
  manifest: SureVerticalManifest,
  options: ApplyVerticalMigrationsOptions,
): Promise<VerticalMigrationResult> {
  const now = options.now ?? (() => new Date());
  const nowDate = now();
  const nowMs = nowDate.getTime();
  const timestamp = nowDate.toISOString();
  const appVersion = options.appVersion ?? APP_VERSION_FALLBACK;
  const checksum = canonicalVerticalSchemaChecksum(manifest);
  const token = randomBytes(16).toString("hex");
  const ttlMs = Math.max(1, options.leaseTtlMs ?? 30_000);

  await acquireLease(driver, engine, `runner-${process.pid}`, token, nowMs, ttlMs);
  let result: VerticalMigrationResult | undefined;
  let primaryError: unknown;
  try {
    if (engine === "turso") {
      await options.afterLeaseAcquire?.();
    }
    await driver.withTransaction(async (tx) => {
      if (engine === "postgres") {
        await tx.execute("SELECT pg_advisory_xact_lock(782413458)");
      }
      const rows = await tx.query(
        `SELECT schema_version, checksum_sha256 FROM vertical_schema_migrations WHERE vertical_id = ${placeholderFor(tx as never, 1)} ORDER BY schema_version DESC LIMIT 1`,
        [manifest.id] as never[],
      );
      const currentVersion = rows[0] ? Number(rows[0].schema_version ?? 0) : 0;
      const currentChecksum = rows[0] ? String(rows[0].checksum_sha256 ?? "") : "";
      if (currentVersion > manifest.schemaVersion) {
        throw new AccountingError(
          "E_SCHEMA_INCOMPATIBLE",
          `database schema version ${currentVersion} for vertical "${manifest.id}" is newer than the installed manifest ${manifest.schemaVersion}`,
          { verticalId: manifest.id, databaseVersion: currentVersion, manifestVersion: manifest.schemaVersion },
        );
      }
      if (currentVersion === manifest.schemaVersion) {
        if (currentChecksum !== checksum) {
          throw new AccountingError(
            "E_SCHEMA_MIGRATION_CONFLICT",
            `schema checksum drift for vertical "${manifest.id}" at version ${currentVersion}`,
            { verticalId: manifest.id, expected: currentChecksum, actual: checksum },
          );
        }
        await applyManifestTables(tx as StoreTransaction, engine, manifest, options);
        result = { verticalId: manifest.id, fromVersion: currentVersion, toVersion: currentVersion, applied: false, checksumSha256: checksum };
        return;
      }
      // Fresh install: create the latest declared tables and stamp latest version.
      if (currentVersion === 0) {
        await applyManifestTables(tx as StoreTransaction, engine, manifest, options);
      } else {
        const steps = (manifest.migrations ?? [])
          .filter((step) => step.version > currentVersion && step.version <= manifest.schemaVersion)
          .sort((left, right) => left.version - right.version);
        for (const step of steps) {
          await applyStep(tx as StoreTransaction, engine, step, manifest.id, options);
        }
        await applyManifestTables(tx as StoreTransaction, engine, manifest, options);
      }
      await options.preCommitHook?.();
      if (engine === "turso") {
        const leaseNow = options.now ? options.now().getTime() : Date.now();
        // Re-verify and fence the committed lease token inside the migration
        // transaction immediately before recording the migration registry row.
        await fenceAndRefreshLease(tx as StoreTransaction, engine, token, leaseNow, ttlMs);
      }
      await options.faultInjection?.(`${manifest.id}:before-registry`);
      const p = (index: number) => placeholderFor(tx as never, index);
      await tx.execute(
        `DELETE FROM vertical_schema_migrations WHERE vertical_id = ${p(1)} AND schema_version = ${p(2)}`,
        [manifest.id, manifest.schemaVersion] as never[],
      );
      await tx.execute(
        `INSERT INTO vertical_schema_migrations (vertical_id, schema_version, checksum_sha256, applied_at, app_version) VALUES (${p(1)}, ${p(2)}, ${p(3)}, ${p(4)}, ${p(5)})`,
        [manifest.id, manifest.schemaVersion, checksum, timestamp, appVersion] as never[],
      );
      result = {
        verticalId: manifest.id,
        fromVersion: currentVersion,
        toVersion: manifest.schemaVersion,
        applied: true,
        checksumSha256: checksum,
      };
    });
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    try {
      await releaseLease(driver, engine, token);
    } catch (error) {
      if (primaryError === undefined) throw error;
    }
  }
  if (!result) {
    throw new AccountingError("E_CLI_FAILED", `vertical migration did not produce a result for "${manifest.id}"`);
  }
  return result;
}

/**
 * Apply all registered vertical manifests in deterministic order with atomic
 * per-manifest migrations, checksum drift checks, and cross-engine locking.
 */
export async function applyVerticalMigrations(
  driver: StoreDriver,
  manifests: readonly unknown[],
  options: ApplyVerticalMigrationsOptions = {},
): Promise<readonly VerticalMigrationResult[]> {
  const validated = assertNoVerticalCollisions(manifests);
  const engine = engineOf(driver);
  await ensureMigrationTables(driver, engine);
  const results: VerticalMigrationResult[] = [];
  for (const manifest of validated) {
    try {
      results.push(await applyForManifest(driver, engine, manifest, options));
    } catch (error) {
      if (error instanceof AccountingError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      if (/SQLITE_BUSY|SQLITE_LOCKED|database is locked|serialization failure|deadlock/i.test(message)) {
        throw new AccountingError(
          "E_SCHEMA_MIGRATION_CONFLICT",
          `vertical migration contention for "${manifest.id}": ${message}`,
          { verticalId: manifest.id },
          { cause: error },
        );
      }
      throw error;
    }
  }
  return results;
}
