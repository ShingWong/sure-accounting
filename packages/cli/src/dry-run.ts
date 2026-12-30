// SPDX-License-Identifier: MIT
// Shared CLI dry-run foundation: pinned single-connection transaction wrapper,
// side-effect collector/suppressors, logical DB snapshots and sequence guards.
// This module imports no optional-module packages so Flag-OFF purity holds.

import { createHash } from "node:crypto";
import {
  loadDocument,
  readSchemaVersion,
  writeSchemaVersion,
  type StoreDriver,
  type StoreExecuteResult,
  type StoreTransaction,
  type StoreValue,
} from "@shing.wong/sure-store";
import { renderSchemaDdl } from "@shing.wong/sure-accounting-model";
import type { Context, Flags } from "./framework.js";
import { CliError } from "./framework.js";

export type DryRunMode = "rollback_tx" | "plan_only" | "read_noop" | "preflight";
export type PlanPrecision = "deterministic" | "estimated";
export type PlanMechanism = "pure_plan" | "suppressed_exec";

export interface DryRunSideEffect {
  readonly kind: string;
  readonly action: string;
  readonly detail?: string;
}

export type DryRunCollector = (record: DryRunSideEffect) => void;

export class DryRunRollbackSentinel extends Error {
  constructor(message = "dry-run outer transaction rollback") {
    super(message);
    this.name = "DryRunRollbackSentinel";
  }
}

const SAVEPOINT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
let globalSavepointSeq = 0;

function nextSavepointName(): string {
  globalSavepointSeq += 1;
  return `sure_dry_sp_${globalSavepointSeq}`;
}

/** Explicit pinned-transaction savepoint context. */
export class DryRunTransactionContext {
  private tx: StoreTransaction | null = null;
  private readonly collector: DryRunCollector | undefined;

  constructor(collector?: DryRunCollector) {
    this.collector = collector;
  }

  bind(tx: StoreTransaction): void {
    this.tx = tx;
  }

  unbind(): void {
    this.tx = null;
  }

  get active(): boolean {
    return this.tx !== null;
  }

  private requireTx(): StoreTransaction {
    if (!this.tx) throw new CliError("E_CLI_FAILED", "dry-run transaction context is not bound", 1);
    return this.tx;
  }

  begin(): void {
    this.requireTx();
  }

  async savepoint(name?: string): Promise<string> {
    const sp = name ?? nextSavepointName();
    if (!SAVEPOINT_RE.test(sp)) throw new CliError("E_CLI_FAILED", `invalid savepoint name "${sp}"`, 1);
    await this.requireTx().execute(`SAVEPOINT ${sp}`);
    return sp;
  }

  async rollbackToSavepoint(name: string): Promise<void> {
    if (!SAVEPOINT_RE.test(name)) throw new CliError("E_CLI_FAILED", `invalid savepoint name "${name}"`, 1);
    await this.requireTx().execute(`ROLLBACK TO SAVEPOINT ${name}`);
  }

  async releaseSavepoint(name: string): Promise<void> {
    if (!SAVEPOINT_RE.test(name)) throw new CliError("E_CLI_FAILED", `invalid savepoint name "${name}"`, 1);
    await this.requireTx().execute(`RELEASE SAVEPOINT ${name}`);
  }

  rollback(): never {
    this.collector?.({ kind: "transaction", action: "rollback_outer" });
    throw new DryRunRollbackSentinel();
  }

  async query<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params: readonly StoreValue[] = [],
  ): Promise<T[]> {
    return this.requireTx().query<T>(sql, params);
  }

  async execute(sql: string, params: readonly StoreValue[] = []): Promise<StoreExecuteResult> {
    return this.requireTx().execute(sql, params);
  }
}

export interface DryRunDriver extends StoreDriver {
  readonly context: DryRunTransactionContext;
  readonly sideEffects: readonly DryRunSideEffect[];
}

/**
 * Pin every mutation onto one outer transaction whose result is previewed and
 * then unconditionally rolled back. Nested driver.withTransaction() calls map
 * onto SAVEPOINT/RELEASE/ROLLBACK TO SAVEPOINT on the same connection.
 */
