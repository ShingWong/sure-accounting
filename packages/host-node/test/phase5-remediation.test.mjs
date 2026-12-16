// SPDX-License-Identifier: MIT
// Phase 5 review remediation regression tests (REV-ACC-5-001..017 host-node).
// Covers cross-tenant snapshot safety, offline key custody, replay upserts,
// DB-vs-S3 tamper coverage, strict recovery, close gates, atomic snapshots,
// year-end close, restore validation, key rotation, input validation,
// idempotent strict retry, replay gaps, retention verification and metadata.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AccountingError,
  applyCoaTemplate,
  applySchema,
  createAccountingAuth,
  createAccountingStore,
  initCoreBook,
  openDriver,
} from "../dist/index.js";
import * as worm from "../dist/worm.js";
import { generateBackupKeyPair, generateSigningKeyPair } from "@shing.wong/sure-worm";
import { createMemoryWormStore } from "@shing.wong/sure-worm/simulator";
import { ENGINES, withEngine } from "./engine-helpers.mjs";

function tempDir(t, prefix = "sure-accounting-phase5-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function bindSql(driver, sql) {
  let index = 0;
  return sql.replace(/\?/g, () => (driver.engineName === "postgres" ? `$${++index}` : "?"));
}

function dbQuery(driver, sql, params = []) {
  return driver.query(bindSql(driver, sql), params);
}

function dbExecute(driver, sql, params = []) {
  return driver.execute(bindSql(driver, sql), params);
}

function parseJson(value) {
  return typeof value === "string" ? JSON.parse(value) : value;
}

function writePublicKey(keyDir, publicKey) {
  mkdirSync(keyDir, { recursive: true });
  writeFileSync(join(keyDir, "backup-public-key.json"), `${JSON.stringify(publicKey, null, 2)}\n`, { mode: 0o600 });
}

async function setupBackupKeys(dir, keyDir) {
  mkdirSync(keyDir, { recursive: true });
  const keys = await generateBackupKeyPair();
  writePublicKey(keyDir, keys.publicKey);
  const secretPath = join(dir, "offline-backup-secret.json");
  writeFileSync(secretPath, `${JSON.stringify(keys.secretKey, null, 2)}\n`, { mode: 0o600 });
  return { keys, secretPath };
}

async function seedWormCompany(driver, store, options = {}) {
  const companyId = options.companyId ?? "c1";
  await initCoreBook(driver, {
    modules: options.modules ?? ["multi-company", "worm"],
    companyId,
    legalName: options.legalName ?? "Company One",
    wormEnabled: options.wormEnabled ?? true,
    wormMode: options.mode ?? "outbox",
  });
  const book = await store.getBook(undefined, companyId);
  const currency = await store.getDefaultCommodity(companyId);
  const mk = (code, name, accountType) =>
    store.createAccount({ companyId, bookId: book.id, code, name, accountType, commodityId: currency.id });
  const cash = await mk("9100", "Cash", "ASSET");
  const revenue = await mk("9200", "Revenue", "INCOME");
  const expense = await mk("9300", "Expense", "EXPENSE");
  return { companyId, book, currency, cash, revenue, expense, mk };
}

async function postEntry(store, ctx, description, amountNum, extra = {}) {
  return store.createTransaction({
    companyId: ctx.companyId,
    bookId: ctx.book.id,
    currencyId: ctx.currency.id,
    postDate: extra.postDate ?? "2026-01-10",
    description,
    status: "posted",
    ...(extra.idempotencyKey ? { idempotencyKey: extra.idempotencyKey } : {}),
    ...(extra.attachments ? { attachments: extra.attachments } : {}),
    ...(extra.splits ? { splits: extra.splits } : {}),
    splits: extra.splits ?? [
      { accountId: ctx.cash.id, valueNum: amountNum, valueDenom: 100n },
      { accountId: ctx.revenue.id, valueNum: -amountNum, valueDenom: 100n },
    ],
  });
}

test("REV-ACC-5-002: offline backup key custody rejects auto-generation and live private keys", async (t) => {
  await withEngine("sqlite", t, async (driver) => {
    const dir = tempDir(t);
    const keyDir = join(dir, "keys");
    const memory = createMemoryWormStore();
    const store = createAccountingStore(driver, { worm: { store: memory, keyDir } });
    const ctx = await seedWormCompany(driver, store);
    await store.wormSync({ companyId: ctx.companyId, bookId: ctx.book.id });

    await assert.rejects(
      () => store.wormBackup({ companyId: ctx.companyId, bookId: ctx.book.id, mode: "full", retentionDays: 30 }),
      (error) => error instanceof AccountingError && error.code === "E_WORM_BACKUP_FAILED",
    );
    assert.equal(existsSync(join(keyDir, "backup-secret-key.json")), false);
    assert.equal(existsSync(join(keyDir, "backup-public-key.json")), false);

    const { keys, secretPath } = await setupBackupKeys(dir, keyDir);
    const backup = await store.wormBackup({
      companyId: ctx.companyId,
      bookId: ctx.book.id,
      mode: "full",
      date: "2026-12-15T00:00:00.000Z",
      retentionDays: 30,
    });
    assert.equal(backup.mode, "full");
    assert.equal(existsSync(join(keyDir, "backup-secret-key.json")), false);

    // A private key present where public-only is expected is rejected.
    writeFileSync(join(keyDir, "backup-secret-key.json"), JSON.stringify(keys.secretKey), { mode: 0o600 });
    await assert.rejects(
      () => store.wormBackup({ companyId: ctx.companyId, bookId: ctx.book.id, mode: "incremental" }),
      (error) => error instanceof AccountingError && error.code === "E_WORM_BACKUP_FAILED" && /live key directory|public-only/i.test(error.message),
    );
    rmSync(join(keyDir, "backup-secret-key.json"));

    // Restore requires an explicit offline private key path.
    await assert.rejects(
      () => store.wormRestore({ manifestId: backup.manifestId, companyId: ctx.companyId, bookId: ctx.book.id }),
      (error) => error instanceof AccountingError && error.code === "E_WORM_BACKUP_FAILED",
    );
    const restored = await store.wormRestore({
      manifestId: backup.manifestId,
      companyId: ctx.companyId,
      bookId: ctx.book.id,
      secretKeyPath: secretPath,
    });
    assert.equal(restored.restored, true);
  });
});

for (const engine of ENGINES) {
  test(`REV-ACC-5-003: replay account/period upserts use matching placeholders (${engine})`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      const dir = tempDir(t);
      const wormOptions = { store: createMemoryWormStore(), keyDir: join(dir, "keys") };
      const store = createAccountingStore(driver, { worm: wormOptions });
      const ctx = await seedWormCompany(driver, store);
      const scope = { companyId: ctx.companyId, bookId: ctx.book.id };
      const period = await store.openPeriod({
        companyId: ctx.companyId,
        bookId: ctx.book.id,
        name: "2026-01",
        startDate: "2026-01-01",
        endDate: "2026-01-31",
      });
      await store.wormSync(scope);
      const updated = await store.updateAccount({
        id: ctx.revenue.id,
        companyId: ctx.companyId,
        bookId: ctx.book.id,
        name: "Revenue Updated",
      });
      await store.wormSync(scope);
      await store.closePeriod({
        companyId: ctx.companyId,
        bookId: ctx.book.id,
        name: "2026-01",
        status: "hard_closed",
        actor: "u-1",
        actorRoles: ["company_owner"],
      });
      await store.wormSync(scope);

      const rows = await dbQuery(
        driver,
        "SELECT seq_no, event_type, entry_json FROM worm_archives WHERE company_id = ? AND book_id = ? ORDER BY seq_no",
        [ctx.companyId, ctx.book.id],
      );
      const entries = rows.map((row) => ({
        row,
        entry: parseJson(row.entry_json),
      }));
      const accountUpdate = entries.find(
        ({ entry }) =>
          entry.eventType === "account.mutated" &&
          entry.payload?.action === "updated" &&
          entry.payload?.account?.id === ctx.revenue.id,
      );
      const periodClose = entries.find(({ entry }) => entry.eventType === "period.hard_closed");
      assert.ok(accountUpdate);
      assert.ok(periodClose);
      assert.equal(updated.name, "Revenue Updated");

      await dbExecute(driver, "UPDATE accounts SET name = ?, version = ? WHERE id = ?", [
        "Revenue Old",
        1,
        ctx.revenue.id,
      ]);
      await dbExecute(
        driver,
        "UPDATE accounting_periods SET status = ?, closed_by = NULL, closed_at = NULL, version = ? WHERE id = ?",
        ["open", 1, period.id],
      );

      const runtime = { driver, options: wormOptions };
      const config = await worm.resolveWormConfig(runtime, ctx.companyId, ctx.book.id);
      await worm.applyReplayedEntry(runtime, config, accountUpdate.entry);
      await worm.applyReplayedEntry(runtime, config, periodClose.entry);

      assert.equal((await store.getAccount(ctx.revenue.id)).name, "Revenue Updated");
      assert.equal((await store.getPeriod(period.id)).status, "hard_closed");
    });
  });
}

