// SPDX-License-Identifier: MIT
// Clean-room QuickBooks Online CSV parsers and serializers.

import { addRational, type RationalAmount } from "@shing.wong/sure-accounting-model";
import {
  decodeQbText,
  importError,
  mapQbAccountType,
  parseDelimitedText,
  parseLongDate,
  parseQbAmount,
  parseQbDate,
  rationalEquals,
  sanitizeCsvCell,
  serializeCsvRow,
  sumRationals,
} from "./util.js";
import type {
  CanonicalAccount,
  CanonicalDocument,
  CanonicalParty,
  CanonicalSplit,
  CanonicalTransaction,
  CanonicalTrialBalanceReference,
  CanonicalTrialBalanceRow,
  QuickBooksEncoding,
} from "./types.js";

export type QboCsvFileType =
  | "qbo-coa"
  | "qbo-customers"
  | "qbo-vendors"
  | "qbo-journal"
  | "qbo-invoices"
  | "qbo-bills"
  | "qbo-trial-balance";

export const QBO_CSV_FILENAMES: Readonly<Record<string, QboCsvFileType>> = Object.freeze({
  "chart-of-accounts.csv": "qbo-coa",
  "customers.csv": "qbo-customers",
  "vendors.csv": "qbo-vendors",
  "journal.csv": "qbo-journal",
  "invoices.csv": "qbo-invoices",
  "bills.csv": "qbo-bills",
  "trial-balance.csv": "qbo-trial-balance",
});

export const QBO_CSV_ALLOWLIST: readonly string[] = Object.freeze([
  "chart-of-accounts.csv",
  "customers.csv",
  "vendors.csv",
  "journal.csv",
  "invoices.csv",
  "bills.csv",
  "trial-balance.csv",
]);

export interface ParsedQboCsvData {
  accounts: CanonicalAccount[];
  customers: CanonicalParty[];
  vendors: CanonicalParty[];
  transactions: CanonicalTransaction[];
  invoices: CanonicalDocument[];
  bills: CanonicalDocument[];
  sawInvoicesFile: boolean;
  sawBillsFile: boolean;
  trialBalanceReference: CanonicalTrialBalanceReference | null;
  trialBalanceRows: CanonicalTrialBalanceRow[];
  warnings: string[];
}

export function emptyParsedQboData(): ParsedQboCsvData {
  return {
    accounts: [],
    customers: [],
    vendors: [],
    transactions: [],
    invoices: [],
    bills: [],
    sawInvoicesFile: false,
    sawBillsFile: false,
    trialBalanceReference: null,
    trialBalanceRows: [],
    warnings: [],
  };
}

function normHeader(value: unknown): string {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

type AliasMap = Record<string, readonly string[]>;

interface HeaderInfo {
  rowIndex: number;
  index: Record<string, number>;
}

function findHeader(rows: readonly string[][], aliases: AliasMap, required: readonly string[], label: string): HeaderInfo {
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex]!;
    const normalized = row.map(normHeader);
    const index: Record<string, number> = {};
    for (const [canonical, names] of Object.entries(aliases)) {
      for (const alias of names) {
        const found = normalized.indexOf(alias);
        if (found >= 0) {
          index[canonical] = found;
          break;
        }
      }
    }
    if (required.every((key) => index[key] !== undefined)) {
      return { rowIndex, index };
    }
  }
  throw importError(`${label} is missing a recognized header row (required: ${required.join(", ")})`);
}

function cell(row: readonly string[], index: Record<string, number>, key: string): string {
  const position = index[key];
  if (position === undefined) return "";
  return String(row[position] ?? "").trim();
}

function optionalColumn(index: Record<string, number>, key: string): number {
  return index[key] ?? -1;
}

const COA_ALIASES: AliasMap = {
  account: ["account", "full name"],
  type: ["type", "account type"],
  code: ["account #", "account number", "number", "acct #"],
  detail: ["detail type"],
  description: ["description", "desc"],
  balance: ["balance"],
};

