// SPDX-License-Identifier: MIT
// Shared exact helpers for the clean-room QuickBooks bridge.

import { createHash } from "node:crypto";
import {
  addRational,
  normalizeRational,
  type RationalAmount,
} from "@shing.wong/sure-accounting-model";
import { AccountingError } from "../errors.js";

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;

export function importError(message: string, details?: unknown, cause?: unknown): AccountingError {
  return new AccountingError("E_IMPORT_INVALID", message, details, cause === undefined ? undefined : { cause });
}

export function isValidIsoDate(value: string): boolean {
  const match = ISO_DATE_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(0);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCFullYear(year, month - 1, day);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function formatDateParts(year: number, month: number, day: number, label: string): string {
  const text = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  if (!isValidIsoDate(text)) throw importError(`${label} is not a valid calendar date`);
  return text;
}

export function parseQbDate(raw: string, label = "date"): string {
  const value = String(raw ?? "").trim();
  if (!value) throw importError(`${label} is required`);
  if (ISO_DATE_RE.test(value)) {
    if (!isValidIsoDate(value)) throw importError(`${label} is not a valid calendar date`);
    return value;
  }
  let match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(value);
  if (match) return formatDateParts(Number(match[3]), Number(match[1]), Number(match[2]), label);
  match = /^(\d{1,2})\/(\d{1,2})\/(\d{2})$/.exec(value);
  if (match) {
    const yy = Number(match[3]);
    const year = yy <= 69 ? 2000 + yy : 1900 + yy;
    return formatDateParts(year, Number(match[1]), Number(match[2]), label);
  }
  throw importError(`${label} has an unsupported date format: "${value}"`);
}

export function formatQbDate(iso: string): string {
  const match = ISO_DATE_RE.exec(iso);
  if (!match) return iso;
  return `${match[2]}/${match[3]}/${match[1]}`;
}

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
] as const;

export function formatLongDate(iso: string): string {
  const match = ISO_DATE_RE.exec(iso);
  if (!match) return iso;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  return `${MONTHS[month - 1] ?? match[2]} ${day}, ${year}`;
}

export function parseLongDate(raw: string, label = "date"): string {
  const value = String(raw ?? "").trim();
  if (ISO_DATE_RE.test(value)) return parseQbDate(value, label);
  const match = /^([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})$/.exec(value);
  if (!match) throw importError(`${label} is not a valid long date: "${value}"`);
  const month = MONTHS.findIndex((name) => name.toLowerCase() === match[1]!.toLowerCase()) + 1;
  if (month < 1) throw importError(`${label} has an unknown month`);
  return formatDateParts(Number(match[3]), month, Number(match[2]), label);
}

export function parseQbAmount(raw: unknown, label = "amount", scu = 100n): RationalAmount {
  const text = String(raw ?? "")
    .trim()
    .replace(/^"(.*)"$/, "$1")
    .replaceAll(",", "")
    .trim();
  if (!text) throw importError(`${label} is missing`);
  if (text.length > 80) throw importError(`${label} is too long`);
  if (!DECIMAL_RE.test(text)) throw importError(`${label} is not an exact decimal amount: "${text}"`);
  const negative = text.startsWith("-");
  const unsigned = text.replace(/^[+-]/, "");
  const parts = unsigned.split(".");
  const whole = parts[0] ?? "0";
  const fraction = parts[1] ?? "";
  if (whole.length > 18 || fraction.length > 18) {
    throw importError(`${label} exceeds the bounded decimal precision`);
  }
  let num = BigInt(`${whole || "0"}${fraction || ""}`);
  if (negative) num = -num;
  const denom = 10n ** BigInt(fraction.length);
  const normalized = normalizeRational({ num, denom });
  if (scu > 0n) {
    const scaled = (normalized.num < 0n ? -normalized.num : normalized.num) * scu;
    if (scaled % normalized.denom !== 0n) {
      throw importError(`${label} cannot be represented at account SCU precision ${scu.toString()}`);
    }
  }
  return normalized;
}

export function parseOptionalQbAmount(raw: unknown, label: string, scu = 100n): RationalAmount {
  const text = String(raw ?? "").trim();
  if (!text) return { num: 0n, denom: 1n };
  return parseQbAmount(text, label, scu);
}