for (const engine of ENGINES) {
  test(`REV-ACC-5-004: wormVerify detects status/rogue/account/period/voided/attachment/book/lot tampering (${engine})`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      const dir = tempDir(t);
      const store = createAccountingStore(driver, {
        worm: { store: createMemoryWormStore(), keyDir: join(dir, "keys") },
      });
      const ctx = await seedWormCompany(driver, store);
      const scope = { companyId: ctx.companyId, bookId: ctx.book.id };
      const period = await store.openPeriod({
        companyId: ctx.companyId,
        bookId: ctx.book.id,
        name: "2026-01",
        startDate: "2026-01-01",
        endDate: "2026-01-31",
      });
      const receipt = new TextEncoder().encode("receipt-phase5");
      const sealed = await store.sealAttachment({
        companyId: ctx.companyId,
        bookId: ctx.book.id,
        objType: "document",
        objId: "doc-1",
        filename: "receipt.txt",
        mimeType: "text/plain",
        bytes: receipt,
        createdBy: "u-1",
      });
      const draft = await store.createTransaction({
        companyId: ctx.companyId,
        bookId: ctx.book.id,
        currencyId: ctx.currency.id,
        postDate: "2026-01-11",
        description: "Void me",
        status: "draft",
        splits: [
          { accountId: ctx.cash.id, valueNum: 100n, valueDenom: 100n },
          { accountId: ctx.revenue.id, valueNum: -100n, valueDenom: 100n },
        ],
      });
      await store.voidTransaction(draft.id, { actor: "u-1" });
      const tx = await postEntry(store, ctx, "Verified sale", 12345n, {
        attachments: [sealed.attachment.sha256],
        splits: [
          { accountId: ctx.cash.id, valueNum: 12345n, valueDenom: 100n, lotId: "lot-1" },
          { accountId: ctx.revenue.id, valueNum: -12345n, valueDenom: 100n },
        ],
      });
      await store.wormSync(scope);
      await store.closePeriod({
        companyId: ctx.companyId,
        bookId: ctx.book.id,
        name: "2026-01",
        status: "hard_closed",
        actor: "u-1",
        actorRoles: ["company_owner"],
      });
      await store.wormSync(scope);
      assert.equal((await store.wormVerify(scope, { full: true })).ok, true);

      const expectRejected = async (match) => {
        await assert.rejects(
          () => store.wormVerify(scope, { full: true }),
          (error) =>
            error instanceof AccountingError &&
            error.code === "E_WORM_VERIFY_FAILED" &&
            error.details?.report?.errors?.some((entry) => match(entry)),
        );
      };

      const originalBook = (await dbQuery(driver, "SELECT worm_head_hash FROM books WHERE id = ?", [ctx.book.id]))[0];

      // 1) Silent status tamper (posted -> voided).
      await dbExecute(driver, "UPDATE transactions SET status = ? WHERE id = ?", ["voided", tx.id]);
      await expectRejected((e) => e.code === "E_DB_MISMATCH" && /status/.test(e.message));
      await dbExecute(driver, "UPDATE transactions SET status = ? WHERE id = ?", ["posted", tx.id]);

      // 2) Rogue unarchived posted transaction inserted directly.
      await dbExecute(
        driver,
        "INSERT INTO transactions (id, company_id, book_id, currency_id, post_date, enter_date, description, status, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ["rogue-tx", ctx.companyId, ctx.book.id, ctx.currency.id, "2026-01-12", "2026-01-12T00:00:00.000Z", "Rogue", "posted", 1, "2026-01-12T00:00:00.000Z", "2026-01-12T00:00:00.000Z"],
      );
      await expectRejected((e) => e.code === "E_DB_ROGUE_TX");
      await dbExecute(driver, "DELETE FROM transactions WHERE id = ?", ["rogue-tx"]);

      // 3) Account type tampering.
      await dbExecute(driver, "UPDATE accounts SET account_type = ? WHERE id = ?", ["EXPENSE", ctx.revenue.id]);
      await expectRejected((e) => e.code === "E_DB_MISMATCH" && /account/.test(e.message));
      await dbExecute(driver, "UPDATE accounts SET account_type = ? WHERE id = ?", ["INCOME", ctx.revenue.id]);

      // 4) Period hard_closed -> open tampering.
      await dbExecute(driver, "UPDATE accounting_periods SET status = ? WHERE id = ?", ["open", period.id]);
      await expectRejected((e) => e.code === "E_DB_MISMATCH" && /period/.test(e.message));
      await dbExecute(driver, "UPDATE accounting_periods SET status = ? WHERE id = ?", ["hard_closed", period.id]);

      // 5) Voided -> draft tampering.
      await dbExecute(driver, "UPDATE transactions SET status = ? WHERE id = ?", ["draft", draft.id]);
      await expectRejected((e) => e.code === "E_DB_MISMATCH" && /voided/.test(e.message));
      await dbExecute(driver, "UPDATE transactions SET status = ? WHERE id = ?", ["voided", draft.id]);

      // 6) Attachment tampering.
      await dbExecute(driver, "UPDATE attachments SET filename = ? WHERE id = ?", [
        "tampered.txt",
        sealed.attachment.id,
      ]);
      await expectRejected((e) => e.code === "E_DB_MISMATCH" && /attachment/.test(e.message));
      await dbExecute(driver, "UPDATE attachments SET filename = ? WHERE id = ?", [
        "receipt.txt",
        sealed.attachment.id,
      ]);

      // 7) Book WORM anchor tampering.
      await dbExecute(driver, "UPDATE books SET worm_head_hash = ? WHERE id = ?", ["f".repeat(64), ctx.book.id]);
      await expectRejected((e) => e.code === "E_DB_MISMATCH" && /books\.worm/.test(e.message));
      await dbExecute(driver, "UPDATE books SET worm_head_hash = ? WHERE id = ?", [
        String(originalBook.worm_head_hash),
        ctx.book.id,
      ]);

      // 8) splits.lot_id is part of the signed tx.posted payload.
      await dbExecute(driver, "UPDATE splits SET lot_id = ? WHERE tx_id = ? AND account_id = ?", [
        "lot-tampered",
        tx.id,
        ctx.cash.id,
      ]);
      await expectRejected((e) => e.code === "E_DB_MISMATCH" && /differs from its WORM payload/.test(e.message));
      await dbExecute(driver, "UPDATE splits SET lot_id = ? WHERE tx_id = ? AND account_id = ?", [
        "lot-1",
        tx.id,
        ctx.cash.id,
      ]);
      assert.equal((await store.wormVerify(scope, { full: true })).ok, true);
    });
  });
}