function parseCoaRows(rows: readonly string[][]): CanonicalAccount[] {
  const header = findHeader(rows, COA_ALIASES, ["account", "type"], "chart-of-accounts.csv");
  const accounts: CanonicalAccount[] = [];
  for (let index = header.rowIndex + 1; index < rows.length; index += 1) {
    const row = rows[index]!;
    if (row.every((value) => String(value).trim().length === 0)) continue;
    const first = String(row[0] ?? "").trim();
    if (first.toLowerCase() === "total" || first.toLowerCase() === "totals") continue;
    const rawName = cell(row, header.index, "account");
    if (!rawName) throw importError(`chart-of-accounts.csv row ${index + 1} is missing Account`);
    const segments = rawName.split(":").map((part) => part.trim());
    if (segments.some((part) => !part)) {
      throw importError(`chart-of-accounts.csv row ${index + 1} has an empty hierarchy segment`);
    }
    const mapping = mapQbAccountType(cell(row, header.index, "type"));
    const code = optionalColumn(header.index, "code") >= 0 ? cell(row, header.index, "code") : "";
    const detail = optionalColumn(header.index, "detail") >= 0 ? cell(row, header.index, "detail") : "";
    const description = optionalColumn(header.index, "description") >= 0 ? cell(row, header.index, "description") : "";
    accounts.push({
      fullPath: rawName,
      segments,
      leafName: segments[segments.length - 1]!,
      code: code || null,
      qbType: mapping.qbType,
      accountType: mapping.accountType,
      normalBalance: mapping.normalBalance,
      description: description || detail || null,
      hidden: false,
    });
  }
  return accounts;
}

const CUSTOMER_ALIASES: AliasMap = {
  name: ["customer", "name"],
  company: ["company", "company name"],
  email: ["email"],
  phone: ["phone"],
  address: ["billing address", "address"],
};

const VENDOR_ALIASES: AliasMap = {
  name: ["vendor", "name"],
  company: ["company", "company name"],
  email: ["email"],
  phone: ["phone"],
  address: ["address", "billing address"],
};

function parsePartyRows(rows: readonly string[][], kind: "customers" | "vendors"): CanonicalParty[] {
  const aliases = kind === "customers" ? CUSTOMER_ALIASES : VENDOR_ALIASES;
  const label = kind === "customers" ? "customers.csv" : "vendors.csv";
  const header = findHeader(rows, aliases, ["name"], label);
  const parties: CanonicalParty[] = [];
  for (let index = header.rowIndex + 1; index < rows.length; index += 1) {
    const row = rows[index]!;
    if (row.every((value) => String(value).trim().length === 0)) continue;
    const first = String(row[0] ?? "").trim();
    if (first.toLowerCase() === "total" || first.toLowerCase() === "totals") continue;
    const name = cell(row, header.index, "name");
    if (!name) throw importError(`${label} row ${index + 1} is missing name`);
    const company = optionalColumn(header.index, "company") >= 0 ? cell(row, header.index, "company") : "";
    const email = optionalColumn(header.index, "email") >= 0 ? cell(row, header.index, "email") : "";
    const phone = optionalColumn(header.index, "phone") >= 0 ? cell(row, header.index, "phone") : "";
    const address = optionalColumn(header.index, "address") >= 0 ? cell(row, header.index, "address") : "";
    parties.push({
      name,
      companyName: company || null,
      email: email || null,
      phone: phone || null,
      address: address || null,
    });
  }
  return parties;
}

const JOURNAL_ALIASES: AliasMap = {
  txnum: ["transaction #", "transaction number", "txnid", "txn #"],
  date: ["date"],
  type: ["transaction type", "type"],
  num: ["num", "docnum", "document #", "reference"],
  name: ["name", "party", "customer", "vendor"],
  memo: ["memo/description", "memo", "description", "memo/desc"],
  account: ["account", "full name"],
  debit: ["debit"],
  credit: ["credit"],
};

