// SPDX-License-Identifier: MIT
// Shared CLI runtime helpers (envelope errors, parsed flag container, database
// target resolution) with zero eager imports of host-node or optional modules.

import { join, resolve } from "node:path";

export interface CliErrorLike {
  code: string;
  message: string;
  exitCode: number;
  details?: unknown;
}

export class CliError extends Error {
  readonly code: string;
  readonly exitCode: number;
  readonly details?: unknown;

  constructor(code: string, message: string, exitCode = 2, details?: unknown) {
    super(message);
    this.name = "CliError";
    this.code = code;
    this.exitCode = exitCode;
    if (details !== undefined) this.details = details;
  }
}

export interface Flags {
  positional: string[];
  values: Map<string, string | boolean>;
  structured: Map<string, unknown>;
}

export interface Context {
  json: boolean;
  env: NodeJS.ProcessEnv;
  inputs: Record<string, unknown>;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function toKebab(name: string): string {
  return name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

export function flagString(flags: Flags, name: string): string | undefined {
  const value = flags.values.get(name);
  return typeof value === "string" ? value : undefined;
}

export function flagBool(flags: Flags, name: string): boolean {
  return flags.values.get(name) === true;
}

export function dataDir(flags: Flags, env: NodeJS.ProcessEnv): string {
  return resolve(
    flagString(flags, "data-dir") ??
      (env.SURE_ACCOUNTING_DATA_DIR && env.SURE_ACCOUNTING_DATA_DIR.length > 0
        ? env.SURE_ACCOUNTING_DATA_DIR
        : "data"),
  );
}

export function dbTarget(
  flags: Flags,
  env: NodeJS.ProcessEnv,
): {
  engine: string;
  path?: string;
  connectionString?: string;
} {
  const engine = (flagString(flags, "engine") ?? env.SURE_ACCOUNTING_DB_ENGINE ?? "sqlite").toLowerCase();
  const explicitDb = flagString(flags, "db");
  if (engine === "postgres") {
    const url = env.SURE_ACCOUNTING_DB_URL ?? env.PGURL ?? env.DATABASE_URL;
    return {
      engine,
      ...(url ? { connectionString: url } : {}),
    };
  }
  const path = explicitDb
    ? resolve(explicitDb)
    : resolve(
        env.SURE_ACCOUNTING_DB_PATH && env.SURE_ACCOUNTING_DB_PATH.length > 0
          ? env.SURE_ACCOUNTING_DB_PATH
          : join(dataDir(flags, env), "accounting.db"),
      );
  return { engine, path };
}

export function structuredValue(flags: Flags, name: string): unknown {
  if (flags.structured.has(name)) return flags.structured.get(name);
  const raw = flagString(flags, name);
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch (error) {
    throw new CliError(
      "E_CLI_ARGS",
      `--${name} must be valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      2,
    );
  }
}
