// SPDX-License-Identifier: MIT
// Clean-room MIT bank/card statement parsers for OFX, QFX, QIF, CSV and
// MT940. No third-party parser code is copied. All inputs are bounded,
// amounts are parsed as exact decimal rationals (never floats) and malformed
// documents fail closed with E_BANK_IMPORT_INVALID.

import { addRational, normalizeRational, type RationalAmount } from "@shing.wong/sure-accounting-model";
import { AccountingError } from "./errors.js";

export type BankStatementFormat = "ofx" | "qfx" | "qbo" | "qif" | "csv" | "mt940";

export function detectBankStatementFormat(filename: string): BankStatementFormat | null {
  const lower = String(filename ?? "").trim().toLowerCase();
  if (lower.endsWith(".qfx")) return "qfx";
  if (lower.endsWith(".qbo")) return "qbo";
  if (lower.endsWith(".ofx")) return "ofx";
  if (lower.endsWith(".qif")) return "qif";
  if (lower.endsWith(".csv")) return "csv";
  if (lower.endsWith(".sta") || lower.endsWith(".mt940")) return "mt940";
  return null;
}

export interface ParsedBankLine {
  date: string;
  description: string;
  reference: string | null;
  fitid: string | null;
  amount: RationalAmount;
}

export interface ParsedBankStatement {
  format: BankStatementFormat;
  statementStart: string | null;
  statementEnd: string | null;
  beginningBalance: RationalAmount | null;
  endingBalance: RationalAmount | null;
  lines: ParsedBankLine[];
}

export const MAX_BANK_IMPORT_BYTES = 8 * 1024 * 1024;
export const MAX_BANK_STATEMENT_LINES = 20_000;

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;
const INTEGER_RE = /^[+-]?\d+$/;

function importError(message: string, details?: unknown): AccountingError {
  return new AccountingError("E_BANK_IMPORT_INVALID", message, details);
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
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

export function parseExactDecimal(value: string, label: string): RationalAmount {
  const text = String(value ?? "").trim();
  if (text.length === 0 || text.length > 64) {
    throw importError(`${label} is missing or too long`);
  }
  const normalized = text.replace(/^"(.*)"$/, "$1").trim();
  if (INTEGER_RE.test(normalized)) {
    return normalizeRational({ num: BigInt(normalized), denom: 1n });
  }
  if (!DECIMAL_RE.test(normalized)) {
    throw importError(`${label} is not an exact decimal amount`);
  }
  const negative = normalized.startsWith("-");
  const unsigned = normalized.replace(/^[+-]/, "");
  const parts = unsigned.split(".");
  const whole = parts[0] ?? "";
  const fraction = parts[1] ?? "";
  if (fraction.length > 18 || whole.length > 18) {
    throw importError(`${label} exceeds the bounded decimal precision`);
  }
  const digits = `${whole || "0"}${fraction}`;
  let num = BigInt(digits || "0");
  if (negative) num = -num;
  const denom = 10n ** BigInt(fraction.length);
  return normalizeRational({ num, denom });
}

function formatDateFromParts(year: number, month: number, day: number, label: string): string {
  const text = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  if (!isValidIsoDate(text)) throw importError(`${label} is not a valid calendar date`);
  return text;
}

function parseFlexibleDate(raw: string, label: string): string {
  const value = raw.trim();
  if (ISO_DATE_RE.test(value)) {
    if (!isValidIsoDate(value)) throw importError(`${label} is not a calendar date`);
    return value;
  }
  let match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(value);
  if (match) {
    return formatDateFromParts(Number(match[3]), Number(match[1]), Number(match[2]), label);
  }
  match = /^(\d{1,2})\/(\d{1,2})'(\d{2})$/.exec(value);
  if (match) {
    return formatDateFromParts(2000 + Number(match[3]), Number(match[1]), Number(match[2]), label);
  }
  match = /^(\d{1,2})\/(\d{1,2})\/(\d{2})$/.exec(value);
  if (match) {
    return formatDateFromParts(2000 + Number(match[3]), Number(match[1]), Number(match[2]), label);
  }
  throw importError(`${label} has an unsupported date format`);
}

function parseOfxDate(raw: string, label: string): string {
  const match = /^(\d{4})(\d{2})(\d{2})/.exec(raw.trim());
  if (!match) throw importError(`${label} has an invalid OFX date`);
  return formatDateFromParts(Number(match[1]), Number(match[2]), Number(match[3]), label);
}

function decodeXmlEntities(value: string): string {
  return value
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'");
}

function cleanText(value: string): string {
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 500);
}

