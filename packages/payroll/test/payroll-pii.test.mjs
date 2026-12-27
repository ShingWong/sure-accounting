// SPDX-License-Identifier: MIT
// Stage 2A PII vault: v2:<keyId> AES-256-GCM envelope, AAD binding, ABA
// mod-10/SSN validation, key rotation, referenced key scan and backup-aware
// retirement guards.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AccountingError,
  initCoreBook,
  openDriver,
} from "../../host-node/dist/index.js";
import {
  PII_FIELDS,
  PII_OLD_KEYS_ENV,
  PII_KEY_ENV,
  assertPiiKeyRetirementAllowed,
  assertPiiKeyRetirementAllowedInCompany,
  bankAccountLast4,
  canRetirePiiKey,
  canRetirePiiKeyInCompany,
  createPiiKeyRing,
  decryptPiiField,
  encryptPiiField,
  isValidAbaRoutingNumber,
  isValidSsn,
  listReferencedPiiKeyIds,
  loadPiiKeyRingFromEnv,
  piiKeyId,
  rotateEmployeePiiKeys,
  ssnLast4,
  validateAbaRoutingNumber,
  validateSsn,
} from "../dist/index.js";

const KEY_A = "11".repeat(32);
const KEY_B = "22".repeat(32);
const KEY_C = Buffer.alloc(32, 0x33).toString("base64");

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-payroll-pii-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("PII keyring parses 64-hex and 44-base64 keys, rejects malformed/missing config", () => {
  const ring = createPiiKeyRing(KEY_A, [KEY_B, KEY_C]);
  assert.equal(ring.primary.keyId, piiKeyId(Buffer.from(KEY_A, "hex")));
  assert.match(ring.primary.keyId, /^[0-9a-f]{32}$/);
  assert.equal(ring.oldKeys.length, 2);
  assert.equal(new Set(ring.keys.keys()).size, 3);
  assert.throws(
    () => loadPiiKeyRingFromEnv({}),
    (error) => error instanceof AccountingError && error.code === "E_PII_KEY_CONFIG" && error.httpStatus === 500,
  );
  assert.throws(
    () => loadPiiKeyRingFromEnv({ [PII_KEY_ENV]: "abcd" }),
    (error) => error.code === "E_PII_KEY_CONFIG",
  );
  assert.throws(
    () => createPiiKeyRing(KEY_A, [KEY_A]),
    (error) => error.code === "E_PII_KEY_CONFIG",
  );
  const loaded = loadPiiKeyRingFromEnv({
    [PII_KEY_ENV]: KEY_A,
    [PII_OLD_KEYS_ENV]: `${KEY_B}, ${KEY_C}`,
  });
  assert.equal(loaded.oldKeys.length, 2);
});

test("PII v2 AES-256-GCM envelope binds company/employee/field AAD and decrypts with rotation ring", () => {
  const ring = createPiiKeyRing(KEY_A, [KEY_B]);
  const oldKey = ring.keys.get(piiKeyId(Buffer.from(KEY_B, "hex")));
  const scope = { keyRing: ring, companyId: "co-a", employeeId: "emp-1", field: "ssn" };
  const ssn = "123-45-6789";
  const ciphertext = encryptPiiField(ssn, scope);
  const parts = ciphertext.split(":");
  assert.equal(parts.length, 5);
  assert.equal(parts[0], "v2");
  assert.equal(parts[1], ring.primary.keyId);
  assert.equal(Buffer.from(parts[2], "base64").length, 12);
  assert.equal(Buffer.from(parts[3], "base64").length, 16);
  assert.equal(decryptPiiField(ciphertext, scope), ssn);
  const second = encryptPiiField(ssn, scope);
  assert.notEqual(second, ciphertext);
  assert.equal(decryptPiiField(second, scope), ssn);

  assert.throws(
    () => decryptPiiField(ciphertext, { ...scope, companyId: "co-b" }),
    (error) => error instanceof AccountingError && error.code === "E_PII_KEY_CONFIG",
  );
  assert.throws(
    () => decryptPiiField(ciphertext, { ...scope, employeeId: "emp-2" }),
    (error) => error.code === "E_PII_KEY_CONFIG",
  );
  assert.throws(
    () => decryptPiiField(ciphertext, { ...scope, field: "bank_account" }),
    (error) => error.code === "E_PII_KEY_CONFIG",
  );
  const tamperedParts = [...parts];
  const rawCt = Buffer.from(tamperedParts[4], "base64");
  rawCt[0] ^= 0xff;
  tamperedParts[4] = rawCt.toString("base64");
  assert.throws(
    () => decryptPiiField(tamperedParts.join(":"), scope),
    (error) => error.code === "E_PII_KEY_CONFIG" && !error.message.includes(ssn),
  );
  // Old key decrypts ciphertext produced with old key; unknown key fails.
  const oldCipher = encryptPiiField("111-22-3333", { ...scope, key: oldKey });
  assert.equal(decryptPiiField(oldCipher, scope), "111-22-3333");
  const newOnlyRing = createPiiKeyRing(KEY_A);
  assert.throws(
    () => decryptPiiField(oldCipher, { ...scope, keyRing: newOnlyRing }),
    (error) => error.code === "E_PII_KEY_CONFIG",
  );
});