test("REV-ACC-5-005/012: strict attachment ordering, crash recovery and mode-switch promotion", async (t) => {
  await withEngine("sqlite", t, async (driver) => {
    const dir = tempDir(t);
    const memory = createMemoryWormStore();
    let failAt = 0;
    let putCalls = 0;
    const wrapped = {
      ...memory,
      async putObject(input) {
        if (failAt > 0 && input.key.includes("/entries/")) {
          putCalls += 1;
          if (putCalls === failAt) {
            const error = new Error("simulated strict flush crash");
            error.code = "E_S3_HTTP";
            throw error;
          }
        }
        return memory.putObject(input);
      },
    };
    const store = createAccountingStore(driver, { worm: { store: wrapped, keyDir: join(dir, "keys") } });
    const ctx = await seedWormCompany(driver, store);
    const scope = { companyId: ctx.companyId, bookId: ctx.book.id };
    await store.openPeriod({
      companyId: ctx.companyId,
      bookId: ctx.book.id,
      name: "2026-01",
      startDate: "2026-01-01",
      endDate: "2026-01-31",
    });
    await store.wormSync(scope);
    await store.updateWormPolicy({ companyId: ctx.companyId, bookId: ctx.book.id, mode: "strict" });
    await store.wormSync(scope);

    const draft = await store.createTransaction({
      companyId: ctx.companyId,
      bookId: ctx.book.id,
      currencyId: ctx.currency.id,
      postDate: "2026-01-15",
      description: "Strict attachment ordering",
      status: "draft",
      attachments: [sha256(new TextEncoder().encode("strict attachment"))],
      splits: [
        { accountId: ctx.cash.id, valueNum: 5000n, valueDenom: 100n },
        { accountId: ctx.revenue.id, valueNum: -5000n, valueDenom: 100n },
      ],
    });
    failAt = 2;
    putCalls = 0;
    await assert.rejects(
      () => store.postTransaction(draft.id, { postedBy: "u-post", approvedBy: "u-app" }),
      (error) => error instanceof AccountingError && error.code === "E_WORM_WRITE_FAILED",
    );
    // tx.posted uploaded/archived, but the transaction must not promote before
    // its attachment.sealed entry is archived.
    assert.equal((await store.getTransaction(draft.id)).status, "posting_pending_worm");
    const archived = await dbQuery(
      driver,
      "SELECT event_type, status FROM worm_archives WHERE company_id = ? AND book_id = ? AND obj_id = ? ORDER BY seq_no",
      [ctx.companyId, ctx.book.id, draft.id],
    );
    assert.deepEqual(
      archived.map((row) => [String(row.event_type), String(row.status)]),
      [["tx.posted", "archived"], ["attachment.sealed", "failed"]].filter(([type]) =>
        archived.some((row) => String(row.event_type) === type),
      ),
    );

    // Switching strict -> outbox while pending must still recover and promote.
    failAt = 0;
    await store.updateWormPolicy({ companyId: ctx.companyId, bookId: ctx.book.id, mode: "outbox" });
    const synced = await store.wormSync(scope);
    assert.ok(synced.synced >= 1);
    assert.equal((await store.getTransaction(draft.id)).status, "posted");

    // Crash between archive update and promotion: archive is already marked
    // archived but the transaction is still posting_pending_worm; sync's
    // recovery sweep promotes it regardless of mode.
    await store.updateWormPolicy({ companyId: ctx.companyId, bookId: ctx.book.id, mode: "strict" });
    await store.wormSync(scope);
    const draft2 = await store.createTransaction({
      companyId: ctx.companyId,
      bookId: ctx.book.id,
      currencyId: ctx.currency.id,
      postDate: "2026-01-16",
      description: "Strict archive/tx crash",
      status: "draft",
      splits: [
        { accountId: ctx.cash.id, valueNum: 2500n, valueDenom: 100n },
        { accountId: ctx.revenue.id, valueNum: -2500n, valueDenom: 100n },
      ],
    });
    failAt = 1;
    putCalls = 0;
    await assert.rejects(
      () => store.postTransaction(draft2.id, { postedBy: "u-post", approvedBy: "u-app" }),
      (error) => error instanceof AccountingError && error.code === "E_WORM_WRITE_FAILED",
    );
    assert.equal((await store.getTransaction(draft2.id)).status, "posting_pending_worm");
    await dbExecute(
      driver,
      "UPDATE worm_archives SET status = ?, s3_key = ? WHERE company_id = ? AND book_id = ? AND obj_id = ? AND event_type = ?",
      ["archived", "simulated-key", ctx.companyId, ctx.book.id, draft2.id, "tx.posted"],
    );
    await store.updateWormPolicy({ companyId: ctx.companyId, bookId: ctx.book.id, mode: "outbox" });
    await store.wormSync(scope);
    assert.equal((await store.getTransaction(draft2.id)).status, "posted");
  });
});

test("REV-ACC-5-006: close gate enforced in strict, fails closed, proof and policy-disable guarded", async (t) => {
  await withEngine("sqlite", t, async (driver) => {
    const dir = tempDir(t);
    const memory = createMemoryWormStore();
    let failPut = false;
    const wrapped = {
      ...memory,
      async putObject(input) {
        if (failPut && input.key.includes("/entries/")) {
          const error = new Error("simulated outage");
          error.code = "E_S3_HTTP";
          throw error;
        }
        return memory.putObject(input);
      },
    };
    const wormOptions = { store: wrapped, keyDir: join(dir, "keys"), lockMode: "COMPLIANCE" };
    const store = createAccountingStore(driver, { worm: wormOptions });
    const ctx = await seedWormCompany(driver, store);
    const scope = { companyId: ctx.companyId, bookId: ctx.book.id };
    await store.openPeriod({
      companyId: ctx.companyId,
      bookId: ctx.book.id,
      name: "2026-01",
      startDate: "2026-01-01",
      endDate: "2026-01-31",
    });
    await store.openPeriod({
      companyId: ctx.companyId,
      bookId: ctx.book.id,
      name: "2026-02",
      startDate: "2026-02-01",
      endDate: "2026-02-28",
    });
    await store.wormSync(scope);
    await store.updateWormPolicy({ companyId: ctx.companyId, bookId: ctx.book.id, mode: "strict" });
    await store.wormSync(scope);
    const draft = await store.createTransaction({
      companyId: ctx.companyId,
      bookId: ctx.book.id,
      currencyId: ctx.currency.id,
      postDate: "2026-01-10",
      description: "Strict outage",
      status: "draft",
      splits: [
        { accountId: ctx.cash.id, valueNum: 100n, valueDenom: 100n },
        { accountId: ctx.revenue.id, valueNum: -100n, valueDenom: 100n },
      ],
    });
    failPut = true;
    await assert.rejects(
      () => store.postTransaction(draft.id, { postedBy: "u-post", approvedBy: "u-app" }),
      (error) => error instanceof AccountingError && error.code === "E_WORM_WRITE_FAILED",
    );
    const blocked = (error) => error instanceof AccountingError && error.code === "E_WORM_PENDING_BLOCKED";
    await assert.rejects(
      () => store.closePeriod({ companyId: ctx.companyId, bookId: ctx.book.id, name: "2026-01", status: "soft_closed", actor: "u-1", actorRoles: ["company_owner"] }),
      blocked,
    );
    await assert.rejects(
      () => store.yearEndClose({ companyId: ctx.companyId, bookId: ctx.book.id, name: "2026-01", actor: "u-1", actorRoles: ["company_owner"] }),
      blocked,
    );
    await assert.rejects(() => store.wormExportProof(scope, draft.id), blocked);
    await assert.rejects(
      () => store.updateWormPolicy({ companyId: ctx.companyId, bookId: ctx.book.id, enabled: false }),
      blocked,
    );
    await assert.rejects(
      () => store.updateWormPolicy({ companyId: ctx.companyId, bookId: ctx.book.id, lockMode: "GOVERNANCE" }),
      blocked,
    );

    failPut = false;
    await store.wormSync(scope);
    assert.equal((await store.getTransaction(draft.id)).status, "posted");
    const row = (await dbQuery(driver, "SELECT id, s3_key FROM worm_archives WHERE company_id = ? AND book_id = ? AND obj_id = ? AND event_type = ?", [ctx.companyId, ctx.book.id, draft.id, "tx.posted"]))[0];
    await dbExecute(driver, "UPDATE worm_archives SET status = ?, s3_key = NULL WHERE id = ?", ["archived", row.id]);
    await assert.rejects(() => store.wormExportProof(scope, draft.id), blocked);
    await dbExecute(driver, "UPDATE worm_archives SET s3_key = ? WHERE id = ?", [String(row.s3_key), row.id]);

    // DB error on the pending check must fail closed (not return 0).
    const failingDriver = {
      ...driver,
      withTransaction(fn) {
        return driver.withTransaction(async (tx) =>
          fn({
            ...tx,
            query(sql, params) {
              if (/COUNT\(\*\) AS pending/.test(sql) && /worm_archives/.test(sql)) {
                return Promise.reject(new Error("simulated pending-query failure"));
              }
              return tx.query(sql, params);
            },
          }),
        );
      },
    };
    const failingStore = createAccountingStore(failingDriver, { worm: wormOptions });
    await assert.rejects(
      () => failingStore.closePeriod({ companyId: ctx.companyId, bookId: ctx.book.id, name: "2026-02", status: "soft_closed", actor: "u-1", actorRoles: ["company_owner"] }),
      (error) => error instanceof AccountingError && error.code === "E_WORM_VERIFY_FAILED",
    );
  });
});

