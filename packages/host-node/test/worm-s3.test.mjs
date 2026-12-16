// SPDX-License-Identifier: MIT
// Offline WORM backend tests: mock S3 Object Lock HTTP server (SigV4,
// checksum/retention headers, immutability, retention-protected delete) and
// filesystem store tamper detection for archives and hybrid signatures.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AccountingError,
  createAccountingStore,
  initCoreBook,
} from "../dist/index.js";
import { createS3WormClient } from "@shing.wong/sure-worm/s3";
import { generateBackupKeyPair } from "@shing.wong/sure-worm";
import { createFsWormStore, startMockS3Server } from "@shing.wong/sure-worm/simulator";

function tempDir(t, prefix = "sure-accounting-worm-s3-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function placeholderFor(engine, index) {
  return engine === "postgres" ? `$${index}` : "?";
}

test("WORM mock S3: SigV4 checksum/retention headers, immutability, retention-protected delete and backup/restore", async (t) => {
  const dir = tempDir(t);
  const server = await startMockS3Server();
  t.after(() => server.close());
  const storeImpl = createS3WormClient({
    endpoint: server.endpoint,
    bucket: server.bucket,
    region: server.region,
    credentials: server.credentials,
  });
  const driver = await (await import("../dist/index.js")).openDriver({
    engine: "sqlite",
    path: join(dir, "s3.db"),
  });
  t.after(() => driver.close());
  await initCoreBook(driver, {
    modules: ["multi-company", "worm"],
    companyId: "c1",
    legalName: "S3 Co",
    wormEnabled: true,
    wormMode: "outbox",
  });
  const keyDir = join(dir, "keys");
  mkdirSync(keyDir, { recursive: true });
  const backupKeys = await generateBackupKeyPair();
  writeFileSync(join(keyDir, "backup-public-key.json"), `${JSON.stringify(backupKeys.publicKey, null, 2)}\n`, { mode: 0o600 });
  const offlineSecret = join(dir, "offline-backup-secret.json");
  writeFileSync(offlineSecret, `${JSON.stringify(backupKeys.secretKey, null, 2)}\n`, { mode: 0o600 });
  const store = createAccountingStore(driver, {
    worm: { store: storeImpl, keyDir, bucket: server.bucket, lockMode: "GOVERNANCE", retentionDays: 30 },
  });
  const book = await store.getBook(undefined, "c1");
  const currency = await store.getDefaultCommodity("c1");
  const cash = await store.createAccount({
    companyId: "c1",
    bookId: book.id,
    code: "1000",
    name: "Cash",
    accountType: "ASSET",
    commodityId: currency.id,
  });
  const revenue = await store.createAccount({
    companyId: "c1",
    bookId: book.id,
    code: "4000",
    name: "Revenue",
    accountType: "INCOME",
    commodityId: currency.id,
  });
  const tx = await store.createTransaction({
    companyId: "c1",
    bookId: book.id,
    currencyId: currency.id,
    postDate: "2026-12-10",
    description: "S3 sale",
    status: "posted",
    splits: [
      { accountId: cash.id, valueNum: 1234n, valueDenom: 100n },
      { accountId: revenue.id, valueNum: -1234n, valueDenom: 100n },
    ],
  });
  const synced = await store.wormSync({ companyId: "c1", bookId: book.id });
  assert.equal(synced.synced, 3);
  const putRequests = server.requests.filter((request) => request.method === "PUT");
  assert.ok(putRequests.length >= 3);
  for (const request of putRequests) {
    assert.equal(request.verified, true);
    const headers = request.headers;
    assert.ok(String(headers["x-amz-checksum-sha256"] ?? "").length > 0);
    assert.equal(String(headers["if-none-match"] ?? ""), "*");
    assert.equal(String(headers["x-amz-object-lock-mode"] ?? ""), "GOVERNANCE");
    assert.ok(Date.parse(String(headers["x-amz-object-lock-retain-until-date"] ?? "")) > Date.now());
  }
  const report = await store.wormVerify({ companyId: "c1", bookId: book.id }, { full: true });
  assert.equal(report.ok, true);
  assert.equal(report.retentionChecked, 3);
  const retentionRequests = server.requests.filter((request) => request.method === "GET" && request.url.includes("retention"));
  assert.ok(retentionRequests.length >= 3);

  // Immutability: overwrite is rejected with If-None-Match: *; delete under
  // active Object Lock retention is rejected.
  const key = synced.entries[0].s3Key;
  await assert.rejects(
    () =>
      storeImpl.putObject({
        key,
        body: new TextEncoder().encode("overwrite attempt"),
        lockMode: "GOVERNANCE",
        retainUntil: new Date(Date.now() + 86_400_000).toISOString(),
      }),
    (error) => ["E_S3_PRECONDITION", "E_WORM_IMMUTABLE"].includes(error.code),
  );
  await assert.rejects(
    () => storeImpl.deleteObject(key),
    (error) => error.code === "E_WORM_RETENTION",
  );

  const proof = await store.wormExportProof({ companyId: "c1", bookId: book.id }, tx.id);
  assert.equal(proof.verified, true);
  assert.equal(proof.entries.some((entry) => entry.eventType === "tx.posted"), true);

  // Backup and restore against the mock S3 server.
  const backup = await store.wormBackup({
    companyId: "c1",
    bookId: book.id,
    mode: "full",
    granularity: "weekly",
    date: "2026-12-10T00:00:00.000Z",
    retentionDays: 14,
    chunkSize: 256,
  });
  assert.ok(backup.manifestId);
  assert.match(backup.epochKey, /^epoch-2026-W\d{2}$/);
  const restored = await store.wormRestore({
    manifestId: backup.manifestId,
    companyId: "c1",
    bookId: book.id,
    secretKeyPath: offlineSecret,
  });
  assert.equal(restored.restored, true);
  assert.equal(Boolean(await store.getTransaction(tx.id)), true);
});