test("PII validators: SSN rules and ABA mod-10 routing checks", () => {
  assert.equal(isValidSsn("123-45-6789"), true);
  assert.equal(isValidSsn("123456789"), true);
  assert.equal(validateSsn("123-45-6789"), "123456789");
  assert.equal(ssnLast4("123-45-6789"), "6789");
  for (const bad of ["000-12-3456", "666-12-3456", "900-12-3456", "123-00-6789", "123-45-0000", "12345"]) {
    assert.equal(isValidSsn(bad), false, bad);
  }
  assert.equal(isValidAbaRoutingNumber("021000021"), true);
  assert.equal(isValidAbaRoutingNumber("011000015"), true);
  assert.equal(isValidAbaRoutingNumber("021000022"), false);
  assert.equal(isValidAbaRoutingNumber("12345678"), false);
  assert.equal(isValidAbaRoutingNumber("000000000"), false);
  assert.equal(validateAbaRoutingNumber("021-000-021"), "021000021");
  assert.throws(
    () => validateAbaRoutingNumber("021000022"),
    (error) => error instanceof AccountingError && error.code === "E_PAYROLL_INVALID_BANK" && error.httpStatus === 422,
  );
  assert.throws(
    () => validateAbaRoutingNumber("000000000"),
    (error) => error instanceof AccountingError && error.code === "E_PAYROLL_INVALID_BANK" && error.httpStatus === 422,
  );
  assert.equal(bankAccountLast4("000123456"), "3456");
});

