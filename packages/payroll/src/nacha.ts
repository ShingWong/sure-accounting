// SPDX-License-Identifier: MIT
// Deterministic 94-character fixed-width NACHA PPD (preview/test only).
// The destination guard requires the TEST/PREVIEW sentinel routing 000000000
// and a TEST or PREVIEW destination name; live bank submission is refused.

import { createHash } from "node:crypto";
import { AccountingError } from "./errors.js";
import {
  ZERO,
  mul,
  parseNonNegativeRat,
  roundHalfEvenCents,
  type Rat,
} from "./rational.js";
import { isValidAbaRoutingNumber, validateAbaRoutingNumber } from "./pii.js";

export const NACHA_RECORD_LENGTH = 94;
export const NACHA_TEST_DESTINATION = "000000000";
export const NACHA_TEST_MODE = "test-preview" as const;
export const NACHA_BLOCKING_FACTOR = 10;
export const NACHA_SERVICE_CLASS_CREDITS_ONLY = "220";

export interface NachaEntryInput {
  readonly routingNumber?: string;
  readonly bankRoutingNumber?: string;
  readonly abaRoutingNumber?: string;
  readonly accountNumber?: string;
  readonly bankAccountNumber?: string;
  readonly accountType?: string;
  readonly amount?: unknown;
  readonly amountCents?: unknown;
  readonly individualId?: string;
  readonly employeeId?: string;
  readonly individualName?: string;
  readonly employeeName?: string;
  readonly traceNumber?: string;
  readonly discretionaryData?: string;
}

export interface NachaPpdInput {
  readonly companyName: string;
  readonly companyId: string;
  readonly companyEntryDescription?: string;
  readonly companyDiscretionaryData?: string;
  readonly companyDescriptiveDate?: string;
  readonly immediateDestination?: string;
  readonly immediateOrigin?: string;
  readonly immediateDestinationName?: string;
  readonly destinationName?: string;
  readonly immediateOriginName?: string;
  readonly originName?: string;
  readonly originatorStatus?: string;
  readonly originRouting?: string;
  readonly fileCreationDate?: string;
  readonly fileCreationTime?: string;
  readonly fileIdModifier?: string;
  readonly referenceCode?: string;
  readonly effectiveEntryDate?: string;
  readonly batchNumber?: number | string;
  readonly entries: readonly NachaEntryInput[];
  readonly mode?: string;
}

export interface NachaPpdResult {
  readonly format: "nacha-ppd";
  readonly mode: typeof NACHA_TEST_MODE;
  readonly recordLength: 94;
  readonly content: string;
  readonly sha256: string;
  readonly records: readonly string[];
  readonly fileHeader: string;
  readonly batchHeader: string;
  readonly batchControl: string;
  readonly fileControl: string;
  readonly entryCount: number;
  readonly batchCount: number;
  readonly blockCount: number;
  readonly paddedLineCount: number;
  readonly entryHash: string;
  readonly totalDebit: Rat;
  readonly totalCredit: Rat;
  readonly totalCreditCents: string;
  readonly totalDebitCents: string;
}

function assertAsciiText(value: unknown, label: string): string {
  if (typeof value !== "string") throw new AccountingError("E_CLI_ARGS", `${label} is required`);
  const text = value.trim();
  if (text.length === 0) throw new AccountingError("E_CLI_ARGS", `${label} is required`);
  if (/[^\x20-\x7E]/.test(text)) {
    throw new AccountingError("E_CLI_ARGS", `${label} must contain printable ASCII characters`);
  }
  return text;
}

function alpha(value: unknown, width: number, label: string): string {
  const text = value === undefined || value === null || value === "" ? "" : assertAsciiText(value, label);
  return text.toUpperCase().slice(0, width).padEnd(width, " ");
}

function numericText(value: unknown, width: number, label: string, padStart = true): string {
  const text = String(value ?? "").trim();
  const digits = text.replace(/^ +/, "");
  if (!/^\d+$/.test(digits) || digits.length > width) {
    throw new AccountingError("E_CLI_ARGS", `${label} must be 1..${width} digits`);
  }
  return padStart ? digits.padStart(width, "0") : digits.padEnd(width, " ");
}

