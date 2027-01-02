// SPDX-License-Identifier: MIT
// Clean-room QuickBooks Stage Q-A verification suite: IIF, QBO CSV/ZIP,
// subledger reconciliation, export round-trip, ZIP safety, rollback and
// independent-connection concurrency across SQLite, Turso and PostgreSQL.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { Worker } from "node:worker_threads";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";
import { addRational, normalizeRational } from "@shing.wong/sure-accounting-model";
import {
  AccountingError,
  createAccountingStore,
  initCoreBook,
  openDriver,
  placeholderFor,
} from "../dist/index.js";
import * as qb from "../dist/quickbooks/index.js";
import { parseBankStatement } from "../dist/bank-import.js";
import { importBankStatement, invoiceAgingReport, resolveBankAccount, resolveControlAccount } from "../dist/subledgers.js";
import { ENGINES, REQUIRE_ALL, withEngine } from "./engine-helpers.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = resolve(HERE, "fixtures/quickbooks");
const IIF = join(FIXTURES, "bayou-hardware-desktop.iif");
const QBO_DIR = join(FIXTURES, "bayou-hardware-qbo-csv");
const ORACLE = JSON.parse(readFileSync(join(FIXTURES, "expected-trial-balance.json"), "utf8"));
const NOW = () => new Date("2026-02-01T00:00:00.000Z");

function tempDir(t, prefix = "sure-qb-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function oracleTrialRows() {
  return ORACLE.accounts.map((account) => ({
    accountPath: account.fullPath,
    debit: account.side === "D" ? account.closingBalance : "0.00",
    credit: account.side === "C" ? account.closingBalance : "0.00",
  }));
}

function expectCode(code) {
  return (error) => error instanceof AccountingError && error.code === code;
}

function assertMoneyEqualsRational(text, value) {
  const normalized = normalizeRational(value);
  const [whole, fraction = ""] = String(text).split(".");
  const scaled = BigInt(`${whole}${fraction.padEnd(2, "0").slice(0, 2)}`);
  assert.equal(normalized.num * 100n, scaled * normalized.denom, `expected ${text}, got ${normalized.num}/${normalized.denom}`);
}

async function queryDebitVolume(driver) {
  const rows = await driver.query(
    "SELECT s.value_num, s.value_denom FROM splits s JOIN transactions t ON t.id = s.tx_id WHERE t.status = 'posted'",
  );
  let total = { num: 0n, denom: 1n };
  for (const row of rows) {
    const value = normalizeRational({
      num: BigInt(row.value_num),
      denom: BigInt(row.value_denom),
    });
    if (value.num > 0n) total = addRational(total, value);
  }
  return total;
}

function ph(driver, index) {
  return placeholderFor(driver, index);
}

async function countRows(driver, table, clause = "", params = []) {
  const rows = await driver.query(`SELECT COUNT(*) AS cnt FROM ${table}${clause ? ` WHERE ${clause}` : ""}`, params);
  return Number(rows[0]?.cnt ?? 0);
}

function parseMoneyText(text) {
  let value = String(text ?? "").trim();
  const negative = value.startsWith("-");
  if (negative || value.startsWith("+")) value = value.slice(1);
  const [whole, fraction = ""] = value.split(".");
  if (!/^\d+$/.test(whole || "0") || !/^\d{0,2}$/.test(fraction)) {
    throw new Error(`invalid money text: ${text}`);
  }
  let cents = BigInt(whole || "0") * 100n + BigInt(fraction.padEnd(2, "0"));
  if (negative) cents = -cents;
  return normalizeRational({ num: cents, denom: 100n });
}

function rationalKey(value) {
  const normalized = normalizeRational(value);
  return `${normalized.num}/${normalized.denom}`;
}

function shiftMoney(text, deltaCents) {
  const base = parseMoneyText(text);
  const cents = (base.num * 100n) / base.denom;
  const shifted = cents + BigInt(deltaCents);
  const negative = shifted < 0n;
  const absolute = negative ? -shifted : shifted;
  return `${negative ? "-" : ""}${absolute / 100n}.${(absolute % 100n).toString().padStart(2, "0")}`;
}

function adjustedOracleRows(deltas = {}) {
  return ORACLE.accounts.map((account) => {
    let debit = account.side === "D" ? account.closingBalance : "0.00";
    let credit = account.side === "C" ? account.closingBalance : "0.00";
    const delta = deltas[account.fullPath] ?? {};
    if (delta.debitDeltaCents) debit = shiftMoney(debit, delta.debitDeltaCents);
    if (delta.creditDeltaCents) credit = shiftMoney(credit, delta.creditDeltaCents);
    return { accountPath: account.fullPath, debit, credit };
  });
}

function parseJsonField(value) {
  return typeof value === "string" ? JSON.parse(value) : value;
}

function csvText(rows) {
  return `${rows.map((row) => row.map((cell) => String(cell ?? "")).join(",")).join("\n")}\n`;
}

async function accountPathMapForBook(driver, companyId, bookId) {
  const rows = await driver.query(
    `SELECT id, name, parent_id FROM accounts WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)}`,
    [companyId, bookId],
  );
  const byId = new Map(rows.map((row) => [String(row.id), row]));
  const cache = new Map();
  const pathFor = (id, guard = new Set()) => {
    if (cache.has(id)) return cache.get(id);
    if (guard.has(id)) return "";
    guard.add(id);
    const row = byId.get(id);
    if (!row) return "";
    const parentId = row.parent_id == null ? null : String(row.parent_id);
    const parent = parentId ? pathFor(parentId, guard) : "";
    const value = parent ? `${parent}:${String(row.name)}` : String(row.name);
    cache.set(id, value);
    return value;
  };
  const out = new Map();
  for (const row of rows) out.set(String(row.id), pathFor(String(row.id)));
  return out;
}

function oracleDateToIso(raw) {
  const value = String(raw).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(value);
  if (!match) throw new Error(`bad oracle date ${raw}`);
  const year = match[3].length === 2 ? `20${match[3]}` : match[3];
  return `${year}-${match[1].padStart(2, "0")}-${match[2].padStart(2, "0")}`;
}

async function assertTransactionsMatchOracle(driver, companyId, bookId) {
  const pathMap = await accountPathMapForBook(driver, companyId, bookId);
  const txRows = await driver.query(
    `SELECT id, num, post_date, description FROM transactions WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND status = 'posted'`,
    [companyId, bookId],
  );
  assert.equal(txRows.length, ORACLE.transactions.length);
  for (const expected of ORACLE.transactions) {
    const matches = txRows.filter((row) => String(row.num) === expected.num);
    assert.equal(matches.length, 1, `expected one transaction for ${expected.num}`);
    const tx = matches[0];
    assert.equal(String(tx.post_date), oracleDateToIso(expected.date), `${expected.num} date`);
    assert.equal(String(tx.description ?? ""), expected.description, `${expected.num} description`);
    const splitRows = await driver.query(
      `SELECT account_id, value_num, value_denom FROM splits WHERE tx_id = ${ph(driver, 1)}`,
      [String(tx.id)],
    );
    const actual = new Map();
    for (const split of splitRows) {
      const accountPath = pathMap.get(String(split.account_id)) ?? String(split.account_id);
      const value = normalizeRational({
        num: BigInt(split.value_num),
        denom: BigInt(split.value_denom),
      });
      actual.set(accountPath, addRational(actual.get(accountPath) ?? { num: 0n, denom: 1n }, value));
    }
    const expectedPostings = new Map(
      expected.postings.map((posting) => [posting.account, parseMoneyText(posting.amount)]),
    );
    assert.deepEqual(
      [...actual.keys()].sort(),
      [...expectedPostings.keys()].sort(),
      `${expected.num} posting accounts`,
    );
    for (const [account, value] of expectedPostings) {
      assert.equal(rationalKey(actual.get(account)), rationalKey(value), `${expected.num} ${account}`);
    }
  }
}

async function tableCounts(driver, tables) {
  const out = {};
  for (const table of tables) {
    try {
      out[table] = await countRows(driver, table);
    } catch {
      out[table] = null;
    }
  }
  return out;
}

function qboZipBytes() {
  const files = [
    "chart-of-accounts.csv",
    "customers.csv",
    "vendors.csv",
    "journal.csv",
    "invoices.csv",
    "bills.csv",
    "trial-balance.csv",
  ];
  const entries = files.map((name) => ({ name, data: readFileSync(join(QBO_DIR, name)) }));
  entries.unshift({
    name: "manifest.json",
    data: JSON.stringify({
      schemaVersion: 1,
      compatibilityProfile: "sure_qbo_archive_v1",
      generatedAt: "2026-02-01T00:00:00.000Z",
      files,
    }),
  });
  return qb.createZipArchive(entries);
}