test("PII rotation re-encrypts old-key rows in tx and retirement guard blocks live/snapshot references", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "pii.db") });
  t.after(() => driver.close());
  const init = await initCoreBook(driver, {
    companyId: "co-a",
    legalName: "PII Test Co",
    bookName: "PII Book",
    baseCurrency: "USD",
    modules: ["multi-company", "subledgers", "payroll"],
  });
  const oldRing = createPiiKeyRing(KEY_B);
  const newRing = createPiiKeyRing(KEY_A, [KEY_B]);
  const oldKeyId = oldRing.primary.keyId;
  const newKeyId = newRing.primary.keyId;
  const oldSsnCipher = encryptPiiField("123-45-6789", {
    keyRing: oldRing,
    companyId: "co-a",
    employeeId: "emp-1",
    field: PII_FIELDS.ssn.field,
  });
  const oldRoutingCipher = encryptPiiField("021000021", {
    keyRing: oldRing,
    companyId: "co-a",
    employeeId: "emp-1",
    field: PII_FIELDS.bankRouting.field,
  });
  const oldAccountCipher = encryptPiiField("000123456", {
    keyRing: oldRing,
    companyId: "co-a",
    employeeId: "emp-1",
    field: PII_FIELDS.bankAccount.field,
  });
  const newSsnCipher = encryptPiiField("987-65-4321", {
    keyRing: newRing,
    companyId: "co-a",
    employeeId: "emp-2",
    field: PII_FIELDS.ssn.field,
  });
  await driver.execute(
    `INSERT INTO payroll_locations (id, company_id, book_id, code, name, city, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ["loc-1", "co-a", init.bookId, "MAIN", "Main Location", "Baton Rouge", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z"],
  );
  await driver.execute(
    `INSERT INTO payroll_employees (id, company_id, book_id, emp_no, full_name, role_title, location_id, hire_date, pay_type, rate_num, rate_denom, ssn_enc, ssn_last4, bank_routing_enc, bank_account_enc, bank_last4, created_at, updated_at) ` +
      `VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      "emp-1",
      "co-a",
      init.bookId,
      "E001",
      "Alice Example",
      "Server",
      "loc-1",
      "2026-01-01",
      "hourly",
      "15",
      "1",
      oldSsnCipher,
      "6789",
      oldRoutingCipher,
      oldAccountCipher,
      "3456",
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:00.000Z",
    ],
  );
  await driver.execute(
    `INSERT INTO payroll_employees (id, company_id, book_id, emp_no, full_name, role_title, location_id, hire_date, pay_type, rate_num, rate_denom, ssn_enc, ssn_last4, created_at, updated_at) ` +
      `VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      "emp-2",
      "co-a",
      init.bookId,
      "E002",
      "Bob Example",
      "Cook",
      "loc-1",
      "2026-01-01",
      "hourly",
      "16",
      "1",
      newSsnCipher,
      "4321",
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:00.000Z",
    ],
  );

  const referencedBefore = await listReferencedPiiKeyIds(driver, "co-a");
  assert.deepEqual(referencedBefore, [oldKeyId, newKeyId].sort());
  assert.equal(canRetirePiiKey({ keyId: oldKeyId, referencedKeyIds: referencedBefore }), false);
  assert.throws(
    () => assertPiiKeyRetirementAllowed({ keyId: oldKeyId, liveKeyIds: referencedBefore }),
    (error) => error instanceof AccountingError && error.code === "E_PII_KEY_CONFIG",
  );

  await assert.rejects(
    () =>
      rotateEmployeePiiKeys(
        {
          tx: driver,
          companyId: "co-a",
          bookId: init.bookId,
        },
        newRing,
      ),
    (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS",
  );
  const rotated = await driver.withTransaction((tx) =>
    rotateEmployeePiiKeys(
      {
        tx,
        companyId: "co-a",
        bookId: init.bookId,
        actorId: "pii-rotator",
        now: new Date("2026-12-26T12:00:00.000Z"),
      },
      newRing,
    ),
  );
  assert.equal(rotated.scanned, 2);
  assert.equal(rotated.rotated, 1);
  assert.equal(rotated.remainingByKeyId[oldKeyId], 0);
  assert.equal(rotated.remainingByKeyId[newKeyId], 4); // emp-1 3 fields + emp-2 ssn
  assert.equal(JSON.stringify(rotated).includes("123-45-6789"), false);
  assert.equal(JSON.stringify(rotated).includes("021000021"), false);

  const referencedAfter = await listReferencedPiiKeyIds(driver, "co-a");
  assert.deepEqual(referencedAfter, [newKeyId]);
  const row = (await driver.query("SELECT * FROM payroll_employees WHERE id = 'emp-1'"))[0];
  assert.equal(row.ssn_enc.startsWith(`v2:${newKeyId}:`), true);
  assert.equal(row.bank_routing_enc.startsWith(`v2:${newKeyId}:`), true);
  assert.equal(row.bank_account_enc.startsWith(`v2:${newKeyId}:`), true);
  assert.equal(
    decryptPiiField(row.ssn_enc, {
      keyRing: newRing,
      companyId: "co-a",
      employeeId: "emp-1",
      field: PII_FIELDS.ssn.field,
    }),
    "123-45-6789",
  );
  assert.equal(
    decryptPiiField(row.bank_routing_enc, {
      keyRing: newRing,
      companyId: "co-a",
      employeeId: "emp-1",
      field: PII_FIELDS.bankRouting.field,
    }),
    "021000021",
  );
  assert.equal(
    decryptPiiField(row.bank_account_enc, {
      keyRing: newRing,
      companyId: "co-a",
      employeeId: "emp-1",
      field: PII_FIELDS.bankAccount.field,
    }),
    "000123456",
  );

  // Old key now has zero live references, but retained snapshots still block retirement.
  assert.equal(canRetirePiiKey({ keyId: oldKeyId, referencedKeyIds: referencedAfter }), true);
  assert.equal(
    canRetirePiiKey({
      keyId: oldKeyId,
      referencedKeyIds: referencedAfter,
      retainedSnapshotKeyIds: [oldKeyId],
    }),
    false,
  );
  assert.throws(
    () =>
      assertPiiKeyRetirementAllowed({
        keyId: oldKeyId,
        liveKeyIds: referencedAfter,
        snapshotKeyIds: [oldKeyId],
      }),
    (error) => error.code === "E_PII_KEY_CONFIG",
  );
  assert.equal(
    canRetirePiiKey({
      keyId: oldKeyId,
      referencedKeyIds: referencedAfter,
      retainedSnapshotKeyIds: [newKeyId],
    }),
    true,
  );
  assert.equal(await canRetirePiiKeyInCompany(driver, "co-a", oldKeyId, []), true);
  assert.equal(await canRetirePiiKeyInCompany(driver, "co-a", oldKeyId, [oldKeyId]), false);
  assert.equal(await canRetirePiiKeyInCompany(driver, "co-a", newKeyId, []), false);
  await assertPiiKeyRetirementAllowedInCompany(driver, "co-a", oldKeyId, [newKeyId]);
  await assert.rejects(
    () => assertPiiKeyRetirementAllowedInCompany(driver, "co-a", oldKeyId, [oldKeyId]),
    (error) => error instanceof AccountingError && error.code === "E_PII_KEY_CONFIG",
  );
  assert.equal(await listReferencedPiiKeyIds(driver, "co-missing").then((ids) => ids.length), 0);
});