test("WORM filesystem simulator detects archive tampering and hybrid signature tampering", async (t) => {
  const dir = tempDir(t);
  const storeRoot = join(dir, "fs-store");
  const driver = await (await import("../dist/index.js")).openDriver({
    engine: "sqlite",
    path: join(dir, "fs.db"),
  });
  t.after(() => driver.close());
  await initCoreBook(driver, {
    modules: ["multi-company", "worm"],
    companyId: "c1",
    legalName: "FS Co",
    wormEnabled: true,
    wormMode: "outbox",
  });
  const fsStore = createFsWormStore({ rootDir: storeRoot });
  const store = createAccountingStore(driver, {
    worm: { store: fsStore, keyDir: join(dir, "keys"), retentionDays: 30 },
  });
  const book = await store.getBook(undefined, "c1");
  const currency = await store.getDefaultCommodity("c1");
  const cash = await store.createAccount({
    companyId: "c1",
    bookId: book.id,
    code: "1000",
    name: "Cash",
    accountType: "ASSET",
    commodityId: currency.id,
  });
  const revenue = await store.createAccount({
    companyId: "c1",
    bookId: book.id,
    code: "4000",
    name: "Revenue",
    accountType: "INCOME",
    commodityId: currency.id,
  });
  await store.createTransaction({
    companyId: "c1",
    bookId: book.id,
    currencyId: currency.id,
    postDate: "2026-12-11",
    description: "FS sale",
    status: "posted",
    splits: [
      { accountId: cash.id, valueNum: 500n, valueDenom: 100n },
      { accountId: revenue.id, valueNum: -500n, valueDenom: 100n },
    ],
  });
  await store.wormSync({ companyId: "c1", bookId: book.id });
  assert.equal((await store.wormVerify({ companyId: "c1", bookId: book.id }, { full: true })).ok, true);

  const objectsDir = join(storeRoot, "objects");
  const files = readdirSync(objectsDir).filter((name) => name.endsWith(".json"));
  const objects = files.map((file) => {
    const path = join(objectsDir, file);
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return { path, parsed };
  });
  const entryObjects = objects.filter((object) => /\/streams\/.+\/entries\/\d{12}\.json$/.test(object.parsed.key));
  assert.ok(entryObjects.length >= 3);
  const target = entryObjects[0];
  const originalObject = { ...target.parsed };
  const entry = JSON.parse(Buffer.from(target.parsed.bodyBase64, "base64").toString("utf8"));

  // Tamper a hybrid signature: Ed25519 remains but its signature bytes flip.
  const tamperedSig = structuredClone(entry);
  tamperedSig.signatures[0].sig = `${tamperedSig.signatures[0].sig.slice(0, 4)}AAAA${tamperedSig.signatures[0].sig.slice(8)}`;
  const tamperedObject = {
    ...target.parsed,
    bodyBase64: Buffer.from(JSON.stringify(tamperedSig), "utf8").toString("base64"),
  };
  writeFileSync(target.path, JSON.stringify(tamperedObject));
  await assert.rejects(
    () => store.wormVerify({ companyId: "c1", bookId: book.id }, { s3Only: true, full: true }),
    (error) =>
      error instanceof AccountingError &&
      error.code === "E_WORM_VERIFY_FAILED" &&
      error.details?.report?.errors?.some((item) => item.code.startsWith("E_SIG_") || item.code === "E_CHAIN_ENTRY_HASH"),
  );
  // Restore original object; chain verifies again.
  writeFileSync(target.path, JSON.stringify(originalObject));
  assert.equal((await store.wormVerify({ companyId: "c1", bookId: book.id }, { full: true })).ok, true);

  // Tamper payload body contents (hash mismatch).
  const tamperedPayload = structuredClone(entry);
  tamperedPayload.payload = { ...tamperedPayload.payload, description: "tampered" };
  writeFileSync(
    target.path,
    JSON.stringify({
      ...target.parsed,
      bodyBase64: Buffer.from(JSON.stringify(tamperedPayload), "utf8").toString("base64"),
    }),
  );
  await assert.rejects(
    () => store.wormVerify({ companyId: "c1", bookId: book.id }, { s3Only: true, full: true }),
    (error) =>
      error instanceof AccountingError &&
      error.code === "E_WORM_VERIFY_FAILED" &&
      error.details?.report?.errors?.some((item) => item.code.startsWith("E_CHAIN_") || item.code.startsWith("E_SIG_")),
  );
  writeFileSync(target.path, JSON.stringify(originalObject));
  assert.equal((await store.wormVerify({ companyId: "c1", bookId: book.id }, { full: true })).ok, true);
});