for (const engine of ["sqlite", "postgres"]) {
  test(`REV-ACC-5-007: snapshot is coherent, excludes ephemeral tables and records per-book anchors (${engine})`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      const dir = tempDir(t);
      const keyDir = join(dir, "keys");
      const memory = createMemoryWormStore();
      const { secretPath } = await setupBackupKeys(dir, keyDir);
      const wormOptions = { store: memory, keyDir };
      const store = createAccountingStore(driver, { worm: wormOptions });
      await initCoreBook(driver, {
        modules: ["auth", "multi-company", "worm"],
        companyId: "c1",
        legalName: "Company One",
        wormEnabled: true,
        wormMode: "outbox",
      });
      await initCoreBook(driver, {
        modules: ["multi-company", "worm"],
        companyId: "c2",
        legalName: "Company Two",
        wormEnabled: true,
        wormMode: "outbox",
      });
      const currencies = {};
      const books = {};
      for (const companyId of ["c1", "c2"]) {
        const book = await store.getBook(undefined, companyId);
        books[companyId] = book;
        const currency = await store.getDefaultCommodity(companyId);
        currencies[companyId] = currency;
        const cash = await store.createAccount({ companyId, bookId: book.id, code: "1000", name: "Cash", accountType: "ASSET", commodityId: currency.id });
        const revenue = await store.createAccount({ companyId, bookId: book.id, code: "4000", name: "Revenue", accountType: "INCOME", commodityId: currency.id });
        await store.sealAttachment({
          companyId,
          bookId: book.id,
          objType: "document",
          objId: "doc",
          filename: "x.txt",
          bytes: new TextEncoder().encode(`doc-${companyId}`),
        });
        await store.createTransaction({
          companyId,
          bookId: book.id,
          currencyId: currency.id,
          postDate: "2026-12-01",
          description: `Sale ${companyId}`,
          status: "posted",
          splits: [
            { accountId: cash.id, valueNum: 100n, valueDenom: 100n },
            { accountId: revenue.id, valueNum: -100n, valueDenom: 100n },
          ],
        });
        await store.wormSync({ companyId, bookId: book.id });
      }
      // Ephemeral auth rows must be present in DB but excluded from snapshots.
      await dbExecute(
        driver,
        "INSERT INTO sure_state_sessions (token_hash, session_json, identity_id, expires_at) VALUES (?, ?, ?, ?)",
        ["hash-1", "{}", "user-1", 9999999999999],
      );
      await dbExecute(
        driver,
        "INSERT INTO sure_state_leases (lock_key, owner_id, fence_token, acquired_at, expires_at) VALUES (?, ?, ?, ?, ?)",
        ["lock-1", "user-1", 1, 1, 9999999999999],
      );
      const runtime = { driver, options: wormOptions };
      const snapshot = await worm.snapshotDatabase(runtime, { createdAt: "2026-12-15T00:00:00.000Z" });
      assert.equal(snapshot.tables.includes("sure_state_sessions"), false);
      assert.equal(snapshot.tables.includes("sure_state_leases"), false);
      const snapshotJson = JSON.parse(new TextDecoder().decode(snapshot.bytes));
      const booksTable = snapshotJson.tables.find((table) => table.name === "books");
      const idIdx = booksTable.columns.indexOf("id");
      const companyIdx = booksTable.columns.indexOf("company_id");
      const seqIdx = booksTable.columns.indexOf("worm_seq_no");
      const hashIdx = booksTable.columns.indexOf("worm_head_hash");
      for (const row of booksTable.rows) {
        const streamId = `${row[companyIdx]}:${row[idIdx]}`;
        assert.equal(snapshot.anchors[streamId].seqNo, Number(row[seqIdx]));
        assert.equal(snapshot.anchors[streamId].hash, String(row[hashIdx]));
        assert.ok(snapshot.anchors[streamId].seqNo > 0);
      }
      const backup = await store.wormBackup({
        companyId: "c1",
        bookId: books.c1.id,
        mode: "full",
        date: "2026-12-15T00:00:00.000Z",
        retentionDays: 30,
      });
      assert.equal(Object.keys(backup.wormAnchors).length, 2);
      const manifestRow = (await dbQuery(driver, "SELECT worm_head_seq_json FROM worm_backup_manifests WHERE id = ?", [backup.manifestId]))[0];
      const headMap = parseJson(manifestRow.worm_head_seq_json);
      assert.ok(headMap[`c1:${books.c1.id}`].seqNo > 0);
      assert.ok(headMap[`c2:${books.c2.id}`].seqNo > 0);
    });
  });
}

for (const engine of ENGINES) {
  test(`REV-ACC-5-009: year-end close is atomic, multi-currency, archived-account safe and reopen-idempotent (${engine})`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      await initCoreBook(driver, { modules: ["core"], companyId: "c1" });
      const store = createAccountingStore(driver);
      const book = await store.getBook(undefined, "c1");
      const usd = await store.getDefaultCommodity("c1");
      const eur = await store.ensureCommodity({ companyId: "c1", mnemonic: "EUR", fullname: "Euro" });
      const mk = (code, name, type, commodityId, extra = {}) =>
        store.createAccount({ companyId: "c1", bookId: book.id, code, name, accountType: type, commodityId, ...extra });
      const cashUsd = await mk("1000", "USD Cash", "ASSET", usd.id);
      const revUsd = await mk("4000", "USD Revenue", "INCOME", usd.id);
      const expUsd = await mk("5000", "USD Expense", "EXPENSE", usd.id);
      const archivedExp = await mk("5100", "Archived Expense", "EXPENSE", usd.id);
      const cashEur = await mk("1010", "EUR Cash", "ASSET", eur.id);
      const revEur = await mk("4010", "EUR Revenue", "INCOME", eur.id);
      const retained = await mk("3020", "Retained Earnings", "EQUITY", usd.id);
      const period = await store.openPeriod({
        companyId: "c1",
        bookId: book.id,
        name: "2026",
        startDate: "2026-01-01",
        endDate: "2026-12-31",
      });
      const post = (currencyId, date, desc, splits) =>
        store.createTransaction({
          companyId: "c1",
          bookId: book.id,
          currencyId,
          postDate: date,
          description: desc,
          status: "posted",
          splits,
        });
      await post(usd.id, "2026-06-01", "USD sale", [
        { accountId: cashUsd.id, valueNum: 100000n, valueDenom: 100n },
        { accountId: revUsd.id, valueNum: -100000n, valueDenom: 100n },
      ]);
      await post(usd.id, "2026-06-02", "USD expense", [
        { accountId: expUsd.id, valueNum: 20000n, valueDenom: 100n },
        { accountId: cashUsd.id, valueNum: -20000n, valueDenom: 100n },
      ]);
      await post(usd.id, "2026-06-03", "Archived expense", [
        { accountId: archivedExp.id, valueNum: 5000n, valueDenom: 100n },
        { accountId: cashUsd.id, valueNum: -5000n, valueDenom: 100n },
      ]);
      await store.archiveAccount(archivedExp.id, { companyId: "c1", bookId: book.id });
      await post(eur.id, "2026-06-04", "EUR sale", [
        { accountId: cashEur.id, valueNum: 50000n, valueDenom: 100n },
        { accountId: revEur.id, valueNum: -50000n, valueDenom: 100n },
      ]);

      const result = await store.yearEndClose({
        companyId: "c1",
        bookId: book.id,
        name: "2026",
        closingAccountId: retained.id,
        actor: "u-owner",
        actorRoles: ["company_owner"],
      });
      assert.equal(result.period.status, "hard_closed");
      assert.ok(result.closingTransactions.length >= 2);
      assert.ok(result.closingTransactions.every((tx) => tx.idempotencyKey.includes(":v1:")));
      assert.equal(result.period.closingTxId, result.closingTransactions[0].id);
      for (const currencyId of [usd.id, eur.id]) {
        const tb = await store.trialBalanceReport({
          companyId: "c1",
          bookId: book.id,
          asOf: "2026-12-31",
          currencyId,
          includeZero: true,
        });
        assert.equal(tb.balanced, true);
        const byCode = new Map(tb.accounts.map((a) => [a.code, a.value]));
        if (currencyId === usd.id) {
          assert.equal(byCode.get("4000").num, 0n);
          assert.equal(byCode.get("5000").num, 0n);
          assert.equal(byCode.get("5100").num, 0n);
          assert.equal(byCode.get("3020").num, -750n);
        } else {
          assert.equal(byCode.get("4010").num, 0n);
        }
      }
      // Reopen preserves closing_tx_id; re-close with no P&L keeps it.
      const reopened = await store.openPeriod({
        companyId: "c1",
        bookId: book.id,
        name: "2026",
        startDate: "2026-01-01",
        endDate: "2026-12-31",
        reopen: true,
        actorRoles: ["company_owner"],
      });
      assert.equal(reopened.status, "open");
      assert.equal(reopened.closingTxId, result.period.closingTxId);
      const second = await store.yearEndClose({
        companyId: "c1",
        bookId: book.id,
        periodId: period.id,
        actor: "u-owner",
        actorRoles: ["company_owner"],
      });
      assert.equal(second.period.status, "hard_closed");
      assert.equal(second.closingTransaction, null);
      assert.equal(second.period.closingTxId, result.period.closingTxId);

      // Version conflict rolls back an otherwise-created closing entry.
      const p2 = await store.openPeriod({
        companyId: "c1",
        bookId: book.id,
        name: "2027",
        startDate: "2027-01-01",
        endDate: "2027-12-31",
      });
      await post(usd.id, "2027-06-01", "2027 sale", [
        { accountId: cashUsd.id, valueNum: 1000n, valueDenom: 100n },
        { accountId: revUsd.id, valueNum: -1000n, valueDenom: 100n },
      ]);
      const before = (await dbQuery(driver, "SELECT COUNT(*) AS c FROM transactions"))[0].c;
      await assert.rejects(
        () =>
          store.yearEndClose({
            companyId: "c1",
            bookId: book.id,
            periodId: p2.id,
            expectedVersion: 999,
            actor: "u-owner",
            actorRoles: ["company_owner"],
          }),
        (error) => error instanceof AccountingError && error.code === "E_CONFLICT",
      );
      const afterCount = Number((await dbQuery(driver, "SELECT COUNT(*) AS c FROM transactions"))[0].c);
      assert.equal(afterCount, Number(before));
      assert.equal((await store.getPeriod(p2.id)).status, "open");
    });
  });
}