function parseJournalRows(rows: readonly string[][]): CanonicalTransaction[] {
  const header = findHeader(rows, JOURNAL_ALIASES, ["date", "account", "debit", "credit"], "journal.csv");
  const transactions: CanonicalTransaction[] = [];
  interface Pending {
    nativeId: string | null;
    occurrenceIndex: number;
    postDate: string;
    num: string | null;
    description: string | null;
    transactionType: string | null;
    partyName: string | null;
    splits: CanonicalSplit[];
    sourcePosition: number;
  }
  let current: Pending | null = null;
  let occurrence = 0;

  const finalize = (): void => {
    if (!current) return;
    const nonzero = current.splits.filter((split) => split.value.num !== 0n);
    if (nonzero.length < 2) {
      throw importError("journal.csv transaction requires at least two non-zero posting lines", {
        sourcePosition: current.sourcePosition,
      });
    }
    const total = sumRationals(current.splits.map((split) => split.value));
    if (total.num !== 0n) {
      throw importError("journal.csv transaction is unbalanced", {
        sourcePosition: current.sourcePosition,
        sum: { num: total.num.toString(), denom: total.denom.toString() },
      });
    }
    transactions.push({
      nativeId: current.nativeId,
      occurrenceIndex: current.occurrenceIndex,
      fileKey: "journal.csv",
      postDate: current.postDate,
      num: current.num,
      description: current.description,
      transactionType: current.transactionType,
      partyName: current.partyName,
      splits: nonzero,
      sourcePosition: current.sourcePosition,
    });
    current = null;
  };

  const parseSigned = (row: readonly string[], key: "debit" | "credit", rowNumber: number): RationalAmount | null => {
    const raw = cell(row, header.index, key);
    if (!raw) return null;
    if (raw.trim().startsWith("-")) {
      throw importError(`journal.csv row ${rowNumber} has a negative ${key}`, { row: rowNumber });
    }
    return parseQbAmount(raw, `journal.csv row ${rowNumber} ${key}`);
  };

  for (let index = header.rowIndex + 1; index < rows.length; index += 1) {
    const row = rows[index]!;
    if (row.every((value) => String(value).trim().length === 0)) continue;
    const first = String(row[0] ?? "").trim();
    if (first.toLowerCase() === "total" || first.toLowerCase() === "totals") continue;
    const rowNumber = index + 1;
    const dateRaw = cell(row, header.index, "date");
    if (dateRaw) {
      if (current) finalize();
      const txNumberRaw = optionalColumn(header.index, "txnum") >= 0 ? cell(row, header.index, "txnum") : "";
      const numRaw = optionalColumn(header.index, "num") >= 0 ? cell(row, header.index, "num") : "";
      const typeRaw = optionalColumn(header.index, "type") >= 0 ? cell(row, header.index, "type") : "";
      const nameRaw = optionalColumn(header.index, "name") >= 0 ? cell(row, header.index, "name") : "";
      const memoRaw = optionalColumn(header.index, "memo") >= 0 ? cell(row, header.index, "memo") : "";
      current = {
        nativeId: txNumberRaw || null,
        occurrenceIndex: occurrence,
        postDate: parseQbDate(dateRaw, `journal.csv row ${rowNumber} date`),
        num: numRaw || null,
        description: memoRaw || null,
        transactionType: typeRaw || null,
        partyName: nameRaw || null,
        splits: [],
        sourcePosition: rowNumber,
      };
      occurrence += 1;
    } else if (!current) {
      throw importError(`journal.csv row ${rowNumber} is a continuation row before any transaction header`);
    } else {
      const txNumberRaw = optionalColumn(header.index, "txnum") >= 0 ? cell(row, header.index, "txnum") : "";
      if (txNumberRaw && current.nativeId && txNumberRaw !== current.nativeId) {
        throw importError(`journal.csv row ${rowNumber} continuation transaction # differs from header`);
      }
      if (txNumberRaw && !current.nativeId) current.nativeId = txNumberRaw;
      if (!current.num && optionalColumn(header.index, "num") >= 0 && cell(row, header.index, "num")) {
        current.num = cell(row, header.index, "num");
      }
      if (!current.transactionType && optionalColumn(header.index, "type") >= 0 && cell(row, header.index, "type")) {
        current.transactionType = cell(row, header.index, "type");
      }
      if (!current.partyName && optionalColumn(header.index, "name") >= 0 && cell(row, header.index, "name")) {
        current.partyName = cell(row, header.index, "name");
      }
    }
    const accountPath = cell(row, header.index, "account");
    if (!accountPath) throw importError(`journal.csv row ${rowNumber} is missing Account`);
    const debit = parseSigned(row, "debit", rowNumber);
    const credit = parseSigned(row, "credit", rowNumber);
    const debitValue = debit ?? { num: 0n, denom: 1n };
    const creditValue = credit ?? { num: 0n, denom: 1n };
    if (debitValue.num < 0n || creditValue.num < 0n) {
      throw importError(`journal.csv row ${rowNumber} has a negative amount`);
    }
    if (debitValue.num > 0n && creditValue.num > 0n) {
      throw importError(`journal.csv row ${rowNumber} has both Debit and Credit`);
    }
    if (debitValue.num === 0n && creditValue.num === 0n) {
      throw importError(`journal.csv row ${rowNumber} has both Debit and Credit empty or zero`);
    }
    const value: RationalAmount =
      debitValue.num > 0n
        ? debitValue
        : { num: -creditValue.num, denom: creditValue.denom };
    const memo = optionalColumn(header.index, "memo") >= 0 ? cell(row, header.index, "memo") : "";
    current!.splits.push({
      accountPath,
      value,
      memo: memo || current!.description || null,
    });
  }
  if (current) finalize();
  return transactions;
}