function tagValue(block: string, tag: string): string | null {
  const match = new RegExp(`<${tag}>([^<\\r\\n]*)`, "i").exec(block);
  return match ? decodeXmlEntities(match[1]!.trim()) : null;
}

function parseOfx(input: string, format: "ofx" | "qfx" | "qbo"): ParsedBankStatement {
  const blocks: string[] = [];
  const lowerInput = input.toLowerCase();
  const closeTag = "</stmttrn>";
  const open = /<STMTTRN>/gi;
  let match: RegExpExecArray | null;
  while ((match = open.exec(input)) !== null) {
    const start = match.index + match[0].length;
    const end = lowerInput.indexOf(closeTag, start);
    if (end === -1) throw importError("OFX/QFX has an unterminated <STMTTRN> block");
    blocks.push(input.slice(start, end));
    open.lastIndex = end + closeTag.length;
    if (blocks.length > MAX_BANK_STATEMENT_LINES) throw importError("OFX/QFX exceeds line limit");
  }
  if (blocks.length === 0) throw importError("OFX/QFX contains no <STMTTRN> entries");
  const lines: ParsedBankLine[] = [];
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index]!;
    const dateRaw = tagValue(block, "DTPOSTED") ?? tagValue(block, "DTUSER");
    const amountRaw = tagValue(block, "TRNAMT");
    if (!dateRaw || !amountRaw) {
      throw importError(`OFX/QFX entry ${index + 1} is missing DTPOSTED or TRNAMT`);
    }
    const date = parseOfxDate(dateRaw, `OFX entry ${index + 1} date`);
    const amount = parseExactDecimal(amountRaw, `OFX entry ${index + 1} amount`);
    const name = tagValue(block, "NAME") ?? "";
    const memo = tagValue(block, "MEMO") ?? "";
    const description = cleanText(name && memo && name !== memo ? `${name} — ${memo}` : name || memo || "Bank transaction");
    const fitid = tagValue(block, "FITID");
    const reference = tagValue(block, "CHECKNUM") ?? tagValue(block, "REFNUM");
    lines.push({
      date,
      description,
      reference: reference ? reference.slice(0, 120) : null,
      fitid: fitid ? fitid.slice(0, 120) : null,
      amount,
    });
  }
  const balanceMatch = /<LEDGERBAL>[\s\S]{0,500}?<(?:BALAMT|BAL)>([^<\r\n]+)/i.exec(input);
  const balanceDate = /<LEDGERBAL>[\s\S]{0,500}?<DTASOF>([^<\r\n]+)/i.exec(input);
  const endingBalance = balanceMatch?.[1]
    ? parseExactDecimal(decodeXmlEntities(balanceMatch[1].trim()), "OFX ledger balance")
    : null;
  const dates = lines.map((line) => line.date).sort();
  return {
    format,
    statementStart: dates[0] ?? null,
    statementEnd: balanceDate?.[1] ? parseOfxDate(balanceDate[1], "OFX balance date") : dates[dates.length - 1] ?? null,
    beginningBalance: null,
    endingBalance,
    lines,
  };
}