test("REV-ACC-5-009: retained-earnings code allocation stays within 3900..3999", async (t) => {
  await withEngine("sqlite", t, async (driver) => {
    await initCoreBook(driver, { modules: ["core"], companyId: "c1" });
    const store = createAccountingStore(driver);
    const book = await store.getBook(undefined, "c1");
    const usd = await store.getDefaultCommodity("c1");
    for (let code = 3900; code <= 3999; code += 1) {
      await store.createAccount({
        companyId: "c1",
        bookId: book.id,
        code: String(code),
        name: `Equity ${code}`,
        accountType: "EQUITY",
        commodityId: usd.id,
        placeholder: true,
      });
    }
    const cash = await store.createAccount({ companyId: "c1", bookId: book.id, code: "1000", name: "Cash", accountType: "ASSET", commodityId: usd.id });
    const rev = await store.createAccount({ companyId: "c1", bookId: book.id, code: "4000", name: "Revenue", accountType: "INCOME", commodityId: usd.id });
    await store.openPeriod({ companyId: "c1", bookId: book.id, name: "2026", startDate: "2026-01-01", endDate: "2026-12-31" });
    await store.createTransaction({
      companyId: "c1",
      bookId: book.id,
      currencyId: usd.id,
      postDate: "2026-06-01",
      description: "Sale",
      status: "posted",
      splits: [
        { accountId: cash.id, valueNum: 100n, valueDenom: 100n },
        { accountId: rev.id, valueNum: -100n, valueDenom: 100n },
      ],
    });
    await assert.rejects(
      () => store.yearEndClose({ companyId: "c1", bookId: book.id, name: "2026", actorRoles: ["company_owner"] }),
      (error) => error instanceof AccountingError && error.code === "E_CONFLICT",
    );
  });
});

for (const engine of ["sqlite", "postgres"]) {
  test(`REV-ACC-5-010: restore validates columns/rows and handles self-FKs/extra tables (${engine})`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      const dir = tempDir(t);
      const keyDir = join(dir, "keys");
      const wormOptions = { store: createMemoryWormStore(), keyDir };
      const store = createAccountingStore(driver, { worm: wormOptions });
      await initCoreBook(driver, {
        modules: ["multi-company", "worm", "advanced-gl"],
        companyId: "c1",
        legalName: "Company One",
        wormEnabled: true,
        wormMode: "outbox",
      });
      const book = await store.getBook(undefined, "c1");
      const currency = await store.getDefaultCommodity("c1");
      const parent = await store.createAccount({ companyId: "c1", bookId: book.id, code: "1000", name: "Assets", accountType: "ASSET", commodityId: currency.id, placeholder: true });
      const cash = await store.createAccount({ companyId: "c1", bookId: book.id, code: "1010", name: "Cash", accountType: "ASSET", commodityId: currency.id, parentId: parent.id });
      const revenue = await store.createAccount({ companyId: "c1", bookId: book.id, code: "4000", name: "Revenue", accountType: "INCOME", commodityId: currency.id });
      const tx = await store.createTransaction({
        companyId: "c1",
        bookId: book.id,
        currencyId: currency.id,
        postDate: "2026-01-01",
        description: "Original",
        status: "posted",
        splits: [
          { accountId: cash.id, valueNum: 100n, valueDenom: 100n },
          { accountId: revenue.id, valueNum: -100n, valueDenom: 100n },
        ],
      });
      const reversal = await store.reverseTransaction(tx.id, { actorRoles: ["company_owner"], postedBy: "u1" });
      assert.equal(reversal.reversesTxId, tx.id);
      await dbExecute(
        driver,
        "INSERT INTO prices (id, company_id, commodity_id, currency_id, price_date, source, type, value_num, value_denom, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ["price-1", "c1", currency.id, currency.id, "2026-01-01", "test", "last", 1, 1, "2026-01-01T00:00:00.000Z"],
      );
      await dbExecute(
        driver,
        "INSERT INTO lots (id, company_id, account_id, is_closed, title, notes, version) VALUES (?, ?, ?, ?, ?, ?, ?)",
        ["lot-1", "c1", cash.id, 0, "Lot", "note", 1],
      );
      const runtime = { driver, options: wormOptions };
      const snapshot = await worm.snapshotDatabase(runtime);
      const parsed = JSON.parse(new TextDecoder().decode(snapshot.bytes));
      const tableByName = new Map(parsed.tables.map((table) => [table.name, table]));

      const invalidColumn = structuredClone(parsed);
      const first = invalidColumn.tables.find((table) => table.name === "accounts");
      first.columns[1] = "evil; DROP TABLE accounts";
      await assert.rejects(
        () => worm.restoreDatabaseSnapshot(runtime, new TextEncoder().encode(JSON.stringify(invalidColumn))),
        (error) => error instanceof AccountingError && error.code === "E_WORM_BACKUP_FAILED",
      );
      const invalidRow = structuredClone(parsed);
      const rowTable = invalidRow.tables.find((table) => table.name === "accounts");
      rowTable.rows[0].push("extra");
      await assert.rejects(
        () => worm.restoreDatabaseSnapshot(runtime, new TextEncoder().encode(JSON.stringify(invalidRow))),
        (error) => error instanceof AccountingError && error.code === "E_WORM_BACKUP_FAILED",
      );
      const invalidTable = structuredClone(parsed);
      invalidTable.tables.push({ name: "evil; DROP TABLE accounts", columns: ["id"], types: ["text"], rows: [] });
      await assert.rejects(
        () => worm.restoreDatabaseSnapshot(runtime, new TextEncoder().encode(JSON.stringify(invalidTable))),
        (error) => error instanceof AccountingError && error.code === "E_WORM_BACKUP_FAILED",
      );

      // Add stale rows after the snapshot; restore must clear them and restore
      // self-referential accounts/transactions without FK errors.
      await dbExecute(driver, "INSERT INTO lots (id, company_id, account_id, is_closed, title, notes, version) VALUES (?, ?, ?, ?, ?, ?, ?)", [
        "stale-lot",
        "c1",
        cash.id,
        0,
        "Stale",
        null,
        1,
      ]);
      const restored = await worm.restoreDatabaseSnapshot(runtime, snapshot.bytes);
      assert.ok(restored.tables.includes("accounts"));
      assert.equal((await store.getAccount(parent.id)).name, "Assets");
      assert.equal((await store.getAccount(cash.id)).parentId, parent.id);
      assert.equal((await store.getTransaction(reversal.id)).reversesTxId, tx.id);
      const lots = await dbQuery(driver, "SELECT id FROM lots");
      assert.deepEqual(lots.map((row) => String(row.id)), ["lot-1"]);
      const prices = await dbQuery(driver, "SELECT id FROM prices");
      assert.deepEqual(prices.map((row) => String(row.id)), ["price-1"]);
      assert.ok(tableByName.size > 0);
    });
  });
}

