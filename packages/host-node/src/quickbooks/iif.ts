// SPDX-License-Identifier: MIT
// Clean-room QuickBooks Desktop .IIF parser and serializer.

import type { RationalAmount } from "@shing.wong/sure-accounting-model";
import {
  decodeQbText,
  formatQbDate,
  formatRationalDecimal,
  importError,
  mapQbAccountType,
  parseDelimitedText,
  parseQbAmount,
  parseQbBool,
  parseQbDate,
  serializeCsvRow,
  sumRationals,
  sureToQbAccountType,
} from "./util.js";
import type {
  CanonicalAccount,
  CanonicalParty,
  CanonicalSplit,
  CanonicalTransaction,
  QuickBooksEncoding,
} from "./types.js";

export interface ParsedIifData {
  accounts: CanonicalAccount[];
  customers: CanonicalParty[];
  vendors: CanonicalParty[];
  transactions: CanonicalTransaction[];
  warnings: string[];
  detectedEncoding: QuickBooksEncoding;
}

function rowFields(headers: readonly string[], row: readonly string[]): Record<string, string> {
  const values: Record<string, string> = {};
  for (let index = 0; index < headers.length; index += 1) {
    values[headers[index]!] = String(row[index + 1] ?? "").trim();
  }
  return values;
}