const DOCUMENT_ALIASES: AliasMap = {
  number: ["invoice no.", "invoice no", "invoice #", "invoice number", "bill no.", "bill no", "bill #", "bill number", "number"],
  party: ["customer", "vendor", "name"],
  issueDate: ["invoice date", "bill date", "date"],
  dueDate: ["due date"],
  account: ["account"],
  original: ["original amount"],
  tax: ["tax amount"],
  appliedPayments: ["applied payments"],
  paymentRef: ["payment ref", "payment reference"],
  appliedCredits: ["applied credits"],
  creditRef: ["credit ref", "credit reference"],
  remaining: ["remaining balance"],
  status: ["status"],
  memo: ["memo", "description"],
};

function parseDocumentRows(rows: readonly string[][], docType: "invoice" | "bill"): CanonicalDocument[] {
  const label = docType === "invoice" ? "invoices.csv" : "bills.csv";
  const required = [
    "number",
    "party",
    "issueDate",
    "dueDate",
    "account",
    "original",
    "tax",
    "appliedPayments",
    "appliedCredits",
    "remaining",
    "status",
  ];
  const header = findHeader(rows, DOCUMENT_ALIASES, required, label);
  const documents: CanonicalDocument[] = [];
  for (let index = header.rowIndex + 1; index < rows.length; index += 1) {
    const row = rows[index]!;
    if (row.every((value) => String(value).trim().length === 0)) continue;
    const first = String(row[0] ?? "").trim();
    if (first.toLowerCase() === "total" || first.toLowerCase() === "totals") continue;
    const rowNumber = index + 1;
    const number = cell(row, header.index, "number");
    const partyName = cell(row, header.index, "party");
    const accountPath = cell(row, header.index, "account");
    if (!number || !partyName || !accountPath) {
      throw importError(`${label} row ${rowNumber} is missing number, party or account`);
    }
    const issueDate = parseQbDate(cell(row, header.index, "issueDate"), `${label} row ${rowNumber} issue date`);
    const dueDate = parseQbDate(cell(row, header.index, "dueDate"), `${label} row ${rowNumber} due date`);
    const originalAmount = parseQbAmount(cell(row, header.index, "original"), `${label} row ${rowNumber} original amount`);
    const taxAmount = parseQbAmount(cell(row, header.index, "tax"), `${label} row ${rowNumber} tax amount`);
    const appliedPayments = parseQbAmount(cell(row, header.index, "appliedPayments"), `${label} row ${rowNumber} applied payments`);
    const appliedCredits = parseQbAmount(cell(row, header.index, "appliedCredits"), `${label} row ${rowNumber} applied credits`);
    const remainingBalance = parseQbAmount(cell(row, header.index, "remaining"), `${label} row ${rowNumber} remaining balance`);
    if (originalAmount.num < 0n || taxAmount.num < 0n || appliedPayments.num < 0n || appliedCredits.num < 0n || remainingBalance.num < 0n) {
      throw importError(`${label} row ${rowNumber} has a negative amount`);
    }
    const computedRemaining: RationalAmount = {
      num: originalAmount.num - appliedPayments.num - appliedCredits.num,
      denom: originalAmount.denom,
    };
    if (!rationalEquals(computedRemaining, remainingBalance)) {
      throw importError(`${label} row ${rowNumber} fails original - appliedPayments - appliedCredits === remainingBalance`);
    }
    if (addRational(originalAmount, { num: -taxAmount.num, denom: taxAmount.denom }).num < 0n) {
      throw importError(`${label} row ${rowNumber} tax exceeds original amount`);
    }
    const statusRaw = cell(row, header.index, "status").toLowerCase();
    let status: "open" | "paid" | "voided";
    if (statusRaw === "open" || statusRaw === "paid" || statusRaw === "voided") status = statusRaw;
    else throw importError(`${label} row ${rowNumber} has unsupported status "${statusRaw}"`);
    const paymentRef = optionalColumn(header.index, "paymentRef") >= 0 ? cell(row, header.index, "paymentRef") : "";
    const creditRef = optionalColumn(header.index, "creditRef") >= 0 ? cell(row, header.index, "creditRef") : "";
    const memo = optionalColumn(header.index, "memo") >= 0 ? cell(row, header.index, "memo") : "";
    if (appliedPayments.num > 0n && !paymentRef) {
      throw importError(`${label} row ${rowNumber} requires Payment Ref when Applied Payments > 0`);
    }
    if (appliedCredits.num > 0n && !creditRef) {
      throw importError(`${label} row ${rowNumber} requires Credit Ref when Applied Credits > 0`);
    }
    documents.push({
      docType,
      number,
      partyName,
      issueDate,
      dueDate,
      accountPath,
      originalAmount,
      taxAmount,
      appliedPayments,
      paymentRef: paymentRef || null,
      appliedCredits,
      creditRef: creditRef || null,
      remainingBalance,
      status,
      memo: memo || null,
      sourcePosition: rowNumber,
    });
  }
  return documents;
}

