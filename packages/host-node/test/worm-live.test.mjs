// SPDX-License-Identifier: MIT
// Opt-in live LAN S3 Object Lock suite. Skips cleanly unless
// SURE_ACCOUNTING_WORM_LIVE=1 and credentials are supplied by the environment
// or a gitignored repository-root .env.local. Never logs endpoint/IP/keys.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AccountingError,
  createAccountingStore,
  initCoreBook,
  openDriver,
} from "../dist/index.js";
import { createS3WormClient, signAwsV4Request } from "@shing.wong/sure-worm/s3";
import { generateBackupKeyPair } from "@shing.wong/sure-worm";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..", "..");

function loadEnvLocal() {
  const envPath = join(root, ".env.local");
  if (!existsSync(envPath)) return;
  for (const rawLine of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = value;
  }
}

loadEnvLocal();

const live =
  process.env.SURE_ACCOUNTING_WORM_LIVE === "1" &&
  Boolean(process.env.SURE_ACCOUNTING_WORM_ENDPOINT) &&
  Boolean(process.env.SURE_ACCOUNTING_WORM_BUCKET) &&
  Boolean(process.env.SURE_ACCOUNTING_WORM_ACCESS_KEY_ID) &&
  Boolean(process.env.SURE_ACCOUNTING_WORM_SECRET_ACCESS_KEY);

function s3ClientFromEnv() {
  return createS3WormClient({
    endpoint: process.env.SURE_ACCOUNTING_WORM_ENDPOINT,
    bucket: process.env.SURE_ACCOUNTING_WORM_BUCKET,
    region: process.env.SURE_ACCOUNTING_WORM_REGION ?? "us-east-1",
    credentials: {
      accessKeyId: process.env.SURE_ACCOUNTING_WORM_ACCESS_KEY_ID,
      secretAccessKey: process.env.SURE_ACCOUNTING_WORM_SECRET_ACCESS_KEY,
    },
  });
}