export function parseIif(
  bytes: Uint8Array,
  options: { encoding?: QuickBooksEncoding; fileKey?: string } = {},
): ParsedIifData {
  const encoding = options.encoding ?? "utf-8";
  const text = decodeQbText(bytes, encoding);
  const rows = parseDelimitedText(text, "\t");
  const headers = new Map<string, string[]>();
  const accounts: CanonicalAccount[] = [];
  const customers: CanonicalParty[] = [];
  const vendors: CanonicalParty[] = [];
  const transactions: CanonicalTransaction[] = [];
  const warnings: string[] = [];
  const seenSections = new Set<string>();

  interface PendingTx {
    nativeId: string | null;
    occurrenceIndex: number;
    postDate: string;
    num: string | null;
    description: string | null;
    transactionType: string | null;
    partyName: string | null;
    postings: Array<{ accountPath: string; value: RationalAmount; memo: string | null }>;
    sourcePosition: number;
  }
  let current: PendingTx | null = null;
  let txCouner = 0;

  const finalize = (): void => {
    if (!current) return;
    const nonzero = current.postings.filter((posting) => posting.value.num !== 0n);
    if (current.postings.length < 2 || nonzero.length < 2) {
      throw importError("IIF transaction requires at least two posting lines", {
        sourcePosition: current.sourcePosition,
      });
    }
    const total = sumRationals(current.postings.map((posting) => posting.value));
    if (total.num !== 0n) {
      throw importError("IIF transaction is unbalanced", {
        sourcePosition: current.sourcePosition,
        sum: { num: total.num.toString(), denom: total.denom.toString() },
      });
    }
    const splits: CanonicalSplit[] = nonzero.map((posting) => ({
      accountPath: posting.accountPath,
      value: posting.value,
      memo: posting.memo || null,
    }));
    transactions.push({
      nativeId: current.nativeId,
      occurrenceIndex: current.occurrenceIndex,
      fileKey: options.fileKey ?? "iif",
      postDate: current.postDate,
      num: current.num,
      description: current.description,
      transactionType: current.transactionType,
      partyName: current.partyName,
      splits,
      sourcePosition: current.sourcePosition,
    });
    current = null;
  };

  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex]!;
    const first = String(row[0] ?? "").trim();
    if (!first) continue;
    if (first.startsWith("!")) {
      const section = first.slice(1).trim().toUpperCase();
      const columns = row.slice(1).map((cell) => String(cell ?? "").trim().toUpperCase());
      const knownColumns: Record<string, readonly string[]> = {
        ACCNT: ["NAME", "ACCNTTYPE", "ACCNUM", "DESC", "HIDDEN"],
        CUST: ["NAME", "COMPANYNAME", "EMAIL", "PHONE1", "BADDR1"],
        VEND: ["NAME", "COMPANYNAME", "EMAIL", "PHONE1", "ADDR1"],
        INVITEM: ["NAME", "INVITEMTYPE", "DESC", "ACCNT", "ASSETACCNT", "COGSACCNT"],
        TRNS: ["TRNSID", "TRNSTYPE", "DATE", "ACCNT", "NAME", "AMOUNT", "DOCNUM", "MEMO", "CLEAR"],
        SPL: ["SPLID", "TRNSTYPE", "DATE", "ACCNT", "NAME", "AMOUNT", "DOCNUM", "MEMO", "CLEAR"],
        ENDTRNS: [],
      };
      const allowed = knownColumns[section];
      if (allowed) {
        for (const column of columns) {
          if (column && !allowed.includes(column)) {
            warnings.push(`ignored unknown IIF ${section} column "${column}"`);
          }
        }
      }
      if (seenSections.has(section)) {
        // Repeated section headers are allowed; the latest mapping is authoritative.
        headers.set(section, columns);
      } else {
        seenSections.add(section);
        headers.set(section, columns);
      }
      continue;
    }
    const recordType = first.toUpperCase();
    const sourcePosition = rowIndex + 1;
    if (recordType === "ACCNT") {
      const sectionHeaders = headers.get("ACCNT");
      if (!sectionHeaders) throw importError("IIF ACCNT row encountered before !ACCNT header", { sourcePosition });
      const fields = rowFields(sectionHeaders, row);
      const name = fields.NAME ?? "";
      if (!name) throw importError("IIF ACCNT row is missing NAME", { sourcePosition });
      const segments = name.split(":").map((part) => part.trim());
      if (segments.some((part) => !part)) throw importError("IIF ACCNT NAME has an empty hierarchy segment", { sourcePosition });
      const mapping = mapQbAccountType(fields.ACCNTTYPE ?? "");
      accounts.push({
        fullPath: name,
        segments,
        leafName: segments[segments.length - 1]!,
        code: fields.ACCNUM ? fields.ACCNUM : null,
        qbType: mapping.qbType,
        accountType: mapping.accountType,
        normalBalance: mapping.normalBalance,
        description: fields.DESC ? fields.DESC : null,
        hidden: parseQbBool(fields.HIDDEN),
      });
      continue;
    }
    if (recordType === "CUST" || recordType === "VEND") {
      const sectionHeaders = headers.get(recordType);
      if (!sectionHeaders) throw importError(`IIF ${recordType} row encountered before !${recordType} header`, { sourcePosition });
      const fields = rowFields(sectionHeaders, row);
      const name = fields.NAME ?? "";
      if (!name) throw importError(`IIF ${recordType} row is missing NAME`, { sourcePosition });
      const party: CanonicalParty = {
        name,
        companyName: fields.COMPANYNAME || null,
        email: fields.EMAIL || null,
        phone: fields.PHONE1 || null,
        address: (recordType === "CUST" ? fields.BADDR1 : fields.ADDR1) || null,
      };
      if (recordType === "CUST") customers.push(party);
      else vendors.push(party);
      continue;
    }
    if (recordType === "INVITEM") {
      const sectionHeaders = headers.get("INVITEM");
      if (!sectionHeaders) throw importError("IIF INVITEM row encountered before !INVITEM header", { sourcePosition });
      continue;
    }
    if (recordType === "TRNS") {
      if (current) throw importError("IIF TRNS encountered before previous ENDTRNS", { sourcePosition });
      const sectionHeaders = headers.get("TRNS");
      if (!sectionHeaders) throw importError("IIF TRNS row encountered before !TRNS header", { sourcePosition });
      const fields = rowFields(sectionHeaders, row);
      const postDate = parseQbDate(fields.DATE ?? "", "IIF transaction DATE");
      const accountPath = fields.ACCNT ?? "";
      if (!accountPath) throw importError("IIF TRNS row is missing ACCNT", { sourcePosition });
      const value = parseQbAmount(fields.AMOUNT ?? "", "IIF TRNS AMOUNT");
      const nativeId = fields.TRNSID ? fields.TRNSID : null;
      current = {
        nativeId,
        occurrenceIndex: txCouner,
        postDate,
        num: fields.DOCNUM ? fields.DOCNUM : null,
        description: fields.MEMO ? fields.MEMO : null,
        transactionType: fields.TRNSTYPE ? fields.TRNSTYPE : null,
        partyName: fields.NAME ? fields.NAME : null,
        postings: [{ accountPath, value, memo: fields.MEMO || null }],
        sourcePosition,
      };
      txCouner += 1;
      continue;
    }
    if (recordType === "SPL") {
      if (!current) throw importError("IIF SPL row outside a TRNS transaction", { sourcePosition });
      const sectionHeaders = headers.get("SPL");
      if (!sectionHeaders) throw importError("IIF SPL row encountered before !SPL header", { sourcePosition });
      const fields = rowFields(sectionHeaders, row);
      const accountPath = fields.ACCNT ?? "";
      if (!accountPath) throw importError("IIF SPL row is missing ACCNT", { sourcePosition });
      const value = parseQbAmount(fields.AMOUNT ?? "", "IIF SPL AMOUNT");
      current.postings.push({ accountPath, value, memo: fields.MEMO || null });
      continue;
    }
    if (recordType === "ENDTRNS") {
      if (!current) throw importError("IIF ENDTRNS encountered without an open TRNS", { sourcePosition });
      finalize();
      continue;
    }
    warnings.push(`ignored unknown IIF record type "${first}" at row ${sourcePosition}`);
  }
  if (current) throw importError("unexpected EOF inside IIF transaction");
  return { accounts, customers, vendors, transactions, warnings, detectedEncoding: encoding };
}

