// SPDX-License-Identifier: MIT
// Local SQL/validation helpers for the optional inventory package. Avoids a
// build-order runtime dependency on host-node while preserving the same
// dialect placeholder behavior via @shing.wong/sure-store contracts.

import { randomBytes } from "node:crypto";
import {
  loadDocument,
  readBinding,
  renderPlaceholder,
  type StoreDriver,
  type StoreTransaction,
  type StoreValue,
} from "@shing.wong/sure-store";
import { AccountingError } from "./errors.js";

type ContractDocument = ReturnType<typeof loadDocument>;
let contractDoc: ContractDocument | undefined;

function contractDocument(): ContractDocument {
  if (!contractDoc) {
    const envPath = process.env.SURE_STORE_CONTRACTS;
    contractDoc = envPath ? loadDocument(envPath) : loadDocument();
  }
  return contractDoc;
}

export type Executor = StoreDriver | StoreTransaction;

export function ph(executor: { bindingName: string }, index: number): string {
  const facts = readBinding(executor.bindingName, contractDocument());
  return renderPlaceholder(facts.params, index);
}

export function engineOf(executor: Executor): string {
  return String((executor as { engineName?: unknown }).engineName ?? "");
}

export function boolParam(executor: Executor, value: boolean): boolean | number {
  return engineOf(executor) === "postgres" ? value : value ? 1 : 0;
}

export function readBool(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "bigint") return value !== 0n;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") return value === "1" || value.toLowerCase() === "true";
  return false;
}

export function toBigInt(value: unknown, label = "integer"): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new AccountingError("E_NUMERIC_OVERFLOW", `${label} is not an exact safe integer`);
    }
    return BigInt(value);
  }
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) return BigInt(value.trim());
  if (typeof value === "boolean") return value ? 1n : 0n;
  throw new AccountingError("E_NUMERIC_OVERFLOW", `${label} is not an exact integer`);
}

export function newId(): string {
  return randomBytes(16).toString("hex");
}

export function requiredText(value: unknown, label: string, max = 200): string {
  if (typeof value !== "string") throw new AccountingError("E_CLI_ARGS", `${label} is required`);
  const text = value.trim();
  if (!text) throw new AccountingError("E_CLI_ARGS", `${label} is required`);
  if (text.length > max) throw new AccountingError("E_CLI_ARGS", `${label} exceeds ${max} characters`);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) {
    throw new AccountingError("E_CLI_ARGS", `${label} contains control characters`);
  }
  return text;
}

export function optionalText(value: unknown, label: string, max = 500): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new AccountingError("E_CLI_ARGS", `${label} must be a string`);
  const text = value.trim();
  if (!text) return null;
  if (text.length > max) throw new AccountingError("E_CLI_ARGS", `${label} exceeds ${max} characters`);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) {
    throw new AccountingError("E_CLI_ARGS", `${label} contains control characters`);
  }
  return text;
}

export function optionalBoolean(value: unknown, label: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new AccountingError("E_CLI_ARGS", `${label} must be a boolean`);
  return value;
}

export function assertIsoDate(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new AccountingError("E_CLI_ARGS", `${label} must be a YYYY-MM-DD date`);
  }
  const [year, month, day] = value.split("-").map((part) => Number(part));
  const date = new Date(0);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCFullYear(year!, month! - 1, day!);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month! - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new AccountingError("E_CLI_ARGS", `${label} is not a real calendar date`);
  }
  return value;
}

export function enumValue<T extends string>(
  value: unknown,
  allowed: readonly T[],
  label: string,
): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    throw new AccountingError(
      "E_CLI_ARGS",
      `${label} must be one of: ${allowed.join(", ")}`,
    );
  }
  return value as T;
}

export function isUniqueViolation(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  return (
    code === "23505" ||
    code === "SQLITE_CONSTRAINT_UNIQUE" ||
    /unique constraint|duplicate key|UNIQUE constraint/i.test(message)
  );
}

export async function tableExists(
  executor: Executor,
  engineName: string,
  table: string,
  label = "table",
): Promise<boolean> {
  try {
    if (engineName === "postgres") {
      const rows = await executor.query(
        `SELECT 1 AS ok FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = ${ph(executor, 1)} LIMIT 1`,
        [table],
      );
      return rows.length > 0;
    }
    const rows = await executor.query(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${ph(executor, 1)} LIMIT 1`,
      [table],
    );
    return rows.length > 0;
  } catch {
    throw new AccountingError("E_CLI_FAILED", `failed to check ${label} availability`);
  }
}

export async function insertRow(
  executor: Executor,
  table: string,
  row: Record<string, unknown>,
): Promise<void> {
  const columns = Object.keys(row);
  const values = columns.map((column) => row[column] as StoreValue);
  const marks = columns.map((_, index) => ph(executor, index + 1)).join(", ");
  await executor.execute(
    `INSERT INTO "${table}" (${columns.map((column) => `"${column}"`).join(", ")}) VALUES (${marks})`,
    values as never[],
  );
}

export function placeholders(executor: Executor, count: number, offset = 0): string {
  return Array.from({ length: count }, (_, index) => ph(executor, offset + index + 1)).join(", ");
}
