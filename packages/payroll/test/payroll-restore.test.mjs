// SPDX-License-Identifier: MIT
// Stage 2B historical-key restore/decrypt test: WORM v2 snapshot records PII
// key IDs for employee vault columns and encrypted NACHA artifact slots;
// rotation to key B leaves live refs on B while a retained snapshot still
// requires old key A; restore into a fresh DB decrypts historical PII and
// replays the byte-identical NACHA artifact with key ring (B, old A).

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAccountingStore,
  openDriver,
} from "../../host-node/dist/index.js";
import {
  snapshotDatabase,
  restoreDatabaseSnapshot,
} from "../../host-node/dist/worm.js";
import {
  PayrollStore,
  createPiiKeyRing,
  decryptPiiField,
  evaluatePiiKeyRetirement,
  listReferencedPiiKeyIds,
  piiKeyId,
  rotateEmployeePiiKeys,
  runPayrollTransaction,
} from "../dist/index.js";
import {
  KEY_A,
  KEY_B,
  createCalculatedRun,
  ensurePiiEnv,
  runPtx,
  seedMasterData,
  setupPayroll,
} from "./stage2b-helpers.mjs";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-payroll-restore-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("Stage 2B restore: WORM v2 snapshot piiKeyIds and historical-key decryption of PII/NACHA", async (t) => {
  ensurePiiEnv(KEY_A);
  const dir = tempDir(t);
  const sourceDriver = await openDriver({ engine: "sqlite", path: join(dir, "source.db") });
  t.after(() => sourceDriver.close());
  const env = await setupPayroll(sourceDriver, {
    companyId: "restore-co",
    modules: ["multi-company", "auth", "subledgers", "advanced-gl", "worm", "payroll"],
  });
  const master = await seedMasterData(sourceDriver, env, {
    ssn: "123-45-6789",
    bankRouting: "021000021",
    bankAccount: "000123456",
  });
  const { run } = await createCalculatedRun(sourceDriver, env, master, { runNumber: "RESTORE-1" });
  const nacha = await runPtx(sourceDriver, env.scope, "exporter", (ctx) =>
    env.payroll.exportRunNacha(ctx, run.id, { actorRole: "controller" }),
  );
  assert.equal(nacha.replayed, false);
  assert.equal(nacha.content.includes("021000021"), true);

  const keyAId = piiKeyId(Buffer.from(KEY_A, "hex"));
  const keyBId = piiKeyId(Buffer.from(KEY_B, "hex"));
  assert.notEqual(keyAId, keyBId);
  const liveBefore = await listReferencedPiiKeyIds(sourceDriver, env.scope.companyId);
  assert.deepEqual(liveBefore, [keyAId]);

  const snapshot = await snapshotDatabase(
    { driver: sourceDriver },
    { createdAt: "2026-12-26T12:00:00.000Z" },
  );
  const snapshotText = new TextDecoder().decode(snapshot.bytes);
  const snapshotJson = JSON.parse(snapshotText);
  assert.equal(snapshotJson.snapshotVersion, 2);
  assert.equal(snapshotJson.moduleSchemaVersions.payroll, 1);
  assert.deepEqual(snapshotJson.piiKeyIds, [keyAId]);
  assert.ok(snapshot.modules.includes("payroll"));
  assert.equal(snapshotText.includes("123-45-6789"), false);
  assert.equal(snapshotText.includes("021000021"), false);
  assert.equal(snapshotText.includes("000123456"), false);
  assert.equal(
    snapshot.plaintextSha256,
    createHash("sha256").update(snapshot.bytes).digest("hex"),
  );

  // Rotate live DB to key B (primary) using old key A for decryption.
  const ringB = createPiiKeyRing(KEY_B, [KEY_A]);
  const rotation = await runPtx(sourceDriver, env.scope, "rotator", (ctx) =>
    rotateEmployeePiiKeys(
      {
        tx: ctx.tx,
        companyId: env.scope.companyId,
        bookId: env.scope.bookId,
        now: ctx.now,
        actorId: ctx.actorId,
      },
      ringB,
    ),
  );
  assert.equal(rotation.rotated >= 2, true);
  assert.equal(rotation.remainingByKeyId[keyAId] ?? 0, 0);
  assert.equal((rotation.remainingByKeyId[keyBId] ?? 0) >= 4, true);
  const liveAfter = await listReferencedPiiKeyIds(sourceDriver, env.scope.companyId);
  assert.deepEqual(liveAfter, [keyBId]);

  // Backup-aware retirement: old key A still referenced by retained snapshot.
  const blockedBySnapshot = evaluatePiiKeyRetirement({
    keyId: keyAId,
    liveKeyIds: liveAfter,
    snapshotKeyIds: snapshotJson.piiKeyIds,
  });
  assert.equal(blockedBySnapshot.allowed, false);
  assert.equal(blockedBySnapshot.retainedSnapshots, 1);
  const allowedWithoutSnapshot = evaluatePiiKeyRetirement({
    keyId: keyAId,
    liveKeyIds: liveAfter,
    snapshotKeyIds: [],
  });
  assert.equal(allowedWithoutSnapshot.allowed, true);
  // New key B cannot retire while live refs remain.
  assert.equal(
    evaluatePiiKeyRetirement({
      keyId: keyBId,
      liveKeyIds: liveAfter,
      snapshotKeyIds: snapshotJson.piiKeyIds,
    }).allowed,
    false,
  );

  // Restore historical snapshot into a completely fresh DB.
  const restoredDriver = await openDriver({ engine: "sqlite", path: join(dir, "restored.db") });
  t.after(() => restoredDriver.close());
  const restored = await restoreDatabaseSnapshot({ driver: restoredDriver }, snapshot.bytes);
  assert.ok(restored.tables.includes("payroll_employees"));
  assert.ok(restored.tables.includes("payroll_runs"));
  assert.ok(restored.tables.includes("metadata_slots"));

  const restoredAccounting = createAccountingStore(restoredDriver);
  const restoredPayroll = new PayrollStore({
    driver: restoredDriver,
    accountingStore: restoredAccounting,
    keyRing: ringB,
  });
  const restoredEmployee = await restoredPayroll.getEmployee({
    companyId: env.scope.companyId,
    bookId: env.scope.bookId,
    id: master.employee.id,
  });
  assert.equal(restoredEmployee.ssnLast4, "6789");
  assert.equal(restoredEmployee.bankLast4, "3456");
  const raw = (
    await restoredDriver.query(
      "SELECT ssn_enc, bank_routing_enc, bank_account_enc FROM payroll_employees WHERE id = ?",
      [master.employee.id],
    )
  )[0];
  assert.match(raw.ssn_enc, new RegExp(`^v2:${keyAId}:`));
  assert.equal(
    decryptPiiField(raw.ssn_enc, {
      keyRing: ringB,
      companyId: env.scope.companyId,
      employeeId: master.employee.id,
      field: "ssn",
    }),
    "123-45-6789",
  );
  assert.equal(
    decryptPiiField(raw.bank_routing_enc, {
      keyRing: ringB,
      companyId: env.scope.companyId,
      employeeId: master.employee.id,
      field: "bank_routing",
    }),
    "021000021",
  );
  assert.equal(
    decryptPiiField(raw.bank_account_enc, {
      keyRing: ringB,
      companyId: env.scope.companyId,
      employeeId: master.employee.id,
      field: "bank_account",
    }),
    "000123456",
  );
  const restoredKeys = await listReferencedPiiKeyIds(restoredDriver, env.scope.companyId);
  assert.deepEqual(restoredKeys, [keyAId]);

  // Historical NACHA artifact stored under key A replays byte-identically after restore.
  const replayed = await runPayrollTransaction(
    restoredDriver,
    {
      companyId: env.scope.companyId,
      bookId: env.scope.bookId,
      actorId: "exporter",
      now: new Date("2026-12-26T12:00:00.000Z"),
    },
    (ctx) => restoredPayroll.exportRunNacha(ctx, run.id, { actorRole: "controller" }),
  );
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.content, nacha.content);
  assert.equal(replayed.sha256, nacha.sha256);

  // Rotating the restored DB to B also rotates the artifact so A is no longer live.
  await runPayrollTransaction(
    restoredDriver,
    {
      companyId: env.scope.companyId,
      bookId: env.scope.bookId,
      actorId: "rotator",
      now: new Date("2026-12-26T12:00:00.000Z"),
    },
    (ctx) =>
      rotateEmployeePiiKeys(
        { tx: ctx.tx, companyId: env.scope.companyId, bookId: env.scope.bookId, now: ctx.now },
        ringB,
      ),
  );
  assert.deepEqual(await listReferencedPiiKeyIds(restoredDriver, env.scope.companyId), [keyBId]);
  const replayedAfter = await runPayrollTransaction(
    restoredDriver,
    {
      companyId: env.scope.companyId,
      bookId: env.scope.bookId,
      actorId: "exporter",
      now: new Date("2026-12-26T12:00:00.000Z"),
    },
    (ctx) => restoredPayroll.exportRunNacha(ctx, run.id, { actorRole: "controller" }),
  );
  assert.equal(replayedAfter.content, nacha.content);
});