function normalizeRouting9(value: unknown, label: string, allowZeros = true): string {
  const raw = assertAsciiText(value, label).replace(/\s/g, "");
  if (!/^\d{9}$/.test(raw)) {
    throw new AccountingError("E_PAYROLL_INVALID_BANK", `${label} must be a 9-digit ABA routing number`);
  }
  if (!allowZeros && raw === NACHA_TEST_DESTINATION) {
    throw new AccountingError("E_PAYROLL_INVALID_BANK", `${label} is invalid`);
  }
  if (!isValidAbaRoutingNumber(raw)) {
    throw new AccountingError("E_PAYROLL_INVALID_BANK", `${label} failed ABA mod-10 validation`);
  }
  return raw;
}

function routingField10(routing9: string): string {
  return ` ${routing9}`;
}

function normalizeDateYYMMDD(value: unknown, label: string): string {
  const text = assertAsciiText(value, label);
  if (/^\d{6}$/.test(text)) return text;
  if (/^\d{8}$/.test(text)) return text.slice(2);
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (iso) return `${iso[1]!.slice(2)}${iso[2]}${iso[3]}`;
  throw new AccountingError("E_CLI_ARGS", `${label} must be YYMMDD, YYYYMMDD or YYYY-MM-DD`);
}

function normalizeTimeHHMM(value: unknown): string {
  if (value === undefined || value === null || value === "") return "0000";
  const text = assertAsciiText(value, "fileCreationTime").replace(":", "");
  if (!/^\d{4}$/.test(text)) {
    throw new AccountingError("E_CLI_ARGS", "fileCreationTime must be HHMM");
  }
  return text;
}

function amountToCents(entry: NachaEntryInput, index: number): bigint {
  let cents: bigint;
  if (entry.amountCents !== undefined) {
    const raw = String(entry.amountCents).trim();
    if (!/^\d+$/.test(raw)) {
      throw new AccountingError("E_CLI_ARGS", `entries[${index}].amountCents must be non-negative integer cents`);
    }
    cents = BigInt(raw);
  } else {
    if (entry.amount === undefined || entry.amount === null) {
      throw new AccountingError("E_CLI_ARGS", `entries[${index}].amount is required`);
    }
    const amount = parseNonNegativeRat(entry.amount, `entries[${index}].amount`);
    if (amount.num <= 0n) {
      throw new AccountingError("E_CLI_ARGS", `entries[${index}].amount must be positive`);
    }
    const rounded = roundHalfEvenCents(amount);
    cents = (rounded.num * 100n) / rounded.denom;
  }
  if (cents <= 0n) {
    throw new AccountingError("E_CLI_ARGS", `entries[${index}].amount must be positive`);
  }
  if (cents > 9_999_999_999n) {
    throw new AccountingError("E_CLI_ARGS", `entries[${index}].amount exceeds 10-digit NACHA field`);
  }
  return cents;
}

function centsRat(cents: bigint): Rat {
  return cents === 0n
    ? ZERO
    : mul(parseNonNegativeRat(cents.toString(), "cents"), parseNonNegativeRat("0.01", "cent"), "dollars");
}

function assertRecord(record: string, label: string): string {
  if (record.length !== NACHA_RECORD_LENGTH) {
    throw new AccountingError(
      "E_CLI_FAILED",
      `${label} length ${record.length} is not ${NACHA_RECORD_LENGTH}`,
    );
  }
  return record;
}

function assertPreviewDestination(routing: string, destinationName: string): void {
  if (routing !== NACHA_TEST_DESTINATION || !/\b(TEST|PREVIEW)\b/i.test(destinationName)) {
    throw new AccountingError(
      "E_PAYROLL_UNSUPPORTED_SCENARIO",
      `NACHA export is restricted to TEST/PREVIEW destination ${NACHA_TEST_DESTINATION}`,
      { mode: NACHA_TEST_MODE, requiredDestination: NACHA_TEST_DESTINATION },
    );
  }
}