export function createDryRunDriver(base: StoreDriver, collector?: DryRunCollector): DryRunDriver {
  const sideEffects: DryRunSideEffect[] = [];
  const record: DryRunCollector = (entry) => {
    sideEffects.push(entry);
    collector?.(entry);
  };
  const context = new DryRunTransactionContext(record);
  let txDepth = 0;
  let microSeq = 0;
  let txHandle: StoreTransaction | null = null;

  async function atDepth1<T>(fn: () => Promise<T>): Promise<T> {
    if (base.engineName !== "postgres" || txDepth !== 1) return fn();
    const sp = `dry_micro_${++microSeq}`;
    await context.execute(`SAVEPOINT ${sp}`);
    try {
      const result = await fn();
      await context.execute(`RELEASE SAVEPOINT ${sp}`);
      return result;
    } catch (error) {
      try {
        await context.execute(`ROLLBACK TO SAVEPOINT ${sp}`);
        await context.execute(`RELEASE SAVEPOINT ${sp}`);
      } catch {
        // Preserve the original statement error.
      }
      throw error;
    }
  }

  const facade: DryRunDriver = {
    engineName: base.engineName,
    bindingName: base.bindingName,
    context,
    get sideEffects() { return sideEffects; },
    async query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params: readonly StoreValue[] = []): Promise<T[]> {
      if (txDepth === 0) return base.query<T>(sql, params);
      return atDepth1(() => context.query<T>(sql, params));
    },
    async execute(sql: string, params: readonly StoreValue[] = []): Promise<StoreExecuteResult> {
      if (txDepth === 0) {
        throw new CliError("E_CLI_FAILED", "dry-run driver forbids execute() outside an active rollback transaction", 1);
      }
      return atDepth1(() => context.execute(sql, params));
    },
    async withTransaction<T>(fn: (tx: StoreTransaction) => Promise<T> | T): Promise<T> {
      if (txDepth >= 1) {
        const sp = await context.savepoint();
        txDepth += 1;
        try {
          const result = await fn(txHandle ?? facade as unknown as StoreTransaction);
          await context.releaseSavepoint(sp);
          return result;
        } catch (error) {
          await context.rollbackToSavepoint(sp);
          await context.releaseSavepoint(sp).catch(() => undefined);
          throw error;
        } finally {
          txDepth -= 1;
        }
      }
      let preview: T | undefined;
      let sentinel = false;
      try {
        await base.withTransaction(async (tx) => {
          txDepth = 1;
          context.bind(tx);
          txHandle = {
            engineName: base.engineName,
            bindingName: base.bindingName,
            async query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params: readonly StoreValue[] = []): Promise<T[]> {
              return facade.query<T>(sql, params);
            },
            async execute(sql: string, params: readonly StoreValue[] = []): Promise<StoreExecuteResult> {
              return facade.execute(sql, params);
            },
          };
          try {
            preview = await fn(txHandle);
            throw new DryRunRollbackSentinel();
          } finally {
            txDepth = 0;
            txHandle = null;
            context.unbind();
          }
        });
      } catch (error) {
        if (error instanceof DryRunRollbackSentinel) sentinel = true;
        else throw error;
      }
      if (!sentinel) {
        throw new CliError("E_CLI_FAILED", "dry-run outer transaction did not roll back", 1);
      }
      return preview as T;
    },
    async schemaVersion(version?: number): Promise<number> {
      if (txDepth === 0) {
        if (version !== undefined) {
          throw new CliError(
            "E_CLI_FAILED",
            "dry-run driver forbids schemaVersion() writes outside an active rollback transaction",
            1,
          );
        }
        return base.schemaVersion();
      }
      const doc = loadDocument();
      if (version === undefined) {
        return atDepth1(() => readSchemaVersion(context as unknown as StoreTransaction, base.engineName, doc));
      }
      return atDepth1(() =>
        writeSchemaVersion(
          context as unknown as StoreTransaction,
          base.engineName,
          base.bindingName,
          version,
          doc,
        ),
      );
    },
    close: () => base.close(),
  };
  return facade;
}

export interface DryRunHostLike {
  createAccountingStore: (driver: unknown, options?: Record<string, unknown>) => unknown;
  [key: string]: unknown;
}

export interface DryRunHostResult<TStore = unknown> {
  readonly host: DryRunHostLike;
  readonly driver: DryRunDriver;
  readonly store: TStore;
  readonly sideEffects: readonly DryRunSideEffect[];
}

/** Wire a dry-run driver + recording store suppressor for host-node commands. */
export function createDryRunHost<TStore = unknown>(input: {
  readonly host: DryRunHostLike;
  readonly driver: StoreDriver;
  readonly storeOptions?: Readonly<Record<string, unknown>>;
}): DryRunHostResult<TStore> {
  const sideEffects: DryRunSideEffect[] = [];
  const collector: DryRunCollector = (entry) => { sideEffects.push(entry); };
  const driver = createDryRunDriver(input.driver, collector);
  const store = input.host.createAccountingStore(driver, {
    ...(input.storeOptions ?? {}),
    dryRunCollector: collector,
  }) as TStore;
  return { host: input.host, driver, store, sideEffects };
}