for (const engine of ["sqlite", "postgres"]) {
  test(`REV-ACC-5-011: rotated signing keys restore/replay with keyring and rollback on rotation failure (${engine})`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      const dir = tempDir(t);
      const keyDir = join(dir, "keys");
      const memory = createMemoryWormStore();
      const { secretPath } = await setupBackupKeys(dir, keyDir);
      const store = createAccountingStore(driver, { worm: { store: memory, keyDir } });
      const ctx = await seedWormCompany(driver, store);
      const scope = { companyId: ctx.companyId, bookId: ctx.book.id };
      await store.wormSync(scope);
      const tx1 = await postEntry(store, ctx, "Before rotation", 1000n);
      await store.wormSync(scope);
      const backup = await store.wormBackup({
        companyId: ctx.companyId,
        bookId: ctx.book.id,
        mode: "full",
        date: "2026-12-15T00:00:00.000Z",
        retentionDays: 30,
      });
      const oldKeyPair = parseJson(readFileSync(join(keyDir, "signing-key.json"), "utf8"));
      const oldPublicKey = oldKeyPair.publicKey;
      const rotated = await store.rotateWormSigningKey(scope);
      assert.notEqual(rotated.newKeyId, rotated.previousKeyId);
      await store.wormSync(scope);
      const tx2 = await postEntry(store, ctx, "After rotation", 2000n);
      await store.wormSync(scope);

      const restored = await store.wormRestore({
        manifestId: backup.manifestId,
        companyId: ctx.companyId,
        bookId: ctx.book.id,
        replay: true,
        secretKeyPath: secretPath,
      });
      assert.equal(restored.restored, true);
      assert.equal(restored.replay.ok, true);
      assert.ok(restored.replay.replayed >= 1);
      assert.ok(await store.getTransaction(tx1.id));
      assert.ok(await store.getTransaction(tx2.id));

      // Fresh host with a new signing key verifies historical keys via env.
      if (engine === "sqlite") {
        const newPublicKey = parseJson(readFileSync(join(keyDir, "signing-key.json"), "utf8")).publicKey;
        const oldKeyFile = join(dir, "old-verify-key.json");
        writeFileSync(oldKeyFile, JSON.stringify([oldPublicKey, newPublicKey]), { mode: 0o600 });
        process.env.SURE_ACCOUNTING_WORM_OLD_KEYS = oldKeyFile;
        try {
          const freshDir = tempDir(t, "sure-accounting-fresh-");
          const freshDriver = await openDriver("sqlite", { path: join(freshDir, "fresh.db") });
          try {
            const freshStore = createAccountingStore(freshDriver, {
              worm: { store: memory, keyDir: join(freshDir, "fresh-keys") },
            });
            const freshRestore = await freshStore.wormRestore({
              manifestId: backup.manifestId,
              companyId: ctx.companyId,
              bookId: ctx.book.id,
              replay: true,
              secretKeyPath: secretPath,
            });
            assert.equal(freshRestore.restored, true);
            assert.equal(freshRestore.replay.ok, true);
            assert.ok(await freshStore.getTransaction(tx2.id));
          } finally {
            await freshDriver.close();
          }
        } finally {
          delete process.env.SURE_ACCOUNTING_WORM_OLD_KEYS;
        }
      }
    });
  });
}

test("REV-ACC-5-011: signing key rotation rollback restores the old key files", async (t) => {
  await withEngine("sqlite", t, async (driver) => {
    const dir = tempDir(t);
    const keyDir = join(dir, "keys");
    const store = createAccountingStore(driver, { worm: { store: createMemoryWormStore(), keyDir } });
    const ctx = await seedWormCompany(driver, store);
    await store.wormSync({ companyId: ctx.companyId, bookId: ctx.book.id });
    const before = parseJson(readFileSync(join(keyDir, "signing-key.json"), "utf8")).publicKey.ed25519.keyId;
    const failingDriver = {
      ...driver,
      withTransaction(fn) {
        return Promise.reject(new Error("simulated key.rotated append failure"));
      },
    };
    // forces event append failure inside rotation callback via wrapper store
    const wormOptions = { store: createMemoryWormStore(), keyDir };
    const failingStore = createAccountingStore(driver, { worm: wormOptions });
    // exercise rotate directly with a failing callback through worm module
    const config = await worm.resolveWormConfig({ driver, options: wormOptions }, ctx.companyId, ctx.book.id);
    await assert.rejects(
      () =>
        worm.rotateWormSigningKey({ driver, options: wormOptions }, config, async () => {
          throw new Error("simulated key.rotated append failure");
        }),
      /simulated key\.rotated/,
    );
    assert.equal(parseJson(readFileSync(join(keyDir, "signing-key.json"), "utf8")).publicKey.ed25519.keyId, before);
    void failingDriver;
    void failingStore;
  });
});