export function formatRationalDecimal(value: RationalAmount, minPlaces = 2): string {
  const normalized = normalizeRational(value);
  let denom = normalized.denom;
  let twos = 0;
  let fives = 0;
  while (denom % 2n === 0n) {
    denom /= 2n;
    twos += 1;
  }
  while (denom % 5n === 0n) {
    denom /= 5n;
    fives += 1;
  }
  if (denom !== 1n) throw importError("rational amount is not a terminating decimal");
  const places = Math.max(twos, fives, minPlaces);
  const scale = 10n ** BigInt(places);
  const scaled = (normalized.num * scale) / normalized.denom;
  const negative = scaled < 0n;
  const digits = (negative ? -scaled : scaled).toString().padStart(places + 1, "0");
  const whole = digits.slice(0, digits.length - places) || "0";
  const fraction = places > 0 ? digits.slice(digits.length - places) : "";
  return `${negative ? "-" : ""}${whole}${places > 0 ? `.${fraction}` : ""}`;
}

export function rationalKey(value: RationalAmount): string {
  const normalized = normalizeRational(value);
  return `${normalized.num.toString()}/${normalized.denom.toString()}`;
}

export function rationalEquals(a: RationalAmount, b: RationalAmount): boolean {
  return rationalKey(a) === rationalKey(b);
}

export function sumRationals(values: readonly RationalAmount[]): RationalAmount {
  let total: RationalAmount = { num: 0n, denom: 1n };
  for (const value of values) total = addRational(total, value);
  return total;
}

export function normalizeAccountSegments(raw: string, label = "account"): string[] {
  const text = String(raw ?? "").trim();
  if (!text) throw importError(`${label} is required`);
  const segments = text.split(":").map((part) => part.trim());
  if (segments.some((part) => part.length === 0)) {
    throw importError(`${label} contains an empty hierarchy segment: "${text}"`);
  }
  return segments;
}

export function normalizeAccountPath(raw: string, label = "account"): string {
  return normalizeAccountSegments(raw, label)
    .map((part) => part.toLowerCase())
    .join(":");
}

export function normalizeContactName(raw: string): string {
  return String(raw ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "bigint") return JSON.stringify(value.toString());
  if (typeof value === "string" || typeof value === "boolean" || typeof value === "number") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (typeof value === "object") {
    const object = value as Record<string, unknown>;
    const keys = Object.keys(object).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(",")}}`;
  }
  return JSON.stringify(String(value));
}

export function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

export function sanitizeCsvCell(value: string): string {
  const text = String(value ?? "");
  if (text.length === 0) return "";
  return /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
}

export function escapeCsvField(value: string): string {
  if (/[",\r\n]/.test(value)) return `"${value.replaceAll('"', '""')}"`;
  return value;
}

export function serializeCsvRow(cells: readonly string[], delimiter = ","): string {
  const quote = delimiter === "\t" ? /["\t\r\n]/ : /[",\r\n]/;
  return cells
    .map((cell) => {
      const text = String(cell ?? "");
      return quote.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
    })
    .join(delimiter);
}

export function decodeQbText(bytes: Uint8Array, encoding: "utf-8" | "windows-1252" = "utf-8"): string {
  if (bytes.byteLength > 32 * 1024 * 1024) throw importError("QuickBooks input exceeds 32 MiB");
  if (bytes.includes(0)) throw importError("QuickBooks input contains NUL bytes");
  try {
    const decoder = new TextDecoder(encoding, { fatal: true });
    let text = decoder.decode(bytes);
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return text;
  } catch (error) {
    throw importError(`QuickBooks input is not valid ${encoding}`, { encoding }, error);
  }
}

export function parseDelimitedText(input: string, delimiter = ","): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  const text = input.replace(/\r\n?/g, "\n");
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      if (field.length === 0) inQuotes = true;
      else field += ch;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      field = "";
      if (row.some((cell) => cell.trim().length > 0)) rows.push(row);
      row = [];
      if (rows.length > 200_000) throw importError("QuickBooks input exceeds row limit");
    } else {
      field += ch;
    }
  }
  if (inQuotes) throw importError("QuickBooks input has an unterminated quoted field");
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((cell) => cell.trim().length > 0)) rows.push(row);
  }
  if (rows.length > 200_000) throw importError("QuickBooks input exceeds row limit");
  return rows;
}

export function parseQbBool(raw: unknown): boolean {
  const text = String(raw ?? "").trim().toLowerCase();
  return text === "y" || text === "yes" || text === "true" || text === "1";
}

export interface QbAccountMapping {
  qbType: string;
  accountType: string;
  normalBalance: "DEBIT" | "CREDIT";
}