function parseQif(input: string): ParsedBankStatement {
  const lines = input.replace(/\r\n?/g, "\n").split("\n");
  const records: string[][] = [];
  let current: string[] = [];
  let sawType = false;
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (line.trim().length === 0) continue;
    if (line.startsWith("!")) {
      sawType = true;
      continue;
    }
    if (line === "^") {
      if (current.length > 0) records.push(current);
      current = [];
      if (records.length > MAX_BANK_STATEMENT_LINES) throw importError("QIF exceeds line limit");
      continue;
    }
    if (line.length < 2) throw importError("QIF line is malformed");
    current.push(line);
  }
  if (current.length > 0) records.push(current);
  if (!sawType) throw importError("QIF is missing the !Type header");
  const parsed: ParsedBankLine[] = [];
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]!;
    let dateRaw = "";
    let amountRaw = "";
    let payee = "";
    let memo = "";
    let reference: string | null = null;
    let category = "";
    for (const field of record) {
      const code = field[0];
      const value = field.slice(1).trim();
      if (code === "D") dateRaw = value;
      else if (code === "T") amountRaw = value;
      else if (code === "P") payee = value;
      else if (code === "M") memo = value;
      else if (code === "N") reference = value || null;
      else if (code === "L") category = value;
      else if (code === "U") amountRaw ||= value;
    }
    if (!dateRaw && !amountRaw) continue;
    if (!dateRaw || !amountRaw) {
      throw importError(`QIF record ${index + 1} is missing D or T field`);
    }
    const date = parseFlexibleDate(dateRaw, `QIF record ${index + 1} date`);
    const amount = parseExactDecimal(amountRaw.replaceAll(",", ""), `QIF record ${index + 1} amount`);
    const description = cleanText(
      [payee, memo, category && category !== "Uncategorized" ? category : ""].filter(Boolean).join(" — ") ||
        "Bank transaction",
    );
    parsed.push({
      date,
      description,
      reference: reference ? reference.slice(0, 120) : null,
      fitid: null,
      amount,
    });
  }
  if (parsed.length === 0) throw importError("QIF contains no transactions");
  const dates = parsed.map((line) => line.date).sort();
  return {
    format: "qif",
    statementStart: dates[0] ?? null,
    statementEnd: dates[dates.length - 1] ?? null,
    beginningBalance: null,
    endingBalance: null,
    lines: parsed,
  };
}

function parseCsvRows(input: string): string[][] {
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
      if (field.length > 0) throw importError("CSV has a quote inside an unquoted field");
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      field = "";
      if (row.length > 1 || row[0]!.trim().length > 0) rows.push(row);
      row = [];
      if (rows.length > MAX_BANK_STATEMENT_LINES + 1) throw importError("CSV exceeds line limit");
    } else {
      field += ch;
    }
  }
  if (inQuotes) throw importError("CSV has an unterminated quoted field");
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.length > 1 || row[0]!.trim().length > 0) rows.push(row);
  }
  return rows;
}

function parseCsv(input: string): ParsedBankStatement {
  const rows = parseCsvRows(input);
  if (rows.length === 0) throw importError("CSV statement is empty");
  const first = rows[0]!.map((cell) => cell.trim().toLowerCase());
  const headerMap = new Map<string, number>();
  const likelyHeader = first.some((cell) => ["date", "description", "amount", "memo", "reference", "fitid", "payee"].includes(cell));
  let start = 0;
  let dateIndex = 0;
  let descriptionIndex = 1;
  let amountIndex = 2;
  let referenceIndex = 3;
  let fitidIndex = 4;
  if (likelyHeader) {
    first.forEach((cell, index) => headerMap.set(cell, index));
    const pick = (...names: string[]): number => {
      for (const name of names) {
        const found = headerMap.get(name);
        if (found !== undefined) return found;
      }
      return -1;
    };
    dateIndex = pick("date", "postdate", "posted");
    descriptionIndex = pick("description", "memo", "payee", "name");
    amountIndex = pick("amount", "value");
    referenceIndex = pick("reference", "ref", "checknum", "num");
    fitidIndex = pick("fitid", "id", "transactionid");
    if (dateIndex < 0 || descriptionIndex < 0 || amountIndex < 0) {
      throw importError("CSV header must include date, description and amount columns");
    }
    start = 1;
  }
  if (rows.length - start > MAX_BANK_STATEMENT_LINES) throw importError("CSV exceeds line limit");
  const parsed: ParsedBankLine[] = [];
  for (let index = start; index < rows.length; index += 1) {
    const cells = rows[index]!;
    if (cells.every((cell) => cell.trim().length === 0)) continue;
    const maxIndex = Math.max(dateIndex, descriptionIndex, amountIndex);
    if (cells.length <= maxIndex) {
      throw importError(`CSV row ${index + 1} has too few columns`);
    }
    const date = parseFlexibleDate(cells[dateIndex]!, `CSV row ${index + 1} date`);
    const amount = parseExactDecimal(cells[amountIndex]!, `CSV row ${index + 1} amount`);
    const description = cleanText(cells[descriptionIndex] ?? "Bank transaction") || "Bank transaction";
    const reference = referenceIndex >= 0 ? (cells[referenceIndex]?.trim() || null) : null;
    const fitid = fitidIndex >= 0 ? (cells[fitidIndex]?.trim() || null) : null;
    parsed.push({
      date,
      description,
      reference: reference ? reference.slice(0, 120) : null,
      fitid: fitid ? fitid.slice(0, 120) : null,
      amount,
    });
  }
  if (parsed.length === 0) throw importError("CSV contains no transaction rows");
  const dates = parsed.map((line) => line.date).sort();
  return {
    format: "csv",
    statementStart: dates[0] ?? null,
    statementEnd: dates[dates.length - 1] ?? null,
    beginningBalance: null,
    endingBalance: null,
    lines: parsed,
  };
}