export interface IifExportAccount {
  fullPath: string;
  code: string | null;
  qbType: string;
  description: string | null;
  hidden: boolean;
}

export interface IifExportTransaction {
  id: string;
  postDate: string;
  num: string | null;
  description: string | null;
  transactionType: string | null;
  splits: Array<{
    id: string;
    accountPath: string;
    value: RationalAmount;
    memo: string | null;
  }>;
}

export interface IifExportData {
  accounts: readonly IifExportAccount[];
  customers: readonly CanonicalParty[];
  vendors: readonly CanonicalParty[];
  transactions: readonly IifExportTransaction[];
}

function line(cells: readonly string[]): string {
  return serializeCsvRow(cells, "\t");
}

export function serializeIif(data: IifExportData): string {
  const lines: string[] = [];
  lines.push("!ACCNT\tNAME\tACCNTTYPE\tACCNUM\tDESC\tHIDDEN");
  for (const account of data.accounts) {
    lines.push(
      line([
        "ACCNT",
        account.fullPath,
        account.qbType || sureToQbAccountType("ASSET", account.fullPath),
        account.code ?? "",
        account.description ?? "",
        account.hidden ? "Y" : "N",
      ]),
    );
  }
  lines.push("!CUST\tNAME\tCOMPANYNAME\tEMAIL\tPHONE1\tBADDR1");
  for (const customer of data.customers) {
    lines.push(
      line(["CUST", customer.name, customer.companyName ?? "", customer.email ?? "", customer.phone ?? "", customer.address ?? ""]),
    );
  }
  lines.push("!VEND\tNAME\tCOMPANYNAME\tEMAIL\tPHONE1\tADDR1");
  for (const vendor of data.vendors) {
    lines.push(
      line(["VEND", vendor.name, vendor.companyName ?? "", vendor.email ?? "", vendor.phone ?? "", vendor.address ?? ""]),
    );
  }
  lines.push("!INVITEM\tNAME\tINVITEMTYPE\tDESC\tACCNT\tASSETACCNT\tCOGSACCNT");
  lines.push("!TRNS\tTRNSID\tTRNSTYPE\tDATE\tACCNT\tNAME\tAMOUNT\tDOCNUM\tMEMO\tCLEAR");
  lines.push("!SPL\tSPLID\tTRNSTYPE\tDATE\tACCNT\tNAME\tAMOUNT\tDOCNUM\tMEMO\tCLEAR");
  lines.push("!ENDTRNS");
  for (const transaction of data.transactions) {
    if (transaction.splits.length < 2) continue;
    const [first, ...rest] = transaction.splits;
    const trnsType = transaction.transactionType ?? "GENERAL JOURNAL";
    lines.push(
      line([
        "TRNS",
        transaction.id,
        trnsType,
        formatQbDate(transaction.postDate),
        first!.accountPath,
        "",
        formatRationalDecimal(first!.value, 2),
        transaction.num ?? "",
        transaction.description ?? first!.memo ?? "",
        "N",
      ]),
    );
    for (const split of rest) {
      lines.push(
        line([
          "SPL",
          split.id,
          trnsType,
          formatQbDate(transaction.postDate),
          split.accountPath,
          "",
          formatRationalDecimal(split.value, 2),
          transaction.num ?? "",
          split.memo ?? transaction.description ?? "",
          "N",
        ]),
      );
    }
    lines.push("ENDTRNS");
  }
  return `${lines.join("\n")}\n`;
}
