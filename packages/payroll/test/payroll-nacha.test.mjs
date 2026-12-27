// SPDX-License-Identifier: MIT
// Stage 2A NACHA PPD tests: 94-character fixed-width 1/5/6/8/9 records,
// 10-line block padding, deterministic SHA-256 and TEST/PREVIEW destination
// guard with 000000000 sentinel.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  AccountingError,
  NACHA_RECORD_LENGTH,
  NACHA_TEST_DESTINATION,
  NACHA_TEST_MODE,
  buildNachaPpd,
} from "../dist/index.js";

function sampleInput(overrides = {}) {
  return {
    companyName: "Bayou Test Co",
    companyId: "1234567890",
    immediateDestination: NACHA_TEST_DESTINATION,
    immediateDestinationName: "TEST PAYROLL PREVIEW",
    immediateOrigin: "021000021",
    immediateOriginName: "BAYOU ACCOUNTING",
    originRouting: "021000021",
    fileCreationDate: "2026-12-26",
    fileCreationTime: "0930",
    fileIdModifier: "A",
    effectiveEntryDate: "2026-12-31",
    batchNumber: 1,
    entries: [
      {
        routingNumber: "021000021",
        accountNumber: "123456789",
        accountType: "checking",
        amount: "1250.50",
        individualId: "E001",
        individualName: "Alice Example",
      },
      {
        routingNumber: "011000015",
        accountNumber: "987654321",
        accountType: "savings",
        amount: "800.25",
        individualId: "E002",
        individualName: "Bob Example",
      },
    ],
    ...overrides,
  };
}

test("NACHA PPD emits 94-char 1/5/6/8/9 records with 10-line padding and fixed fields", () => {
  const result = buildNachaPpd(sampleInput());
  assert.equal(result.format, "nacha-ppd");
  assert.equal(result.mode, NACHA_TEST_MODE);
  assert.equal(result.recordLength, NACHA_RECORD_LENGTH);
  assert.equal(result.entryCount, 2);
  assert.equal(result.batchCount, 1);
  assert.equal(result.blockCount, 1);
  assert.equal(result.paddedLineCount, 10);
  assert.equal(result.records.length, 10);
  for (const record of result.records) {
    assert.equal(record.length, 94);
    assert.match(record, /^[\x20-\x7E]{94}$/);
  }
  const lines = result.content.split("\n").filter((line) => line.length > 0);
  assert.equal(lines.length, 10);
  assert.equal(result.content.endsWith("\n"), true);
  assert.equal(lines[0], result.fileHeader);
  assert.equal(lines[1], result.batchHeader);
  assert.equal(lines[4], result.batchControl);
  assert.equal(lines[5], result.fileControl);
  for (let index = 6; index < 10; index += 1) {
    assert.equal(lines[index], "9".repeat(94));
  }
  assert.deepEqual(
    lines.map((line) => line[0]),
    ["1", "5", "6", "6", "8", "9", "9", "9", "9", "9"],
  );

  const header = result.fileHeader;
  assert.equal(header.slice(0, 1), "1");
  assert.equal(header.slice(1, 3), "01");
  assert.equal(header.slice(3, 13), " 000000000");
  assert.equal(header.slice(13, 23), " 021000021");
  assert.equal(header.slice(23, 29), "261226");
  assert.equal(header.slice(29, 33), "0930");
  assert.equal(header.slice(33, 34), "A");
  assert.equal(header.slice(34, 37), "094");
  assert.equal(header.slice(37, 39), "10");
  assert.equal(header.slice(39, 40), "1");
  assert.equal(header.slice(40, 63).trim(), "TEST PAYROLL PREVIEW");
  assert.equal(header.slice(63, 86).trim(), "BAYOU ACCOUNTING");
  assert.equal(header.slice(86, 94), " ".repeat(8));

  const batch = result.batchHeader;
  assert.equal(batch.slice(0, 1), "5");
  assert.equal(batch.slice(1, 4), "220");
  assert.equal(batch.slice(4, 20).trim(), "BAYOU TEST CO");
  assert.equal(batch.slice(50, 53), "PPD");
  assert.equal(batch.slice(53, 63).trim(), "PAYROLL");
  assert.equal(batch.slice(69, 75), "261231");
  assert.equal(batch.slice(75, 78), "   ");
  assert.equal(batch.slice(78, 79), "1");
  assert.equal(batch.slice(79, 87), "02100002");
  assert.equal(batch.slice(87, 94), "0000001");

  const entry1 = lines[2];
  assert.equal(entry1.slice(0, 1), "6");
  assert.equal(entry1.slice(1, 3), "22");
  assert.equal(entry1.slice(3, 11), "02100002");
  assert.equal(entry1.slice(11, 12), "1");
  assert.equal(entry1.slice(12, 29), "123456789".padEnd(17, " "));
  assert.equal(entry1.slice(29, 39), "0000125050");
  assert.equal(entry1.slice(39, 54).trim(), "E001");
  assert.equal(entry1.slice(54, 76).trim(), "ALICE EXAMPLE");
  assert.equal(entry1.slice(76, 78), "  ");
  assert.equal(entry1.slice(78, 79), "0");
  assert.equal(entry1.slice(79, 94), "021000020000001");
  const entry2 = lines[3];
  assert.equal(entry2.slice(1, 3), "32");
  assert.equal(entry2.slice(29, 39), "0000080025");
  assert.equal(entry2.slice(79, 94), "021000020000002");

  const batchControl = result.batchControl;
  assert.equal(batchControl.slice(0, 1), "8");
  assert.equal(batchControl.slice(1, 4), "220");
  assert.equal(batchControl.slice(4, 10), "000002");
  assert.equal(batchControl.slice(10, 20), "0003200003");
  assert.equal(batchControl.slice(20, 32), "000000000000");
  assert.equal(batchControl.slice(32, 44), "000000205075");
  assert.equal(batchControl.slice(44, 54), "1234567890");
  assert.equal(batchControl.slice(54, 73), " ".repeat(19));
  assert.equal(batchControl.slice(73, 79), " ".repeat(6));
  assert.equal(batchControl.slice(79, 87), "02100002");
  assert.equal(batchControl.slice(87, 94), "0000001");

  const fileControl = result.fileControl;
  assert.equal(fileControl.slice(0, 1), "9");
  assert.equal(fileControl.slice(1, 7), "000001");
  assert.equal(fileControl.slice(7, 13), "000001");
  assert.equal(fileControl.slice(13, 21), "00000002");
  assert.equal(fileControl.slice(21, 31), "0003200003");
  assert.equal(fileControl.slice(31, 43), "000000000000");
  assert.equal(fileControl.slice(43, 55), "000000205075");
  assert.equal(fileControl.slice(55, 94), " ".repeat(39));

  assert.equal(result.entryHash, "0003200003");
  assert.equal(result.totalCreditCents, "205075");
  assert.equal(result.totalDebitCents, "0");
  assert.equal(result.totalCredit.num * 100n, 205075n * result.totalCredit.denom);
  assert.equal(result.totalDebit.num, 0n);
  assert.equal(
    result.sha256,
    createHash("sha256").update(result.content, "utf8").digest("hex"),
  );
  assert.equal(result.sha256.length, 64);
});