function parseMt940Date(yymmdd: string, label: string): string {
  if (!/^\d{6}$/.test(yymmdd)) throw importError(`${label} is not a YYMMDD MT940 date`);
  const year = 2000 + Number(yymmdd.slice(0, 2));
  return formatDateFromParts(year, Number(yymmdd.slice(2, 4)), Number(yymmdd.slice(4, 6)), label);
}

function parseMt940Amount(raw: string, label: string): RationalAmount {
  const cleaned = raw.trim().replaceAll(".", "").replace(",", ".");
  if (!DECIMAL_RE.test(cleaned)) throw importError(`${label} is not a valid MT940 amount`);
  return parseExactDecimal(cleaned, label);
}

function parseMt940Balance(line: string, label: string): { amount: RationalAmount; date: string } | null {
  const match = /^:(\d{2}[FM]):([CD])?(\d{6})[A-Z]{3}([0-9.,]+)/.exec(line);
  if (!match) return null;
  const sign = match[2] === "D" ? -1n : 1n;
  const amount = parseMt940Amount(match[4]!, `${label} amount`);
  const signed: RationalAmount = normalizeRational({ num: amount.num * sign, denom: amount.denom });
  return { amount: signed, date: parseMt940Date(match[3]!, `${label} date`) };
}

function parseMt940(input: string): ParsedBankStatement {
  const rawLines = input.replace(/\r\n?/g, "\n").split("\n").filter((line) => line.length > 0);
  if (rawLines.length === 0) throw importError("MT940 statement is empty");
  const lines: ParsedBankLine[] = [];
  let current: { date: string; amount: RationalAmount; reference: string | null } | null = null;
  let currentInfo: string[] = [];
  let beginningBalance: RationalAmount | null = null;
  let endingBalance: RationalAmount | null = null;
  let statementStart: string | null = null;
  let statementEnd: string | null = null;
  const flush = (): void => {
    if (!current) return;
    lines.push({
      date: current.date,
      description: cleanText(currentInfo.join(" ")) || "Bank transaction",
      reference: current.reference,
      fitid: null,
      amount: current.amount,
    });
    if (lines.length > MAX_BANK_STATEMENT_LINES) throw importError("MT940 exceeds line limit");
    current = null;
    currentInfo = [];
  };
  for (const line of rawLines) {
    if (line.startsWith(":60F:") || line.startsWith(":60M:")) {
      flush();
      const balance = parseMt940Balance(line, "MT940 opening balance");
      if (balance) {
        beginningBalance = balance.amount;
        statementStart = balance.date;
      }
      continue;
    }
    if (line.startsWith(":62F:") || line.startsWith(":62M:")) {
      flush();
      const balance = parseMt940Balance(line, "MT940 closing balance");
      if (balance) {
        endingBalance = balance.amount;
        statementEnd = balance.date;
      }
      continue;
    }
    if (line.startsWith(":61:")) {
      flush();
      const body = line.slice(4).trim();
      const match = /^(\d{6})(\d{4})?(R?[CD])([A-Z])?([0-9.,]+)(.*)$/.exec(body);
      if (!match) throw importError("MT940 :61: statement line is malformed");
      const date = parseMt940Date(match[1]!, "MT940 :61: date");
      const marker = match[3]!;
      const reverse = marker.startsWith("R");
      const direction = marker.endsWith("C") ? 1n : -1n;
      const sign = reverse ? -direction : direction;
      const amount = parseMt940Amount(match[5]!, "MT940 :61: amount");
      const signed = normalizeRational({ num: amount.num * sign, denom: amount.denom });
      const referenceRaw = (match[6] ?? "").split("//")[0]?.trim() ?? "";
      const reference = referenceRaw.length > 0 && /^[A-Za-z0-9._-]{1,120}$/.test(referenceRaw) ? referenceRaw : null;
      current = { date, amount: signed, reference };
      continue;
    }
    if (line.startsWith(":86:")) {
      if (current) currentInfo.push(line.slice(4).trim());
      continue;
    }
    if (line.startsWith(":")) {
      // Other MT940 tags carry no transaction detail we consume here.
      continue;
    }
    if (current && /^\S/.test(line)) {
      currentInfo.push(line.trim());
    }
  }
  flush();
  if (lines.length === 0) throw importError("MT940 contains no :61: transaction lines");
  const dates = lines.map((line) => line.date).sort();
  statementStart = statementStart ?? dates[0] ?? null;
  statementEnd = statementEnd ?? dates[dates.length - 1] ?? null;
  return {
    format: "mt940",
    statementStart,
    statementEnd,
    beginningBalance,
    endingBalance,
    lines,
  };
}