function simpleIif({
  accounts = [
    ["Checking", "BANK", "1000"],
    ["Sales", "INC", "4000"],
  ],
  transactions = [
    { id: "1", date: "02/01/2026", num: "T-1", description: "Sale", splits: [["Checking", "10.00"], ["Sales", "-10.00"]] },
  ],
  omitTrnsId = false,
} = {}) {
  const lines = ["!ACCNT\tNAME\tACCNTTYPE\tACCNUM\tDESC\tHIDDEN"];
  for (const [name, type, code] of accounts) lines.push(`ACCNT\t${name}\t${type}\t${code}\t\tN`);
  lines.push("!CUST\tNAME\tCOMPANYNAME\tEMAIL\tPHONE1\tBADDR1");
  lines.push("!VEND\tNAME\tCOMPANYNAME\tEMAIL\tPHONE1\tADDR1");
  lines.push("!INVITEM\tNAME\tINVITEMTYPE\tDESC\tACCNT\tASSETACCNT\tCOGSACCNT");
  lines.push("!TRNS\tTRNSID\tTRNSTYPE\tDATE\tACCNT\tNAME\tAMOUNT\tDOCNUM\tMEMO\tCLEAR");
  lines.push("!SPL\tSPLID\tTRNSTYPE\tDATE\tACCNT\tNAME\tAMOUNT\tDOCNUM\tMEMO\tCLEAR");
  lines.push("!ENDTRNS");
  for (const tx of transactions) {
    const first = tx.splits[0];
    const idField = omitTrnsId ? "" : tx.id ?? "";
    lines.push(`TRNS\t${idField}\tGENERAL JOURNAL\t${tx.date}\t${first[0]}\t\t${first[1]}\t${tx.num ?? ""}\t${tx.description ?? ""}\tN`);
    for (let index = 1; index < tx.splits.length; index += 1) {
      const split = tx.splits[index];
      lines.push(`SPL\t${tx.id ?? ""}-${index}\tGENERAL JOURNAL\t${tx.date}\t${split[0]}\t\t${split[1]}\t${tx.num ?? ""}\t${tx.description ?? ""}\tN`);
    }
    lines.push("ENDTRNS");
  }
  return `${lines.join("\n")}\n`;
}

function pgSecondDriverConfig(schema) {
  const url = process.env.SURE_ACCOUNTING_TEST_PGURL ?? process.env.PGURL ?? process.env.DATABASE_URL;
  if (url) {
    return { engine: "postgres", connectionString: url, pg: { options: `-c search_path=${schema}` } };
  }
  if (process.env.PGHOST || process.env.PGUSER || process.env.PGDATABASE) {
    return {
      engine: "postgres",
      pg: {
        host: process.env.PGHOST ?? "localhost",
        port: Number(process.env.PGPORT ?? "5432"),
        database: process.env.PGDATABASE ?? "postgres",
        ...(process.env.PGUSER ? { user: process.env.PGUSER } : {}),
        ...(process.env.PGPASSWORD ? { password: process.env.PGPASSWORD } : {}),
        options: `-c search_path=${schema}`,
      },
    };
  }
  return null;
}

async function openSecondConnection(engine, info) {
  if (engine === "postgres") {
    const config = pgSecondDriverConfig(info.schema);
    if (!config) throw new Error("PostgreSQL requires PGURL/PG* env for independent connections");
    return openDriver(config);
  }
  return openDriver({ engine, path: info.path });
}