export function buildNachaPpd(input: NachaPpdInput): NachaPpdResult {
  if (!input || typeof input !== "object") {
    throw new AccountingError("E_CLI_ARGS", "NACHA input is required");
  }
  if (!Array.isArray(input.entries)) {
    throw new AccountingError("E_CLI_ARGS", "NACHA entries must be an array");
  }
  if (input.mode !== undefined && input.mode !== NACHA_TEST_MODE) {
    throw new AccountingError(
      "E_PAYROLL_UNSUPPORTED_SCENARIO",
      `NACHA mode must be "${NACHA_TEST_MODE}"`,
    );
  }
  const destinationRouting = normalizeRouting9(
    input.immediateDestination ?? NACHA_TEST_DESTINATION,
    "immediateDestination",
  );
  const destinationNameRaw = assertAsciiText(
    input.immediateDestinationName ?? input.destinationName ?? "TEST/PREVIEW PAYROLL",
    "immediateDestinationName",
  );
  assertPreviewDestination(destinationRouting, destinationNameRaw);
  const originRouting = normalizeRouting9(
    input.originRouting ?? input.immediateOrigin ?? NACHA_TEST_DESTINATION,
    "immediateOrigin",
  );
  if (!isValidAbaRoutingNumber(originRouting)) {
    throw new AccountingError("E_PAYROLL_INVALID_BANK", "origin routing failed ABA mod-10 validation");
  }
  const creationDate = normalizeDateYYMMDD(
    input.fileCreationDate ?? input.effectiveEntryDate ?? "2026-01-01",
    "fileCreationDate",
  );
  const effectiveDate = normalizeDateYYMMDD(
    input.effectiveEntryDate ?? input.fileCreationDate ?? "2026-01-01",
    "effectiveEntryDate",
  );
  const creationTime = normalizeTimeHHMM(input.fileCreationTime);
  const fileIdModifierRaw = input.fileIdModifier ?? "A";
  if (typeof fileIdModifierRaw !== "string" || !/^[A-Z0-9]$/.test(fileIdModifierRaw.toUpperCase())) {
    throw new AccountingError("E_CLI_ARGS", "fileIdModifier must be one character A-Z or 0-9");
  }
  const companyName = alpha(input.companyName, 16, "companyName");
  const originName = alpha(
    input.immediateOriginName ?? input.originName ?? "TEST PAYROLL ORIGIN",
    23,
    "immediateOriginName",
  );
  const destinationName = alpha(destinationNameRaw, 23, "immediateDestinationName");
  const companyId = alpha(input.companyId, 10, "companyId");
  const companyEntryDescription = alpha(
    input.companyEntryDescription ?? "PAYROLL",
    10,
    "companyEntryDescription",
  );
  const discretionaryData = alpha(
    input.companyDiscretionaryData ?? "",
    20,
    "companyDiscretionaryData",
  );
  const descriptiveDate =
    input.companyDescriptiveDate === undefined || input.companyDescriptiveDate === ""
      ? " ".repeat(6)
      : normalizeDateYYMMDD(input.companyDescriptiveDate, "companyDescriptiveDate");
  const originatorStatus = numericText(
    input.originatorStatus ?? "1",
    1,
    "originatorStatus",
  );
  const referenceCode = alpha(input.referenceCode ?? "", 8, "referenceCode");
  const batchNumberValue = input.batchNumber ?? 1;
  const batchNumber = numericText(batchNumberValue, 7, "batchNumber");
  const odfi = originRouting.slice(0, 8);

  const fileHeader = assertRecord(
    "1" +
      "01" +
      routingField10(destinationRouting) +
      routingField10(originRouting) +
      creationDate +
      creationTime +
      fileIdModifierRaw.toUpperCase() +
      "094" +
      NACHA_BLOCKING_FACTOR.toString().padStart(2, "0") +
      "1" +
      destinationName +
      originName +
      referenceCode,
    "fileHeader",
  );

  const batchHeader = assertRecord(
    "5" +
      NACHA_SERVICE_CLASS_CREDITS_ONLY +
      companyName +
      discretionaryData +
      companyId +
      "PPD" +
      companyEntryDescription +
      descriptiveDate +
      effectiveDate +
      "   " +
      originatorStatus +
      odfi +
      batchNumber,
    "batchHeader",
  );

  let totalCreditCents = 0n;
  let entryHash = 0n;
  const entryRecords: string[] = [];
  for (let index = 0; index < input.entries.length; index += 1) {
    const entry = input.entries[index]!;
    const routingRaw =
      entry.routingNumber ?? entry.bankRoutingNumber ?? entry.abaRoutingNumber;
    if (routingRaw === undefined) {
      throw new AccountingError(
        "E_CLI_ARGS",
        `entries[${index}].routingNumber is required`,
      );
    }
    const routing = normalizeRouting9(routingRaw, `entries[${index}].routingNumber`);
    validateAbaRoutingNumber(routing);
    const accountRaw =
      entry.accountNumber ?? entry.bankAccountNumber;
    if (accountRaw === undefined) {
      throw new AccountingError("E_CLI_ARGS", `entries[${index}].accountNumber is required`);
    }
    const account = alpha(accountRaw, 17, `entries[${index}].accountNumber`);
    if (account.trim().length === 0) {
      throw new AccountingError("E_CLI_ARGS", `entries[${index}].accountNumber is required`);
    }
    const accountTypeRaw = String(entry.accountType ?? "checking").toLowerCase();
    let transactionCode: string;
    if (entry.accountType === undefined) {
      transactionCode = "22";
    } else if (accountTypeRaw === "checking") {
      transactionCode = "22";
    } else if (accountTypeRaw === "savings") {
      transactionCode = "32";
    } else {
      throw new AccountingError(
        "E_CLI_ARGS",
        `entries[${index}].accountType must be checking or savings`,
      );
    }
    const amountCents = amountToCents(entry, index);
    totalCreditCents += amountCents;
    const receivingDfi8 = routing.slice(0, 8);
    entryHash = (entryHash + BigInt(receivingDfi8)) % 10_000_000_000n;
    const individualId = alpha(
      entry.individualId ?? entry.employeeId ?? String(index + 1),
      15,
      `entries[${index}].individualId`,
    );
    const individualName = alpha(
      entry.individualName ?? entry.employeeName ?? `EMPLOYEE ${index + 1}`,
      22,
      `entries[${index}].individualName`,
    );
    if (individualName.trim().length === 0) {
      throw new AccountingError("E_CLI_ARGS", `entries[${index}].individualName is required`);
    }
    const entryDiscretionary = alpha(
      entry.discretionaryData ?? "",
      2,
      `entries[${index}].discretionaryData`,
    );
    const traceNumber =
      entry.traceNumber !== undefined
        ? numericText(entry.traceNumber, 15, `entries[${index}].traceNumber`)
        : `${odfi}${String(index + 1).padStart(7, "0")}`;
    entryRecords.push(
      assertRecord(
        "6" +
          transactionCode +
          receivingDfi8 +
          routing.slice(8) +
          account +
          amountCents.toString().padStart(10, "0") +
          individualId +
          individualName +
          entryDiscretionary +
          "0" +
          traceNumber,
        `entry[${index}]`,
      ),
    );
  }

  const entryCount = input.entries.length;
  const debitTotalText = "0".repeat(12);
  const creditTotalText = totalCreditCents.toString().padStart(12, "0");
  const batchControl = assertRecord(
    "8" +
      NACHA_SERVICE_CLASS_CREDITS_ONLY +
      entryCount.toString().padStart(6, "0") +
      entryHash.toString().padStart(10, "0") +
      debitTotalText +
      creditTotalText +
      companyId +
      " ".repeat(19) +
      " ".repeat(6) +
      odfi +
      batchNumber,
    "batchControl",
  );

  const baseLineCount = 4 + entryRecords.length;
  const blockCount = Math.ceil(baseLineCount / NACHA_BLOCKING_FACTOR);
  const paddedLineCount = blockCount * NACHA_BLOCKING_FACTOR;
  const fileControl = assertRecord(
    "9" +
      "1".padStart(6, "0") +
      blockCount.toString().padStart(6, "0") +
      entryCount.toString().padStart(8, "0") +
      entryHash.toString().padStart(10, "0") +
      debitTotalText +
      creditTotalText +
      " ".repeat(39),
    "fileControl",
  );
  const records: string[] = [
    fileHeader,
    batchHeader,
    ...entryRecords,
    batchControl,
    fileControl,
  ];
  while (records.length < paddedLineCount) {
    records.push("9".repeat(NACHA_RECORD_LENGTH));
  }
  for (const record of records) {
    if (record.length !== NACHA_RECORD_LENGTH) {
      throw new AccountingError("E_CLI_FAILED", "NACHA record width invariant failed");
    }
  }
  const content = `${records.join("\n")}\n`;
  const sha256 = createHash("sha256").update(content, "utf8").digest("hex");
  return {
    format: "nacha-ppd",
    mode: NACHA_TEST_MODE,
    recordLength: 94,
    content,
    sha256,
    records,
    fileHeader,
    batchHeader,
    batchControl,
    fileControl,
    entryCount,
    batchCount: 1,
    blockCount,
    paddedLineCount,
    entryHash: entryHash.toString().padStart(10, "0"),
    totalDebit: ZERO,
    totalCredit: centsRat(totalCreditCents),
    totalCreditCents: totalCreditCents.toString(),
    totalDebitCents: "0",
  };
}

export const generateNachaPpd = buildNachaPpd;
export const renderNachaPpd = buildNachaPpd;
export const buildNachaPpdFile = buildNachaPpd;

export function nachaSha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}