export function parseBankStatement(
  format: BankStatementFormat | string,
  content: string | Uint8Array,
): ParsedBankStatement {
  const normalizedFormat = String(format ?? "").toLowerCase();
  if (!["ofx", "qfx", "qbo", "qif", "csv", "mt940"].includes(normalizedFormat)) {
    throw importError(`unsupported bank statement format "${format}" (expected ofx, qfx, qbo, qif, csv or mt940)`);
  }
  let bytes: Uint8Array;
  if (typeof content === "string") {
    bytes = Buffer.from(content, "utf8");
  } else if (content instanceof Uint8Array) {
    bytes = content;
  } else {
    throw importError("bank statement content must be a string or Uint8Array");
  }
  if (bytes.byteLength === 0) throw importError("bank statement content is empty");
  if (bytes.byteLength > MAX_BANK_IMPORT_BYTES) {
    throw importError(`bank statement exceeds ${MAX_BANK_IMPORT_BYTES} bytes`);
  }
  // Strip UTF-8 BOM and reject NUL bytes early.
  if (bytes.includes(0)) throw importError("bank statement contains NUL bytes");
  try {
    let text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    if (text.trim().length === 0) throw importError("bank statement is blank");
    let parsed: ParsedBankStatement;
    if (normalizedFormat === "ofx" || normalizedFormat === "qfx" || normalizedFormat === "qbo") {
      parsed = parseOfx(text, normalizedFormat);
    } else if (normalizedFormat === "qif") {
      parsed = parseQif(text);
    } else if (normalizedFormat === "csv") {
      parsed = parseCsv(text);
    } else {
      parsed = parseMt940(text);
    }
    const seenFitids = new Set<string>();
    for (const line of parsed.lines) {
      if (line.fitid) {
        if (seenFitids.has(line.fitid)) {
          throw importError(`duplicate FITID "${line.fitid}" in statement`);
        }
        seenFitids.add(line.fitid);
      }
      if (line.amount.denom <= 0n) throw importError("statement amount has an invalid denominator");
    }
    if (parsed.lines.length > MAX_BANK_STATEMENT_LINES) throw importError("statement exceeds line limit");
    return parsed;
  } catch (error) {
    if (error instanceof AccountingError) throw error;
    if (error instanceof TypeError || error instanceof RangeError) {
      throw importError(`bank statement is not valid bounded UTF-8/rational input: ${error.message}`);
    }
    throw error;
  }
}

export function statementLineTotal(lines: readonly ParsedBankLine[]): RationalAmount {
  let total = normalizeRational({ num: 0n, denom: 1n });
  for (const line of lines) total = addRational(total, line.amount);
  return total;
}