async function insertMetadataSlot(driver, { companyId, objType, objId, slotKey, json }) {
  const values = [
    `slot-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    companyId,
    objType,
    objId,
    slotKey,
    "json",
    null,
    null,
    null,
    null,
    JSON.stringify(json),
    null,
  ];
  const marks = values.map((_, index) => ph(driver, index + 1)).join(", ");
  await driver.execute(
    `INSERT INTO metadata_slots (id, company_id, obj_type, obj_id, slot_key, slot_type, int_val, num_val, denom_val, string_val, json_val, guid_val) VALUES (${marks})`,
    values,
  );
}

test("QuickBooks ZIP security rejection matrix and directory-entry safety", async () => {
  const good = qb.createZipArchive([{ name: "a.csv", data: "hello" }]);
  const parsed = await qb.readZipArchive(good);
  assert.equal(Buffer.from(parsed.get("a.csv")).toString("utf8"), "hello");
  const deflated = qb.createZipArchive([{ name: "b.csv", data: "deflated-content-".repeat(20), method: 8 }]);
  const parsedDeflated = await qb.readZipArchive(deflated);
  assert.equal(Buffer.from(parsedDeflated.get("b.csv")).toString("utf8"), "deflated-content-".repeat(20));
  const withDir = qb.createZipArchive([
    { name: "folder/", data: "", externalAttr: (0o040000 << 16) >>> 0 },
    { name: "a.csv", data: "ok" },
  ]);
  const parsedDir = await qb.readZipArchive(withDir);
  assert.deepEqual([...parsedDir.keys()], ["a.csv"]);

  const cases = [
    ["bit0 encryption", () => qb.createZipArchive([{ name: "a.csv", data: "x", flags: 0x0001 }])],
    ["bit3 data descriptor", () => qb.createZipArchive([{ name: "a.csv", data: "x", flags: 0x0008 }])],
    ["unsupported method", () => qb.createZipArchive([{ name: "a.csv", data: "x", method: 99 }])],
    ["ZIP64 entry", () => qb.createZipArchive([{ name: "a.csv", data: "x", centralCompressedSize: 0xffffffff }])],
    ["multi-disk", () => qb.createZipArchive([{ name: "a.csv", data: "x" }], { diskNumber: 1 })],
    ["duplicate normalized filename", () => qb.createZipArchive([{ name: "a.csv", data: "x" }, { name: "A.csv", data: "y" }])],
    ["local/central mismatch", () => qb.createZipArchive([{ name: "a.csv", data: "x", localName: "b.csv" }])],
    ["symlink", () => qb.createZipArchive([{ name: "a.csv", data: "x", externalAttr: (0o120777 << 16) >>> 0 }])],
    ["path traversal", () => qb.createZipArchive([{ name: "../evil.csv", data: "x" }])],
    ["absolute path", () => qb.createZipArchive([{ name: "/evil.csv", data: "x" }])],
    ["trailing garbage", () => Buffer.concat([Buffer.from(good), Buffer.from([0])])],
    ["CRC mismatch", () => qb.createZipArchive([{ name: "a.csv", data: "x", crc: 1 }])],
    [
      "streaming zip bomb",
      () => {
        const compressed = deflateRawSync(Buffer.alloc(5 * 1024 * 1024, 0));
        return qb.createZipArchive([
          { name: "bomb.csv", data: new Uint8Array(1024), method: 8, compressedData: compressed, uncompressedSize: 1024 },
        ]);
      },
    ],
  ];
  for (const [label, build] of cases) {
    await assert.rejects(
      async () => qb.readZipArchive(build()),
      expectCode("E_IMPORT_INVALID"),
      label,
    );
  }
});

for (const engine of ENGINES) {
  test(`${engine}: Bayou .IIF import preserves accounts, contacts, transactions and replay semantics`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      const init = await initCoreBook(driver, { modules: ["auth", "subledgers"], companyId: "bayou", bookName: "Bayou" });
      const result = await qb.importQuickBooks(driver, {
        path: IIF,
        companyId: init.companyId,
        bookId: init.bookId,
        now: NOW,
      });
      assert.equal(result.accountsCreated, 19);
      assert.equal(result.customersCreated, 4);
      assert.equal(result.vendorsCreated, 3);
      assert.equal(result.transactionsCreated, 12);
      assert.equal(result.reconciliation.journalBalance, "PASS");
      assert.equal(result.reconciliation.trialBalance, "NOT_CHECKED");
      assert.equal(result.reconciliation.accountsReceivable, "NOT_CHECKED");
      assert.equal(result.reconciliation.accountsPayable, "NOT_CHECKED");
      assert.equal(result.reconciliation.sourceCompleteness, "PASS");
      await assertTransactionsMatchOracle(driver, init.companyId, init.bookId);

      const accounts = await driver.query(
        `SELECT id, code, name, account_type, parent_id FROM accounts WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)}`,
        [init.companyId, init.bookId],
      );
      assert.equal(accounts.length, 19);
      const byCode = new Map(accounts.map((row) => [String(row.code), row]));
      assert.equal(byCode.get("1000").account_type, "BANK");
      assert.equal(byCode.get("1100").account_type, "RECEIVABLE");
      assert.equal(byCode.get("2000").account_type, "PAYABLE");
      assert.equal(byCode.get("2100").account_type, "CREDIT");
      assert.equal(byCode.get("5100").name, "Materials");
      assert.equal(byCode.get("5100").parent_id, byCode.get("5000").id);
      assert.equal(byCode.get("6310").name, "Electricity");
      assert.equal(byCode.get("6310").parent_id, byCode.get("6300").id);

      const store = createAccountingStore(driver);
      const bank = await resolveBankAccount(driver, store, { companyId: init.companyId, bookId: init.bookId }, init.baseCurrencyId);
      assert.equal(String(bank.code), "1000");
      const ar = await resolveControlAccount(driver, { companyId: init.companyId, bookId: init.bookId }, "invoice", init.baseCurrencyId);
      const ap = await resolveControlAccount(driver, { companyId: init.companyId, bookId: init.bookId }, "bill", init.baseCurrencyId);
      assert.equal(String(ar.code), "1100");
      assert.equal(String(ap.code), "2000");

      const tb = await store.trialBalanceReport({ bookId: init.bookId, companyId: init.companyId, includeZero: true });
      assert.equal(tb.totalDebit.num, 95243n);
      assert.equal(tb.totalDebit.denom, 2n);
      assert.equal(tb.totalCredit.num, 95243n);
      assert.equal(tb.totalCredit.denom, 2n);
      assert.equal(tb.accounts.length, 19);
      for (const expected of ORACLE.accounts) {
        const actual = tb.accounts.find((entry) => entry.code === expected.code);
        assert.ok(actual, `missing account ${expected.code}`);
        const normalSideValue =
          expected.side === "C"
            ? { num: -actual.value.num, denom: actual.value.denom }
            : actual.value;
        assertMoneyEqualsRational(expected.closingBalance, normalSideValue);
      }
      assertMoneyEqualsRational(ORACLE.totalTransactionDebitVolume, await queryDebitVolume(driver));
      assert.equal(await countRows(driver, "transactions"), 12);
      assert.equal(await countRows(driver, "customers"), 4);
      assert.equal(await countRows(driver, "vendors"), 3);
      const auditRows = await driver.query(
        `SELECT event_type, summary_json FROM audit_events WHERE company_id = ${ph(driver, 1)} AND event_type = 'quickbooks.import'`,
        [init.companyId],
      );
      assert.equal(auditRows.length, 1);
      const rawSummary = auditRows[0].summary_json;
      const summary = typeof rawSummary === "string" ? JSON.parse(rawSummary) : rawSummary;
      assert.equal(summary.bookId, init.bookId);
      assert.equal(summary.reconciliation.journalBalance, "PASS");
      const provenanceCount = await countRows(
        driver,
        "metadata_slots",
        `company_id = ${ph(driver, 1)} AND obj_type = 'migration_provenance'`,
        [init.companyId],
      );
      assert.equal(provenanceCount, 19 + 4 + 3 + 12);

      const explicitRef = {
        ...ORACLE.trialBalanceReference,
        rows: oracleTrialRows(),
      };
      const init2 = await initCoreBook(driver, { modules: ["auth", "subledgers"], companyId: "bayou-ref", bookName: "Bayou Ref" });
      const withL2 = await qb.importQuickBooks(driver, {
        path: IIF,
        companyId: init2.companyId,
        bookId: init2.bookId,
        trialBalanceReference: explicitRef,
        now: NOW,
      });
      assert.equal(withL2.reconciliation.trialBalance, "PASS");
      assert.equal(withL2.reconciliation.accountsReceivable, "NOT_CHECKED");
      assert.equal(withL2.reconciliation.accountsPayable, "NOT_CHECKED");

      const replay = await qb.importQuickBooks(driver, {
        path: IIF,
        companyId: init.companyId,
        bookId: init.bookId,
        now: NOW,
      });
      assert.equal(replay.transactionsCreated, 0);
      assert.equal(replay.transactionsSkipped, 12);
      assert.equal(replay.transactionsSkipped, 12);
      assert.equal(replay.accountsMatched, 19);
      assert.equal(replay.customersMatched, 4);
      assert.equal(replay.vendorsMatched, 3);
      assert.equal(replay.reconciliation.sourceCompleteness, "PASS");
      assert.equal(await countRows(driver, "transactions", `book_id = ${ph(driver, 1)}`, [init.bookId]), 12);

      const dir = tempDir(t);
      const modified = join(dir, "bayou-hardware-desktop.iif");
      const original = readFileSync(IIF, "utf8");
      const changed = original
        .replace(
          "TRNS\t3\tINVOICE\t01/08/2026\tAccounts Receivable\tPelican Builders LLC\t1090.00\t1001\tInvoice 1001 hardware order\tN",
          "TRNS\t3\tINVOICE\t01/08/2026\tAccounts Receivable\tPelican Builders LLC\t1100.00\t1001\tInvoice 1001 hardware order\tN",
        )
        .replace(
          "SPL\t3-1\tINVOICE\t01/08/2026\tHardware Sales\tPelican Builders LLC\t-1000.00\t1001\tInvoice 1001 hardware order\tN",
          "SPL\t3-1\tINVOICE\t01/08/2026\tHardware Sales\tPelican Builders LLC\t-1010.00\t1001\tInvoice 1001 hardware order\tN",
        );
      assert.notEqual(changed, original);
      writeFileSync(modified, changed, "utf8");
      await assert.rejects(
        () =>
          qb.importQuickBooks(driver, {
            path: modified,
            companyId: init.companyId,
            bookId: init.bookId,
            now: NOW,
          }),
        (error) =>
          error instanceof AccountingError &&
          error.code === "E_CONFLICT" &&
          error.details?.reason === "source_identity_content_mismatch" &&
          Boolean(error.details?.existingTransactionId),
      );
      assert.equal(await countRows(driver, "transactions", `book_id = ${ph(driver, 1)}`, [init.bookId]), 12);
    });
  });

  test(`${engine}: QBO CSV/ZIP bundle reconciles L1-L4, subledgers, export round-trip and read-only export`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      const init = await initCoreBook(driver, { modules: ["auth", "subledgers"], companyId: "qbo-co", bookName: "QBO" });
      const result = await qb.importQuickBooks(driver, {
        path: QBO_DIR,
        companyId: init.companyId,
        bookId: init.bookId,
        now: NOW,
      });
      assert.equal(result.format, "qbo-dir");
      assert.equal(result.accountsCreated, 19);
      assert.equal(result.customersCreated, 4);
      assert.equal(result.vendorsCreated, 3);
      assert.equal(result.transactionsCreated, 12);
      assert.equal(result.invoicesImported, 2);
      assert.equal(result.billsImported, 1);
      assert.equal(result.creditNotesImported, 1);
      assert.equal(result.invoicePaymentsImported, 2);
      assert.deepEqual(result.reconciliation, {
        journalBalance: "PASS",
        trialBalance: "PASS",
        accountsReceivable: "PASS",
        accountsPayable: "PASS",
        sourceCompleteness: "PASS",
      });
      assert.equal(result.persistedProvenanceCount, 44);
      assert.equal(await countRows(driver, "transactions"), 12);
      await assertTransactionsMatchOracle(driver, init.companyId, init.bookId);

      const ar = await invoiceAgingReport(driver, {
        companyId: init.companyId,
        bookId: init.bookId,
        asOf: "2026-01-31",
        docType: "invoice",
      });
      const ap = await invoiceAgingReport(driver, {
        companyId: init.companyId,
        bookId: init.bookId,
        asOf: "2026-01-31",
        docType: "bill",
      });
      assert.equal(ar.totals.outstanding.num, 436n);
      assert.equal(ar.totals.outstanding.denom, 1n);
      assert.equal(ap.totals.outstanding.num, 850n);
      assert.equal(ap.totals.outstanding.denom, 1n);
      const store = createAccountingStore(driver);
      const bank = await resolveBankAccount(driver, store, { companyId: init.companyId, bookId: init.bookId }, init.baseCurrencyId);
      const arControl = await resolveControlAccount(driver, { companyId: init.companyId, bookId: init.bookId }, "invoice", init.baseCurrencyId);
      const apControl = await resolveControlAccount(driver, { companyId: init.companyId, bookId: init.bookId }, "bill", init.baseCurrencyId);
      assert.equal(String(bank.code), "1000");
      assert.equal(String(arControl.code), "1100");
      assert.equal(String(apControl.code), "2000");
      const auditRows = await countRows(
        driver,
        "audit_events",
        `company_id = ${ph(driver, 1)} AND event_type = 'quickbooks.import'`,
        [init.companyId],
      );
      assert.equal(auditRows, 1);
      const provenanceRows = await countRows(
        driver,
        "metadata_slots",
        `company_id = ${ph(driver, 1)} AND obj_type = 'migration_provenance'`,
        [init.companyId],
      );
      assert.equal(provenanceRows, 44);
      const previewByPath = new Map(result.trialBalancePreview.map((row) => [row.fullPath, row]));
      for (const expected of ORACLE.accounts) {
        const row = previewByPath.get(expected.fullPath);
        assert.ok(row, `missing preview row ${expected.fullPath}`);
        if (expected.side === "D") {
          assertMoneyEqualsRational(expected.closingBalance, { num: BigInt(row.debit.num), denom: BigInt(row.debit.denom) });
        } else if (expected.side === "C") {
          assertMoneyEqualsRational(expected.closingBalance, { num: BigInt(row.credit.num), denom: BigInt(row.credit.denom) });
        } else {
          assert.equal(BigInt(row.balance.num), 0n);
        }
      }
      assertMoneyEqualsRational(ORACLE.totalTransactionDebitVolume, await queryDebitVolume(driver));

      // Exact replay of the same QBO bundle skips without duplicating transactions or subledger rows.
      const qboReplay = await qb.importQuickBooks(driver, {
        path: QBO_DIR,
        companyId: init.companyId,
        bookId: init.bookId,
        now: NOW,
      });
      assert.equal(qboReplay.transactionsCreated, 0);
      assert.equal(qboReplay.transactionsSkipped, 12);
      assert.equal(qboReplay.invoicesImported, 0);
      assert.equal(qboReplay.billsImported, 0);
      assert.equal(qboReplay.reconciliation.trialBalance, "PASS");
      assert.equal(qboReplay.reconciliation.accountsReceivable, "PASS");
      assert.equal(qboReplay.reconciliation.sourceCompleteness, "PASS");
      assert.equal(await countRows(driver, "transactions", `book_id = ${ph(driver, 1)}`, [init.bookId]), 12);
      const replayProvenance = await countRows(
        driver,
        "metadata_slots",
        `company_id = ${ph(driver, 1)} AND obj_type = 'migration_provenance'`,
        [init.companyId],
      );
      assert.equal(replayProvenance, 44);

      // ZIP bundle import into a second book.
      const initZip = await initCoreBook(driver, { modules: ["auth", "subledgers"], companyId: "qbo-zip-co", bookName: "QBO Zip" });
      const zipResult = await qb.importQuickBooks(driver, {
        format: "qbo-zip",
        filename: "bayou.zip",
        bytes: qboZipBytes(),
        companyId: initZip.companyId,
        bookId: initZip.bookId,
        now: NOW,
      });
      assert.equal(zipResult.format, "qbo-zip");
      assert.equal(zipResult.reconciliation.trialBalance, "PASS");
      assert.equal(zipResult.reconciliation.accountsReceivable, "PASS");
      assert.equal(zipResult.reconciliation.accountsPayable, "PASS");
      await assertTransactionsMatchOracle(driver, initZip.companyId, initZip.bookId);
      const zipAr = await invoiceAgingReport(driver, {
        companyId: initZip.companyId,
        bookId: initZip.bookId,
        asOf: "2026-01-31",
        docType: "invoice",
      });
      assert.equal(zipAr.totals.outstanding.num, 436n);

      // Export is strictly read-only.
      const before = await tableCounts(driver, [
        "accounts",
        "transactions",
        "invoices",
        "invoice_payments",
        "metadata_slots",
        "audit_events",
      ]);
      const exportedIif = await qb.exportQuickBooks(driver, {
        companyId: init.companyId,
        bookId: init.bookId,
        format: "iif",
        now: NOW,
      });
      assert.equal(exportedIif.compatibilityProfile, "qb_desktop_iif_v1");
      assert.equal(exportedIif.accounts, 19);
      assert.equal(exportedIif.transactions, 12);
      assert.equal(exportedIif.customers, 4);
      assert.equal(exportedIif.vendors, 3);
      await assert.rejects(
        () =>
          qb.exportQuickBooks(driver, {
            companyId: init.companyId,
            bookId: init.bookId,
            format: "iif",
            includeNonPosted: true,
          }),
        expectCode("E_CLI_ARGS"),
      );
      const exportedZip = await qb.exportQuickBooks(driver, {
        companyId: init.companyId,
        bookId: init.bookId,
        format: "qbo-zip",
        asOfDate: "2026-01-31",
        now: NOW,
      });
      assert.equal(exportedZip.compatibilityProfile, "sure_qbo_archive_v1");
      assert.ok(exportedZip.bytes && exportedZip.bytes.length > 0);
      assert.ok(exportedIif.content.includes("ACCNT\tCost of Goods Sold:Materials\tCOGS\t"));
      assert.ok(exportedIif.content.includes("ACCNT\tOperating Expenses:Rent\tEXP\t"));
      assert.ok(exportedIif.content.includes("ACCNT\tOperating Expenses:Utilities:Electricity\tEXP\t"));
      const exportedChart = Buffer.from(exportedZip.files["chart-of-accounts.csv"]).toString("utf8");
      assert.ok(exportedChart.includes("Cost of Goods Sold:Materials,5100,COGS,"));
      assert.ok(exportedChart.includes("Operating Expenses:Rent,6100,EXP,"));
      assert.ok(exportedChart.includes("Operating Expenses:Utilities:Electricity,6310,EXP,"));
      assert.deepEqual(
        await tableCounts(driver, [
          "accounts",
          "transactions",
          "invoices",
          "invoice_payments",
          "metadata_slots",
          "audit_events",
        ]),
        before,
      );

      // IIF round-trip into a fresh book.
      const initIifRound = await initCoreBook(driver, { modules: ["auth", "subledgers"], companyId: "rt-iif", bookName: "RT IIF" });
      const iifRound = await qb.importQuickBooks(driver, {
        format: "iif",
        filename: "export.iif",
        content: exportedIif.content,
        companyId: initIifRound.companyId,
        bookId: initIifRound.bookId,
        now: NOW,
      });
      assert.equal(iifRound.accountsCreated, 19);
      assert.equal(iifRound.transactionsCreated, 12);
      assert.equal(iifRound.reconciliation.journalBalance, "PASS");
      assert.equal(iifRound.reconciliation.sourceCompleteness, "PASS");
      const roundStore = createAccountingStore(driver);
      const roundTb = await roundStore.trialBalanceReport({
        bookId: initIifRound.bookId,
        companyId: initIifRound.companyId,
        includeZero: true,
      });
      assert.equal(roundTb.totalDebit.num, 95243n);
      assert.equal(roundTb.totalDebit.denom, 2n);
      assert.equal(roundTb.totalCredit.num, 95243n);
      assert.equal(roundTb.totalCredit.denom, 2n);

      // qbo-zip round-trip into a fresh book.
      const initZipRound = await initCoreBook(driver, { modules: ["auth", "subledgers"], companyId: "rt-zip", bookName: "RT ZIP" });
      const zipRound = await qb.importQuickBooks(driver, {
        format: "qbo-zip",
        filename: "export.zip",
        bytes: exportedZip.bytes,
        companyId: initZipRound.companyId,
        bookId: initZipRound.bookId,
        now: NOW,
      });
      assert.equal(zipRound.reconciliation.trialBalance, "PASS");
      assert.equal(zipRound.reconciliation.accountsReceivable, "PASS");
      assert.equal(zipRound.reconciliation.accountsPayable, "PASS");
      const zipRoundAr = await invoiceAgingReport(driver, {
        companyId: initZipRound.companyId,
        bookId: initZipRound.bookId,
        asOf: "2026-01-31",
        docType: "invoice",
      });
      assert.equal(zipRoundAr.totals.outstanding.num, 436n);
      assert.equal(await countRows(driver, "transactions", `book_id = ${ph(driver, 1)}`, [initZipRound.bookId]), 12);

      // Payment count uses actual invoice_payments rows even when reference is NULL.
      const paymentIdRow = await driver.query(
        `SELECT id FROM invoice_payments WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} ORDER BY id LIMIT 1`,
        [init.companyId, init.bookId],
      );
      await driver.execute(
        `UPDATE invoice_payments SET reference = NULL WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)}`,
        [String(paymentIdRow[0].id), init.companyId],
      );
      const paymentCountExport = await qb.exportQuickBooks(driver, {
        companyId: init.companyId,
        bookId: init.bookId,
        format: "qbo-bills",
        now: NOW,
      });
      assert.equal(paymentCountExport.payments, 2);

      // CSV formula-injection neutralization: text receives a quote, numeric columns do not.
      const firstCustomer = await driver.query(
        `SELECT id FROM customers WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} ORDER BY name LIMIT 1`,
        [init.companyId, init.bookId],
      );
      await driver.execute(
        `UPDATE customers SET name = ${ph(driver, 1)} WHERE id = ${ph(driver, 2)} AND company_id = ${ph(driver, 3)}`,
        ["=EVIL()", String(firstCustomer[0].id), init.companyId],
      );
      const injected = await qb.exportQuickBooks(driver, {
        companyId: init.companyId,
        bookId: init.bookId,
        format: "qbo-zip",
        asOfDate: "2026-01-31",
        now: NOW,
      });
      const entries = await qb.readZipArchive(injected.bytes);
      const customersCsv = Buffer.from(entries.get("customers.csv")).toString("utf8");
      assert.ok(customersCsv.includes("'=EVIL()"), "formula-leading customer name must be neutralized");
      const trialCsv = Buffer.from(entries.get("trial-balance.csv")).toString("utf8");
      assert.ok(trialCsv.includes("23558.09"), "numeric amount columns must remain unchanged");
    });
  });

  test(`${engine}: core-only database probes catalogs safely and reports L3 NOT_CHECKED`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      for (const [label, source, options] of [
        ["iif", IIF, {}],
        ["qbo", QBO_DIR, {}],
      ]) {
        const init = await initCoreBook(driver, {
          modules: [],
          companyId: `core-${label}`,
          bookName: `Core ${label}`,
        });
        const result = await qb.importQuickBooks(driver, {
          path: source,
          companyId: init.companyId,
          bookId: init.bookId,
          now: NOW,
          ...options,
        });
        assert.equal(result.reconciliation.accountsReceivable, "NOT_CHECKED", `${label} AR`);
        assert.equal(result.reconciliation.accountsPayable, "NOT_CHECKED", `${label} AP`);
        assert.equal(result.transactionsCreated, 12, `${label} transactions`);
        assert.equal(result.accountsCreated, 19, `${label} accounts`);
        assert.equal(result.customersCreated, 0, `${label} customers skipped`);
        assert.equal(result.invoicesImported, 0, `${label} invoices skipped`);
        assert.ok(result.warnings.length > 0);
        assert.equal(await countRows(driver, "transactions", `book_id = ${ph(driver, 1)}`, [init.bookId]), 12);
      }
    });
  });

  test(`${engine}: L2 cutoff, basis/currency mismatch, malformed inputs, implicit hierarchy and encoding`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      // Copy fixture directory and add a post-asOfDate Feb transaction.
      const dir = tempDir(t);
      const copy = join(dir, "qbo-copy");
      cpSync(QBO_DIR, copy, { recursive: true });
      const journalPath = join(copy, "journal.csv");
      appendFileSync(
        journalPath,
        "13,02/01/2026,GENERAL JOURNAL,FEB-1,,February sale,Checking,100.00,\n,,,,,February sale,Hardware Sales,,100.00\n",
        "utf8",
      );
      const init = await initCoreBook(driver, { modules: ["auth", "subledgers"], companyId: "cutoff", bookName: "Cutoff" });
      const result = await qb.importQuickBooks(driver, {
        path: copy,
        companyId: init.companyId,
        bookId: init.bookId,
        now: NOW,
      });
      assert.equal(result.reconciliation.trialBalance, "PASS");
      assert.equal(result.excludedAfterAsOfCount, 1);
      assert.equal(result.includedPreExistingBookActivity, false);
      assert.equal(result.transactionsCreated, 13);
      assert.equal(await countRows(driver, "transactions", `book_id = ${ph(driver, 1)}`, [init.bookId]), 13);

      const initCoverage = await initCoreBook(driver, { modules: ["auth", "subledgers"], companyId: "cover", bookName: "Coverage" });
      await assert.rejects(
        () =>
          qb.importQuickBooks(driver, {
            path: copy,
            companyId: initCoverage.companyId,
            bookId: initCoverage.bookId,
            requireFullPeriodCoverage: true,
            now: NOW,
          }),
        expectCode("E_IMPORT_INVALID"),
      );

      const initCash = await initCoreBook(driver, { modules: ["auth", "subledgers"], companyId: "cash", bookName: "Cash" });
      await assert.rejects(
        () =>
          qb.importQuickBooks(driver, {
            path: QBO_DIR,
            companyId: initCash.companyId,
            bookId: initCash.bookId,
            trialBalanceReference: { accountingBasis: "cash" },
            now: NOW,
          }),
        expectCode("E_IMPORT_INVALID"),
      );
      const initCurrency = await initCoreBook(driver, { modules: ["auth", "subledgers"], companyId: "curr", bookName: "Curr" });
      await assert.rejects(
        () =>
          qb.importQuickBooks(driver, {
            path: QBO_DIR,
            companyId: initCurrency.companyId,
            bookId: initCurrency.bookId,
            trialBalanceReference: { currency: "EUR" },
            now: NOW,
          }),
        expectCode("E_IMPORT_INVALID"),
      );

      // Implicit hierarchy auto-creates intermediate parents with synthetic provenance.
      const initHier = await initCoreBook(driver, { modules: ["auth", "subledgers"], companyId: "hier", bookName: "Hierarchy" });
      const hier = await qb.importQuickBooks(driver, {
        path: join(FIXTURES, "implicit-hierarchy.iif"),
        companyId: initHier.companyId,
        bookId: initHier.bookId,
        now: NOW,
      });
      assert.equal(hier.accountsCreated, 2);
      assert.equal(hier.implicitParentAccounts, 2);
      assert.equal(hier.transactionsCreated, 1);
      assert.equal(hier.reconciliation.sourceCompleteness, "PASS");
      const parentNames = await driver.query(
        `SELECT name, account_type FROM accounts WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} ORDER BY name`,
        [initHier.companyId, initHier.bookId],
      );
      assert.deepEqual(
        parentNames.map((row) => String(row.name)),
        ["Assets", "Cash", "Income", "Operations"],
      );

      // windows-1252 opt-in vs strict UTF-8 rejection.
      const latinIif = simpleIif({
        transactions: [
          {
            id: "1",
            date: "02/01/2026",
            num: "WIN-1",
            description: "Caf\u00e9 sale",
            splits: [
              ["Checking", "10.00"],
              ["Sales", "-10.00"],
            ],
          },
        ],
      });
      const latinBytes = new Uint8Array(Buffer.from(latinIif, "latin1"));
      const initLatin = await initCoreBook(driver, { modules: ["auth"], companyId: "latin", bookName: "Latin" });
      await assert.rejects(
        () =>
          qb.importQuickBooks(driver, {
            format: "iif",
            filename: "latin.iif",
            bytes: latinBytes,
            companyId: initLatin.companyId,
            bookId: initLatin.bookId,
            now: NOW,
          }),
        expectCode("E_IMPORT_INVALID"),
      );
      const latinOk = await qb.importQuickBooks(driver, {
        format: "iif",
        filename: "latin.iif",
        bytes: latinBytes,
        encoding: "windows-1252",
        companyId: initLatin.companyId,
        bookId: initLatin.bookId,
        now: NOW,
      });
      assert.equal(latinOk.detectedEncoding, "windows-1252");

      // Malformed journal CSV rules.
      const malformed = [
        "Transaction #,Date,Transaction Type,Num,Name,Memo/Description,Account,Debit,Credit\n1,01/01/2026,GJ,N1,,both,Checking,10.00,5.00\n",
        "Transaction #,Date,Transaction Type,Num,Name,Memo/Description,Account,Debit,Credit\n1,01/01/2026,GJ,N1,,negative,Checking,-10.00,\n",
        "Transaction #,Date,Transaction Type,Num,Name,Memo/Description,Account,Debit,Credit\n,,GJ,N1,,orphan,Checking,10.00,\n",
      ];
      for (const content of malformed) {
        assert.throws(
          () => qb.parseQboCsvFile("qbo-journal", new TextEncoder().encode(content)),
          expectCode("E_IMPORT_INVALID"),
        );
      }
      assert.throws(
        () =>
          qb.parseQboCsvFile(
            "qbo-journal",
            new TextEncoder().encode(
              "Transaction #,Date,Transaction Type,Num,Name,Memo/Description,Account,Debit,Credit\n,,GJ,N1,,orphan,Checking,10.00,\n",
            ),
          ),
        (error) =>
          error instanceof AccountingError &&
          error.code === "E_IMPORT_INVALID" &&
          /continuation row/i.test(error.message),
      );
      await assert.rejects(
        () =>
          qb.importQuickBooks(driver, {
            path: join(FIXTURES, "invalid-unbalanced.iif"),
            companyId: initLatin.companyId,
            bookId: initLatin.bookId,
            now: NOW,
          }),
        expectCode("E_IMPORT_INVALID"),
      );
      await assert.rejects(
        () =>
          qb.importQuickBooks(driver, {
            path: join(FIXTURES, "invalid-date.iif"),
            companyId: initLatin.companyId,
            bookId: initLatin.bookId,
            now: NOW,
          }),
        expectCode("E_IMPORT_INVALID"),
      );

      // qbo-dir symlink and unknown-file rejection.
      const symlinkDir = tempDir(t, "sure-qb-symlink-");
      const relDir = join(symlinkDir, "bundle");
      cpSync(QBO_DIR, relDir, { recursive: true });
      const extra = join(symlinkDir, "outside.csv");
      writeFileSync(extra, "Outside,Type\n", "utf8");
      symlinkSync(extra, join(relDir, "extra.csv"));
      const initDir = await initCoreBook(driver, { modules: ["auth"], companyId: "dirbad", bookName: "Dir Bad" });
      await assert.rejects(
        () =>
          qb.importQuickBooks(driver, {
            path: relDir,
            companyId: initDir.companyId,
            bookId: initDir.bookId,
            now: NOW,
          }),
        expectCode("E_IMPORT_INVALID"),
      );
      const unknownDir = tempDir(t, "sure-qb-unknown-");
      const relDir2 = join(unknownDir, "bundle");
      cpSync(QBO_DIR, relDir2, { recursive: true });
      writeFileSync(join(relDir2, "mystery.csv"), "Unknown,Type\n", "utf8");
      await assert.rejects(
        () =>
          qb.importQuickBooks(driver, {
            path: relDir2,
            companyId: initDir.companyId,
            bookId: initDir.bookId,
            now: NOW,
          }),
        expectCode("E_IMPORT_INVALID"),
      );
    });
  });

  test(`${engine}: identity, fingerprint index, cross-format overlap, dry-run purity and stale plan`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      const init = await initCoreBook(driver, { modules: ["auth", "subledgers"], companyId: "ident", bookName: "Identity" });

      // Two identical-content transactions with distinct native IDs in one batch both import.
      const dupIif = simpleIif({
        transactions: [
          { id: "1", date: "02/01/2026", num: "DUP", description: "Same", splits: [["Checking", "10.00"], ["Sales", "-10.00"]] },
          { id: "2", date: "02/01/2026", num: "DUP", description: "Same", splits: [["Checking", "10.00"], ["Sales", "-10.00"]] },
        ],
      });
      const sameBatch = await qb.importQuickBooks(driver, {
        format: "iif",
        filename: "same-batch.iif",
        content: dupIif,
        companyId: init.companyId,
        bookId: init.bookId,
        now: NOW,
      });
      assert.equal(sameBatch.transactionsCreated, 2);
      const matchesRow = await driver.query(
        `SELECT json_val FROM metadata_slots WHERE company_id = ${ph(driver, 1)} AND obj_type = 'migration_fingerprint' AND slot_key = 'migration.matches'`,
        [init.companyId],
      );
      assert.equal(matchesRow.length, 1);
      const rawMatches = matchesRow[0].json_val;
      const matchJson = typeof rawMatches === "string" ? JSON.parse(rawMatches) : rawMatches;
      assert.equal(matchJson.matches.length, 2);

      // Cross-format overlap: IIF then QBO CSV on the same book fails closed.
      const initCross = await initCoreBook(driver, { modules: ["auth", "subledgers"], companyId: "cross", bookName: "Cross" });
      await qb.importQuickBooks(driver, {
        path: IIF,
        companyId: initCross.companyId,
        bookId: initCross.bookId,
        now: NOW,
      });
      await assert.rejects(
        () =>
          qb.importQuickBooks(driver, {
            path: QBO_DIR,
            companyId: initCross.companyId,
            bookId: initCross.bookId,
            now: NOW,
          }),
        (error) =>
          error instanceof AccountingError &&
          error.code === "E_CONFLICT" &&
          ["cross_format_overlap", "ambiguous_content_overlap"].includes(error.details?.reason),
      );
      assert.equal(
        await countRows(driver, "transactions", `book_id = ${ph(driver, 1)}`, [initCross.bookId]),
        12,
      );

      // Account code conflict against an existing book account.
      const initConflict = await initCoreBook(driver, { modules: ["auth"], companyId: "acc-conflict", bookName: "ACC" });
      await qb.importQuickBooks(driver, {
        format: "iif",
        filename: "conflict-base.iif",
        content: simpleIif({ accounts: [["Checking", "BANK", "1000"]], transactions: [] }),
        companyId: initConflict.companyId,
        bookId: initConflict.bookId,
        now: NOW,
      });
      await assert.rejects(
        () =>
          qb.importQuickBooks(driver, {
            format: "iif",
            filename: "conflict.iif",
            content: simpleIif({ accounts: [["Checking", "BANK", "9999"]], transactions: [] }),
            companyId: initConflict.companyId,
            bookId: initConflict.bookId,
            now: NOW,
          }),
        (error) =>
          error instanceof AccountingError &&
          error.code === "E_CONFLICT" &&
          error.details?.reason === "account_code_conflict",
      );

      // Deterministic dry-run purity and stale-plan guard.
      const initDry = await initCoreBook(driver, { modules: ["auth", "subledgers"], companyId: "dry", bookName: "Dry" });
      const countsBefore = await tableCounts(driver, ["accounts", "transactions", "metadata_slots", "audit_events"]);
      const dry1 = await qb.importQuickBooks(driver, {
        path: QBO_DIR,
        companyId: initDry.companyId,
        bookId: initDry.bookId,
        dryRun: true,
        now: NOW,
      });
      const dry2 = await qb.importQuickBooks(driver, {
        path: QBO_DIR,
        companyId: initDry.companyId,
        bookId: initDry.bookId,
        dryRun: true,
        now: NOW,
      });
      assert.equal(dry1.planFingerprint, dry2.planFingerprint);
      assert.equal(dry1.transactionsCreated, 12);
      assert.deepEqual(await tableCounts(driver, ["accounts", "transactions", "metadata_slots", "audit_events"]), countsBefore);

      await insertMetadataSlot(driver, {
        companyId: initDry.companyId,
        objType: "migration_test",
        objId: `${initDry.companyId}:${initDry.bookId}:mutation`,
        slotKey: "migration.test",
        json: { mutated: true },
      });
      await assert.rejects(
        () =>
          qb.importQuickBooks(driver, {
            path: QBO_DIR,
            companyId: initDry.companyId,
            bookId: initDry.bookId,
            expectedPlanFingerprint: dry1.planFingerprint,
            now: NOW,
          }),
        (error) =>
          error instanceof AccountingError &&
          error.code === "E_CONFLICT" &&
          error.details?.reason === "stale_plan_fingerprint",
      );
      assert.equal(
        await countRows(driver, "transactions", `book_id = ${ph(driver, 1)}`, [initDry.bookId]),
        0,
      );
    });
  });

  test(`${engine}: 999+1 rollback leaves zero persisted rows`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      const init = await initCoreBook(driver, { modules: ["auth"], companyId: "rollback", bookName: "Rollback" });
      const tx = [];
      for (let index = 1; index <= 999; index += 1) {
        tx.push({
          id: String(index),
          date: "02/01/2026",
          num: `T-${index}`,
          description: `Tx ${index}`,
          splits: [
            ["Checking", "1.00"],
            ["Sales", "-1.00"],
          ],
        });
      }
      tx.push({
        id: "1000",
        date: "02/01/2026",
        num: "T-1000",
        description: "Unbalanced",
        splits: [
          ["Checking", "1.00"],
          ["Sales", "-0.99"],
        ],
      });
      await assert.rejects(
        () =>
          qb.importQuickBooks(driver, {
            format: "iif",
            filename: "rollback.iif",
            content: simpleIif({ transactions: tx }),
            companyId: init.companyId,
            bookId: init.bookId,
            now: NOW,
          }),
        expectCode("E_IMPORT_INVALID"),
      );
      assert.equal(await countRows(driver, "accounts", `company_id = ${ph(driver, 1)}`, [init.companyId]), 0);
      assert.equal(await countRows(driver, "transactions", `company_id = ${ph(driver, 1)}`, [init.companyId]), 0);
      assert.equal(await countRows(driver, "metadata_slots", `company_id = ${ph(driver, 1)}`, [init.companyId]), 0);
      assert.equal(await countRows(driver, "audit_events", `company_id = ${ph(driver, 1)}`, [init.companyId]), 0);
    });
  });

  test(`${engine}: independent-connection concurrency serializes same identity and overlap races`, async (t) => {
    await withEngine(engine, t, async (driver, info) => {
      const init = await initCoreBook(driver, { modules: ["auth"], companyId: "race", bookName: "Race" });
      const workerCode = `
        const { parentPort, workerData } = require("node:worker_threads");
        (async () => {
          const { openDriver } = await import(workerData.indexUrl);
          const qb = await import(workerData.quickbooksUrl);
          const driver = await openDriver(workerData.driverOptions);
          try {
            const result = await qb.importQuickBooks(driver, workerData.options);
            parentPort.postMessage({ ok: true, result });
          } finally {
            await driver.close();
          }
        })().catch((error) => parentPort.postMessage({
          ok: false,
          code: error && error.code,
          reason: error && error.details && error.details.reason,
          message: error && error.message,
        }));
      `;
      const indexUrl = new URL("../dist/index.js", import.meta.url).href;
      const quickbooksUrl = new URL("../dist/quickbooks/index.js", import.meta.url).href;
      const driverOptions =
        engine === "postgres"
          ? pgSecondDriverConfig(info.schema)
          : { engine, path: info.path };
      const runWorker = (options) =>
        new Promise((resolvePromise, rejectPromise) => {
          const worker = new Worker(workerCode, { eval: true, workerData: { indexUrl, quickbooksUrl, driverOptions, options } });
          worker.once("message", (message) => {
            worker.terminate().catch(() => {});
            resolvePromise(message);
          });
          worker.once("error", (error) => rejectPromise(error));
        });
      const baseOptions = {
        format: "iif",
        filename: "same.iif",
        content: simpleIif({ omitTrnsId: true }),
        companyId: init.companyId,
        bookId: init.bookId,
        sourceId: "same-source",
      };
      const [first, second] = await Promise.all([
        runWorker({ ...baseOptions, now: null }),
        runWorker({ ...baseOptions, now: null }),
      ]);
      assert.equal(first.ok, true, JSON.stringify(first));
      assert.equal(second.ok, true, JSON.stringify(second));
      const created = (first.result.transactionsCreated ?? 0) + (second.result.transactionsCreated ?? 0);
      const skipped = (first.result.transactionsSkipped ?? 0) + (second.result.transactionsSkipped ?? 0);
      assert.equal(created, 1);
      assert.equal(skipped, 1);
      assert.equal(await countRows(driver, "transactions", `book_id = ${ph(driver, 1)}`, [init.bookId]), 1);

      const initOverlap = await initCoreBook(driver, { modules: ["auth"], companyId: "race-overlap", bookName: "Race Overlap" });
      const overlapBase = {
        format: "iif",
        filename: "overlap.iif",
        content: simpleIif({ omitTrnsId: true }),
        companyId: initOverlap.companyId,
        bookId: initOverlap.bookId,
      };
      const [left, right] = await Promise.all([
        runWorker({ ...overlapBase, sourceId: "source-a" }),
        runWorker({ ...overlapBase, sourceId: "source-b" }),
      ]);
      const outcomes = [left, right];
      assert.equal(outcomes.filter((entry) => entry.ok).length, 1, JSON.stringify(outcomes));
      const failed = outcomes.find((entry) => !entry.ok);
      assert.equal(failed.code, "E_CONFLICT");
      assert.ok(["ambiguous_content_overlap", "cross_format_overlap"].includes(failed.reason));
      assert.equal(await countRows(driver, "transactions", `book_id = ${ph(driver, 1)}`, [initOverlap.bookId]), 1);
    });
  });

  test(`${engine}: .qbo Web Connect bank feed parsing, auto-detection and FITID dedup`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      const qboBytes = readFileSync(join(FIXTURES, "bayou-bank-webconnect.qbo"));
      const parsed = parseBankStatement("qbo", qboBytes);
      assert.equal(parsed.format, "qbo");
      assert.equal(parsed.lines.length, 4);
      assert.equal(parsed.lines[0].amount.num, 105809n);
      assert.equal(parsed.lines[0].amount.denom, 100n);
      assert.equal(parsed.lines[3].fitid, "2026012801");
      assert.equal(parsed.endingBalance.num, 2331259n);
      assert.equal(parsed.endingBalance.denom, 100n);

      const init = await initCoreBook(driver, { modules: ["auth", "subledgers"], companyId: "bank-co", bookName: "Bank" });
      await qb.importQuickBooks(driver, {
        path: QBO_DIR,
        companyId: init.companyId,
        bookId: init.bookId,
        now: NOW,
      });
      const store = createAccountingStore(driver);
      const bank = await resolveBankAccount(driver, store, { companyId: init.companyId, bookId: init.bookId }, init.baseCurrencyId);
      const imported = await importBankStatement(driver, store, {
        companyId: init.companyId,
        bookId: init.bookId,
        accountId: String(bank.id),
        filename: "bayou-bank-webconnect.qbo",
        content: qboBytes,
        importedBy: "tester",
      });
      assert.equal(imported.parsed.format, "qbo");
      assert.equal(imported.parsed.lines.length, 4);
      assert.equal(imported.statement.lines.length, 4);

      const modified = Buffer.from(qboBytes.toString("utf8").replace("Bank deposit DEP-1001", "Bank deposit DEP-1001 changed"), "utf8");
      await assert.rejects(
        () =>
          importBankStatement(driver, store, {
            companyId: init.companyId,
            bookId: init.bookId,
            accountId: String(bank.id),
            filename: "bayou-bank-webconnect-copy.qbo",
            content: modified,
            importedBy: "tester",
          }),
        (error) => error instanceof AccountingError && error.code === "E_CONFLICT" && /FITID/.test(error.message),
      );
    });
  });

  test(`${engine}: mixed-denominator document amounts use exact rational arithmetic`, async (t) => {
    const invoiceHeader = [
      "Invoice No.",
      "Customer",
      "Invoice Date",
      "Due Date",
      "Account",
      "Original Amount",
      "Tax Amount",
      "Applied Payments",
      "Payment Ref",
      "Applied Credits",
      "Credit Ref",
      "Remaining Balance",
      "Status",
      "Memo",
    ];
    const billHeader = [
      "Bill No.",
      "Vendor",
      "Bill Date",
      "Due Date",
      "Account",
      "Original Amount",
      "Tax Amount",
      "Applied Payments",
      "Payment Ref",
      "Applied Credits",
      "Credit Ref",
      "Remaining Balance",
      "Status",
      "Memo",
    ];
    const badInvoice = csvText([
      invoiceHeader,
      ["MIX-BAD", "Customer Co.", "2026-03-01", "2026-04-01", "Sales", "545.00", "0.00", "109.50", "PMT-MIX", "0.00", "", "435.00", "open", "Bad remainder"],
    ]);
    const badBill = csvText([
      billHeader,
      ["MIX-BAD", "Vendor Co.", "2026-03-01", "2026-04-01", "Inventory Asset", "545.00", "0.00", "109.50", "BPMT-MIX", "0.00", "", "435.00", "open", "Bad remainder"],
    ]);
    assert.throws(
      () => qb.parseQboCsvFile("qbo-invoices", new TextEncoder().encode(badInvoice)),
      expectCode("E_IMPORT_INVALID"),
    );
    assert.throws(
      () => qb.parseQboCsvFile("qbo-bills", new TextEncoder().encode(badBill)),
      expectCode("E_IMPORT_INVALID"),
    );
    const parsedInvoice = qb.parseQboCsvFile(
      "qbo-invoices",
      new TextEncoder().encode(
        csvText([
          invoiceHeader,
          ["MIX-1", "Customer Co.", "2026-03-01", "2026-04-01", "Sales", "545.00", "0.00", "109.50", "PMT-MIX", "0.00", "", "435.50", "open", "Mixed"],
        ]),
      ),
    );
    assert.equal(rationalKey(parsedInvoice.invoices[0].remainingBalance), "871/2");
    const parsedBill = qb.parseQboCsvFile(
      "qbo-bills",
      new TextEncoder().encode(
        csvText([
          billHeader,
          ["MIX-B-1", "Vendor Co.", "2026-03-01", "2026-04-01", "Inventory Asset", "545.00", "0.00", "109.50", "BPMT-MIX", "0.00", "", "435.50", "open", "Mixed"],
        ]),
      ),
    );
    assert.equal(rationalKey(parsedBill.bills[0].remainingBalance), "871/2");

    await withEngine(engine, t, async (driver) => {
      const dir = tempDir(t, "sure-qb-mixed-");
      writeFileSync(
        join(dir, "chart-of-accounts.csv"),
        csvText([
          ["Account", "Account #", "Type", "Detail type", "Description", "Balance"],
          ["Checking", "1000", "BANK", "", "", "0.00"],
          ["Accounts Receivable", "1100", "AR", "", "", "0.00"],
          ["Accounts Payable", "2000", "AP", "", "", "0.00"],
          ["Inventory Asset", "1300", "OCASSET", "", "", "0.00"],
          ["Sales", "4000", "INC", "", "", "0.00"],
        ]),
        "utf8",
      );
      writeFileSync(
        join(dir, "customers.csv"),
        csvText([
          ["Customer", "Company", "Email", "Phone", "Billing Address"],
          ["Customer Co.", "", "c@customer.example", "", ""],
        ]),
        "utf8",
      );
      writeFileSync(
        join(dir, "vendors.csv"),
        csvText([
          ["Vendor", "Company", "Email", "Phone", "Address"],
          ["Vendor Co.", "", "v@vendor.example", "", ""],
        ]),
        "utf8",
      );
      writeFileSync(
        join(dir, "journal.csv"),
        csvText([
          ["Transaction #", "Date", "Transaction Type", "Num", "Name", "Memo/Description", "Account", "Debit", "Credit"],
          ["1", "03/01/2026", "INVOICE", "MIX-1", "Customer Co.", "Mixed invoice", "Accounts Receivable", "545.00", ""],
          ["", "", "", "", "", "Mixed invoice", "Sales", "", "545.00"],
          ["2", "03/02/2026", "PAYMENT", "PMT-MIX", "Customer Co.", "Mixed payment", "Checking", "109.50", ""],
          ["", "", "", "", "", "Mixed payment", "Accounts Receivable", "", "109.50"],
          ["3", "03/03/2026", "BILL", "MIX-B-1", "Vendor Co.", "Mixed bill", "Inventory Asset", "545.00", ""],
          ["", "", "", "", "", "Mixed bill", "Accounts Payable", "", "545.00"],
          ["4", "03/04/2026", "BILLPMT", "BPMT-MIX", "Vendor Co.", "Mixed bill payment", "Accounts Payable", "109.50", ""],
          ["", "", "", "", "", "Mixed bill payment", "Checking", "", "109.50"],
        ]),
        "utf8",
      );
      writeFileSync(
        join(dir, "invoices.csv"),
        csvText([
          invoiceHeader,
          ["MIX-1", "Customer Co.", "2026-03-01", "2026-04-01", "Sales", "545.00", "0.00", "109.50", "PMT-MIX", "0.00", "", "435.50", "open", "Mixed invoice"],
        ]),
        "utf8",
      );
      writeFileSync(
        join(dir, "bills.csv"),
        csvText([
          billHeader,
          ["MIX-B-1", "Vendor Co.", "2026-03-03", "2026-04-03", "Inventory Asset", "545.00", "0.00", "109.50", "BPMT-MIX", "0.00", "", "435.50", "open", "Mixed bill"],
        ]),
        "utf8",
      );
      const init = await initCoreBook(driver, { modules: ["auth", "subledgers"], companyId: "mixed", bookName: "Mixed" });
      const result = await qb.importQuickBooks(driver, {
        path: dir,
        companyId: init.companyId,
        bookId: init.bookId,
        now: NOW,
      });
      assert.equal(result.invoicesImported, 1);
      assert.equal(result.billsImported, 1);
      assert.equal(result.invoicePaymentsImported, 2);
      assert.equal(result.reconciliation.accountsReceivable, "PASS");
      assert.equal(result.reconciliation.accountsPayable, "PASS");
      assert.equal(result.reconciliation.sourceCompleteness, "PASS");
      const ar = await invoiceAgingReport(driver, {
        companyId: init.companyId,
        bookId: init.bookId,
        asOf: "2026-03-31",
        docType: "invoice",
      });
      const ap = await invoiceAgingReport(driver, {
        companyId: init.companyId,
        bookId: init.bookId,
        asOf: "2026-03-31",
        docType: "bill",
      });
      assert.equal(rationalKey(ar.totals.outstanding), "871/2");
      assert.equal(rationalKey(ap.totals.outstanding), "871/2");
    });
  });

  test(`${engine}: bill_credit side-normalized splits, provenance and ambiguity guards`, async (t) => {
    const makeBundle = (label, variant) => {
      const dir = tempDir(t, `sure-qb-billcredit-${label}-`);
      writeFileSync(
        join(dir, "chart-of-accounts.csv"),
        csvText([
          ["Account", "Account #", "Type", "Detail type", "Description", "Balance"],
          ["Checking", "1000", "BANK", "", "", "0.00"],
          ["Accounts Payable", "2000", "AP", "", "", "0.00"],
          ["Inventory Asset", "1300", "OCASSET", "", "", "0.00"],
          ["Sales Tax Payable", "2200", "OCLIAB", "", "", "0.00"],
          ["Rent Expense", "6100", "EXP", "", "", "0.00"],
        ]),
        "utf8",
      );
      writeFileSync(
        join(dir, "vendors.csv"),
        csvText([
          ["Vendor", "Company", "Email", "Phone", "Address"],
          ["Vendor Co.", "", "v@vendor.example", "", ""],
        ]),
        "utf8",
      );
      writeFileSync(
        join(dir, "bills.csv"),
        csvText([
          [
            "Bill No.",
            "Vendor",
            "Bill Date",
            "Due Date",
            "Account",
            "Original Amount",
            "Tax Amount",
            "Applied Payments",
            "Payment Ref",
            "Applied Credits",
            "Credit Ref",
            "Remaining Balance",
            "Status",
            "Memo",
          ],
          ["V-1", "Vendor Co.", "2026-03-01", "2026-04-01", "Inventory Asset", "1000.00", "0.00", "200.00", "BPMT-1", "100.00", "CM-V-1", "700.00", "open", "Bill V-1"],
        ]),
        "utf8",
      );
      const creditRows =
        variant === "sample"
          ? [
              ["", "", "", "", "", "Credit CM-V-1", "Inventory Asset", "", "80.00"],
              ["", "", "", "", "", "Credit CM-V-1", "Sales Tax Payable", "", "20.00"],
            ]
          : variant === "two_lines"
            ? [
                ["", "", "", "", "", "Credit CM-V-1", "Inventory Asset", "", "70.00"],
                ["", "", "", "", "", "Credit CM-V-1", "Rent Expense", "", "10.00"],
                ["", "", "", "", "", "Credit CM-V-1", "Sales Tax Payable", "", "20.00"],
              ]
            : [
                ["", "", "", "", "", "Credit CM-V-1", "Inventory Asset", "20.00", ""],
                ["", "", "", "", "", "Credit CM-V-1", "Sales Tax Payable", "", "120.00"],
              ];
      writeFileSync(
        join(dir, "journal.csv"),
        csvText([
          ["Transaction #", "Date", "Transaction Type", "Num", "Name", "Memo/Description", "Account", "Debit", "Credit"],
          ["1", "03/01/2026", "BILL", "V-1", "Vendor Co.", "Bill V-1", "Inventory Asset", "1000.00", ""],
          ["", "", "", "", "", "Bill V-1", "Accounts Payable", "", "1000.00"],
          ["2", "03/02/2026", "BILLPMT", "BPMT-1", "Vendor Co.", "Payment BPMT-1", "Accounts Payable", "200.00", ""],
          ["", "", "", "", "", "Payment BPMT-1", "Checking", "", "200.00"],
          ["3", "03/03/2026", "BILLCREDIT", "CM-V-1", "Vendor Co.", "Credit CM-V-1", "Accounts Payable", "100.00", ""],
          ...creditRows,
        ]),
        "utf8",
      );
      return dir;
    };

    await withEngine(engine, t, async (driver) => {
      const init = await initCoreBook(driver, { modules: ["auth", "subledgers"], companyId: "billcredit", bookName: "Bill Credit" });
      const result = await qb.importQuickBooks(driver, {
        path: makeBundle("sample", "sample"),
        companyId: init.companyId,
        bookId: init.bookId,
        now: NOW,
      });
      assert.equal(result.billsImported, 1);
      assert.equal(result.creditNotesImported, 1);
      assert.equal(result.invoicePaymentsImported, 1);
      assert.equal(result.reconciliation.accountsReceivable, "NOT_CHECKED");
      assert.equal(result.reconciliation.accountsPayable, "PASS");
      assert.equal(result.reconciliation.sourceCompleteness, "PASS");

      const invoiceRows = await driver.query(
        `SELECT id, doc_type, number, subtotal_num, subtotal_denom, tax_num, tax_denom, total_num, total_denom FROM invoices WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} ORDER BY doc_type`,
        [init.companyId, init.bookId],
      );
      const bill = invoiceRows.find((row) => String(row.doc_type) === "bill");
      const credit = invoiceRows.find((row) => String(row.doc_type) === "bill_credit");
      assert.ok(bill && credit);
      assert.equal(String(credit.number), "CM-V-1");
      assert.equal(String(credit.subtotal_num), "80");
      assert.equal(String(credit.subtotal_denom), "1");
      assert.equal(String(credit.tax_num), "20");
      assert.equal(String(credit.tax_denom), "1");
      assert.equal(String(credit.total_num), "100");
      const creditEntry = await driver.query(
        `SELECT amount_num, amount_denom, tax_amount_num, tax_amount_denom FROM invoice_entries WHERE invoice_id = ${ph(driver, 1)}`,
        [String(credit.id)],
      );
      assert.equal(String(creditEntry[0].amount_num), "80");
      assert.equal(String(creditEntry[0].tax_amount_num), "20");
      const provRows = await driver.query(
        `SELECT obj_id, json_val FROM metadata_slots WHERE company_id = ${ph(driver, 1)} AND obj_type = 'migration_provenance' AND slot_key = 'migration.provenance' AND obj_id = ${ph(driver, 2)}`,
        [init.companyId, `${init.companyId}:${init.bookId}:bill_credit:${String(credit.id)}`],
      );
      assert.equal(provRows.length, 1);
      const prov = parseJsonField(provRows[0].json_val);
      assert.equal(prov.parentDocType, "bill");
      assert.equal(prov.parentNumber, "V-1");
      assert.equal(prov.parentInvoiceId, String(bill.id));
      assert.equal(prov.creditRef, "CM-V-1");
      const apAging = await invoiceAgingReport(driver, {
        companyId: init.companyId,
        bookId: init.bookId,
        asOf: "2026-03-31",
        docType: "bill",
      });
      assert.equal(rationalKey(apAging.totals.outstanding), "700/1");

      for (const variant of ["two_lines", "wrong_sign"]) {
        const initBad = await initCoreBook(driver, {
          modules: ["auth", "subledgers"],
          companyId: `billcredit-${variant}`,
          bookName: `Bill Credit ${variant}`,
        });
        await assert.rejects(
          () =>
            qb.importQuickBooks(driver, {
              path: makeBundle(variant, variant),
              companyId: initBad.companyId,
              bookId: initBad.bookId,
              now: NOW,
            }),
          (error) =>
            error instanceof AccountingError &&
            error.code === "E_IMPORT_INVALID" &&
            error.details?.reason === "ambiguous_credit_memo_splits",
        );
        assert.equal(
          await countRows(driver, "transactions", `book_id = ${ph(driver, 1)}`, [initBad.bookId]),
          0,
        );
      }
    });
  });

  test(`${engine}: non-empty book L2 and legacyAdjustments L3 reconciliation`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      const store = createAccountingStore(driver);
      const initIif = await initCoreBook(driver, { modules: ["auth", "subledgers"], companyId: "pre-iif", bookName: "Pre IIF" });
      const iifChecking = await store.createAccount({
        companyId: initIif.companyId,
        bookId: initIif.bookId,
        code: "1000",
        name: "Checking",
        accountType: "BANK",
        commodityId: initIif.baseCurrencyId,
        normalBalance: "DEBIT",
      });
      const iifObe = await store.createAccount({
        companyId: initIif.companyId,
        bookId: initIif.bookId,
        code: "3000",
        name: "Opening Balance Equity",
        accountType: "EQUITY",
        commodityId: initIif.baseCurrencyId,
        normalBalance: "CREDIT",
      });
      await store.createTransaction({
        companyId: initIif.companyId,
        bookId: initIif.bookId,
        currencyId: initIif.baseCurrencyId,
        postDate: "2026-01-15",
        num: "PRE-1",
        description: "Pre-existing Checking adjustment",
        status: "posted",
        splits: [
          { accountId: iifChecking.id, valueNum: 50n, valueDenom: 1n },
          { accountId: iifObe.id, valueNum: -50n, valueDenom: 1n },
        ],
      });
      const preResult = await qb.importQuickBooks(driver, {
        path: IIF,
        companyId: initIif.companyId,
        bookId: initIif.bookId,
        trialBalanceReference: {
          ...ORACLE.trialBalanceReference,
          rows: adjustedOracleRows({
            Checking: { debitDeltaCents: 5000 },
            "Opening Balance Equity": { creditDeltaCents: 5000 },
          }),
        },
        now: NOW,
      });
      assert.equal(preResult.includedPreExistingBookActivity, true);
      assert.equal(preResult.reconciliation.trialBalance, "PASS");
      assert.equal(preResult.accountsCreated, 17);
      assert.equal(preResult.accountsMatched, 2);
      assert.equal(preResult.transactionsCreated, 12);
      assert.equal(
        await countRows(driver, "transactions", `book_id = ${ph(driver, 1)}`, [initIif.bookId]),
        13,
      );

      for (const side of ["ar", "ap"]) {
        const init = await initCoreBook(driver, {
          modules: ["auth", "subledgers"],
          companyId: `legacy-${side}`,
          bookName: `Legacy ${side}`,
        });
        const control = await store.createAccount({
          companyId: init.companyId,
          bookId: init.bookId,
          code: side === "ar" ? "1100" : "2000",
          name: side === "ar" ? "Accounts Receivable" : "Accounts Payable",
          accountType: side === "ar" ? "RECEIVABLE" : "PAYABLE",
          commodityId: init.baseCurrencyId,
          normalBalance: side === "ar" ? "DEBIT" : "CREDIT",
        });
        const obe = await store.createAccount({
          companyId: init.companyId,
          bookId: init.bookId,
          code: "3000",
          name: "Opening Balance Equity",
          accountType: "EQUITY",
          commodityId: init.baseCurrencyId,
          normalBalance: "CREDIT",
        });
        const splits =
          side === "ar"
            ? [
                { accountId: control.id, valueNum: 25n, valueDenom: 1n },
                { accountId: obe.id, valueNum: -25n, valueDenom: 1n },
              ]
            : [
                { accountId: obe.id, valueNum: 25n, valueDenom: 1n },
                { accountId: control.id, valueNum: -25n, valueDenom: 1n },
              ];
        await store.createTransaction({
          companyId: init.companyId,
          bookId: init.bookId,
          currencyId: init.baseCurrencyId,
          postDate: "2026-01-15",
          num: `PRE-${side.toUpperCase()}`,
          description: `Pre-existing ${side.toUpperCase()} adjustment`,
          status: "posted",
          splits,
        });
        const rows = adjustedOracleRows(
          side === "ar"
            ? {
                "Accounts Receivable": { debitDeltaCents: 2500 },
                "Opening Balance Equity": { creditDeltaCents: 2500 },
              }
            : {
                "Accounts Payable": { creditDeltaCents: 2500 },
                "Opening Balance Equity": { creditDeltaCents: -2500 },
              },
        );
        const reference = { ...ORACLE.trialBalanceReference, rows };
        await assert.rejects(
          () =>
            qb.importQuickBooks(driver, {
              path: QBO_DIR,
              companyId: init.companyId,
              bookId: init.bookId,
              trialBalanceReference: reference,
              now: NOW,
            }),
          (error) =>
            error instanceof AccountingError &&
            error.code === "E_IMPORT_INVALID" &&
            error.details?.level === (side === "ar" ? "accountsReceivable" : "accountsPayable"),
        );
        assert.equal(await countRows(driver, "transactions", `book_id = ${ph(driver, 1)}`, [init.bookId]), 1);
        const fixed = await qb.importQuickBooks(driver, {
          path: QBO_DIR,
          companyId: init.companyId,
          bookId: init.bookId,
          trialBalanceReference: reference,
          legacyAdjustments: [
            {
              ledgerSide: side,
              sourceProvenance: `legacy-${side}-gl-delta`,
              amount: "25.00",
              explanation: `Explicitly reviewed legacy ${side.toUpperCase()} adjustment`,
              migrationStatus: "reviewed",
            },
          ],
          now: NOW,
        });
        assert.equal(fixed.includedPreExistingBookActivity, true);
        assert.equal(fixed.reconciliation.trialBalance, "PASS");
        assert.equal(
          side === "ar" ? fixed.reconciliation.accountsReceivable : fixed.reconciliation.accountsPayable,
          "PASS",
        );
        assert.equal(fixed.reconciliation.sourceCompleteness, "PASS");
        const summaryRows = await driver.query(
          `SELECT json_val FROM metadata_slots WHERE company_id = ${ph(driver, 1)} AND obj_type = 'migration_batch' AND slot_key = 'migration.summary'`,
          [init.companyId],
        );
        assert.equal(summaryRows.length, 1);
        const summary = parseJsonField(summaryRows[0].json_val);
        assert.equal(summary.legacyAdjustments.length, 1);
        assert.equal(summary.legacyAdjustments[0].ledgerSide, side);
        assert.equal(summary.legacyAdjustments[0].amount, "25.00");
        assert.equal(
          await countRows(driver, "transactions", `book_id = ${ph(driver, 1)}`, [init.bookId]),
          13,
        );
      }
    });
  });

}
