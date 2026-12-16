// SPDX-License-Identifier: MIT
// Phase 6A review remediation host-node regressions (REV-ACC-6A-004/013):
// strict WORM db-vs-s3 status check, reverse idempotent retry flush resume and
// multi-book restore replay skipping WORM-disabled books.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateBackupKeyPair } from "@shing.wong/sure-worm";
import { createMemoryWormStore } from "@shing.wong/sure-worm/simulator";
import { AccountingError, createAccountingStore, initCoreBook, openDriver } from "../dist/index.js";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-6a-host-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function bindSql(driver, sql) {
  let index = 0;
  return sql.replace(/\?/g, () => (driver.engineName === "postgres" ? `$${++index}` : "?"));
}

function dbExecute(driver, sql, params = []) {
  return driver.execute(bindSql(driver, sql), params);
}

function dbQuery(driver, sql, params = []) {
  return driver.query(bindSql(driver, sql), params);
}

async function seedCompany(driver, store, companyId, options = {}) {
  await initCoreBook(driver, {
    modules: options.modules ?? ["multi-company", "worm"],
    companyId,
    legalName: `Company ${companyId}`,
    baseCurrency: "USD",
    wormEnabled: options.wormEnabled ?? true,
    wormMode: options.wormMode ?? "outbox",
  });
  const book = await store.getBook(undefined, companyId);
  const currency = await store.getDefaultCommodity(companyId);
  const cash = await store.createAccount({ companyId, bookId: book.id, code: "1010", name: "Cash", accountType: "ASSET", commodityId: currency.id });
  const revenue = await store.createAccount({ companyId, bookId: book.id, code: "4020", name: "Revenue", accountType: "INCOME", commodityId: currency.id });
  return { companyId, book, currency, cash, revenue };
}

function postEntry(store, ctx, description, num = 10000n, extra = {}) {
  return store.createTransaction({
    companyId: ctx.companyId,
    bookId: ctx.book.id,
    currencyId: ctx.currency.id,
    postDate: extra.postDate ?? "2026-01-10",
    description,
    status: "posted",
    ...(extra.idempotencyKey ? { idempotencyKey: extra.idempotencyKey } : {}),
    splits: [
      { accountId: ctx.cash.id, valueNum: num, valueDenom: 100n },
      { accountId: ctx.revenue.id, valueNum: -num, valueDenom: 100n },
    ],
  });
}

test("REV-ACC-6A-004: wormVerify db-vs-s3 rejects archived tx.posted row changed to posting_pending_worm", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "ledger.db") });
  t.after(() => driver.close().catch(() => undefined));
  const store = createAccountingStore(driver, {
    worm: { store: createMemoryWormStore(), keyDir: join(dir, "keys"), bucket: "bucket-a" },
  });
  const ctx = await seedCompany(driver, store, "c1");
  const scope = { companyId: ctx.companyId, bookId: ctx.book.id };
  await store.wormSync(scope);
  const tx = await postEntry(store, ctx, "WORM sale");
  await store.wormSync(scope);
  const good = await store.wormVerify(scope, { mode: "db-vs-s3", full: true });
  assert.equal(good.ok, true, JSON.stringify(good));
  await dbExecute(driver, "UPDATE transactions SET status = ? WHERE id = ? AND company_id = ? AND book_id = ?", [
    "posting_pending_worm",
    tx.id,
    ctx.companyId,
    ctx.book.id,
  ]);
  await assert.rejects(
    () => store.wormVerify(scope, { mode: "db-vs-s3", full: true }),
    (error) => {
      assert.equal(error instanceof AccountingError, true);
      assert.equal(error.code, "E_WORM_VERIFY_FAILED");
      const errors = error.details?.report?.errors ?? [];
      assert.ok(
        errors.some(
          (entry) => entry.code === "E_DB_MISMATCH" && /posting_pending_worm/.test(String(entry.message)),
        ),
        JSON.stringify(errors),
      );
      return true;
    },
  );
});