const TRIAL_BALANCE_ALIASES: AliasMap = {
  account: ["account", "full name"],
  debit: ["debit"],
  credit: ["credit"],
};

function parseTrialBalanceRows(rows: readonly string[][]): {
  reference: CanonicalTrialBalanceReference;
  rows: CanonicalTrialBalanceRow[];
} {
  const header = findHeader(rows, TRIAL_BALANCE_ALIASES, ["account", "debit", "credit"], "trial-balance.csv");
  const banner = rows
    .slice(0, header.rowIndex)
    .map((row) => row.join(" "))
    .join(" ");
  const asOfMatch = /As of\s+([A-Za-z]+\s+\d{1,2},\s*\d{4}|\d{4}-\d{2}-\d{2})/i.exec(banner);
  if (!asOfMatch) throw importError("trial-balance.csv banner is missing an As of date");
  const asOfDate = parseLongDate(asOfMatch[1]!, "trial-balance.csv As of date");
  let accountingBasis: "accrual" | "cash" | null = null;
  if (/Accrual Basis/i.test(banner)) accountingBasis = "accrual";
  else if (/Cash Basis/i.test(banner)) accountingBasis = "cash";
  if (!accountingBasis) throw importError("trial-balance.csv banner is missing Accrual Basis or Cash Basis");
  const currencyMatch = /Currency\s*:\s*([A-Za-z]{3})/i.exec(banner);
  const currency = (currencyMatch?.[1] ?? "USD").toUpperCase();
  const parsed: CanonicalTrialBalanceRow[] = [];
  const seen = new Set<string>();
  let totalDebit: RationalAmount = { num: 0n, denom: 1n };
  let totalCredit: RationalAmount = { num: 0n, denom: 1n };
  let footerDebit: RationalAmount | null = null;
  let footerCredit: RationalAmount | null = null;
  for (let index = header.rowIndex + 1; index < rows.length; index += 1) {
    const row = rows[index]!;
    if (row.every((value) => String(value).trim().length === 0)) continue;
    const rowNumber = index + 1;
    const accountRaw = cell(row, header.index, "account");
    const isTotal = accountRaw.toLowerCase() === "total" || accountRaw.toLowerCase() === "totals";
    const debitRaw = cell(row, header.index, "debit");
    const creditRaw = cell(row, header.index, "credit");
    let debit: RationalAmount = { num: 0n, denom: 1n };
    let credit: RationalAmount = { num: 0n, denom: 1n };
    if (debitRaw) {
      if (debitRaw.startsWith("-")) throw importError(`trial-balance.csv row ${rowNumber} has negative debit`);
      debit = parseQbAmount(debitRaw, `trial-balance.csv row ${rowNumber} debit`);
    }
    if (creditRaw) {
      if (creditRaw.startsWith("-")) throw importError(`trial-balance.csv row ${rowNumber} has negative credit`);
      credit = parseQbAmount(creditRaw, `trial-balance.csv row ${rowNumber} credit`);
    }
    if (isTotal) {
      footerDebit = debit;
      footerCredit = credit;
      continue;
    }
    if (!accountRaw) throw importError(`trial-balance.csv row ${rowNumber} is missing Account`);
    if (debit.num > 0n && credit.num > 0n) {
      throw importError(`trial-balance.csv row ${rowNumber} has both Debit and Credit`);
    }
    const normalized = accountRaw
      .split(":")
      .map((part) => part.trim().toLowerCase())
      .join(":");
    if (seen.has(normalized)) throw importError(`trial-balance.csv has duplicate account "${accountRaw}"`);
    seen.add(normalized);
    totalDebit = { num: totalDebit.num * debit.denom + debit.num * totalDebit.denom, denom: totalDebit.denom * debit.denom };
    totalCredit = { num: totalCredit.num * credit.denom + credit.num * totalCredit.denom, denom: totalCredit.denom * credit.denom };
    parsed.push({ accountPath: accountRaw, debit, credit });
  }
  const normalize = (value: RationalAmount) => {
    let num = value.num;
    let denom = value.denom;
    if (num === 0n) return { num: 0n, denom: 1n };
    let a = num < 0n ? -num : num;
    let b = denom;
    while (b !== 0n) {
      const next = a % b;
      a = b;
      b = next;
    }
    const g = a === 0n ? 1n : a;
    return { num: num / g, denom: denom / g };
  };
  if (!footerDebit || !footerCredit) {
    throw importError("trial-balance.csv is missing a TOTAL footer row");
  }
  if (!rationalEquals(normalize(totalDebit), footerDebit) || !rationalEquals(normalize(totalCredit), footerCredit)) {
    throw importError("trial-balance.csv TOTAL footer does not match detail rows");
  }
  if (!rationalEquals(footerDebit, footerCredit)) {
    throw importError("trial-balance.csv TOTAL debits do not equal credits");
  }
  return {
    reference: { asOfDate, accountingBasis, currency },
    rows: parsed,
  };
}