const QB_ACCOUNT_TYPE_MAP: Readonly<Record<string, Omit<QbAccountMapping, "qbType">>> = Object.freeze({
  BANK: { accountType: "BANK", normalBalance: "DEBIT" },
  AR: { accountType: "RECEIVABLE", normalBalance: "DEBIT" },
  "ACCOUNTS RECEIVABLE": { accountType: "RECEIVABLE", normalBalance: "DEBIT" },
  "ACCOUNTS RECEIVABLE (A/R)": { accountType: "RECEIVABLE", normalBalance: "DEBIT" },
  OCASSET: { accountType: "ASSET", normalBalance: "DEBIT" },
  OASSET: { accountType: "ASSET", normalBalance: "DEBIT" },
  FIXASSET: { accountType: "ASSET", normalBalance: "DEBIT" },
  "OTHER CURRENT ASSETS": { accountType: "ASSET", normalBalance: "DEBIT" },
  "FIXED ASSETS": { accountType: "ASSET", normalBalance: "DEBIT" },
  "OTHER ASSETS": { accountType: "ASSET", normalBalance: "DEBIT" },
  AP: { accountType: "PAYABLE", normalBalance: "CREDIT" },
  "ACCOUNTS PAYABLE": { accountType: "PAYABLE", normalBalance: "CREDIT" },
  "ACCOUNTS PAYABLE (A/P)": { accountType: "PAYABLE", normalBalance: "CREDIT" },
  CCARD: { accountType: "CREDIT", normalBalance: "CREDIT" },
  "CREDIT CARD": { accountType: "CREDIT", normalBalance: "CREDIT" },
  OCLIAB: { accountType: "LIABILITY", normalBalance: "CREDIT" },
  LTLIAB: { accountType: "LIABILITY", normalBalance: "CREDIT" },
  OTHERLIAB: { accountType: "LIABILITY", normalBalance: "CREDIT" },
  "OTHER CURRENT LIABILITIES": { accountType: "LIABILITY", normalBalance: "CREDIT" },
  "LONG TERM LIABILITIES": { accountType: "LIABILITY", normalBalance: "CREDIT" },
  EQUITY: { accountType: "EQUITY", normalBalance: "CREDIT" },
  INC: { accountType: "INCOME", normalBalance: "CREDIT" },
  OTHINC: { accountType: "INCOME", normalBalance: "CREDIT" },
  INCOME: { accountType: "INCOME", normalBalance: "CREDIT" },
  "OTHER INCOME": { accountType: "INCOME", normalBalance: "CREDIT" },
  COGS: { accountType: "EXPENSE", normalBalance: "DEBIT" },
  EXP: { accountType: "EXPENSE", normalBalance: "DEBIT" },
  OTHEXP: { accountType: "EXPENSE", normalBalance: "DEBIT" },
  "COST OF GOODS SOLD": { accountType: "EXPENSE", normalBalance: "DEBIT" },
  EXPENSES: { accountType: "EXPENSE", normalBalance: "DEBIT" },
  "OTHER EXPENSE": { accountType: "EXPENSE", normalBalance: "DEBIT" },
});

export function mapQbAccountType(raw: string): QbAccountMapping {
  const qbType = String(raw ?? "").trim();
  if (!qbType) throw importError("QuickBooks account type is missing", { reason: "unknown_qb_account_type" });
  const key = qbType.toUpperCase().replace(/\s+/g, " ").trim();
  const mapped = QB_ACCOUNT_TYPE_MAP[key];
  if (!mapped) {
    throw importError(`unsupported QuickBooks account type "${qbType}"`, {
      reason: "unknown_qb_account_type",
      accountType: qbType,
    });
  }
  return { qbType, accountType: mapped.accountType, normalBalance: mapped.normalBalance };
}

export function sureToQbAccountType(accountType: string, fullPath?: string): string {
  switch (accountType) {
    case "BANK":
      return "BANK";
    case "RECEIVABLE":
      return "AR";
    case "PAYABLE":
      return "AP";
    case "CREDIT":
      return "CCARD";
    case "LIABILITY":
      return "OCLIAB";
    case "ASSET":
      return "OCASSET";
    case "EQUITY":
      return "EQUITY";
    case "INCOME":
      return "INC";
    case "EXPENSE":
      return /cost of goods|\bcogs\b/i.test(fullPath ?? "") ? "COGS" : "EXP";
    case "CASH":
      return "BANK";
    default:
      return "OCASSET";
  }
}

export function parentAccountTypeForChild(childType: string): "ASSET" | "LIABILITY" | "EQUITY" | "INCOME" | "EXPENSE" {
  if (childType === "EXPENSE") return "EXPENSE";
  if (childType === "INCOME") return "INCOME";
  if (childType === "EQUITY") return "EQUITY";
  if (childType === "LIABILITY" || childType === "PAYABLE" || childType === "CREDIT") return "LIABILITY";
  return "ASSET";
}

export function normalizeSourceId(raw: string): string {
  const base = String(raw ?? "").trim();
  const stem = base.replace(/\.[A-Za-z0-9]+$/, "");
  const normalized = stem
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized.length > 0 ? normalized.slice(0, 120) : "quickbooks";
}