/** Recording suppressor for external mail/AI transports used by suppressed_exec paths. */
export function createRecordingPort(collector: DryRunCollector, kind: string) {
  return {
    async send(request: unknown) {
      collector({ kind, action: "suppressed_call", detail: `recipient=${String((request as { to?: unknown })?.to ?? "unknown")}` });
      return { messageId: "dry-run-suppressed", to: String((request as { to?: unknown })?.to ?? ""), size: 0, recipients: [] };
    },
    async ingest() {
      collector({ kind, action: "suppressed_call", detail: "inbound-read" });
      return [];
    },
  };
}

function quoteIdent(engine: string, name: string): string {
  const q = engine === "postgres" ? '"' : '"';
  return q + name.replaceAll(q, q + q) + q;
}

function canonicalValue(value: unknown): unknown {
  if (typeof value === "bigint") return { $bigint: value.toString() };
  if (value instanceof Date) return { $date: value.toISOString() };
  if (value instanceof Uint8Array) return { $bytes: Buffer.from(value).toString("hex") };
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonicalValue((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

export interface LogicalDbSnapshot {
  readonly engine: string;
  readonly tables: readonly {
    readonly name: string;
    readonly rowCount: number;
    readonly rowsSha256: string;
  }[];
  readonly checksumSha256: string;
}

/** Deterministic sorted logical DB dump (all user tables, row counts + checksums). */
export async function snapshotLogicalDbState(driver: StoreDriver): Promise<LogicalDbSnapshot> {
  const engine = driver.engineName;
  const tableRows = engine === "postgres"
    ? await driver.query(`SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' ORDER BY table_name`)
    : await driver.query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`);
  const names = tableRows.map((row) => String(row.name ?? row.table_name)).filter(Boolean);
  const tables: { name: string; rowCount: number; rowsSha256: string }[] = [];
  for (const name of names) {
    const rows = await driver.query(`SELECT * FROM ${quoteIdent(engine, name)}`);
    const encoded = rows.map((row) => JSON.stringify(canonicalValue(row))).sort();
    const sha = createHash("sha256").update(encoded.join("\n"), "utf8").digest("hex");
    tables.push({ name, rowCount: rows.length, rowsSha256: sha });
  }
  const checksumSha256 = createHash("sha256")
    .update(JSON.stringify(tables), "utf8")
    .digest("hex");
  return { engine, tables, checksumSha256 };
}

export interface SequenceSnapshotRow {
  readonly sequencename: string;
  readonly last_value: string | null;
}

export async function snapshotPgSequences(driver: StoreDriver): Promise<readonly SequenceSnapshotRow[]> {
  if (driver.engineName !== "postgres") return [];
  const rows = await driver.query(
    `SELECT sequencename, last_value FROM pg_sequences WHERE schemaname = current_schema() ORDER BY sequencename`,
  );
  return rows.map((row) => ({
    sequencename: String(row.sequencename),
    last_value: row.last_value === null || row.last_value === undefined ? null : String(row.last_value),
  }));
}

const SEQUENCE_TYPE_RE = /\b(SERIAL|BIGSERIAL|SMALLSERIAL)\b/i;
const SEQUENCE_DEFAULT_RE = /\bnextval\s*\(/i;
const SEQUENCE_IDENTITY_RE = /\bGENERATED\s+(?:ALWAYS|BY\s+DEFAULT)\s+AS\s+IDENTITY\b/i;
const SEQUENCE_AUTOINCREMENT_RE = /\bAUTOINCREMENT\b/i;

/** Detect sequence-bearing tables from rendered DDL text or TableSpec-like objects. */
export function sequenceBearingTablesFromDdl(
  ddlOrTables: string | readonly Record<string, unknown>[],
): ReadonlySet<string> {
  const out = new Set<string>();
  if (typeof ddlOrTables === "string") {
    const re = /CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?\s+["`]?([A-Za-z_][A-Za-z0-9_]*|\w+)["`]?[\s\S]*?;/gi;
    for (const match of ddlOrTables.matchAll(re)) {
      const statement = match[0];
      const name = match[1];
      if (!name) continue;
      const body = statement.slice(statement.indexOf("("));
      const checks = [SEQUENCE_TYPE_RE, SEQUENCE_DEFAULT_RE, SEQUENCE_IDENTITY_RE, SEQUENCE_AUTOINCREMENT_RE];
      if (checks.some((rx) => rx.test(body))) out.add(name);
      else if (/INTEGER\s+PRIMARY\s+KEY/i.test(body) && /AUTOINCREMENT/i.test(body)) out.add(name);
    }
    return out;
  }
  for (const table of ddlOrTables) {
    const name = String(table.name ?? "");
    if (!name) continue;
    const columns = Array.isArray(table.columns) ? table.columns as Record<string, unknown>[] : [];
    const render = [
      ...columns.map((column) => `${String(column.type ?? "")} ${String(column.default ?? "")} ${String(column.check ?? "")}`),
      ...(Array.isArray(table.checks) ? table.checks.map((c) => JSON.stringify(c)) : []),
      ...(Array.isArray(table.statements) ? table.statements.map((c) => String(c)) : []),
    ].join("\n");
    if (
      SEQUENCE_TYPE_RE.test(render) ||
      SEQUENCE_DEFAULT_RE.test(render) ||
      SEQUENCE_IDENTITY_RE.test(render) ||
      SEQUENCE_AUTOINCREMENT_RE.test(render)
    ) out.add(name);
  }
  return out;
}

export interface RollbackTxEligibility {
  readonly eligible: boolean;
  readonly effectiveMode: DryRunMode;
  readonly reason?: string;
}

export function assertRollbackTxEligible(
  entry: { readonly dryRunMode?: DryRunMode; readonly targetTables?: readonly string[] },
  sequenceBearingTables: ReadonlySet<string>,
): RollbackTxEligibility {
  const mode = entry.dryRunMode ?? "plan_only";
  if (mode !== "rollback_tx") {
    return { eligible: false, effectiveMode: mode, reason: "command is not classified rollback_tx" };
  }
  const hits = (entry.targetTables ?? []).filter((table) => sequenceBearingTables.has(table));
  if (hits.length > 0) {
    return {
      eligible: false,
      effectiveMode: "plan_only",
      reason: `sequence-bearing tables: ${[...new Set(hits)].sort().join(", ")}`,
    };
  }
  return { eligible: true, effectiveMode: "rollback_tx" };
}

export function rollbackTxEnvelope(input: {
  readonly preview: unknown;
  readonly sideEffectsSuppressed?: readonly DryRunSideEffect[];
}) {
  return {
    dryRun: true as const,
    dryRunMode: "rollback_tx" as const,
    wouldMutate: true as const,
    rolledBack: true as const,
    sideEffectsSuppressed: [...(input.sideEffectsSuppressed ?? [])],
    preview: input.preview,
  };
}

export function planOnlyEnvelope(input: {
  readonly command: string;
  readonly planPrecision: PlanPrecision;
  readonly planMechanism: PlanMechanism;
  readonly actions: readonly { readonly action: string; readonly target: string; readonly summary?: string }[];
  readonly plan: Record<string, unknown>;
  readonly sideEffectsSuppressed?: readonly DryRunSideEffect[];
  readonly warnings?: readonly string[];
}) {
  return {
    dryRun: true as const,
    dryRunMode: "plan_only" as const,
    planPrecision: input.planPrecision,
    planMechanism: input.planMechanism,
    wouldMutate: true as const,
    sideEffectsSuppressed: [...(input.sideEffectsSuppressed ?? [])],
    plan: {
      command: input.command,
      actions: [...input.actions],
      ...input.plan,
    },
    warnings: [...(input.warnings ?? [])],
  };
}

/** Helper shared by CLI proof commands/read paths that need the dry-run flag. */
export function dryRunRequested(flags: Flags): boolean {
  const value = flags.values.get("dry-run");
  return value === true || value === "true";
}

export function dryRunHumanPrefix(): string {
  return "[DRY RUN — no changes written]";
}

export function dryRunContextLabel(_flags: Flags, _ctx: Context): string {
  return "dry-run";
}

let cachedSequenceTables: ReadonlySet<string> | undefined;

/** Union of sequence-bearing tables across all rendered model dialects. */
export function currentSchemaSequenceTables(): ReadonlySet<string> {
  if (!cachedSequenceTables) {
    const set = new Set<string>();
    for (const engine of ["sqlite", "turso", "postgres"] as const) {
      for (const name of sequenceBearingTablesFromDdl(renderSchemaDdl(engine, { profile: "all" }).statements.join("\n"))) {
        set.add(name);
      }
    }
    cachedSequenceTables = Object.freeze(set);
  }
  return cachedSequenceTables;
}

export function readNoopEnvelope(preview: unknown) {
  return {
    ...(preview && typeof preview === "object" && !Array.isArray(preview) ? preview as Record<string, unknown> : { preview }),
    dryRun: true as const,
    dryRunMode: "read_noop" as const,
    wouldMutate: false as const,
  };
}

export function preflightEnvelope(input: {
  readonly command: string;
  readonly ready: boolean;
  readonly details?: Record<string, unknown>;
}) {
  return {
    dryRun: true as const,
    dryRunMode: "preflight" as const,
    ready: input.ready,
    command: input.command,
    ...(input.details ?? {}),
  };
}