export function parseQboCsvFile(
  fileType: QboCsvFileType,
  bytes: Uint8Array,
  options: { filename?: string } = {},
): Partial<ParsedQboCsvData> & { detectedEncoding: QuickBooksEncoding } {
  const text = decodeQbText(bytes, "utf-8");
  const rows = parseDelimitedText(text, ",");
  const warnings: string[] = [];
  const result: Partial<ParsedQboCsvData> & { detectedEncoding: QuickBooksEncoding } = {
    detectedEncoding: "utf-8",
    warnings,
  };
  if (fileType === "qbo-coa") result.accounts = parseCoaRows(rows);
  else if (fileType === "qbo-customers") result.customers = parsePartyRows(rows, "customers");
  else if (fileType === "qbo-vendors") result.vendors = parsePartyRows(rows, "vendors");
  else if (fileType === "qbo-journal") result.transactions = parseJournalRows(rows);
  else if (fileType === "qbo-invoices") {
    result.invoices = parseDocumentRows(rows, "invoice");
    result.sawInvoicesFile = true;
  } else if (fileType === "qbo-bills") {
    result.bills = parseDocumentRows(rows, "bill");
    result.sawBillsFile = true;
  } else {
    const tb = parseTrialBalanceRows(rows);
    result.trialBalanceReference = tb.reference;
    result.trialBalanceRows = tb.rows;
  }
  return result;
}

export function parseQboCsvBundle(files: ReadonlyMap<string, Uint8Array>): ParsedQboCsvData {
  const result = emptyParsedQboData();
  for (const filename of QBO_CSV_ALLOWLIST) {
    const bytes = files.get(filename);
    if (!bytes) continue;
    const fileType = QBO_CSV_FILENAMES[filename]!;
    const parsed = parseQboCsvFile(fileType, bytes, { filename });
    if (parsed.accounts) result.accounts.push(...parsed.accounts);
    if (parsed.customers) result.customers.push(...parsed.customers);
    if (parsed.vendors) result.vendors.push(...parsed.vendors);
    if (parsed.transactions) result.transactions.push(...parsed.transactions);
    if (parsed.invoices) result.invoices.push(...parsed.invoices);
    if (parsed.bills) result.bills.push(...parsed.bills);
    if (parsed.sawInvoicesFile) result.sawInvoicesFile = true;
    if (parsed.sawBillsFile) result.sawBillsFile = true;
    if (parsed.trialBalanceReference) result.trialBalanceReference = parsed.trialBalanceReference;
    if (parsed.trialBalanceRows) result.trialBalanceRows.push(...parsed.trialBalanceRows);
    if (parsed.warnings) result.warnings.push(...parsed.warnings);
  }
  return result;
}

export function csvDocument(rows: readonly (readonly string[])[]): string {
  return `${rows.map((row) => serializeCsvRow(row, ",")).join("\n")}\n`;
}

export { sanitizeCsvCell };
