// SPDX-License-Identifier: MIT
// Shared exact helpers for the clean-room GnuCash bridge: GUID mapping, date
// formatting, exact rational strings and slot typing.

import { createHash } from "node:crypto";
import { AccountingError } from "../errors.js";

export function toGncGuid(id: string): string {
  const lower = id.toLowerCase();
  if (/^[0-9a-f]{32}$/.test(lower)) return lower;
  return createHash("sha256").update(id, "utf8").digest("hex").slice(0, 32);
}

export function isGncGuid(value: string): boolean {
  return /^[0-9a-f]{32}$/.test(value);
}

export function exportSafeId(id: string | null | undefined): string | null {
  if (!id) return null;
  const trimmed = id.trim();
  if (trimmed.length === 0 || trimmed.length > 64) return null;
  return trimmed;
}

export function parseGncRational(text: string, label = "rational"): { num: bigint; denom: bigint } {
  const value = text.trim();
  const slash = /^(-?\d+)\s*\/\s*(-?\d+)$/.exec(value);
  if (slash) {
    let num = BigInt(slash[1]!);
    let denom = BigInt(slash[2]!);
    if (denom === 0n) {
      throw new AccountingError("E_IMPORT_INVALID", `${label} has zero denominator`);
    }
    if (denom < 0n) {
      num = -num;
      denom = -denom;
    }
    return { num, denom };
  }
  if (/^-?\d+$/.test(value)) {
    return { num: BigInt(value), denom: 1n };
  }
  throw new AccountingError("E_IMPORT_INVALID", `${label} is not an exact rational: "${text}"`);
}

export function formatGncRational(num: bigint, denom: bigint): string {
  return `${num.toString()}/${denom.toString()}`;
}

export function isoDateToGncTimestamp(value: string): string {
  const dateOnly = /^(\d{4}-\d{2}-\d{2})$/.exec(value.trim());
  if (dateOnly) return `${dateOnly[1]} 00:00:00 +0000`;
  const iso = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(?:\.\d{1,3})?Z?$/.exec(value.trim());
  if (iso) return `${iso[1]} ${iso[2]} +0000`;
  const gnc = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/.exec(value.trim());
  if (gnc) return `${gnc[1]} ${gnc[2]} +0000`;
  return `${value.trim()} 00:00:00 +0000`;
}

export function gncTimestampToIsoDate(value: string, label = "date"): string {
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(value.trim());
  if (!match) {
    throw new AccountingError("E_IMPORT_INVALID", `${label} is not a valid date: "${value}"`);
  }
  return match[1]!;
}

export function gncTimestampToIsoTimestamp(value: string, label = "timestamp"): string {
  const trimmed = value.trim();
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?/.exec(trimmed);
  if (!match) {
    const date = gncTimestampToIsoDate(trimmed, label);
    return `${date}T00:00:00.000Z`;
  }
  const millis = (match[3] ?? "").padEnd(3, "0");
  return `${match[1]}T${match[2]}.${millis}Z`;
}

export function isoDateToSqliteTimestamp(value: string): string {
  const gnc = isoDateToGncTimestamp(value);
  return gnc.replace(/ \+0000$/, "");
}

export function sqliteTimestampToIsoDate(value: string): string {
  return gncTimestampToIsoDate(value, "sqlite timestamp");
}

export function sqliteTimestampToIsoTimestamp(value: string): string {
  return gncTimestampToIsoTimestamp(value, "sqlite timestamp");
}

export function slotBool(value: string | undefined): boolean {
  if (!value) return false;
  return value === "1" || value.toLowerCase() === "true";
}

export function normalizeAccountType(raw: string): string {
  const value = raw.trim().toUpperCase();
  if (value === "MUTUAL" || value === "STOCK" || value === "MONEY_MARKET") return "ASSET";
  const allowed = new Set([
    "ROOT",
    "ASSET",
    "BANK",
    "CASH",
    "RECEIVABLE",
    "LIABILITY",
    "CREDIT",
    "PAYABLE",
    "EQUITY",
    "INCOME",
    "EXPENSE",
    "TRADING",
  ]);
  if (!allowed.has(value)) {
    throw new AccountingError("E_IMPORT_INVALID", `unsupported GnuCash account type "${raw}"`);
  }
  return value;
}

export function defaultNormalBalance(accountType: string): string {
  return new Set(["LIABILITY", "CREDIT", "PAYABLE", "EQUITY", "INCOME"]).has(accountType)
    ? "CREDIT"
    : "DEBIT";
}