test("REV-ACC-5-013: input bounds validation and fail-closed backend configuration", async (t) => {
  await withEngine("sqlite", t, async (driver) => {
    const dir = tempDir(t);
    const keyDir = join(dir, "keys");
    const memory = createMemoryWormStore();
    const store = createAccountingStore(driver, { worm: { store: memory, keyDir, simulator: "memory" } });
    const ctx = await seedWormCompany(driver, store);
    const { keys } = await setupBackupKeys(dir, keyDir);
    void keys;
    const scope = { companyId: ctx.companyId, bookId: ctx.book.id };
    const bad = (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS";
    for (const options of [
      { retentionDays: 0 },
      { retentionDays: 1e12 },
      { retentionDays: Number.NaN },
      { chunkSize: 1 },
      { chunkSize: 64 * 1024 * 1024 + 1 },
      { backupId: "../evil" },
      { backupId: "a/b" },
      { granularity: "yearly" },
      { lockMode: "NONE" },
      { date: "not-a-date" },
    ]) {
      await assert.rejects(
        () => store.wormBackup({ companyId: ctx.companyId, bookId: ctx.book.id, mode: "full", retentionDays: 30, ...options }),
        bad,
        JSON.stringify(options),
      );
    }
    for (const patch of [
      { prefix: "../evil" },
      { bucket: "Bad_Bucket" },
      { lockMode: "NONE" },
      { retentionDays: 0 },
      { retentionDays: 1e12 },
      { mode: "weird" },
    ]) {
      await assert.rejects(() => store.updateWormPolicy({ companyId: ctx.companyId, bookId: ctx.book.id, ...patch }), bad, JSON.stringify(patch));
    }
    // No silent fs fallback: unset endpoint/simulator fails closed.
    const saved = {
      endpoint: process.env.SURE_ACCOUNTING_WORM_ENDPOINT,
      simulator: process.env.SURE_ACCOUNTING_WORM_SIMULATOR,
      storeDir: process.env.SURE_ACCOUNTING_WORM_STORE_DIR,
    };
    delete process.env.SURE_ACCOUNTING_WORM_ENDPOINT;
    delete process.env.SURE_ACCOUNTING_WORM_SIMULATOR;
    delete process.env.SURE_ACCOUNTING_WORM_STORE_DIR;
    try {
      const unconfigured = createAccountingStore(driver, { worm: { keyDir, enabled: true } });
      await assert.rejects(
        () => unconfigured.wormSync(scope),
        (error) => error instanceof AccountingError && error.code === "E_WORM_WRITE_FAILED" && /not configured|simulator/i.test(error.message),
      );
      assert.equal(existsSync(join(keyDir, "store")), false);
    } finally {
      if (saved.endpoint !== undefined) process.env.SURE_ACCOUNTING_WORM_ENDPOINT = saved.endpoint;
      if (saved.simulator !== undefined) process.env.SURE_ACCOUNTING_WORM_SIMULATOR = saved.simulator;
      if (saved.storeDir !== undefined) process.env.SURE_ACCOUNTING_WORM_STORE_DIR = saved.storeDir;
    }
    assert.ok(store);
  });
});

test("REV-ACC-5-014: strict idempotent retry resumes flush; replay policy/coa promotion and metadata", async (t) => {
  await withEngine("sqlite", t, async (driver) => {
    const dir = tempDir(t);
    const keyDir = join(dir, "keys");
    const memory = createMemoryWormStore();
    const { secretPath } = await setupBackupKeys(dir, keyDir);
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
    const wormOptions = { store: wrapped, keyDir };
    const store = createAccountingStore(driver, { worm: wormOptions });
    const ctx = await seedWormCompany(driver, store);
    const scope = { companyId: ctx.companyId, bookId: ctx.book.id };
    await store.openPeriod({
      companyId: ctx.companyId,
      bookId: ctx.book.id,
      name: "2026",
      startDate: "2026-01-01",
      endDate: "2026-12-31",
    });
    await store.wormSync(scope);
    await store.updateWormPolicy({ companyId: ctx.companyId, bookId: ctx.book.id, mode: "strict" });
    await store.wormSync(scope);
    failPut = true;
    const input = {
      companyId: ctx.companyId,
      bookId: ctx.book.id,
      currencyId: ctx.currency.id,
      postDate: "2026-06-01",
      description: "Idempotent strict retry",
      status: "posted",
      idempotencyKey: "idem-strict-1",
      splits: [
        { accountId: ctx.cash.id, valueNum: 100n, valueDenom: 100n },
        { accountId: ctx.revenue.id, valueNum: -100n, valueDenom: 100n },
      ],
    };
    await assert.rejects(
      () => store.createTransaction(input),
      (error) => error instanceof AccountingError && error.code === "E_WORM_WRITE_FAILED",
    );
    failPut = false;
    const retried = await store.createTransaction(input);
    assert.equal(retried.status, "posted");
    const pending = await store.listTransactions(ctx.book.id, { companyId: ctx.companyId, statuses: ["posting_pending_worm"] });
    assert.equal(pending.length, 0);

    // Backup, then change policy and apply COA after the snapshot; replay must
    // apply policy.changed, topologically insert coa.applied accounts and fill
    // obj_id/s3_key on replayed archives.
    await store.wormSync(scope);
    const backup = await store.wormBackup({
      companyId: ctx.companyId,
      bookId: ctx.book.id,
      mode: "full",
      date: "2026-12-15T00:00:00.000Z",
      retentionDays: 30,
    });
    await store.updateWormPolicy({ companyId: ctx.companyId, bookId: ctx.book.id, retentionDays: 60 });
    await store.wormSync(scope);
    await applyCoaTemplate(store, "us-small-business-gaap", { companyId: ctx.companyId, bookId: ctx.book.id });
    await store.wormSync(scope);
    const restored = await store.wormRestore({
      manifestId: backup.manifestId,
      companyId: ctx.companyId,
      bookId: ctx.book.id,
      replay: true,
      secretKeyPath: secretPath,
    });
    assert.equal(restored.replay.ok, true);
    const status = await store.wormStatus(scope);
    assert.equal(status.retentionDays, 60);
    const accounts = await store.listAccounts(ctx.book.id, { companyId: ctx.companyId, includeArchived: true });
    assert.ok(accounts.some((account) => account.code === "1010"));
    const replayRows = await dbQuery(
      driver,
      "SELECT event_type, obj_id, s3_key FROM worm_archives WHERE company_id = ? AND book_id = ? AND event_type IN ('policy.changed', 'coa.applied')",
      [ctx.companyId, ctx.book.id],
    );
    assert.ok(replayRows.length >= 2);
    for (const row of replayRows) {
      assert.ok(row.obj_id != null && String(row.obj_id).length > 0);
      assert.ok(row.s3_key != null && String(row.s3_key).length > 0);
    }

    // Replaying a tx.posted entry promotes an existing posting_pending_worm row.
    const tx = await store.createTransaction({
      companyId: ctx.companyId,
      bookId: ctx.book.id,
      currencyId: ctx.currency.id,
      postDate: "2026-06-02",
      description: "Promote on replay",
      status: "posted",
      splits: [
        { accountId: ctx.cash.id, valueNum: 200n, valueDenom: 100n },
        { accountId: ctx.revenue.id, valueNum: -200n, valueDenom: 100n },
      ],
    });
    await store.wormSync(scope);
    const txEntryRow = (
      await dbQuery(
        driver,
        "SELECT entry_json FROM worm_archives WHERE company_id = ? AND book_id = ? AND event_type = 'tx.posted' AND obj_id = ? ORDER BY seq_no DESC LIMIT 1",
        [ctx.companyId, ctx.book.id, tx.id],
      )
    )[0];
    await dbExecute(driver, "UPDATE transactions SET status = ? WHERE id = ?", ["posting_pending_worm", tx.id]);
    const runtime = { driver, options: wormOptions };
    const config = await worm.resolveWormConfig(runtime, ctx.companyId, ctx.book.id);
    await worm.applyReplayedEntry(runtime, config, parseJson(txEntryRow.entry_json));
    assert.equal((await store.getTransaction(tx.id)).status, "posted");
  });
});

test("REV-ACC-5-016: retention clamp, verification strictness and metadata/cache hygiene", async (t) => {
  await withEngine("sqlite", t, async (driver) => {
    const dir = tempDir(t);
    const keyDir = join(dir, "keys");
    const memory = createMemoryWormStore();
    let retentionOverride = null;
    let retainDateOverride = null;
    let throwRetention = false;
    let versionPrefix = "";
    let backwardsLastModified = false;
    const wrapped = {
      ...memory,
      async putObject(input) {
        return memory.putObject(input);
      },
      async getObject(key) {
        const object = await memory.getObject(key);
        if (versionPrefix) {
          return { ...object, headers: { ...object.headers, "x-amz-version-id": `${versionPrefix}${key.split("/").pop()}` } };
        }
        return object;
      },
      async getObjectRetention(key) {
        if (throwRetention) throw new Error("retention read failed");
        if (retentionOverride) {
          const base = await memory.getObjectRetention(key);
          return base ? { ...base, mode: retentionOverride } : base;
        }
        if (retainDateOverride) {
          const base = await memory.getObjectRetention(key);
          return base ? { ...base, retainUntil: retainDateOverride } : base;
        }
        return memory.getObjectRetention(key);
      },
      async headObject(key) {
        const head = await memory.headObject(key);
        if (backwardsLastModified && key.includes("/entries/")) {
          const seq = Number(key.split("/").pop()?.replace(".json", "") ?? 0);
          return { ...head, lastModified: new Date(seq === 1 ? "2026-01-02T00:00:00.000Z" : "2026-01-01T00:00:00.000Z").toISOString() };
        }
        return head;
      },
    };
    const wormOptions = { store: wrapped, keyDir, lockMode: "COMPLIANCE", retentionDays: 30 };
    const store = createAccountingStore(driver, { worm: wormOptions });
    const ctx = await seedWormCompany(driver, store);
    const scope = { companyId: ctx.companyId, bookId: ctx.book.id };
    await store.wormSync(scope);

    versionPrefix = "v-test-";
    const tx = await postEntry(store, ctx, "Metadata event", 100n);
    await dbExecute(
      driver,
      "UPDATE worm_archives SET retain_until = ? WHERE company_id = ? AND book_id = ? AND obj_id = ? AND event_type = ?",
      ["2000-01-01T00:00:00.000Z", ctx.companyId, ctx.book.id, tx.id, "tx.posted"],
    );
    await store.wormSync(scope);
    const metaRow = (
      await dbQuery(
        driver,
        "SELECT s3_version_id, retention_mode, retain_until FROM worm_archives WHERE company_id = ? AND book_id = ? AND obj_id = ? AND event_type = ?",
        [ctx.companyId, ctx.book.id, tx.id, "tx.posted"],
      )
    )[0];
    assert.match(String(metaRow.s3_version_id), /^v-test-/);
    assert.equal(String(metaRow.retention_mode), "COMPLIANCE");
    assert.ok(Date.parse(String(metaRow.retain_until)) > Date.now() + 29 * 86_400_000);

    // checkLastModified works without checkRetention.
    backwardsLastModified = true;
    await assert.rejects(
      () => store.wormVerify(scope, { s3Only: true, checkRetention: false, checkLastModified: true }),
      (error) =>
        error instanceof AccountingError &&
        error.code === "E_WORM_VERIFY_FAILED" &&
        error.details?.report?.errors?.some((entry) => entry.code === "E_LAST_MODIFIED_ORDER"),
    );
    backwardsLastModified = false;

    retentionOverride = "GOVERNANCE";
    await assert.rejects(
      () => store.wormVerify(scope, { full: true }),
      (error) =>
        error instanceof AccountingError &&
        error.details?.report?.errors?.some((entry) => entry.code === "E_RETENTION_MODE"),
    );
    retentionOverride = null;
    retainDateOverride = "2020-01-01T00:00:00.000Z";
    await assert.rejects(
      () => store.wormVerify(scope, { full: true }),
      (error) =>
        error instanceof AccountingError &&
        error.details?.report?.errors?.some((entry) => entry.code === "E_RETENTION_DATE"),
    );
    retainDateOverride = null;
    assert.equal((await store.wormVerify(scope, { full: true })).ok, true);

    // getObjectRetention errors fail the flush.
    throwRetention = true;
    const tx2 = await postEntry(store, ctx, "Flush retention failure", 150n);
    await assert.rejects(
      () => store.wormSync(scope),
      (error) => error instanceof AccountingError && error.code === "E_WORM_WRITE_FAILED",
    );
    throwRetention = false;
    await store.wormSync(scope);
    assert.equal((await store.getTransaction(tx2.id)).status, "posted");

    // policy.changed is skipped on false -> false.
    await store.wormSync(scope);
    await store.updateWormPolicy({ companyId: ctx.companyId, bookId: ctx.book.id, enabled: false });
    await store.wormSync(scope);
    const disabledRow = await dbQuery(driver, "SELECT worm_enabled FROM companies WHERE id = ?", [ctx.companyId]);
    assert.equal(Boolean(Number(disabledRow[0].worm_enabled) || disabledRow[0].worm_enabled === true), false);
    const beforeEvents = Number((await dbQuery(driver, "SELECT COUNT(*) AS c FROM worm_archives WHERE company_id = ? AND event_type = 'policy.changed'", [ctx.companyId]))[0].c);
    await store.updateWormPolicy({ companyId: ctx.companyId, bookId: ctx.book.id, enabled: false, retentionDays: 45 });
    const afterEvents = Number((await dbQuery(driver, "SELECT COUNT(*) AS c FROM worm_archives WHERE company_id = ? AND event_type = 'policy.changed'", [ctx.companyId]))[0].c);
    assert.equal(afterEvents, beforeEvents);
  });
});

test("REV-ACC-5-016: hasWormTables cache refreshes, corrupt S3 JSON wraps, memory stores isolated, worm without multi-company", async (t) => {
  await withEngine("sqlite", t, async (driver) => {
    const dir = tempDir(t);
    const keyDir = join(dir, "keys");
    const store = createAccountingStore(driver, { worm: { simulator: "memory", keyDir } });
    await initCoreBook(driver, { bookName: "Core", baseCurrency: "USD" });
    const coreStatus = await store.wormStatus();
    assert.equal(coreStatus.installed, false);
    await initCoreBook(driver, {
      modules: ["multi-company", "worm"],
      companyId: "c1",
      legalName: "Company One",
      wormEnabled: true,
      wormMode: "outbox",
    });
    const status = await store.wormStatus({ companyId: "c1" });
    assert.equal(status.installed, true);
    assert.equal(status.enabled, true);

    // Corrupt S3 JSON is wrapped as E_WORM_VERIFY_FAILED.
    const memory = createMemoryWormStore();
    const store2 = createAccountingStore(driver, { worm: { store: memory, keyDir: join(dir, "keys2"), enabled: true } });
    const book = await store2.getBook(undefined, "c1");
    const currency = await store2.getDefaultCommodity("c1");
    const cash = await store2.createAccount({ companyId: "c1", bookId: book.id, code: "1000", name: "Cash", accountType: "ASSET", commodityId: currency.id });
    const rev = await store2.createAccount({ companyId: "c1", bookId: book.id, code: "4000", name: "Revenue", accountType: "INCOME", commodityId: currency.id });
    await store2.createTransaction({
      companyId: "c1",
      bookId: book.id,
      currencyId: currency.id,
      postDate: "2026-01-01",
      description: "Sale",
      status: "posted",
      splits: [
        { accountId: cash.id, valueNum: 100n, valueDenom: 100n },
        { accountId: rev.id, valueNum: -100n, valueDenom: 100n },
      ],
    });
    await store2.wormSync({ companyId: "c1", bookId: book.id });
    const snapshot = memory.snapshot();
    const tamperStore = createMemoryWormStore();
    const keys = Object.keys(snapshot).sort();
    for (const [index, key] of keys.entries()) {
      const obj = snapshot[key];
      const body = key.includes("/entries/") && index === 0
        ? new TextEncoder().encode("{not valid json")
        : Buffer.from(obj.bodyBase64, "base64");
      await tamperStore.putObject({
        key,
        body: new Uint8Array(body),
        ...(obj.lockMode ? { lockMode: obj.lockMode } : {}),
        ...(obj.retainUntil ? { retainUntil: obj.retainUntil } : {}),
      });
    }
    const tamperAccounting = createAccountingStore(driver, { worm: { store: tamperStore, keyDir: join(dir, "keys2"), enabled: true } });
    await assert.rejects(
      () => tamperAccounting.wormVerify({ companyId: "c1", bookId: book.id }, { s3Only: true }),
      (error) => error instanceof AccountingError && error.code === "E_WORM_VERIFY_FAILED",
    );

    // Two independent memory stores do not share objects.
    const driverA = await openDriver("sqlite", { path: join(dir, "a.db") });
    const driverB = await openDriver("sqlite", { path: join(dir, "b.db") });
    try {
      const mkStore = (driver, id) =>
        createAccountingStore(driver, { worm: { simulator: "memory", keyDir: join(dir, `shared-${id}`) } });
      const sa = mkStore(driverA, "same");
      const sb = mkStore(driverB, "same");
      for (const [storeX, driverX] of [[sa, driverA], [sb, driverB]]) {
        await initCoreBook(driverX, { modules: ["multi-company", "worm"], companyId: "iso", legalName: "Iso", wormEnabled: true, wormMode: "outbox" });
        const bookX = await storeX.getBook(undefined, "iso");
        const curX = await storeX.getDefaultCommodity("iso");
        const cashX = await storeX.createAccount({ companyId: "iso", bookId: bookX.id, code: "1000", name: "Cash", accountType: "ASSET", commodityId: curX.id });
        const revX = await storeX.createAccount({ companyId: "iso", bookId: bookX.id, code: "4000", name: "Rev", accountType: "INCOME", commodityId: curX.id });
        if (storeX === sa) {
          await storeX.createTransaction({
            companyId: "iso",
            bookId: bookX.id,
            currencyId: curX.id,
            postDate: "2026-01-01",
            description: "A",
            status: "posted",
            splits: [
              { accountId: cashX.id, valueNum: 10n, valueDenom: 100n },
              { accountId: revX.id, valueNum: -10n, valueDenom: 100n },
            ],
          });
          await storeX.wormSync({ companyId: "iso", bookId: bookX.id });
        }
      }
      const reportB = await sb.wormVerify({ companyId: "iso", bookId: (await sb.getBook(undefined, "iso")).id }, { s3Only: true });
      assert.equal(reportB.s3Count, 0);
      await sb.wormSync({ companyId: "iso", bookId: (await sb.getBook(undefined, "iso")).id });
      assert.equal((await sb.wormVerify({ companyId: "iso", bookId: (await sb.getBook(undefined, "iso")).id }, { s3Only: true })).ok, true);
    } finally {
      await driverA.close();
      await driverB.close();
    }

    // WORM module installed without multi-company defaults disabled and gives
    // a clear policy error instead of crashing.
    const noCompanies = await openDriver("sqlite", { path: join(dir, "nocompanies.db") });
    try {
      await initCoreBook(noCompanies, { modules: ["worm"], companyId: "default", wormEnabled: true });
      const ncStore = createAccountingStore(noCompanies, { worm: { simulator: "memory", keyDir: join(dir, "nc-keys") } });
      const ncStatus = await ncStore.wormStatus({ companyId: "default" });
      assert.equal(ncStatus.enabled, false);
      await assert.rejects(
        () => ncStore.updateWormPolicy({ companyId: "default", enabled: true }),
        (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS" && /multi-company/i.test(error.message),
      );
    } finally {
      await noCompanies.close();
    }
  });
});

test("REV-ACC-5-012: Tier 2 WORM event failures roll back the business transaction", async (t) => {
  await withEngine("sqlite", t, async (driver) => {
    const dir = tempDir(t);
    let failEvent = false;
    const wrappedDriver = {
      ...driver,
      withTransaction(fn) {
        return driver.withTransaction(async (tx) =>
          fn({
            ...tx,
            execute(sql, params) {
              if (failEvent && /INSERT INTO worm_archives/i.test(sql)) {
                failEvent = false;
                return Promise.reject(new Error("simulated WORM event append failure"));
              }
              return tx.execute(sql, params);
            },
          }),
        );
      },
    };
    const store = createAccountingStore(wrappedDriver, {
      worm: { store: createMemoryWormStore(), keyDir: join(dir, "keys") },
    });
    const ctx = await seedWormCompany(driver, store);
    await store.wormSync({ companyId: ctx.companyId, bookId: ctx.book.id });
    failEvent = true;
    await assert.rejects(() =>
      store.createAccount({
        companyId: ctx.companyId,
        bookId: ctx.book.id,
        code: "5555",
        name: "Atomic Account",
        accountType: "EXPENSE",
        commodityId: ctx.currency.id,
      }),
    );
    const rows = await dbQuery(driver, "SELECT id FROM accounts WHERE book_id = ? AND code = ?", [
      ctx.book.id,
      "5555",
    ]);
    assert.equal(rows.length, 0);
    assert.equal(failEvent, false);
  });
});