test("REV-ACC-6A-013: reverseTransaction idempotent retry resumes strict flush from posting_pending_worm", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "ledger.db") });
  t.after(() => driver.close().catch(() => undefined));
  const memory = createMemoryWormStore();
  let failPut = false;
  const wrapped = {
    ...memory,
    async putObject(input) {
      if (failPut && input.key.includes("/entries/")) {
        const error = new Error("strict outage");
        error.code = "E_S3_HTTP";
        throw error;
      }
      return memory.putObject(input);
    },
  };
  const store = createAccountingStore(driver, {
    worm: { store: wrapped, keyDir: join(dir, "keys"), bucket: "bucket-a" },
  });
  const ctx = await seedCompany(driver, store, "c1");
  const scope = { companyId: ctx.companyId, bookId: ctx.book.id };
  await store.wormSync(scope);
  const original = await postEntry(store, ctx, "Original sale");
  await store.wormSync(scope);
  await store.updateWormPolicy({ companyId: ctx.companyId, bookId: ctx.book.id, mode: "strict" });
  await store.wormSync(scope);

  failPut = true;
  await assert.rejects(
    () => store.reverseTransaction(original.id, { idempotencyKey: "rev-retry-1" }),
    (error) => error instanceof AccountingError && error.code === "E_WORM_WRITE_FAILED",
  );
  let pending = await store.listTransactions(ctx.book.id, {
    companyId: ctx.companyId,
    statuses: ["posting_pending_worm"],
  });
  assert.equal(pending.length, 1);
  const reversalId = pending[0].id;
  failPut = false;
  const replayed = await store.reverseTransaction(original.id, { idempotencyKey: "rev-retry-1" });
  assert.equal(replayed.id, reversalId);
  assert.equal(replayed.status, "posted");
  assert.equal(replayed.reversesTxId, original.id);
  pending = await store.listTransactions(ctx.book.id, {
    companyId: ctx.companyId,
    statuses: ["posting_pending_worm"],
  });
  assert.equal(pending.length, 0);
  const verified = await store.wormVerify(scope, { mode: "db-vs-s3", full: true });
  assert.equal(verified.ok, true, JSON.stringify(verified));
});

test("REV-ACC-6A-013: multi-book restore --replay skips WORM-disabled books", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "ledger.db") });
  t.after(() => driver.close().catch(() => undefined));
  const keyDir = join(dir, "keys");
  mkdirSync(keyDir, { recursive: true });
  const keys = await generateBackupKeyPair();
  writeFileSync(join(keyDir, "backup-public-key.json"), `${JSON.stringify(keys.publicKey, null, 2)}\n`, { mode: 0o600 });
  const secretPath = join(dir, "offline-backup-secret.json");
  writeFileSync(secretPath, `${JSON.stringify(keys.secretKey, null, 2)}\n`, { mode: 0o600 });
  const listedPrefixes = [];
  const memory = createMemoryWormStore();
  const spy = {
    ...memory,
    async listObjectsV2(query = {}) {
      listedPrefixes.push(query.prefix ?? "");
      return memory.listObjectsV2(query);
    },
  };
  const store = createAccountingStore(driver, {
    worm: { store: spy, keyDir, bucket: "bucket-a", retentionDays: 30 },
  });
  const enabled = await seedCompany(driver, store, "enabled", {
    modules: ["multi-company", "worm"],
    wormEnabled: true,
    wormMode: "outbox",
  });
  const disabled = await seedCompany(driver, store, "disabled", {
    modules: ["multi-company"],
    wormEnabled: false,
    wormMode: "outbox",
  });
  await store.wormSync({ companyId: enabled.companyId, bookId: enabled.book.id });
  await postEntry(store, enabled, "Before backup");
  await store.wormSync({ companyId: enabled.companyId, bookId: enabled.book.id });
  await postEntry(store, disabled, "Disabled company entry");
  const backup = await store.wormBackup({
    companyId: enabled.companyId,
    bookId: enabled.book.id,
    mode: "full",
    date: "2026-12-15T00:00:00.000Z",
    retentionDays: 30,
  });
  await postEntry(store, enabled, "After backup", 20000n);
  await store.wormSync({ companyId: enabled.companyId, bookId: enabled.book.id });
  listedPrefixes.length = 0;
  const restored = await store.wormRestore({
    manifestId: backup.manifestId,
    companyId: enabled.companyId,
    bookId: enabled.book.id,
    replay: true,
    secretKeyPath: secretPath,
  });
  assert.equal(restored.restored, true);
  assert.equal(restored.replay.ok, true);
  assert.ok(restored.replay.replayed >= 1);
  assert.ok(Array.isArray(restored.replay.books));
  assert.ok(
    restored.replay.books.every((entry) => entry.companyId === "enabled"),
    JSON.stringify(restored.replay.books),
  );
  assert.ok(listedPrefixes.length > 0, "enabled book replay must list its archive stream");
  const disabledStream = `disabled:${disabled.book.id}`;
  assert.ok(
    !listedPrefixes.some((prefix) => prefix.includes(disabledStream)),
    `disabled WORM book stream must not be replayed: ${JSON.stringify(listedPrefixes)}`,
  );
  const stillEnabledRows = await dbQuery(
    driver,
    "SELECT COUNT(*) AS count FROM transactions WHERE company_id = ? AND book_id = ?",
    [enabled.companyId, enabled.book.id],
  );
  assert.ok(Number(StillOrZero(stillEnabledRows[0].count)) >= 2);
});

function StillOrZero(value) {
  return typeof value === "bigint" ? Number(value) : Number(value ?? 0);
}