test("NACHA PPD is deterministic and block-pads multiple 10-line blocks", () => {
  const first = buildNachaPpd(sampleInput());
  const second = buildNachaPpd(sampleInput());
  assert.equal(second.content, first.content);
  assert.equal(second.sha256, first.sha256);
  const changed = buildNachaPpd(
    sampleInput({
      entries: [
        sampleInput().entries[0],
        { ...sampleInput().entries[1], amount: "800.26" },
      ],
    }),
  );
  assert.notEqual(changed.sha256, first.sha256);
  assert.match(changed.content, /0000080026/);

  const entries = Array.from({ length: 7 }, (_, index) => ({
    routingNumber: "021000021",
    accountNumber: `10000000${index}`,
    accountType: "checking",
    amountCents: 10000 + index,
    individualId: `E${index}`,
    individualName: `Employee ${index}`,
  }));
  const larger = buildNachaPpd(sampleInput({ entries }));
  // 4 fixed records + 7 entries = 11 -> 2 blocks (20 lines), 9 padding records.
  assert.equal(larger.entryCount, 7);
  assert.equal(larger.blockCount, 2);
  assert.equal(larger.paddedLineCount, 20);
  assert.equal(larger.records.length, 20);
  assert.equal(larger.records.slice(11).every((record) => record === "9".repeat(94)), true);
  assert.equal(larger.fileControl.slice(7, 13), "000002");
  assert.equal(larger.fileControl.slice(13, 21), "00000007");
});

test("NACHA PPD TEST/PREVIEW destination guard and bank field validation fail closed", () => {
  assert.equal(NACHA_TEST_DESTINATION, "000000000");
  assert.throws(
    () => buildNachaPpd(sampleInput({ immediateDestination: "021000021" })),
    (error) =>
      error instanceof AccountingError &&
      error.code === "E_PAYROLL_UNSUPPORTED_SCENARIO" &&
      error.httpStatus === 422,
  );
  assert.throws(
    () =>
      buildNachaPpd(
        sampleInput({
          immediateDestinationName: "LIVE BANK",
        }),
      ),
    (error) => error.code === "E_PAYROLL_UNSUPPORTED_SCENARIO" && error.httpStatus === 422,
  );
  assert.throws(
    () => buildNachaPpd(sampleInput({ mode: "production" })),
    (error) => error.code === "E_PAYROLL_UNSUPPORTED_SCENARIO",
  );
  assert.throws(
    () =>
      buildNachaPpd(
        sampleInput({
          entries: [{ ...sampleInput().entries[0], routingNumber: "021000022" }],
        }),
      ),
    (error) => error.code === "E_PAYROLL_INVALID_BANK" && error.httpStatus === 422,
  );
  assert.throws(
    () =>
      buildNachaPpd(
        sampleInput({
          entries: [{ ...sampleInput().entries[0], routingNumber: "000000000" }],
        }),
      ),
    (error) => error.code === "E_PAYROLL_INVALID_BANK" && error.httpStatus === 422,
  );
  assert.throws(
    () =>
      buildNachaPpd(
        sampleInput({
          entries: [{ ...sampleInput().entries[0], amount: "0" }],
        }),
      ),
    (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS",
  );
  assert.throws(
    () =>
      buildNachaPpd(
        sampleInput({
          entries: [{ ...sampleInput().entries[0], amount: "100000000.00" }],
        }),
      ),
    (error) => error.code === "E_CLI_ARGS",
  );
});