test("live LAN S3 Object Lock WORM: immutability, hybrid PQC, strict recovery, outbox gate, tamper detection, backup/restore/replay", async (t) => {
  if (!live) {
    t.skip("live S3 WORM credentials not configured (set SURE_ACCOUNTING_WORM_LIVE=1 + endpoint/bucket/keys)");
    return;
  }
  const runId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const prefix = `worm-live/${runId}`;
  const previousPrefix = process.env.SURE_ACCOUNTING_WORM_PREFIX;
  process.env.SURE_ACCOUNTING_WORM_PREFIX = prefix;
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-worm-live-"));
  t.after(() => {
    if (previousPrefix === undefined) delete process.env.SURE_ACCOUNTING_WORM_PREFIX;
    else process.env.SURE_ACCOUNTING_WORM_PREFIX = previousPrefix;
    rmSync(dir, { recursive: true, force: true });
  });
  const keyDir = join(dir, "keys");
  mkdirSync(keyDir, { recursive: true });
  const backupKeys = await generateBackupKeyPair();
  writeFileSync(join(keyDir, "backup-public-key.json"), `${JSON.stringify(backupKeys.publicKey, null, 2)}\n`, { mode: 0o600 });
  const offlineSecret = join(dir, "offline-backup-secret.json");
  writeFileSync(offlineSecret, `${JSON.stringify(backupKeys.secretKey, null, 2)}\n`, { mode: 0o600 });
  const dbPath = join(dir, "live.db");
  const companyId = `live-${runId}`;
  const s3 = s3ClientFromEnv();
  let driver = await openDriver({ engine: "sqlite", path: dbPath });
  t.after(() => driver.close().catch(() => undefined));
  await initCoreBook(driver, {
    modules: ["multi-company", "worm"],
    companyId,
    legalName: "Live WORM Co",
    wormEnabled: true,
    wormMode: "outbox",
  });
  let memoryMode = "ok";
  const wrappedS3 = {
    putObject: (input) => {
      if (memoryMode === "fail-before" && input.key.includes("/streams/")) {
        const error = new Error("simulated live S3 outage");
        error.code = "E_S3_HTTP";
        return Promise.reject(error);
      }
      return s3.putObject(input);
    },
    headObject: (key) => s3.headObject(key),
    getObject: (key) => s3.getObject(key),
    getObjectRetention: (key) => s3.getObjectRetention(key),
    deleteObject: (key, options) => s3.deleteObject(key, options),
    listObjectsV2: (options) => s3.listObjectsV2(options),
  };
  const store = createAccountingStore(driver, {
    worm: { store: wrappedS3, keyDir, defaultMode: "outbox" },
  });
  const book = await store.getBook(undefined, companyId);
  const currency = await store.getDefaultCommodity(companyId);
  const cash = await store.createAccount({
    companyId,
    bookId: book.id,
    code: "1000",
    name: "Cash",
    accountType: "ASSET",
    commodityId: currency.id,
  });
  const revenue = await store.createAccount({
    companyId,
    bookId: book.id,
    code: "4000",
    name: "Revenue",
    accountType: "INCOME",
    commodityId: currency.id,
  });
  const post = (date, description, amount) =>
    store.createTransaction({
      companyId,
      bookId: book.id,
      currencyId: currency.id,
      postDate: date,
      description,
      status: "posted",
      splits: [
        { accountId: cash.id, valueNum: amount, valueDenom: 100n },
        { accountId: revenue.id, valueNum: -amount, valueDenom: 100n },
      ],
    });
  const scope = { companyId, bookId: book.id };
  const tx1 = await post("2026-12-01", "Live sale 1", 12000n);
  const synced1 = await store.wormSync(scope);
  assert.ok(synced1.synced >= 3);
  assert.equal(synced1.pending, 0);

  // 1) Object Lock retention + both hybrid signatures on the live bucket.
  const firstKey = synced1.entries[0].s3Key;
  const head = await s3.headObject(firstKey);
  assert.equal(head.exists, true);
  assert.ok(head.lockMode === "COMPLIANCE" || head.lockMode === "GOVERNANCE");
  assert.ok(Date.parse(head.retainUntil) > Date.now());
  const fetchedObject = await s3.getObject(firstKey);
  assert.equal(fetchedObject.sha256Hex.length, 64);
  const retention = await s3.getObjectRetention(firstKey);
  assert.ok(retention);
  assert.ok(retention.mode === "COMPLIANCE" || retention.mode === "GOVERNANCE");
  assert.ok(Date.parse(retention.retainUntil) > Date.now());
  const storedEntry = JSON.parse(new TextDecoder().decode((await s3.getObject(firstKey)).body));
  assert.deepEqual(storedEntry.signatures.map((sig) => sig.alg).sort(), ["ed25519", "ml-dsa-65"]);
  const verifyInitial = await store.wormVerify(scope, { full: true });
  assert.equal(verifyInitial.ok, true);
  assert.ok(verifyInitial.retentionChecked >= 3);
  const proof = await store.wormExportProof(scope, tx1.id);
  assert.equal(proof.verified, true);

  // 2) Reject overwrite and delete under active retention.
  await assert.rejects(
    () =>
      s3.putObject({
        key: firstKey,
        body: new TextEncoder().encode("overwrite"),
        lockMode: "GOVERNANCE",
        retainUntil: new Date(Date.now() + 86_400_000).toISOString(),
      }),
    (error) => ["E_S3_PRECONDITION", "E_WORM_IMMUTABLE"].includes(error.code),
  );
  // Use a dedicated probe object for the delete test so a versioned delete
  // marker can never hide the real chain entry. Depending on the S3
  // implementation, DELETE without a version id is either refused or creates
  // a delete marker; the retained object version itself must never be
  // deletable before retain-until.
  const probeKey = `${prefix}/delete-probe-${runId}`;
  const probe = await s3.putObject({
    key: probeKey,
    body: new TextEncoder().encode("delete-probe"),
    lockMode: "GOVERNANCE",
    retainUntil: new Date(Date.now() + 86_400_000).toISOString(),
  });
  let plainDeleteRejected = false;
  try {
    await s3.deleteObject(probeKey);
  } catch (error) {
    if (error.code !== "E_WORM_RETENTION") throw error;
    plainDeleteRejected = true;
  }
  const versionId = probe.headers["x-amz-version-id"];
  if (!plainDeleteRejected) {
    assert.ok(versionId, "versioned bucket should return a version id for the retained object");
    const endpoint = new URL(s3.endpoint.toString());
    const basePath = endpoint.pathname.replace(/\/$/, "");
    endpoint.pathname = `${basePath}/${encodeURIComponent(s3.bucket)}/${probeKey
      .split("/")
      .map(encodeURIComponent)
      .join("/")}`;
    endpoint.search = `?versionId=${encodeURIComponent(versionId)}`;
    const signed = signAwsV4Request({
      method: "DELETE",
      url: endpoint,
      headers: {},
      payloadHashHex: createHash("sha256").update("").digest("hex"),
      region: s3.region,
      credentials: s3.credentials,
    });
    const deleteVersion = await fetch(endpoint, { method: "DELETE", headers: signed.headers });
    assert.ok(deleteVersion.status >= 400, `retained version delete must be refused, got ${deleteVersion.status}`);
  }

  // 3) Strict crash recovery of posting_pending_worm + outbox close gate.
  await store.updateWormPolicy({ companyId, bookId: book.id, mode: "strict" });
  const draft = await store.createTransaction({
    companyId,
    bookId: book.id,
    currencyId: currency.id,
    postDate: "2026-12-02",
    description: "Live strict crash",
    status: "draft",
    splits: [
      { accountId: cash.id, valueNum: 500n, valueDenom: 100n },
      { accountId: revenue.id, valueNum: -500n, valueDenom: 100n },
    ],
  });
  memoryMode = "fail-before";
  await assert.rejects(
    () => store.postTransaction(draft.id, { postedBy: "live-user" }),
    (error) => error instanceof AccountingError && error.code === "E_WORM_WRITE_FAILED",
  );
  const mid = await store.getTransaction(draft.id);
  assert.equal(mid.status, "posting_pending_worm");
  memoryMode = "ok";
  const recovered = await store.wormSync(scope);
  assert.ok(recovered.synced >= 1);
  assert.equal((await store.getTransaction(draft.id)).status, "posted");
  assert.equal((await store.wormVerify(scope, { full: true })).ok, true);

  await store.openPeriod({
    companyId,
    bookId: book.id,
    name: "2026-LIVE",
    startDate: "2026-01-01",
    endDate: "2026-12-31",
    actor: "live-user",
  });
  await store.wormSync(scope);
  await store.updateWormPolicy({ companyId, bookId: book.id, mode: "outbox" });
  await store.wormSync(scope);
  const txOutbox = await post("2026-12-03", "Live outbox sale", 700n);
  const pending = await store.wormStatus(scope);
  assert.ok(pending.pending > 0);
  await assert.rejects(
    () =>
      store.closePeriod({
        companyId,
        bookId: book.id,
        name: "2026-LIVE",
        status: "hard_closed",
        actor: "live-user",
      }),
    (error) => error instanceof AccountingError && error.code === "E_WORM_PENDING_BLOCKED",
  );
  await assert.rejects(
    () => store.yearEndClose({ companyId, bookId: book.id, name: "2026-LIVE", actor: "live-user" }),
    (error) => error instanceof AccountingError && error.code === "E_WORM_PENDING_BLOCKED",
  );
  await store.wormSync(scope);
  assert.equal((await store.wormStatus(scope)).pending, 0);

  // 4) Detect local DB tampering: s3-only stays green, DB-vs-S3 fails closed.
  const s3OnlyBefore = await store.wormVerify(scope, { s3Only: true, full: true });
  assert.equal(s3OnlyBefore.ok, true);
  await driver.execute("UPDATE transactions SET description = ? WHERE id = ?", [
    "Tampered live locally",
    txOutbox.id,
  ]);
  const s3OnlyAfter = await store.wormVerify(scope, { s3Only: true, full: true });
  assert.equal(s3OnlyAfter.ok, true);
  await assert.rejects(
    () => store.wormVerify(scope, { full: true }),
    (error) =>
      error instanceof AccountingError &&
      error.code === "E_WORM_VERIFY_FAILED" &&
      error.details?.report?.errors?.some((entry) => entry.code === "E_DB_MISMATCH"),
  );
  await driver.execute("UPDATE transactions SET description = ? WHERE id = ?", [
    "Live outbox sale",
    txOutbox.id,
  ]);
  assert.equal((await store.wormVerify(scope, { full: true })).ok, true);

  // 5) Epoch-pinned full + incremental encrypted backup, wipe simulation,
  // offline private-key restore and post-backup replay on the live bucket.
  // The live host has only the offline-generated public key.
  const secretSource = join(keyDir, "backup-secret-key.json");
  const baseline = await store.wormBackup({
    companyId,
    bookId: book.id,
    mode: "full",
    granularity: "monthly",
    date: "2026-12-15T00:00:00.000Z",
    retentionDays: 30,
    chunkSize: 1_048_576,
  });
  const txBackup = await post("2026-12-04", "Live post-baseline sale", 200n);
  await store.wormSync(scope);
  const incremental = await store.wormBackup({
    companyId,
    bookId: book.id,
    mode: "incremental",
    granularity: "monthly",
    date: "2026-12-16T00:00:00.000Z",
    retentionDays: 30,
    chunkSize: 1_048_576,
  });
  assert.equal(incremental.epochKey, baseline.epochKey);
  assert.equal(incremental.retainUntil, baseline.retainUntil);
  assert.equal(existsSync(secretSource), false);
  const txReplay = await post("2026-12-05", "Live post-incremental sale", 300n);
  await store.wormSync(scope);

  const freshPath = join(dir, "restored.db");
  const freshDriver = await openDriver({ engine: "sqlite", path: freshPath });
  try {
    const freshStore = createAccountingStore(freshDriver, {
      worm: { keyDir, defaultMode: "outbox" },
    });
    const restored = await freshStore.wormRestore({
      manifestId: incremental.manifestId,
      companyId,
      bookId: book.id,
      replay: true,
      secretKeyPath: offlineSecret,
    });
    assert.equal(restored.restored, true);
    assert.equal(restored.replay.ok, true);
    assert.ok(restored.replay.replayed >= 1);
    assert.equal(Boolean(await freshStore.getTransaction(txBackup.id)), true);
    assert.equal(Boolean(await freshStore.getTransaction(txReplay.id)), true);
    const freshVerify = await freshStore.wormVerify(scope, { full: true });
    assert.equal(freshVerify.ok, true);
  } finally {
    await freshDriver.close();
  }
});
